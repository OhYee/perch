import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { access, lstat, mkdir, open, readFile, readlink, readdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { processes } from './processes.mjs';
import { entry } from '../portable-runtime.mjs';
import {
  paneForegroundPid as defaultPaneForegroundPid,
  sendTerminalInput,
  sendTernPaneInput as defaultSendTernInput,
  ternAgents as defaultTernAgents,
  ternAgentTranscript as defaultTernTranscript,
  ternAgentWait as defaultTernWait,
} from '../terminal-input.mjs';
import { buildWorkerPrompt, loadPerchConfig } from '../perch-config.mjs';

const exec = promisify(execFile);
const uid = process.getuid();
const nativeIdentityUnavailable = 'AGY native session identity is unavailable; the current conversation could not be verified';
const nativeHistoryUnavailable = 'AGY native history is unavailable: the current transcript could not be verified';
const nativeInputUnavailable = 'AGY native input is unavailable: the status line does not prove the editor can accept input safely';
const nativeBusyEnter = 'input --enter is unavailable while the AGY session is busy or blocked';
const nativeBusySend = 'Antigravity CLI native session is busy';
const nativeInputUnconfirmed = 'AGY native input is unconfirmed; check the original terminal before continuing';
const callbackRefused = 'AGY status line callback refused: expected the fixed command in a live native TUI';
const hookCallbackRefused = 'AGY hook callback refused: expected a hook invoked by a live native TUI';
const storageUnavailable = 'AGY status line callback refused: private report storage unavailable';
const hintOnly = 'AGY native sessions are report-only; use the original terminal';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const conversationId = new RegExp(`^${uuid}$`, 'u');
const nativeId = new RegExp(`^agy:native-([1-9]\\d{0,9})\\.([0-9a-f]{16})-(${uuid})$`, 'u');
const receiptName = /^pid-([1-9]\d{0,9})\.json$/u;
const acpReceiptName = new RegExp(`^acp-([1-9]\\d{0,9})-(${uuid})\\.json$`, 'u');
const reportLimit = 4096;
// 文件系统时间戳可能按较粗的时钟更新；超出此余量仍视为无效收据。
const receiptMtimeToleranceMs = 20;
const inlineSendLimit = 4096;
const transcriptLimit = 32 * 1024 * 1024;
const metadataLimit = 8 * 1024 * 1024;
const exitedNativeTtlMs = 24 * 60 * 60 * 1000;
const observeMs = 850;
const statuses = new Set(['unknown', 'idle', 'running', 'blocked', 'failed']);
const hookEvents = new Set(['SessionStart', 'PreInvocation', 'Stop']);
const processId = /^agy:pid-([1-9]\d{0,9})$/u;
const withValue = new Set(['--add-dir', '--agent', '--conversation', '--effort', '--log-file', '--mode', '--model', '--prompt-interactive', '--resume', '--settings', '-i', '-r']);
const switches = new Set(['--continue', '--dangerously-skip-permissions', '--sandbox', '-c']);
const userRequestTag = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/u;

function interactiveArgs(argv) {
  if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string')) return false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const equals = arg.indexOf('=');
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (switches.has(flag) && (equals < 0 || ['true', 'false'].includes(arg.slice(equals + 1)))) continue;
    if (!withValue.has(flag)) return false;
    const value = equals < 0 ? argv[++i] : arg.slice(equals + 1);
    if (!value || (equals < 0 && value.startsWith('-'))) return false;
  }
  return true;
}

function acp(row) {
  return Number.isSafeInteger(row.pid) && row.pid > 0 && row.isAgy === true && typeof row.birth === 'string' && !!row.birth
    && Array.isArray(row.argv) && row.argv[1] === 'acp';
}

function supported(row) { return interactive(row) || acp(row); }

function onTTY(tty) { return !!tty && tty !== '?' && tty !== '??' && tty !== '-'; }

function interactive(row) {
  return Number.isSafeInteger(row.pid) && row.pid > 0 && row.isAgy === true && onTTY(row.tty)
    && typeof row.birth === 'string' && row.birth && interactiveArgs(row.argv);
}

async function command(file, argv) {
  return (await exec(file, argv, { timeout: 1500, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })).stdout;
}

async function selectedExecutable(name) {
  for (const directory of (process.env.PATH || '').split(delimiter)) {
    const path = resolve(directory, name);
    try { await access(path, constants.X_OK); } catch { continue; }
    // 相对 PATH 项不具备稳定身份，不能跳过它再归因给后面的安装。
    return isAbsolute(directory) ? path : null;
  }
  return null;
}

async function installation() {
  const selected = await selectedExecutable('agy');
  const configured = process.env.PERCH_AGY_EXECUTABLE;
  if (configured && !isAbsolute(configured)) return null;
  const paths = [...new Set([selected, configured, join(resolve(homedir()), '.local', 'bin', 'agy')].filter(Boolean))];
  const files = [];
  const names = new Set();
  for (const path of paths) {
    try {
      const exe = await realpath(path);
      const info = await stat(exe, { bigint: true });
      // 包装脚本不能证明子进程身份；只按受信任文件的设备号和 inode 匹配进程映像。
      if (!info.isFile() || (info.uid !== BigInt(uid) && info.uid !== 0n) || (info.mode & 0o022n)) continue;
      files.push(info);
      names.add(path);
      names.add(exe);
      if (path === selected) names.add('agy');
    } catch { /* 不把缺失或无法验证的路径作为候选。 */ }
  }
  return files.length ? { files, names: [...names].sort((a, b) => b.length - a.length) } : null;
}

function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino; }

// 以 - 开头的词都是新参数，包括不在白名单里的短标志。
function startsNewArg(token) {
  return typeof token === 'string' && token.startsWith('-');
}

// 1. ps 用单个空格拼平 argv；2. 只有 --prompt-interactive= 的自由文本继续拼后面的非标志词；
// 3. 其它等号参数不吞后续词，以 - 开头的词一律另起参数。
function assembleFlattenedArgs(rest) {
  const tokens = rest.split(' ');
  const argv = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const eq = token.indexOf('=');
    if (eq > 0 && token.slice(0, eq) === '--prompt-interactive') {
      const parts = [token];
      while (i + 1 < tokens.length && !startsNewArg(tokens[i + 1])) parts.push(tokens[++i]);
      argv.push(parts.join(' '));
      continue;
    }
    argv.push(token);
  }
  return argv;
}

export function macArgv(args, names) {
  const executable = names.find(name => args === name || args.startsWith(`${name} `));
  if (!executable) return null;
  return args === executable ? [executable] : [executable, ...assembleFlattenedArgs(args.slice(executable.length + 1))];
}

async function macOsInfo(pids, all = false) {
  const raw = await command('/bin/ps', ['-ww', '-p', pids.join(','), '-o', 'pid=,ppid=,uid=,pgid=,tpgid=,tty=,stat=,lstart=,args=']).catch(() => '');
  const rows = [];
  for (const line of raw.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+([A-Za-z]{3} [A-Za-z]{3}\s+\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(.+)$/u.exec(line);
    if (!m || Number(m[3]) !== uid || /^[TZ]/u.test(m[7]) || (!all && (m[4] !== m[5] || !onTTY(m[6])))) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), group: Number(m[4]), foreground: m[4] === m[5], tty: m[6], birth: m[8], args: m[9] });
  }
  return rows;
}

function sameMacProcess(a, b) {
  return a && b && a.pid === b.pid && a.ppid === b.ppid && a.birth === b.birth && a.tty === b.tty && a.group === b.group && a.args === b.args;
}

async function macFiles(pids) {
  const data = await command('/usr/sbin/lsof', ['-nP', '-b', '-w', '-a', '-p', pids.join(','), '-d', 'cwd,txt', '-F0fDtin']).catch(() => '');
  const files = new Map();
  let row;
  for (const record of data.split('\0\n')) {
    const fields = record.split('\0');
    const first = fields[0];
    if (/^p\d+$/u.test(first)) {
      const pid = Number(first.slice(1));
      row = { exe: null, cwd: null };
      files.set(pid, row);
    } else if (row && first === 'fcwd' && fields.includes('tDIR')) {
      row.cwd = fields.find(field => field.startsWith('n'))?.slice(1) || null;
    } else if (row && first === 'ftxt' && row.exe === null) {
      // 首个 txt 是进程映像，后续条目可为 dylib 或任意 mmap 文件，不可用。
      const dev = fields.find(field => /^D0x[0-9a-f]+$/iu.test(field));
      const ino = fields.find(field => /^i\d+$/u.test(field));
      row.exe = fields.includes('tREG') && dev && ino ? { dev: BigInt(dev.slice(1)), ino: BigInt(ino.slice(1)) } : false;
    }
  }
  return files;
}

async function macProcesses(pids, install) {
  const before = new Map((await macOsInfo(pids, true)).filter(row => {
    const argv = macArgv(row.args, install.names);
    return argv && (argv[1] === 'acp' || row.foreground && onTTY(row.tty) && interactiveArgs(argv));
  }).map(row => [row.pid, row]));
  if (!before.size) return [];
  const files = await macFiles([...before.keys()]);
  if (!files.size) return [];
  const after = await macOsInfo([...files.keys()], true);
  return after.flatMap(row => {
    const file = files.get(row.pid);
    if (!file?.exe || !install.files.some(info => sameFile(file.exe, info)) || !sameMacProcess(row, before.get(row.pid)) || row.foreground !== before.get(row.pid).foreground) return [];
    const { args, ...identity } = row;
    return [{ ...identity, argv: macArgv(args, install.names), isAgy: true, cwd: file.cwd && isAbsolute(file.cwd) ? file.cwd : null }];
  });
}

async function fixedStatusCommand(args) {
  const match = /^(?:\/bin\/sh|sh) -c (.+) integration agy-statusline && :$/u.exec(args);
  if (!match) return false;
  const word = match[1];
  const path = word === 'perch' ? await selectedExecutable(word) : /^'([^'\u0000-\u001f\u007f]+)'$/u.exec(word)?.[1] ?? (/^[\w./-]+$/u.test(word) ? word : '');
  if (!path || !isAbsolute(path)) return false;
  try { return await realpath(path) === await realpath(entry); } catch { return false; }
}

// 实测简单命令被 shell exec 优化成 agy 的直接子进程；只接受留下固定 argv
// 的 sh -c。即使如此也只是状态报告，不是读聊天或代替用户操作的授权。
async function inspectStatusSource() {
  if (process.platform !== 'darwin' || !fstatSync(0).isFIFO()) return undefined;
  const shellPid = process.ppid;
  const [shell] = await macOsInfo([shellPid]);
  if (!shell || !await fixedStatusCommand(shell.args)) return undefined;
  const [files, shells, next] = await Promise.all([
    macFiles([shellPid]),
    Promise.all(['/bin/sh', '/bin/bash'].map(path => stat(path, { bigint: true }).catch(() => null))),
    macOsInfo([shellPid, shell.ppid]),
  ]);
  const exe = files.get(shellPid)?.exe;
  const tui = next.find(row => row.pid === shell.ppid);
  if (!exe || !shells.some(file => file && sameFile(file, exe)) || process.ppid !== shellPid
    || !sameMacProcess(shell, next.find(row => row.pid === shellPid)) || !tui || shell.tty !== tui.tty || shell.group !== tui.group) return undefined;
  return tui;
}

function linuxStat(text) {
  const fields = text.slice(text.lastIndexOf(') ') + 2).trim().split(/\s+/u);
  const [state, ppid, pgid, , tty, tpgid] = fields;
  if (/^[TZ]/u.test(state) || !/^\d+$/u.test(fields[19])) return null;
  return { ppid: Number(ppid), tty, foreground: tty !== '0' && pgid === tpgid, ticks: fields[19] };
}

async function linuxProcess({ pid, tty }, boot, install) {
  const dir = `/proc/${pid}`;
  try {
    const before = linuxStat(await readFile(join(dir, 'stat'), 'utf8'));
    if (!before || Number((await stat(dir)).uid) !== uid) return null;
    const [exe, raw, cwd] = await Promise.all([
      stat(join(dir, 'exe'), { bigint: true }),
      readFile(join(dir, 'cmdline'), 'utf8'),
      readlink(join(dir, 'cwd')).catch(() => null),
    ]);
    if (!install.files.some(info => sameFile(exe, info)) || !raw.endsWith('\0')) return null;
    const argv = raw.slice(0, -1).split('\0');
    if (argv[1] !== 'acp' && (!before.foreground || !interactiveArgs(argv))) return null;
    const after = linuxStat(await readFile(join(dir, 'stat'), 'utf8'));
    const currentExe = await stat(join(dir, 'exe'), { bigint: true });
    if (!after || after.ticks !== before.ticks || after.tty !== before.tty || after.ppid !== before.ppid || after.foreground !== before.foreground || !sameFile(exe, currentExe)) return null;
    return { pid, ppid: after.ppid, tty, birth: `${boot}:${after.ticks}:${after.tty}`, argv, isAgy: true, cwd: cwd && isAbsolute(cwd) ? cwd : null };
  } catch { return null; }
}

async function inspectProcesses(pid) {
  const install = await installation();
  if (!install) return [];
  if (process.platform === 'darwin' && pid !== undefined) return macProcesses([pid], install);
  const candidates = pid !== undefined ? [] : (await processes().catch(() => []))
    .filter(row => macArgv(row.args, install.names));
  if (process.platform === 'darwin') return candidates.length ? macProcesses(candidates.map(row => row.pid), install) : [];
  if (process.platform === 'linux') {
    const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '')).trim();
    if (!boot) return [];
    if (pid !== undefined) {
      const tty = (await command('/bin/ps', ['-p', String(pid), '-o', 'tty=']).catch(() => '')).trim();
      if (!tty) return [];
      const row = await linuxProcess({ pid, tty }, boot, install);
      return row ? [row] : [];
    }
    // argv[0] 可能是任意符号链接；收据只提供候选 PID，仍须完整核实实际映像与代际。
    const known = new Set(candidates.map(row => row.pid));
    const extra = [];
    try {
      const directory = nativeReceiptDirectory();
      await privateReceiptDirectory(directory);
      for (const name of await readdir(directory)) {
        const reported = pidFrom(acpReceiptName.exec(name));
        if (reported !== undefined && !known.has(reported)) { known.add(reported); extra.push(reported); }
      }
    } catch { /* 没有可信收据目录时仅检查进程快照。 */ }
    const reportedRows = await Promise.all(extra.map(async candidate => {
      const tty = (await command('/bin/ps', ['-p', String(candidate), '-o', 'tty=']).catch(() => '')).trim();
      return tty ? linuxProcess({ pid: candidate, tty }, boot, install) : null;
    }));
    return [...await Promise.all(candidates.map(row => linuxProcess(row, boot, install))), ...reportedRows].filter(Boolean);
  }
  return [];
}

function processRow(row) {
  return { id: `agy:pid-${row.pid}`, _agy: 'process', kind: 'process', provider: 'agy', pid: row.pid, cwd: row.cwd ?? null, title: null,
    status: 'unknown', send: false, history: false, wait: false, close: false, sendReason: nativeIdentityUnavailable, historyReason: nativeHistoryUnavailable };
}

const paneClaimName = new RegExp(`^pane-(${uuid})\\.json$`, 'u');
const processClaimName = /^launch-([1-9]\d{0,9})\.json$/u;
const paneClaimTtlMs = 180000;

// hook 回执和本次窗格登记都表示这个原生会话可以发送。
function nativeControllable(session) {
  return session?._agy === 'native' && (session._nativeSource === 'hook' || session._nativeSource === 'launch');
}

// 对外 id 使用进程代际和本次启动令牌，不占用还没出现的对话 UUID。
function launchId(row, claim) {
  return `agy:native-${row.pid}.${generation(row)}-${claim.token}`;
}

// 只接受仍是同一个前台交互 TUI 的登记，ACP 和后台进程都不算。
function claimMatches(claim, row) {
  return !!row && claim?.pid === row.pid && claim.birth === row.birth && claim.tty === row.tty
    && conversationId.test(claim.token ?? '') && row.foreground !== false && !acp(row) && interactive(row);
}

// 还没有 hook 对话时，用本次窗格登记把前台 TUI 标成可发送；不写入任何提示词。
function launchedSessionRow(row, claim) {
  return {
    ...processRow(row), id: launchId(row, claim), kind: 'session', _agy: 'native', _nativeSource: 'launch', _launchToken: claim.token, ...(claim.role ? { _nativeRoleRequired: true } : {}),
    status: 'idle', send: true, sendReason: undefined,
  };
}

// 只读当前用户的普通收据文件，链接、权限或并发替换都视为无效。
async function readPrivateJson(directory, name) {
  try {
    const path = join(directory, name);
    const before = await lstat(path);
    if (!privateReceipt(before)) return null;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!privateReceipt(info) || !sameFile(before, info) || info.size !== before.size) return null;
      return JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
  } catch { return null; }
}

// 在输入锁内核对窗格、进程代际、首个 hook 对话和岗位，缺失证据时不发送。
async function nativeRoleClaim(directory, live) {
  const processClaim = await readPrivateJson(directory, `launch-${live.pid}.json`);
  const report = await readReceipt(directory, live.pid);
  const idMatch = nativeId.exec(live.id);
  const validProcess = processClaim && idMatch && processClaim.pid === live.pid && generation(processClaim) === idMatch[2];
  const token = live._launchToken ?? (validProcess ? processClaim.token : undefined);
  const pane = token && conversationId.test(token) ? await readPrivateJson(directory, `pane-${token}.json`) : null;
  if (!pane?.role && !processClaim?.role && !report?.roleLaunchId) throw new Error('AGY native role handshake is unavailable; inspect the original pane.');
  if (!validProcess || !pane || pane.version !== 1 || pane.token !== token || pane.role !== processClaim.role
      || !['pending', 'consumed'].includes(pane.roleState) || report?.source !== 'hook'
      || report.generation !== idMatch[2] || report.tty !== processClaim.tty || report.roleLaunchId !== token
      || report.roleName !== pane.role || report.roleConversation !== report.conversation || !report.conversation) {
    throw new Error('AGY native role handshake is unavailable; inspect the original pane.');
  }
  return { token, role: pane.role, state: pane.roleState, conversation: report.roleConversation };
}

// 复用私有窗格收据持久化单次消费状态；调用者必须持有该终端的输入锁。
async function setNativeRoleState(directory, original, token, role, state) {
  const path = join(directory, `pane-${token}.json`);
  const claim = await readPrivateJson(directory, `pane-${token}.json`);
  if (!claim || claim.token !== token || claim.role !== role || !['pending', 'consumed'].includes(claim.roleState)) throw new Error(nativeInputUnavailable);
  const temporary = join(directory, `.role-${randomUUID()}`);
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify({ ...claim, roleState: state })); await file.sync(); } finally { await file.close(); }
    if (!sameFile(original, await privateReceiptDirectory(directory))) throw new Error(nativeInputUnavailable);
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

// 把窗格登记绑定到进程代际，之后列表不必再查询窗格。
async function writeProcessClaim(directory, row, token, role) {
  const temporary = join(directory, `.launch-${randomUUID()}`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(JSON.stringify({ version: 1, token, pid: row.pid, birth: row.birth, tty: row.tty, ...(role ? { role } : {}) }));
  } finally { await file.close(); }
  try { await rename(temporary, join(directory, `launch-${row.pid}.json`)); }
  finally { await unlink(temporary).catch(() => {}); }
}

// 1. 记下本次 start 打开的窗格，不改 agy 参数，也不写入提示词；2. 目录和文件都只给当前用户读写。
export async function recordPaneLaunch(pane, roleBootstrap) {
  const id = pane?.id === undefined || pane?.id === null ? '' : String(pane.id);
  if (!['tern', 'tmux', 'herdr'].includes(pane?.backend) || !id || id.length > 256 || /[\x00-\x1f\x7f]/u.test(id)) return null;
  const directory = nativeReceiptDirectory();
  try {
    try { await mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    await privateReceiptDirectory(directory);
    const token = roleBootstrap?.id ?? randomUUID();
    if (!conversationId.test(token) || (roleBootstrap && (typeof roleBootstrap.role !== 'string' || !roleBootstrap.role))) return null;
    const path = join(directory, `pane-${token}.json`);
    const file = await open(path, 'wx', 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(JSON.stringify({ version: 1, token, backend: pane.backend, pane: id, createdAt: Date.now(), ...(roleBootstrap ? { role: roleBootstrap.role, roleState: roleBootstrap.resume ? 'unknown' : 'pending' } : {}) }));
    } finally { await file.close(); }
    return token;
  } catch { return null; }
}

// 1. 已绑定的进程必须仍是同一个前台 TUI；2. 未绑定的窗格只解析自己的前台进程；3. 同一进程有两份登记时不猜测。
async function activeLaunches(rows, panePid) {
  const directory = nativeReceiptDirectory();
  let names;
  try {
    await privateReceiptDirectory(directory);
    names = await readdir(directory);
  } catch { return new Map(); }
  const byPid = new Map();
  const take = (pid, claim) => {
    const existing = byPid.get(pid);
    if (existing === null || (existing && existing.token !== claim.token)) byPid.set(pid, null);
    else if (!existing) byPid.set(pid, claim);
  };
  for (const name of names) {
    const match = processClaimName.exec(name);
    if (!match) continue;
    const claim = await readPrivateJson(directory, name);
    if (claim?.version !== 1 || claim.pid !== Number(match[1]) || !claimMatches(claim, rows.get(claim.pid))) continue;
    take(claim.pid, claim);
  }
  const known = new Set([...byPid.values()].filter(Boolean).map(claim => claim.token));
  const now = Date.now();
  const fresh = [];
  for (const name of names) {
    const token = paneClaimName.exec(name)?.[1];
    if (!token || known.has(token)) continue;
    const claim = await readPrivateJson(directory, name);
    if (!claim || claim.version !== 1 || claim.token !== token || !['tern', 'tmux', 'herdr'].includes(claim.backend)
      || typeof claim.pane !== 'string' || !Number.isSafeInteger(claim.createdAt) || claim.createdAt > now || now - claim.createdAt > paneClaimTtlMs) continue;
    let pid;
    try { pid = await panePid({ backend: claim.backend, id: claim.pane }); } catch { pid = undefined; }
    const row = rows.get(pid);
    const bound = { version: 1, token, pid, birth: row?.birth, tty: row?.tty, ...(typeof claim.role === 'string' && claim.role ? { role: claim.role } : {}) };
    if (!claimMatches(bound, row)) continue;
    fresh.push(bound);
    take(pid, bound);
  }
  for (const bound of fresh) {
    if (byPid.get(bound.pid)?.token !== bound.token) continue;
    const name = `launch-${bound.pid}.json`;
    const current = names.includes(name) ? await readPrivateJson(directory, name) : null;
    if (current?.token === bound.token && current.birth === bound.birth && current.tty === bound.tty && current.pid === bound.pid) continue;
    try { await writeProcessClaim(directory, rows.get(bound.pid), bound.token, bound.role); }
    catch { byPid.delete(bound.pid); }
  }
  for (const [pid, claim] of byPid) if (!claim) byPid.delete(pid);
  return byPid;
}

// 启动令牌和后来的对话 UUID 不同，但同一进程代际上的预留仍对得上这次发送。
async function acceptedReservationIds(directory, report) {
  const ids = new Set([`agy:native-${report.pid}.${report.generation}-${report.conversation}`]);
  const claim = await readPrivateJson(directory, `launch-${report.pid}.json`);
  if (claim?.version !== 1 || !conversationId.test(claim.token ?? '') || typeof claim.birth !== 'string' || typeof claim.tty !== 'string') return ids;
  if (generation({ pid: report.pid, birth: claim.birth, tty: claim.tty }) === report.generation) ids.add(`agy:native-${report.pid}.${report.generation}-${claim.token}`);
  return ids;
}


export function nativeReceiptDirectory() {
  const scope = createHash('sha256').update(resolve(homedir())).digest('hex').slice(0, 16);
  return join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', `agent-session-agy-native-${uid}-${scope}`);
}

function pidFrom(match) {
  const pid = Number(match?.[1]);
  return pid > 0 && pid <= 2147483647 ? pid : undefined;
}

function generation(row) {
  return createHash('sha256').update(`${row.pid}\0${row.birth}\0${row.tty}`).digest('hex').slice(0, 16);
}

async function privateReceiptDirectory(path) {
  const file = await lstat(path);
  if (!file.isDirectory() || file.uid !== uid || (file.mode & 0o7777) !== 0o700) throw new Error(storageUnavailable);
  return file;
}

function privateReceipt(file, bounded = true) {
  return file.isFile() && file.uid === uid && file.nlink === 1 && (file.mode & 0o7777) === 0o600 && (!bounded || file.size > 0 && file.size < reportLimit);
}

function safeTitle(value) {
  return typeof value === 'string' && value.length <= 256 && value.trim() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value) ? value : null;
}

async function acpMetadataTitles(claims) {
  if (!claims.some(({ report }) => !safeTitle(report.title))) return new Map();
  const home = resolve(homedir());
  const directories = [home, join(home, '.gemini'), join(home, '.gemini', 'antigravity-cli'), join(home, '.gemini', 'antigravity-cli', 'cache')];
  const path = join(directories.at(-1), 'conversation_metadata.json');
  const trustedDirectory = info => info.isDirectory() && info.uid === uid && !(info.mode & 0o022);
  const trustedFile = info => info.isFile() && info.uid === uid && info.nlink === 1 && !(info.mode & 0o022) && info.size > 0 && info.size <= metadataLimit;
  try {
    const before = await Promise.all(directories.map(path => lstat(path)));
    if (!before.every(trustedDirectory)) return new Map();
    const original = await lstat(path);
    if (!trustedFile(original)) return new Map();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!trustedFile(info) || !sameFile(original, info) || original.size !== info.size) return new Map();
      const buffer = Buffer.allocUnsafe(info.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== info.size) return new Map();
      const after = await Promise.all(directories.map(path => lstat(path)));
      const latest = await file.stat();
      if (!after.every((info, i) => trustedDirectory(info) && sameFile(before[i], info))
        || !trustedFile(latest) || latest.size !== info.size || latest.mtimeMs !== info.mtimeMs || latest.ctimeMs !== info.ctimeMs) return new Map();
      const conversations = JSON.parse(buffer.toString('utf8', 0, bytesRead))?.conversations;
      const titles = new Map();
      for (const { report } of claims) {
        const id = report.conversation;
        if (!conversationId.test(id) || !Object.hasOwn(conversations ?? {}, id)) continue;
        const summary = conversations[id]?.summary;
        const title = summary?.ID === id ? safeTitle(summary.Title) : null;
        if (title) titles.set(id, title);
      }
      return titles;
    } finally { await file.close(); }
  } catch { return new Map(); }
}

async function parentPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return 0;
  if (process.platform === 'darwin') {
    const raw = (await command('/bin/ps', ['-p', String(pid), '-o', 'uid=,ppid=']).catch(() => '')).trim();
    const match = /^(\d+)\s+(\d+)$/u.exec(raw);
    return match && Number(match[1]) === uid ? Number(match[2]) : 0;
  }
  if (process.platform === 'linux') {
    try {
      const dir = `/proc/${pid}`;
      if (Number((await stat(dir)).uid) !== uid) return 0;
      const text = await readFile(join(dir, 'stat'), 'utf8');
      const fields = text.slice(text.lastIndexOf(') ') + 2).trim().split(/\s+/u);
      const ppid = Number(fields[1]);
      return Number.isSafeInteger(ppid) && ppid > 0 ? ppid : 0;
    } catch { return 0; }
  }
  return 0;
}

export async function isManagedAcp(session, managedPid, bridgePid) {
  const handle = nativeId.exec(session?.id ?? '');
  if (session?._nativeSource !== 'acp' || !handle || Number(handle[1]) !== session.pid) return false;
  const verified = async () => {
    const row = (await inspectProcesses(session.pid)).find(item => item.pid === session.pid && acp(item));
    return row && generation(row) === handle[2];
  };
  if (!await verified()) return false;
  let current = session.pid;
  for (let hop = 0; hop < 32 && current > 1; hop++) {
    const parent = await parentPid(current);
    if (current === managedPid) return parent === bridgePid && !!await verified();
    if (!parent || parent === bridgePid) return false;
    // 另一个 agy ACP 是独立的嵌套会话，不能因同属托管进程树而隐藏。
    if (parent !== managedPid && (await inspectProcesses(parent)).some(acp)) return false;
    current = parent;
  }
  return false;
}

async function inspectHookSourceWith(inspect) {
  let candidate = process.ppid;
  for (let hop = 0; hop < 4 && candidate > 1; hop++) {
    const rows = await inspect(candidate).catch(() => []);
    const match = rows.find(row => supported(row) && row.pid === candidate);
    if (match) return match;
    candidate = await parentPid(candidate);
  }
  return undefined;
}

function validTranscriptPath(id, candidate) {
  if (typeof id !== 'string' || !conversationId.test(id) || typeof candidate !== 'string' || !isAbsolute(candidate)) return null;
  const gemini = join(resolve(homedir()), '.gemini');
  for (const app of ['antigravity-cli', 'antigravity', 'antigravity-ide']) {
    const logsDir = join(gemini, app, 'brain', id, '.system_generated', 'logs');
    for (const filename of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const expected = join(logsDir, filename);
      if (candidate === expected) return expected;
    }
  }
  return null;
}

async function sameDirectory(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string' || !isAbsolute(a) || !isAbsolute(b)) return false;
  if (a === b) return true;
  try {
    return await realpath(a) === await realpath(b);
  } catch {
    return false;
  }
}

export function parseAgyTranscript(text, limit = 20, options = {}) {
  const messages = [];
  // 仅在调用方确认会话处于 running 时追踪未出正文前的工具调用进度，使用 role:'progress' 避免污染终态 reply 与 coversTurn。
  let activeToolCalls = 0;
  let recentTools = [];
  let lastToolAt = '';
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'USER_INPUT' && entry.source === 'USER_EXPLICIT' && typeof entry.content === 'string') {
      const match = userRequestTag.exec(entry.content);
      const body = (match ? match[1] : entry.content).trim();
      if (body) {
        messages.push({ role: 'user', text: body });
        activeToolCalls = 0;
        recentTools = [];
        lastToolAt = '';
      }
    } else if (entry.type === 'PLANNER_RESPONSE') {
      const body = typeof entry.content === 'string' ? entry.content.trim() : '';
      if (body) {
        messages.push({ role: 'assistant', text: body });
        activeToolCalls = 0;
        recentTools = [];
        lastToolAt = '';
      } else if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
        activeToolCalls += entry.tool_calls.length;
        for (const call of entry.tool_calls) {
          const name = typeof call?.name === 'string' ? call.name.trim() : '';
          if (name) recentTools.push(name);
        }
        if (recentTools.length > 3) recentTools = recentTools.slice(-3);
        if (typeof entry.created_at === 'string' && entry.created_at.trim()) lastToolAt = entry.created_at.trim();
      }
    }
  }
  const showProgress = options?.includeRunningProgress === true
    && activeToolCalls > 0
    && messages.length > 0
    && messages[messages.length - 1].role === 'user'
    && (!Number.isFinite(limit) || limit >= 2);
  if (showProgress) {
    const kept = Number.isFinite(limit) ? messages.slice(-(limit - 1)) : messages;
    const toolsText = recentTools.length ? `latest: ${recentTools.join(', ')}` : 'working';
    const atText = lastToolAt ? ` @ ${lastToolAt}` : '';
    return [...kept, { role: 'progress', text: `[running] ${activeToolCalls} tool call(s) in progress (${toolsText}${atText}).` }];
  }
  return Number.isFinite(limit) ? messages.slice(-limit) : messages;
}

function reportFrom(input, row, observedAt) {
  const id = input?.conversation_id;
  const transcript = validTranscriptPath(id, input?.transcript_path);
  const valid = transcript !== null && input.product === 'antigravity' && input.version === '1.5.16'
    && id === input.session_id && row.cwd && input.cwd === row.cwd;
  const nativeState = valid && input.agent_state;
  const status = !valid ? 'unknown' : input.tool_confirmation_pending === true ? 'blocked'
    : nativeState === 'idle' ? 'idle' : ['working', 'tool_use'].includes(nativeState) ? 'running'
      : nativeState === 'error' ? 'failed' : 'unknown';
  return { version: 1, source: 'statusline', pid: row.pid, generation: generation(row), tty: row.tty, observedAt,
    conversation: valid ? id : null, title: valid ? safeTitle(input.conversation_title) : null, status };
}

async function hookReportFrom(input, row, observedAt) {
  const id = input?.conversationId;
  const transcriptPath = validTranscriptPath(id, input?.transcriptPath);
  const event = input?.hookEventName;
  const cwdOk = acp(row) ? typeof input?.cwd === 'string' && isAbsolute(input.cwd) : row.cwd && await sameDirectory(input?.cwd, row.cwd);
  const valid = transcriptPath !== null && hookEvents.has(event) && cwdOk;
  const roleLaunchId = valid && event === 'SessionStart' && conversationId.test(process.env.PERCH_NATIVE_ROLE_ID ?? '') && typeof process.env.PERCH_NATIVE_ROLE_NAME === 'string' && process.env.PERCH_NATIVE_ROLE_NAME ? process.env.PERCH_NATIVE_ROLE_ID : undefined;
  const hasPendingTurn = event === 'SessionStart' && typeof input?.lastUserInput === 'string' && input.lastUserInput.trim().length > 0;
  const status = !valid ? 'unknown'
    : event === 'PreInvocation' || hasPendingTurn ? 'running'
      : event === 'Stop' && input?.fullyIdle === false ? 'running'
        : 'idle';
  return {
    version: 1,
    source: 'hook',
    pid: row.pid,
    generation: generation(row),
    tty: row.tty,
    observedAt,
    cwd: valid && acp(row) ? input.cwd : undefined,
    conversation: valid ? id : null,
    transcriptPath: valid ? transcriptPath : null,
    title: valid ? safeTitle(input?.conversationTitle) : null,
    ...(roleLaunchId ? { roleLaunchId, roleName: process.env.PERCH_NATIVE_ROLE_NAME, roleConversation: id } : {}),
    status,
    _event: valid ? event : null,
  };
}

async function readReceipt(directory, pid, conversation = null) {
  try {
    const path = join(directory, conversation ? `acp-${pid}-${conversation}.json` : `pid-${pid}.json`);
    const before = await lstat(path);
    if (!privateReceipt(before)) return null;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!privateReceipt(info) || !sameFile(before, info) || info.size !== before.size) return null;
      const buffer = Buffer.allocUnsafe(info.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== info.size) return null;
      const report = JSON.parse(buffer.toString('utf8', 0, bytesRead));
      const source = report?.source === undefined ? 'statusline' : report.source;
      if (report?.version !== 1 || report.pid !== pid || typeof report.tty !== 'string'
        || !['statusline', 'hook'].includes(source)
        || typeof report.generation !== 'string' || !/^[0-9a-f]{16}$/u.test(report.generation)
        || !Number.isSafeInteger(report.observedAt) || report.observedAt > Date.now() || report.observedAt > Math.ceil(info.mtimeMs) + receiptMtimeToleranceMs
        || (report.conversation !== null && (typeof report.conversation !== 'string' || !conversationId.test(report.conversation)))
        || !statuses.has(report.status)) return null;
      if (conversation && (source !== 'hook' || report.conversation !== null && report.conversation !== conversation)) return null;
      if (conversation && report.conversation !== null && (typeof report.cwd !== 'string' || !isAbsolute(report.cwd))) return null;
      if (source === 'hook') {
        if (report.conversation !== null && !validTranscriptPath(report.conversation, report.transcriptPath)) return null;
        if (report.turnSeq !== undefined && (!Number.isSafeInteger(report.turnSeq) || report.turnSeq < 0)) return null;
        if (report.roleLaunchId !== undefined && (!conversationId.test(report.roleLaunchId) || typeof report.roleName !== 'string' || !report.roleName || !conversationId.test(report.roleConversation ?? ''))) return null;
      }
      return { ...report, source };
    } finally { await file.close(); }
  } catch { return null; }
}

async function lockReceipts(directory, name = '.publish.lock', timeoutMs = 120) {
  // 不同回调可并发；系统进程锁保护“比较上次报告 → 原子替换”，
  // 以免处理较慢的回调在切换或撤销之后覆盖新报告。退出即解锁。
  const path = join(directory, name);
  try { closeSync(openSync(path, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) throw new Error(storageUnavailable);
  const { DatabaseSync } = await import('node:sqlite');
  const lock = new DatabaseSync(path);
  try {
    if (!sameFile(info, await lstat(path))) throw new Error(storageUnavailable);
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      try { lock.exec('BEGIN IMMEDIATE'); return lock; }
      catch (error) {
        const busy = (error.errcode & 0xff) === 5 || (error.errno & 0xff) === 5 || error.code === 'SQLITE_BUSY';
        if (!busy || performance.now() >= deadline) throw error;
        await delay(15);
      }
    }
  } catch (error) { lock.close(); throw error; }
}

// TTY 名称只用于散列；同一终端的 send 和 input 共用锁与预留。
const inputKey = tty => createHash('sha256').update(tty).digest('hex');
const confirmationName = (key, nonce) => `.input-${key}-${nonce}.confirmed`;

// 读取私有预留，损坏、链接或权限异常均拒绝继续投递。
async function readInputReservation(directory, key) {
  const path = join(directory, `.input-${key}.json`);
  const before = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!before) return null;
  if (!privateReceipt(before)) throw new Error(nativeInputUnconfirmed);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!privateReceipt(info) || !sameFile(before, info) || info.size !== before.size) throw new Error(nativeInputUnconfirmed);
    const value = JSON.parse(await file.readFile('utf8'));
    if (!nativeId.test(value?.id ?? '') || !Number.isSafeInteger(value.seq) || value.seq < 0
      || !conversationId.test(value.nonce ?? '') || !Number.isSafeInteger(value.createdAt)) throw new Error(nativeInputUnconfirmed);
    return value;
  } finally { await file.close(); }
}

// 写终端前原子发布预留；发送进程被杀时文件仍然存在。
async function reserveInput(directory, key, original, session) {
  const temporary = join(directory, `.input-${randomUUID()}`);
  const reservation = { id: session.id, seq: session._turnSeq ?? 0, nonce: randomUUID(), createdAt: Date.now() };
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(reservation)); await file.sync(); } finally { await file.close(); }
    if (!sameFile(original, await privateReceiptDirectory(directory))) throw new Error(nativeInputUnavailable);
    await rename(temporary, join(directory, `.input-${key}.json`));
    return reservation;
  } finally { await unlink(temporary).catch(() => {}); }
}

// 确认凭证绑定随机预留号，不会把上一条消息的确认用于下一条。
async function hasInputConfirmation(directory, key, reservation, original) {
  const path = join(directory, confirmationName(key, reservation.nonce));
  const before = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!before) return false;
  if (!privateReceipt(before, false) || before.size !== 0) throw new Error(nativeInputUnconfirmed);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    return privateReceipt(info, false) && info.size === 0 && sameFile(before, info)
      && sameFile(original, await privateReceiptDirectory(directory));
  } finally { await file.close(); }
}

// 仅持有输入锁的调用者删除预留；hook 只发布确认，不争抢输入锁。
async function clearInputReservation(directory, key, reservation, original) {
  if (!sameFile(original, await privateReceiptDirectory(directory))) throw new Error(nativeInputUnavailable);
  await unlink(join(directory, `.input-${key}.json`));
  await unlink(join(directory, confirmationName(key, reservation.nonce))).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

// 只有预留之后、同代际同对话的可信 PreInvocation 能确认编辑器已消费输入。
async function confirmInputReservation(directory, report, original) {
  const key = inputKey(report.tty);
  const reservation = await readInputReservation(directory, key).catch(() => null);
  const ids = await acceptedReservationIds(directory, report);
  if (!reservation || !ids.has(reservation.id)
    || report.turnSeq <= reservation.seq || report.observedAt <= reservation.createdAt) return;
  if (!sameFile(original, await privateReceiptDirectory(directory))) throw new Error(nativeInputUnavailable);
  try {
    const file = await open(join(directory, confirmationName(key, reservation.nonce)), 'wx', 0o600);
    try { await file.chmod(0o600); } finally { await file.close(); }
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
}

async function writeReceipt(report, conversation = null) {
  const { _event, ...incoming } = report;
  let next = incoming;
  const directory = nativeReceiptDirectory();
  const temporary = join(directory, `.report-${randomUUID()}`);
  const path = join(directory, conversation ? `acp-${next.pid}-${conversation}.json` : `pid-${next.pid}.json`);
  try { await mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const original = await privateReceiptDirectory(directory);
  const lock = await lockReceipts(directory);
  try {
    const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (existing && !privateReceipt(existing, false)) throw new Error(storageUnavailable);
    const previous = existing && await readReceipt(directory, next.pid, conversation);
    if (previous?.observedAt > next.observedAt) return undefined;
    if (previous?.generation === next.generation && previous.roleLaunchId) {
      next = { ...next, roleLaunchId: previous.roleLaunchId, roleName: previous.roleName, roleConversation: previous.roleConversation };
    }
    if (previous?.generation === next.generation) {
      if (previous.observedAt === next.observedAt && previous.conversation !== next.conversation) {
        next = { ...next, conversation: null, transcriptPath: null, title: null, status: 'unknown' };
      }
    }
    if (next.source === 'hook') {
      const sameConv = previous?.generation === next.generation && previous?.conversation !== null && previous?.conversation === next.conversation;
      const prevSeq = sameConv && Number.isSafeInteger(previous.turnSeq) ? previous.turnSeq : 0;
      next = {
        ...next,
        title: next.title ?? (sameConv ? previous.title ?? null : null),
        turnSeq: next.conversation === null ? 0 : (_event === 'PreInvocation' ? prevSeq + 1 : prevSeq),
      };
    } else if (previous?.source === 'hook' && previous.generation === next.generation && next.conversation !== null && previous.conversation === next.conversation) {
      next = {
        ...next,
        source: 'hook',
        transcriptPath: previous.transcriptPath,
        turnSeq: previous.turnSeq ?? 0,
        title: next.title ?? previous.title ?? null,
        status: next.status === 'blocked'
          ? 'blocked'
          : previous.status === 'blocked' && ['running', 'idle', 'failed'].includes(next.status)
            ? next.status
            : previous.status,
      };
    }
    let serialized = JSON.stringify(next);
    if (Buffer.byteLength(serialized) >= reportLimit) {
      // 超限报告写入有界撤销记录，避免旧身份持续有效或产生无法覆盖的收据。
      next = { ...next, cwd: undefined, conversation: null, transcriptPath: null, title: null, status: 'unknown', turnSeq: 0 };
      serialized = JSON.stringify(next);
      if (Buffer.byteLength(serialized) >= reportLimit) throw new Error(storageUnavailable);
    }
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(serialized);
    } finally { await file.close(); }
    if (!sameFile(original, await privateReceiptDirectory(directory))) throw new Error(storageUnavailable);
    await rename(temporary, path);
    if (!conversation && _event === 'PreInvocation' && next.conversation) await confirmInputReservation(directory, next, original);
    return next.conversation;
  } finally {
    try {
      if (sameFile(original, await privateReceiptDirectory(directory))) await unlink(temporary).catch(() => {});
    } finally { lock.close(); }
  }
}

function ownsReport(report, row) {
  return !!report && !!row && report.tty === row.tty && report.generation === generation(row);
}

async function stageNativePrompt(text) {
  const directory = nativeReceiptDirectory();
  try { await mkdir(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await privateReceiptDirectory(directory);
  const promptsDir = join(directory, 'prompts');
  try { await mkdir(promptsDir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await privateReceiptDirectory(promptsDir);
  const path = join(promptsDir, `msg-${randomUUID()}.md`);
  const file = await open(path, 'wx', 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(text, 'utf8');
  } finally { await file.close(); }
  return path;
}

function ternAgentStatus(agent) {
  if (!agent || typeof agent !== 'object') return 'unknown';
  if (agent.alive === false || agent.state === 'exited') return 'stopped';
  if (agent.state === 'idle') return 'idle';
  if (agent.state === 'working') return 'running';
  if (agent.state === 'waiting_input') return 'blocked';
  return 'unknown';
}

function ternPaneInfo(agent) {
  return {
    id: String(agent.pane),
    window: typeof agent.window === 'string' ? agent.window : undefined,
    shellPid: agent.pid,
    state: typeof agent.state === 'string' ? agent.state : 'unknown',
    busy: agent.busy === true,
    atPrompt: agent.at_prompt === true,
    alive: agent.alive !== false,
    deliveryError: agent.delivery_error ?? null,
  };
}

// 仅当同一 agy acp 进程只上报一个对话，且其祖先链唯一命中一个存活 Tern agent 时才绑定。
async function bindTernAgents(sessions, readAgents, readParent) {
  if (!sessions.length) return new Map();
  let agents;
  try { agents = await readAgents(); } catch { return new Map(); }
  if (!Array.isArray(agents) || !agents.length) return new Map();
  const byShellPid = new Map();
  for (const agent of agents) {
    if (!agent || agent.alive === false || !Number.isSafeInteger(agent.pane) || agent.pane <= 0 || !Number.isSafeInteger(agent.pid) || agent.pid <= 0) continue;
    const list = byShellPid.get(agent.pid) ?? [];
    list.push(agent);
    byShellPid.set(agent.pid, list);
  }
  if (!byShellPid.size) return new Map();
  const countsByPid = new Map();
  for (const { owner } of sessions) countsByPid.set(owner.pid, (countsByPid.get(owner.pid) ?? 0) + 1);
  const bound = new Map();
  for (const { owner, report } of sessions) {
    if (countsByPid.get(owner.pid) !== 1) continue;
    const matches = [];
    let current = owner.pid;
    for (let hop = 0; hop < 4 && current > 1; hop++) {
      const parent = await readParent(current).catch(() => 0);
      if (!Number.isSafeInteger(parent) || parent <= 1) break;
      const hit = byShellPid.get(parent);
      if (hit) matches.push(...hit);
      current = parent;
    }
    if (matches.length === 1) bound.set(`${owner.pid}:${report.conversation}`, matches[0]);
  }
  return bound;
}

function sessionRow(row, report, ternAgent = null) {
  if (acp(row)) {
    const base = {
      ...processRow(row), id: `agy:native-${row.pid}.${report.generation}-${report.conversation}`, kind: 'session',
      _agy: 'native', _nativeSource: 'acp', cwd: report.cwd,
      title: safeTitle(report.title), status: 'unknown',
      sendReason: 'AGY ACP hook identity is unverified; session closure is not observable',
    };
    if (!ternAgent) return base;
    return {
      ...base,
      _ternPane: ternPaneInfo(ternAgent),
      _transcriptPath: report.transcriptPath ?? null,
      title: safeTitle(report.title) ?? safeTitle(ternAgent.title) ?? null,
      status: ternAgentStatus(ternAgent),
      history: true,
      historyMode: 'persisted',
      historyReason: undefined,
      wait: true,
      send: true,
      sendReason: undefined,
    };
  }
  if (report.source === 'hook') {
    return {
      ...processRow(row),
      id: `agy:native-${row.pid}.${report.generation}-${report.conversation}`,
      kind: 'session',
      _agy: 'native',
      _nativeSource: 'hook',
      conversationId: report.conversation,
      _transcriptPath: report.transcriptPath,
      _turnSeq: report.turnSeq ?? 0,
      title: safeTitle(report.title),
      status: report.status,
      history: true,
      historyMode: 'persisted',
      historyReason: undefined,
      wait: true,
      send: true,
      sendReason: undefined,
    };
  }
  return { ...processRow(row), id: `agy:native-${row.pid}.${report.generation}-${report.conversation}`, kind: 'session', _agy: 'native',
    _nativeSource: 'statusline', title: safeTitle(report.title), status: report.status, sendReason: hintOnly };
}

function exitedSessionRow(id, pid, report) {
  return {
    id,
    _agy: 'native',
    _nativeSource: 'hook',
    _exited: true,
    conversationId: report.conversation,
    _transcriptPath: report.transcriptPath,
    _turnSeq: report.turnSeq ?? 0,
    kind: 'session',
    provider: 'agy',
    pid,
    cwd: report.cwd ?? null,
    title: safeTitle(report.title),
    status: 'stopped',
    send: false,
    history: true,
    historyMode: 'persisted',
    wait: false,
    close: false,
    sendReason: 'Antigravity CLI session has exited',
    historyReason: undefined,
  };
}

export function createNativeAdapter({
  inspectProcesses: inspect = inspectProcesses,
  inspectStatusSource: verifySource = inspectStatusSource,
  inspectHookSource: verifyHookSource,
  sendInput = sendTerminalInput,
  readAcpMetadataTitles = acpMetadataTitles,
  paneForegroundPid: resolvePane = defaultPaneForegroundPid,
  readParentPid = parentPid,
  readTernAgents = defaultTernAgents,
  readTernTranscript = defaultTernTranscript,
  waitTernAgent = defaultTernWait,
  sendTernInput = defaultSendTernInput,
  confirmTurnMs = 500,
} = {}) {
  const canObserveStatus = process.platform === 'darwin' || verifySource !== inspectStatusSource;
  const resolveHookSource = verifyHookSource ?? (() => inspectHookSourceWith(inspect));

  async function currentRows(pid) {
    const rows = (await inspect(pid)).filter(row => supported(row) && (pid === undefined || row.pid === pid));
    return new Map(rows.map(row => [row.pid, row]));
  }

  async function reportsFor(rows, since, pid) {
    const directory = nativeReceiptDirectory();
    try {
      const original = await privateReceiptDirectory(directory);
      const read = async () => {
        const reports = await Promise.all([...rows.values()].map(async row => {
          const report = await readReceipt(directory, row.pid);
          return ownsReport(report, row) ? report : null;
        }));
        return reports.filter(Boolean);
      };
      let reports = await read();
      if (!reports.length) return new Map();
      // hook 收据按生命周期事件写入（SessionStart / PreInvocation / Stop），空闲期持续有效；
      // 状态行收据没有心跳，只有尚未上报的候选才需要在短窗口内等待新鲜证据。
      const eligible = report => report.source === 'hook' || (canObserveStatus && report.observedAt > since);
      const waiting = new Set(reports.filter(report => report.source !== 'hook' && canObserveStatus && report.observedAt <= since).map(report => report.pid));
      const deadline = performance.now() + observeMs;
      while (waiting.size && performance.now() < deadline) {
        await delay(Math.min(45, Math.max(0, deadline - performance.now())));
        reports = await read();
        for (const report of reports) if (eligible(report)) waiting.delete(report.pid);
      }
      // 等待时进程也可能刚退出；不要把开始检查时的 PID 线索带回去。
      const current = await currentRows(pid);
      for (const key of rows.keys()) {
        if (!current.has(key)) rows.delete(key);
        else rows.set(key, current.get(key));
      }
      reports = await read();
      if (pid !== undefined) {
        // 定向查询只复核实际声明同一对话的其他进程，不搜索 provider 数据。
        const requested = reports.find(report => report.pid === pid && report.conversation && eligible(report));
        if (!requested) return new Map();
        for (const name of await readdir(directory)) {
          const other = pidFrom(receiptName.exec(name));
          if (other === undefined || other === pid) continue;
          const claim = await readReceipt(directory, other);
          if (claim?.conversation !== requested.conversation) continue;
          const owner = (await currentRows(other)).get(other);
          if (owner && ownsReport(claim, owner)) return new Map();
        }
        const latest = await readReceipt(directory, pid);
        // 重复归属检查始终针对同一 UUID。它期间的新刷新可以采用，
        // 但新的对话/代际、撤销或更旧的收据都不能替代已检查的报告。
        if (!ownsReport(latest, rows.get(pid)) || latest.observedAt < requested.observedAt || latest.conversation !== requested.conversation || !eligible(latest)) return new Map();
        reports = [latest];
      }
      if (!sameFile(original, await privateReceiptDirectory(directory))) return new Map();
      const counts = new Map();
      for (const report of reports) if (report.conversation) counts.set(report.conversation, (counts.get(report.conversation) ?? 0) + 1);
      return new Map(reports.filter(report => report.conversation && eligible(report) && counts.get(report.conversation) === 1).map(report => [report.pid, report]));
    } catch { return new Map(); }
  }

  async function acpReports() {
    const directory = nativeReceiptDirectory();
    try {
      const original = await privateReceiptDirectory(directory);
      const names = await readdir(directory);
      const watched = names.filter(name => receiptName.test(name) || acpReceiptName.test(name)).sort();
      if (!watched.some(name => acpReceiptName.test(name))) return { sessions: [], watched: null };
      const stamps = new Map(await Promise.all(watched.map(async name => {
        const info = await lstat(join(directory, name));
        return [name, `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`];
      })));
      const claims = [];
      const owners = new Map();
      for (const name of names) {
        const match = acpReceiptName.exec(name) ?? receiptName.exec(name);
        const pid = pidFrom(match);
        if (pid === undefined) continue;
        const conversation = match[2] ?? null;
        const report = await readReceipt(directory, pid, conversation);
        if (!report?.conversation) continue;
        if (!owners.has(pid)) owners.set(pid, (await currentRows(pid)).get(pid));
        const owner = owners.get(pid);
        if (!owner || !ownsReport(report, owner) || (conversation ? !acp(owner) : !interactive(owner))) continue;
        claims.push({ report, owner, isAcp: !!conversation });
      }
      // 收据枚举期间进程可能退出或 PID 被复用，发布前重新核对身份和报告。
      const fresh = [];
      for (const claim of claims) {
        const owner = (await currentRows(claim.owner.pid)).get(claim.owner.pid);
        const report = await readReceipt(directory, claim.owner.pid, claim.isAcp ? claim.report.conversation : null);
        if (owner && ownsReport(report, owner) && generation(owner) === generation(claim.owner)
          && report.conversation === claim.report.conversation && report.observedAt >= claim.report.observedAt
          && (claim.isAcp ? acp(owner) : interactive(owner))) fresh.push({ ...claim, owner, report });
      }
      if (!sameFile(original, await privateReceiptDirectory(directory))) return { sessions: [], watched: null };
      const tuiCounts = new Map();
      for (const { report, isAcp } of fresh) if (!isAcp) tuiCounts.set(report.conversation, (tuiCounts.get(report.conversation) ?? 0) + 1);
      const tui = new Set(tuiCounts.keys());
      const counts = new Map();
      for (const { report, isAcp } of fresh) if (isAcp) counts.set(report.conversation, (counts.get(report.conversation) ?? 0) + 1);
      return { sessions: fresh.filter(claim => claim.isAcp && !tui.has(claim.report.conversation) && counts.get(claim.report.conversation) === 1),
        tuiConflicts: new Set([...tuiCounts].filter(([, count]) => count > 1).map(([id]) => id)), watched, stamps, original };
    } catch { return { sessions: [], watched: null }; }
  }

  async function stableClaims(claims, reports) {
    if (!claims.watched) return { tui: true, acp: false };
    const directory = nativeReceiptDirectory();
    let lock;
    try {
      lock = await lockReceipts(directory);
      if (!sameFile(claims.original, await privateReceiptDirectory(directory))) return { tui: false, acp: false };
      const now = (await readdir(directory)).filter(name => receiptName.test(name) || acpReceiptName.test(name)).sort();
      let tui = true, acpStable = true;
      for (const name of new Set([...claims.watched, ...now])) {
        const info = await lstat(join(directory, name)).catch(() => null);
        const stamp = info && `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
        if (stamp === claims.stamps.get(name)) continue;
        acpStable = false;
        if (receiptName.test(name)) tui = false;
      }
      for (const [pid, report] of reports) {
        const latest = await readReceipt(directory, pid);
        if (JSON.stringify(latest) !== JSON.stringify(report)) { tui = false; break; }
      }
      return { tui, acp: tui && acpStable };
    } catch { return { tui: false, acp: false }; }
    finally { lock?.close(); }
  }

  async function lookupNative(id) {
    const since = Date.now();
    const native = nativeId.exec(id);
    const pid = pidFrom(native ?? processId.exec(id));
    if (pid === undefined) return undefined;
    const rows = await currentRows(pid);
    const row = rows.get(pid);
    if (!row || !native) return row && !acp(row) ? processRow(row) : undefined;
    if (native[2] !== generation(row)) return undefined;
    const reports = acp(row) ? new Map() : await reportsFor(rows, since, pid);
    const acpClaims = await acpReports();
    const candidate = acp(row) && acpClaims.sessions.find(item => item.owner.pid === pid && item.report.conversation === native[3]);
    const [titles, ternMap] = candidate
      ? await Promise.all([readAcpMetadataTitles([candidate]), bindTernAgents(acpClaims.sessions, readTernAgents, readParentPid)])
      : [new Map(), new Map()];
    const owner = candidate && (await currentRows(pid)).get(pid);
    const stable = await stableClaims(acpClaims, reports);
    if (acp(row)) {
      if (!stable.acp || !candidate || !owner || !acp(owner) || !ownsReport(candidate.report, owner) || generation(owner) !== native[2]) return undefined;
      const ternAgent = ternMap.get(`${owner.pid}:${candidate.report.conversation}`) ?? null;
      return sessionRow(owner, { ...candidate.report, title: safeTitle(candidate.report.title) ?? titles.get(candidate.report.conversation) ?? null }, ternAgent);
    }
    const report = reports.get(pid);
    const launch = (await activeLaunches(rows, resolvePane)).get(pid);
    const hookOk = !!report && rows.has(pid) && stable.tui && !acpClaims.tuiConflicts?.has(report.conversation);
    if (hookOk) {
      const session = { ...sessionRow(rows.get(pid), report), ...(launch?.role || report.roleLaunchId ? { _nativeRoleRequired: true } : {}) };
      if (session.id === id) return session;
      if (launch && id === launchId(row, launch)) return { ...session, id, _launchToken: launch.token };
      return undefined;
    }
    if (report || !stable.tui) return undefined;
    return launch && id === launchId(row, launch) ? launchedSessionRow(row, launch) : undefined;
  }

  // 近期已退出的原生 hook 会话仍保留受信任收据与持久化 transcript，只读回放历史而非直接报错丢失结果。
  async function lookupExitedNative(id) {
    const native = nativeId.exec(id);
    const pid = pidFrom(native);
    if (!native || pid === undefined) return undefined;
    // 同代际活进程必须走完整 lookupNative 冲突校验，不能借已退出兜底绕过。
    const liveRow = (await currentRows(pid)).get(pid);
    if (liveRow && generation(liveRow) === native[2]) return undefined;
    const directory = nativeReceiptDirectory();
    try {
      await privateReceiptDirectory(directory);
      const report = await readReceipt(directory, pid);
      if (!report || report.source !== 'hook' || report.generation !== native[2] || !report.conversation) return undefined;
      if (Date.now() - report.observedAt > exitedNativeTtlMs) return undefined;
      const transcriptPath = validTranscriptPath(report.conversation, report.transcriptPath);
      if (!transcriptPath) return undefined;
      if (report.conversation !== native[3]) {
        const ids = await acceptedReservationIds(directory, report);
        if (!ids.has(id)) return undefined;
      }
      return exitedSessionRow(id, pid, { ...report, transcriptPath });
    } catch {
      return undefined;
    }
  }

  // 在锁内重新核实身份并检查上次投递；竞争者直接拒绝，避免编辑器拼接。
  async function withNativeInput(session, operation) {
    const row = (await currentRows(session.pid)).get(session.pid);
    if (!row || !interactive(row) || generation(row) !== nativeId.exec(session.id)?.[2]) throw new Error(nativeIdentityUnavailable);
    const directory = nativeReceiptDirectory();
    const original = await privateReceiptDirectory(directory);
    const key = inputKey(row.tty);
    const lock = await lockReceipts(directory, `.input-${key}.lock`, 0).catch(error => {
      const busy = (error.errcode & 0xff) === 5 || (error.errno & 0xff) === 5 || error.code === 'SQLITE_BUSY';
      if (busy) throw new Error(nativeBusySend);
      throw error;
    });
    try {
      if (!sameFile(original, await privateReceiptDirectory(directory))) throw new Error(nativeInputUnavailable);
      const live = await lookupNative(session.id);
      const owner = (await currentRows(session.pid)).get(session.pid);
      if (!live || !nativeControllable(live) || !owner || !interactive(owner)
        || generation(owner) !== generation(row) || owner.tty !== row.tty) throw new Error(nativeIdentityUnavailable);
      const previous = await readInputReservation(directory, key);
      if (previous && !await hasInputConfirmation(directory, key, previous, original)) {
        const error = new Error(nativeInputUnconfirmed);
        error.deliveryUnknown = true;
        throw error;
      }
      if (previous) await clearInputReservation(directory, key, previous, original);
      return await operation(live, { directory, original, key });
    } finally { lock.close(); }
  }

  // 保留原生输入身份和忙碌状态校验，供公开检查及锁内写入共同使用。
  async function confirmNativeTui(session, action) {
    if (session?._agy === 'process') throw new Error(nativeIdentityUnavailable);
    if (session?._agy === 'native' && session._nativeSource === 'acp') {
      const live = await lookupNative(session.id);
      if (!live || live._nativeSource !== 'acp' || !live._ternPane?.alive) throw new Error(nativeIdentityUnavailable);
      if (action?.enter && (live._ternPane.busy || ['running', 'blocked'].includes(live.status))) throw new Error(nativeBusyEnter);
      if (action?.mode === 'text' && (live._ternPane.busy || ['running', 'blocked'].includes(live.status))) throw new Error(nativeBusySend);
      return live;
    }
    if (session?._agy !== 'native' || session._nativeSource !== 'hook') throw new Error(nativeInputUnavailable);
    const live = await lookupNative(session.id);
    if (!live || live._nativeSource !== 'hook') throw new Error(nativeIdentityUnavailable);
    if (action?.enter && ['running', 'blocked'].includes(live.status)) throw new Error(nativeBusyEnter);
    return live;
  }

  return {
    async listNative() {
      const since = Date.now();
      const rows = await currentRows();
      if (!rows.size) return [];
      const tuiRows = new Map([...rows].filter(([, row]) => !acp(row)));
      const reports = await reportsFor(tuiRows, since);
      const claims = await acpReports();
      const [titles, ternMap] = await Promise.all([
        readAcpMetadataTitles(claims.sessions),
        bindTernAgents(claims.sessions, readTernAgents, readParentPid),
      ]);
      const owners = claims.sessions.length ? await currentRows() : new Map();
      const stable = await stableClaims(claims, reports);
      const launches = await activeLaunches(tuiRows, resolvePane);
      const tui = [...tuiRows.values()].map(row => {
        const report = reports.get(row.pid);
        const launch = launches.get(row.pid);
        if (report && stable.tui && !claims.tuiConflicts?.has(report.conversation)) {
          const session = { ...sessionRow(row, report), ...(launch?.role || report.roleLaunchId ? { _nativeRoleRequired: true } : {}) };
          // 调用方已经记下的窗格 id 不能被后来的 hook 对话 UUID 换掉。
          return launch ? { ...session, id: launchId(row, launch), _launchToken: launch.token } : session;
        }
        return !report && stable.tui && launch ? launchedSessionRow(row, launch) : processRow(row);
      });
      const acpSessions = stable.acp ? claims.sessions.filter(({ owner, report }) => {
        const current = owners.get(owner.pid);
        return current && acp(current) && ownsReport(report, current) && generation(current) === generation(owner);
      }).map(claim => ({ ...claim, owner: owners.get(claim.owner.pid) })) : [];
      return [...tui, ...acpSessions.map(({ owner, report }) => sessionRow(
        owner,
        { ...report, title: safeTitle(report.title) ?? titles.get(report.conversation) ?? null },
        ternMap.get(`${owner.pid}:${report.conversation}`) ?? null,
      ))];
    },
    lookupNative,
    lookupExitedNative,
    async recordNativeStatus(input) {
      const observedAt = Date.now();
      const source = await verifySource().catch(() => undefined);
      const pid = typeof source === 'number' ? source : source?.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) throw new Error(callbackRefused);
      const row = (await currentRows(pid).catch(() => null))?.get(pid);
      if (!row || !interactive(row) || (typeof source === 'object' && (source.birth !== row.birth || source.tty !== row.tty || source.group !== row.group || source.ppid !== row.ppid))) throw new Error(callbackRefused);
      const report = reportFrom(input, row, observedAt);
      let conversation;
      try { conversation = await writeReceipt(report); } catch { throw new Error(storageUnavailable); }
      return conversation ? 'Perch: AGY conversation observed' : 'Perch: AGY conversation unavailable';
    },
    async recordNativeHook(input) {
      const observedAt = Date.now();
      const source = await resolveHookSource().catch(() => undefined);
      const pid = typeof source === 'number' ? source : source?.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) throw new Error(hookCallbackRefused);
      const row = (await currentRows(pid).catch(() => null))?.get(pid);
      if (!row || (typeof source === 'object' && (source.birth !== row.birth || source.tty !== row.tty || source.ppid !== row.ppid))) throw new Error(hookCallbackRefused);
      const report = await hookReportFrom(input, row, observedAt);
      let conversation;
      const claim = acp(row) && conversationId.test(input?.conversationId ?? '') ? input.conversationId : null;
      if (acp(row) && !claim) return { conversation: null, status: 'unknown' };
      try { conversation = await writeReceipt(report, claim); } catch { throw new Error(storageUnavailable); }
      return { conversation: conversation ?? null, status: conversation ? report.status : 'unknown' };
    },
    async historyNative(session, limit = 20) {
      if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('Invalid history limit');
      if (session?._agy === 'native' && session._nativeSource === 'acp') {
        const live = await lookupNative(session.id);
        if (!live || live._nativeSource !== 'acp' || !live._ternPane) throw new Error(nativeHistoryUnavailable);
        try {
          const messages = await readTernTranscript(live._ternPane.id, live._ternPane.window, limit);
          const cleaned = messages
            .filter(item => item && (item.role === 'user' || item.role === 'assistant') && typeof item.text === 'string' && item.text.trim())
            .map(item => ({ role: item.role, text: item.text.trim() }));
          return Number.isFinite(limit) ? cleaned.slice(-limit) : cleaned;
        } catch {
          if (!live._transcriptPath) throw new Error(nativeHistoryUnavailable);
          let file;
          try {
            file = await open(live._transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw new Error(nativeHistoryUnavailable);
          }
          try {
            const info = await file.stat();
            if (!info.isFile() || info.uid !== uid || info.size > transcriptLimit) throw new Error(nativeHistoryUnavailable);
            return parseAgyTranscript(await file.readFile('utf8'), limit);
          } finally { await file.close(); }
        }
      }
      if (session?._agy !== 'native' || session._nativeSource !== 'hook') throw new Error(nativeHistoryUnavailable);
      const live = await lookupNative(session.id);
      const target = live ?? await lookupExitedNative(session.id);
      if (!target || target._nativeSource !== 'hook' || !target._transcriptPath) throw new Error(nativeHistoryUnavailable);
      let file;
      try {
        file = await open(target._transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw new Error(nativeHistoryUnavailable);
      }
      try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== uid || info.size > transcriptLimit) throw new Error(nativeHistoryUnavailable);
        const text = await file.readFile('utf8');
        return parseAgyTranscript(text, limit, { includeRunningProgress: !!live && live.status === 'running' });
      } finally { await file.close(); }
    },
    // 1. 优先用完整稳定校验的 lookupNative 判定终态；
    // 2. lookupNative 返回 undefined 时核实进程代际与收据，避免并发 hook 刷新导致误报 interrupted。
    async waitNative(session, timeoutMs = null) {
      if (timeoutMs !== null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) throw new Error('Invalid wait timeout');
      if (session?._agy === 'native' && session._nativeSource === 'acp') {
        const live = await lookupNative(session.id);
        if (!live || live._nativeSource !== 'acp' || !live._ternPane) throw new Error(nativeIdentityUnavailable);
        const deadline = timeoutMs === null ? Infinity : performance.now() + timeoutMs;
        for (;;) {
          const remainingMs = timeoutMs === null ? 30_000 : Math.max(0, deadline - performance.now());
          const timeoutSeconds = Math.max(1, Math.min(30, Math.ceil(remainingMs / 1000)));
          const result = await waitTernAgent(live._ternPane.id, live._ternPane.window, timeoutSeconds);
          if (result?.status !== 'timeout' || (timeoutMs !== null && remainingMs <= 30_000)) return result;
        }
      }
      if (session?._agy !== 'native' || !['hook', 'launch'].includes(session._nativeSource)) throw new Error(nativeIdentityUnavailable);
      const parsed = nativeId.exec(session.id);
      const pid = pidFrom(parsed);
      const expectedGen = parsed?.[2];
      const expectedConv = parsed?.[3];
      let deadline = performance.now() + (timeoutMs ?? (session._nativeSource === 'launch' ? 40000 : Infinity));
      let awaitingHook = session._nativeSource === 'launch';
      let observedAlive = false;
      let missingReceiptPolls = 0;
      for (;;) {
        const current = await lookupNative(session.id);
        if (current) {
          observedAlive = true;
          missingReceiptPolls = 0;
          if (awaitingHook && current._nativeSource === 'hook') {
            awaitingHook = false;
            if (timeoutMs === null) deadline = Infinity;
          }
          if (!awaitingHook && current.status === 'idle') return { status: 'completed' };
          if (current.status === 'blocked') return { status: 'needs_input' };
          if (current.status === 'failed') return { status: 'failed' };
        } else {
          // 仅当底层进程确实退出或代际变化时核对最终 hook 收据：已收到 Stop(idle) 则判 completed，否则判 interrupted。
          const row = pid === undefined ? undefined : (await currentRows(pid)).get(pid);
          if (!row || generation(row) !== expectedGen) {
            if (observedAlive && pid !== undefined) {
              const directory = nativeReceiptDirectory();
              const finalReport = await readReceipt(directory, pid).catch(() => null);
              if (finalReport && finalReport.source === 'hook' && finalReport.generation === expectedGen
                && finalReport.conversation && finalReport.status === 'idle') {
                const matching = finalReport.conversation === expectedConv
                  || (await acceptedReservationIds(directory, finalReport)).has(session.id);
                if (matching) return { status: 'completed' };
              }
            }
            return { status: 'interrupted', error: 'Antigravity CLI stopped unexpectedly' };
          }
          // 进程存活时直接核对本 PID 收据（含 launchToken 映射）：仍绑定同一会话则属于并发写入抖动，绝不误报中断。
          const directory = nativeReceiptDirectory();
          const report = await readReceipt(directory, pid);
          const matchingIds = report && ownsReport(report, row) && report.conversation
            ? await acceptedReservationIds(directory, report)
            : new Set();
          if (matchingIds.has(session.id) || (report && ownsReport(report, row) && report.conversation === expectedConv)) {
            missingReceiptPolls = 0;
          } else if (!awaitingHook) {
            missingReceiptPolls += 1;
            // 收据可能正处于原子替换中；连续多次未匹配才确认对话切换或撤销。
            if (missingReceiptPolls >= 5) {
              return { status: 'interrupted', error: 'Antigravity CLI stopped unexpectedly' };
            }
          }
        }
        if (performance.now() >= deadline) return awaitingHook
          ? { status: 'timeout', reason: 'monitor_not_ready', error: 'AGY monitoring is not ready; inspect the existing session before retrying' }
          : { status: 'timeout' };
        await delay(Math.min(150, Math.max(0, deadline - performance.now())));
      }
    },
    confirmNativeTui,
    // input 与 send 共用锁；明确完成的编辑操作可解除自己的预留，提交仍需轮次确认。
    async inputNative(session, action, { lang = 'en' } = {}) {
      const confirmed = await confirmNativeTui(session, action);
      if (confirmed._nativeSource === 'acp') {
        const pane = confirmed._ternPane;
        await sendTernInput({
          paneId: pane.id,
          windowKey: pane.window,
          ...action,
          confirm: () => confirmNativeTui(session, action),
          lang,
          trackDelivery: true,
        });
        return;
      }
      return withNativeInput(session, async (live, { directory, key, original }) => {
        const confirm = () => confirmNativeTui(session, action);
        await confirm();
        // 各后端的 Ctrl+Enter 可能被终端折叠为 Enter，按提交键保留预留和岗位保护。
        const submits = action.enter || action.mode === 'key' && ['enter', 'ctrl+enter'].includes(action.text.toLowerCase());
        if ((submits || action.mode === 'text') && live._nativeRoleRequired && (await nativeRoleClaim(directory, live))?.state === 'pending') throw new Error('AGY native role first message requires send.');
        const reservation = await reserveInput(directory, key, original, live);
        try { await sendInput({ pid: live.pid, ...action, confirm, lang, trackDelivery: true }); }
        catch (error) {
          if (error?.deliveryUnknown === false) await clearInputReservation(directory, key, reservation, original);
          throw error;
        }
        if (!submits || await hasInputConfirmation(directory, key, reservation, original)) {
          await clearInputReservation(directory, key, reservation, original);
        }
      });
    },
    async sendNative(session, text, { lang = 'en' } = {}) {
      if (typeof text !== 'string' || !text.trim()) throw new Error('Message must not be empty');
      if (session?._agy === 'process') throw new Error(nativeIdentityUnavailable);
      if (session?._agy === 'native' && session._nativeSource === 'acp') {
        const live = await lookupNative(session.id);
        if (!live || live._nativeSource !== 'acp' || !live._ternPane?.alive) throw new Error(hintOnly);
        if (live._ternPane.busy || ['running', 'blocked'].includes(live.status)) throw new Error(nativeBusySend);
        if (!live._ternPane.atPrompt) throw new Error(nativeInputUnavailable);
        const inline = Buffer.byteLength(text, 'utf8') <= inlineSendLimit && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(text);
        const delivered = inline ? text : `Read and follow the complete instructions in ${await stageNativePrompt(text)}`;
        await sendTernInput({
          paneId: live._ternPane.id,
          windowKey: live._ternPane.window,
          mode: 'text',
          text: delivered,
          enter: true,
          lang,
          trackDelivery: true,
          confirm: async () => {
            const current = await lookupNative(session.id);
            if (!current || current._nativeSource !== 'acp' || !current._ternPane?.alive) throw new Error(nativeIdentityUnavailable);
            if (current._ternPane.id !== live._ternPane.id || current._ternPane.window !== live._ternPane.window) throw new Error(nativeIdentityUnavailable);
            if (current._ternPane.busy || ['running', 'blocked'].includes(current.status)) throw new Error(nativeBusySend);
          },
        });
        return { accepted: true };
      }
      if (!nativeControllable(session)) throw new Error(hintOnly);
      return withNativeInput(session, async (live, { directory, key, original }) => {
        if (['running', 'blocked'].includes(live.status)) throw new Error(nativeBusySend);
        const roleClaim = live._nativeRoleRequired ? await nativeRoleClaim(directory, live) : undefined;
        if (roleClaim?.state === 'pending') {
          const config = loadPerchConfig({ cwd: live.cwd });
          const role = config.roles[roleClaim.role];
          if (!role || role.provider !== 'agy') throw new Error('AGY native role configuration is unavailable');
          text = buildWorkerPrompt(text, config, role);
        }
        const beforeTurnSeq = live._turnSeq ?? 0;
        const inline = Buffer.byteLength(text, 'utf8') <= inlineSendLimit && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(text);
        const delivered = inline ? text : `Read and follow the complete instructions in ${await stageNativePrompt(text)}`;
        const reservation = await reserveInput(directory, key, original, live);
        if (roleClaim?.state === 'pending') {
          try { await setNativeRoleState(directory, original, roleClaim.token, roleClaim.role, 'consumed'); }
          catch (error) { await clearInputReservation(directory, key, reservation, original); throw error; }
        }
        try {
          await sendInput({
            pid: live.pid, mode: 'text', text: delivered, enter: true, trackDelivery: true,
            confirm: async () => {
              const current = await lookupNative(session.id);
              if (!current || !nativeControllable(current)) throw new Error(nativeIdentityUnavailable);
              // 启动别名可能指向同一进程的新对话；岗位首发每次写入前都必须复核首次握手。
              if (roleClaim) {
                if (current._nativeSource !== 'hook' || !sameFile(original, await privateReceiptDirectory(directory))) throw new Error(nativeIdentityUnavailable);
                const currentRole = await nativeRoleClaim(directory, current);
                if (currentRole.token !== roleClaim.token || currentRole.role !== roleClaim.role || currentRole.conversation !== roleClaim.conversation) throw new Error(nativeIdentityUnavailable);
              }
              // 还没有对话回执时只复核这次窗格登记的进程，不把空闲 TUI 当成忙碌。
              if (current._nativeSource === 'launch') {
                if (current.pid !== live.pid || current.id !== session.id) throw new Error(nativeIdentityUnavailable);
                return;
              }
              if ((current._turnSeq ?? 0) !== beforeTurnSeq) throw new Error('AGY native turn changed before terminal input');
              if (['running', 'blocked'].includes(current.status)) throw new Error(nativeBusySend);
            },
            lang,
          });
        } catch (error) {
          if (error?.deliveryUnknown === false) {
            await clearInputReservation(directory, key, reservation, original);
            if (roleClaim?.state === 'pending') await setNativeRoleState(directory, original, roleClaim.token, roleClaim.role, 'pending');
          }
          throw error;
        }
        const deadline = performance.now() + confirmTurnMs;
        while (performance.now() < deadline) {
          if (await hasInputConfirmation(directory, key, reservation, original)) {
            await clearInputReservation(directory, key, reservation, original);
            break;
          }
          const current = await lookupNative(session.id);
          if (!current || current.status === 'running' || (current._turnSeq ?? 0) > beforeTurnSeq) break;
          await delay(Math.min(50, Math.max(0, deadline - performance.now())));
        }
      });
    },
  };
}

export const { listNative, lookupNative, lookupExitedNative, recordNativeStatus, recordNativeHook, historyNative, waitNative, confirmNativeTui, inputNative, sendNative } = createNativeAdapter();
