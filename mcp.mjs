import { execFile, spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { cliInvocation, getVersion } from './portable-runtime.mjs';
import { buildWorkerPrompt, loadPerchConfig, resolveWorkerSkills, skillReceiptMeta } from './perch-config.mjs';
import { supportedTerminalKeys, tmuxForegroundPid } from './terminal-input.mjs';

const execFileAsync = promisify(execFile);

const MAX_REQUEST = 1024 * 1024;
const MAX_HEADER = 8192;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_QUEUED = 32 * 1024 * 1024;
const MAX_FRAMES = 32;
const MAX_QUERIES = 8;
const MAX_BATCH = 128;
const providers = new Set(['omp', 'codex', 'claude', 'agy']);
const idSchema = { type: 'string', minLength: 1 };
const timeoutSchema = { type: 'integer', minimum: 0, maximum: 86400, default: 30 };
const tools = [
  { name: 'perch_roles', description: 'List configured roles. write=false is advisory, not an enforced security boundary.', inputSchema: { type: 'object', additionalProperties: false, properties: { cwd: { type: 'string' } } } },
  { name: 'perch_list', description: 'List active local agent sessions. Partial discovery is reported as an incomplete result.', inputSchema: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', enum: [...providers] } } } },
  { name: 'perch_history', description: 'Read conversation history from a session.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500 }, all: { type: 'boolean' } }, required: ['id'] } },
  { name: 'perch_start', description: 'Start a session owned by this MCP connection. When perch roles are configured, pass role (or allowNoRole: true to explicitly start a raw provider). Optional skills inline each skill\'s SKILL.md into the worker\'s first turn, merged and deduplicated with role defaultSkills. Without native, an optional prompt injects the role prompt and skills around the original user text, plus any configured worker prefix, and sends it after creation; without prompt, the first perch_send automatically injects them once. native:true opens a native pane for omp or agy and wraps the role prompt and skills around the user text inside perch start --prompt. Providers run with full access; use a trusted working directory. Close explicitly when finished.', inputSchema: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string', enum: [...providers] }, role: { type: 'string' }, allowNoRole: { type: 'boolean', description: 'Explicitly allow starting a raw provider without selecting a configured role.' }, cwd: { type: 'string' }, model: { type: 'string' }, executable: { type: 'string' }, prompt: { type: 'string' }, skills: { type: 'array', items: { type: 'string' }, description: 'Optional skill names to inline from SKILL.md into the worker first turn, merged and deduplicated with role defaultSkills.' }, native: { type: 'boolean' }, pane: { type: 'string', enum: ['right', 'tern', 'tmux', 'herdr'] }, split: { type: 'string', enum: ['right', 'down'] }, target: { type: 'string' }, workspace: { type: 'string' }, tab: { type: 'string' } } } },
  { name: 'perch_send', description: 'Send to an owned session. accepted=null means delivery is unknown: inspect history and never automatically resend. steer is rejected for a native AGY pane.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: idSchema, text: { type: 'string', minLength: 1 }, steer: { type: 'boolean' } }, required: ['id', 'text'] } },
  { name: 'perch_input', description: 'Send terminal text or one key to an owned native pane. key cannot be combined with text or enter. Delivery does not confirm that a command ran.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: idSchema, text: { type: 'string' }, key: { type: 'string' }, enter: { type: 'boolean' } }, required: ['id'] } },
  { name: 'perch_wait', description: 'Wait for an owned session. Timeout does not cancel provider work; needs_input requires human action.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: idSchema, timeout: timeoutSchema }, required: ['id'] } },
  { name: 'perch_wait_all', description: 'Wait concurrently for up to eight owned sessions. One failure does not stop the others. Each success, failure, or interruption is returned. Cancelling does not close sessions that are still running.', inputSchema: { type: 'object', additionalProperties: false, properties: { ids: { type: 'array', items: idSchema, minItems: 1, maxItems: MAX_QUERIES, uniqueItems: true }, timeout: timeoutSchema }, required: ['ids'] } },
  { name: 'perch_close', description: 'Close an owned session and its native pane. Running native panes refuse close unless force: true is passed; managed sessions also refuse close while running when force: false is passed. The ID cannot be rebound in this MCP connection.', inputSchema: { type: 'object', additionalProperties: false, properties: { id: idSchema, force: { type: 'boolean', description: 'Force close even when the session is still running.' } }, required: ['id'] } },
  { name: 'perch_debate', description: 'Run a local perch debate operation. submit and respond send their JSON spec on stdin, not in process arguments. Actor and viewer names are self-reported, not authenticated identities.', inputSchema: { type: 'object', additionalProperties: false, required: ['op'], properties: { op: { type: 'string', enum: ['open', 'submit', 'respond', 'status', 'brief'] }, id: { type: 'string', minLength: 1, maxLength: 64 }, topic: { type: 'string', minLength: 1, maxLength: 500 }, mode: { type: 'string', enum: ['blind', 'open'] }, participants: { type: 'string', minLength: 1, description: 'Comma-separated actor names, matching perch debate open --participants.' }, maxRounds: { type: 'integer', minimum: 1, maximum: 10 }, noEvidence: { type: 'boolean' }, actor: { type: 'string', minLength: 1, maxLength: 64 }, dispute: { type: 'string', minLength: 1, maxLength: 64 }, viewer: { type: 'string', minLength: 1, maxLength: 64 }, stdin: { description: 'JSON claims array for submit, or a response object with only stance, evidence, and summary for respond.', anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', minItems: 1, maxItems: 30, items: { type: 'object' } }, { type: 'object', additionalProperties: false, properties: { stance: { type: 'string' }, evidence: { type: 'string' }, summary: { type: 'string' } } }] } } } },
];
const paneNames = new Set(['right', 'tern', 'tmux', 'herdr']);

// 只接受 tern、tmux、herdr 回执；right 是摆放位置，不是后端身份。
function normalizePaneRef(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  if (typeof raw.backend !== 'string' || !['tern', 'tmux', 'herdr'].includes(raw.backend)) return undefined;
  if (typeof raw.id !== 'string' && typeof raw.id !== 'number') return undefined;
  const id = String(raw.id).trim();
  return id ? { backend: raw.backend, id } : undefined;
}



// 查询 tern 块是否仍标记为 live。命令失败或找不到该块时视为不存活。
async function defaultIsTernBlockLive(blockId) {
  try {
    const { stdout } = await execFileAsync('tern', ['ls', '--json'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
    const parsed = JSON.parse(stdout);
    for (const session of parsed.sessions ?? []) {
      for (const tab of session.tabs ?? []) {
        for (const block of tab.blocks ?? []) {
          if (String(block.id) === String(blockId) && block.live === true) return true;
        }
      }
    }
  } catch { /* 终端查询失败时不当作存活窗格 */ }
  return false;
}

// 1. tern 关闭块；2. tmux 关闭窗格；3. herdr 关闭窗格。任一步失败都返回 false。
async function defaultClosePaneRef(pane) {
  if (!pane?.id) return false;
  try {
    if (pane.backend === 'tern') {
      await execFileAsync('tern', ['close', String(pane.id)], { timeout: 5000 });
      return true;
    }
    if (pane.backend === 'tmux') {
      await execFileAsync('tmux', ['kill-pane', '-t', String(pane.id)], { timeout: 5000 });
      return true;
    }
    if (pane.backend === 'herdr') {
      await execFileAsync('herdr', ['pane', 'close', String(pane.id)], { timeout: 5000 });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

// 拒绝空值、前导短横线和控制字符，避免把窗格 ID 当成选项。
function invalidPaneId(value) {
  return typeof value !== 'string' || !value.trim() || value.startsWith('-') || /[\x00-\x1f\x7f-\x9f]/u.test(value);
}

// 在窗格 ID 规则上再拒绝双向控制字符，与主线 workspace/tab 校验一致。
function invalidWorkspaceToken(value) {
  return invalidPaneId(value) || /[\u2028-\u202e\u2066-\u2069]/u.test(value);
}

// 对齐 validatePaneOptions：只有 native:true 接受窗格参数，且不提供 attach。
function validateNativePaneOptions(args) {
  if (args.native !== undefined && typeof args.native !== 'boolean') throw new Error('native must be a boolean');
  const hasPaneField = ['pane', 'split', 'target', 'workspace', 'tab'].some(key => args[key] !== undefined);
  if (args.native !== true) {
    if (hasPaneField) throw new Error('pane options require native: true');
    return false;
  }
  if (args.split !== undefined && !['right', 'down'].includes(args.split)) throw new Error('split must be right or down');
  if (args.target !== undefined && invalidPaneId(args.target)) throw new Error('target requires a valid pane ID');
  if ((args.split !== undefined || args.target !== undefined) && args.pane !== 'right') throw new Error('split and target require pane right');
  if (!paneNames.has(args.pane)) throw new Error('native requires pane right, tern, tmux, or herdr');
  if (args.pane === 'right') {
    if (args.workspace !== undefined || args.tab !== undefined) throw new Error('workspace and tab require pane tern, tmux, or herdr');
    return true;
  }
  for (const name of ['workspace', 'tab']) {
    if (invalidWorkspaceToken(args[name])) throw new Error(`pane ${args.pane} requires a valid ${name}`);
  }
  return true;
}



// 只接受正整数进程号，避免把 0 或字符串当成可核验身份。
function positivePid(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// 启动回执里的进程号可以在顶层、process 或 pane 上，三者都算同一身份。
function receiptPid(parsed) {
  return positivePid(parsed?.pid) ?? positivePid(parsed?.process?.pid) ?? positivePid(parsed?.pane?.pid);
}

// 1. 只查询回执指向的那一个窗格；2. 取出它的前台进程；3. 查不到或有多个候选时不猜测。
async function defaultPaneProcess(pane) {
  try {
    if (pane?.backend === 'tern') {
      const { stdout } = await execFileAsync('tern', ['process', String(pane.id), '--json'], { timeout: 3000, maxBuffer: 1024 * 1024 });
      const data = JSON.parse(stdout);
      if (String(data.pane) !== String(pane.id)) return undefined;
      const pid = positivePid(data.foreground?.pid);
      return pid ? { pid } : undefined;
    }
    if (pane?.backend === 'tmux') {
      const pid = positivePid(await tmuxForegroundPid(pane.id));
      return pid ? { pid } : undefined;
    }
    if (pane?.backend === 'herdr') {
      const { stdout } = await execFileAsync('herdr', ['pane', 'process-info', '--pane', String(pane.id)], { timeout: 3000, maxBuffer: 1024 * 1024 });
      const info = JSON.parse(stdout)?.result?.process_info;
      if (!info || info.pane_id !== String(pane.id) || !Array.isArray(info.foreground_processes)) return undefined;
      const pids = info.foreground_processes.map(proc => positivePid(proc?.pid)).filter(Boolean);
      return pids.length === 1 ? { pid: pids[0] } : undefined;
    }
  } catch { return undefined; }
  return undefined;
}



export function runPerchCli(args, { timeoutMs, env, signal, cwd, input, invocation = cliInvocation() }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Query cancelled'), { name: 'AbortError' }));
    if (input !== undefined && typeof input !== 'string') return reject(new Error('input must be a string'));
    const [command, ...prefix] = invocation;
    const isolated = process.platform !== 'win32';
    // 1. 组长等待查询结束，避免 CLI 先退出后组号被复用；2. 非交互 shell 会把后台 stdin 接到 /dev/null，只有传入 input 时才用 fd 5 交回。
    const handoff = input === undefined ? '"$@" 3>&- 4<&- & query=$!; exec 1>&- 2>&- 4<&-' : 'exec 5<&0; "$@" 0<&5 3>&- 4<&- 5<&- & query=$!; exec 1>&- 2>&- 4<&- 5<&-';
    const guardian = `trap ":" TERM; (trap "" TERM; IFS= read -r _ <&4 || kill -KILL "-$$") 1>&- 2>&- 3>&- & monitor=$!; ${handoff}; wait "$query"; status=$?; if [ "$status" -eq 143 ]; then wait "$query" 2>/dev/null || :; fi; printf "%s\\n" "$status" >&3; while :; do wait "$monitor"; status=$?; [ "$status" -ge 128 ] || break; done; kill -KILL "-$$"`;
    const stdin = input === undefined ? 'ignore' : 'pipe';
    const child = spawn(isolated ? '/bin/sh' : command, isolated ? ['-c', guardian, 'perch-query', command, ...prefix, ...args] : [...prefix, ...args], {
      stdio: isolated ? [stdin, 'pipe', 'pipe', 'pipe', 'pipe'] : [stdin, 'pipe', 'pipe'], env, cwd, detached: isolated,
    });
    let stdout = [], stdoutSize = 0, stderr = [], stderrSize = 0, error, queryCode, statusText = '', stdoutEnded = false, stderrEnded = false, released = false, killTimer;
    const stop = (sig = 'SIGKILL') => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (isolated && child.pid) {
        try { process.kill(-child.pid, sig); return; } catch (err) { if (err.code === 'ESRCH') return; }
      }
      child.kill(sig);
    };
    const terminate = () => {
      stop('SIGTERM');
      if (!killTimer) { killTimer = setTimeout(() => stop(), 1000); killTimer.unref?.(); }
    };
    const complete = () => {
      if (isolated && !released && !killTimer && queryCode !== undefined && stdoutEnded && stderrEnded) {
        released = true;
        stop();
      }
    };
    const abort = () => { error = Object.assign(new Error('Query cancelled'), { name: 'AbortError' }); terminate(); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(() => { error = new Error(`Perch command timed out after ${timeoutMs}ms`); terminate(); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      stdoutSize += chunk.length;
      if (stdoutSize > MAX_OUTPUT) { error = new Error('Perch output exceeded size limit'); terminate(); }
      else stdout.push(chunk);
    });
    child.stdout.once('end', () => { stdoutEnded = true; complete(); });
    child.stderr.on('data', chunk => {
      const remaining = 256 * 1024 - stderrSize;
      if (remaining > 0) { stderr.push(chunk.subarray(0, remaining)); stderrSize += Math.min(remaining, chunk.length); }
    });
    child.stderr.once('end', () => { stderrEnded = true; complete(); });
    if (isolated) {
      child.stdio[3].on('data', chunk => {
        statusText += chunk.toString('ascii');
        if (/^\d{1,3}\n$/.test(statusText)) { queryCode = Number(statusText.trim()); complete(); }
        else if (statusText.length > 4) { error = new Error('Invalid query process status'); stop(); }
      });
      child.stdio[4].on('error', () => {});
    }
    const cleanup = () => { clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', abort); };
    const fail = failure => {
      cleanup();
      if (failure && failure.stdout === undefined) failure.stdout = Buffer.concat(stdout).toString('utf8');
      reject(failure);
    };
    child.once('error', err => fail(error ?? err));
    child.once('close', (code, childSignal) => {
      if (error) fail(error);
      else {
        cleanup();
        if (isolated && queryCode === undefined) reject(new Error('Query process status unavailable'));
        else resolve({ code: isolated ? queryCode : code, signal: isolated && released ? null : childSignal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
      }
    });
    // 只有显式 input 才打开管道；默认仍 ignore，不改动进程组、EPIPE 和查询回收。
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    }
  });
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const waitCodes = { completed: 0, timeout: 2, needs_input: 3, failed: 1, interrupted: 1 };
// 校验会话 ID 与有限等待时间，拒绝参数注入和无限后台等待。
function validId(id) {
  if (typeof id !== 'string' || !id.trim() || id.startsWith('-') || /[\x00-\x1f\x7f]/.test(id)) throw new Error('id must be a valid session ID');
}
function waitSeconds(value = 30) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 86400) throw new Error('timeout must be between 0 and 86400 seconds');
  return value;
}
// 错误标记保留结构化发送回执和每项等待状态，不丢弃失败条目。
function toolFailed(name, data) {
  if (name === 'perch_wait_all' && Array.isArray(data)) return data.some(row => toolFailed('perch_wait', row));
  return data?.incomplete === true || (isObject(data) && Object.hasOwn(data, 'accepted') && data.accepted !== true) ||
    (name === 'perch_wait' && ['failed', 'interrupted', 'needs_input'].includes(data?.status));
}

const debateOps = new Set(['open', 'submit', 'respond', 'status', 'brief']);
const debateIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const debateAllowed = {
  open: ['topic', 'mode', 'participants', 'maxRounds', 'noEvidence'],
  submit: ['id', 'actor', 'stdin'],
  respond: ['id', 'actor', 'dispute', 'stdin'],
  status: ['id', 'viewer'],
  brief: ['id'],
};

// 拒绝空值、NUL、控制字符和会被当成选项的前导短横线。
function debateText(value, field, required = false, max = 500) {
  if (value === undefined) {
    if (required) throw new Error(`${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string' || value.includes('\0')) throw new Error(`${field} must be a string without NUL`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || trimmed.startsWith('-') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`${field} must be a visible value of at most ${max} characters`);
  }
  return trimmed;
}

// 沿用主线的逗号分隔名单：去掉每段空白，并限制为 2 到 6 个不重复的名字。
function debateParticipants(value) {
  const names = debateText(value, 'participants', true, 500).split(',').map(name => name.trim());
  if (names.some(name => !name) || new Set(names).size !== names.length || names.length < 2 || names.length > 6) {
    throw new Error('participants must contain 2 to 6 unique actor names');
  }
  for (const name of names) debateText(name, 'participant', true, 64);
  return names.join(',');
}

// 1. 缺省和空白直接拒绝；2. 字符串原样保留并保证以换行结束；3. 只接受该操作对应的 JSON 形状。
function debatePayload(op, value) {
  if (value === undefined || value === null || value === '') throw new Error('stdin is required');
  let parsed, wire;
  if (typeof value === 'string') {
    if (value.includes('\0') || !value.trim()) throw new Error('stdin must be JSON without NUL');
    if (Buffer.byteLength(value) > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
    try { parsed = JSON.parse(value); }
    catch { throw new Error(op === 'respond' ? 'Invalid debate response JSON' : 'Invalid debate claims JSON'); }
    wire = value.endsWith('\n') ? value : `${value}\n`;
  } else {
    parsed = value;
    wire = `${JSON.stringify(value)}\n`;
  }
  if (Buffer.byteLength(wire) > 1024 * 1024) throw new Error('Debate payload exceeds 1 MiB');
  if (op === 'submit') {
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 30) throw new Error('claims must be a non-empty array (max 30)');
  } else if (!isObject(parsed) || Object.keys(parsed).some(key => !['stance', 'evidence', 'summary'].includes(key))) {
    throw new Error('Debate response must contain only stance, evidence and summary');
  }
  return wire;
}

// 1. 只接受主线子命令和该子命令的键；2. 组装与 CLI 相同的参数；3. 规格只放进 input。
function debateCommand(args) {
  const op = args.op;
  if (typeof op !== 'string' || !debateOps.has(op)) throw new Error('op must be open, submit, respond, status, or brief');
  if (args.stdin !== undefined && op !== 'submit' && op !== 'respond') throw new Error(`${op} does not accept stdin`);
  const allowed = new Set(['op', ...debateAllowed[op]]);
  for (const key of Object.keys(args)) if (!allowed.has(key)) throw new Error(`Unsupported argument for ${op}: ${key}`);
  if (op === 'open') {
    const topic = debateText(args.topic, 'topic', true, 500);
    const participants = debateParticipants(args.participants);
    if (args.mode !== undefined && args.mode !== 'blind' && args.mode !== 'open') throw new Error('mode must be "blind" or "open"');
    if (args.maxRounds !== undefined && (!Number.isSafeInteger(args.maxRounds) || args.maxRounds < 1 || args.maxRounds > 10)) throw new Error('maxRounds must be an integer between 1 and 10');
    if (args.noEvidence !== undefined && typeof args.noEvidence !== 'boolean') throw new Error('noEvidence must be a boolean');
    const cliArgs = ['debate', 'open', '--json', `--topic=${topic}`, `--participants=${participants}`];
    if (args.mode !== undefined) cliArgs.push(`--mode=${args.mode}`);
    if (args.maxRounds !== undefined) cliArgs.push(`--max-rounds=${args.maxRounds}`);
    if (args.noEvidence === true) cliArgs.push('--no-evidence');
    return { cliArgs };
  }
  const id = debateText(args.id, 'id', true, 64);
  if (!debateIdPattern.test(id)) throw new Error('id must be a debate ID');
  const cliArgs = ['debate', op, id, '--json'];
  if (op === 'status') {
    if (args.viewer !== undefined) cliArgs.push(`--viewer=${debateText(args.viewer, 'viewer', true, 64)}`);
    return { cliArgs };
  }
  if (op === 'brief') return { cliArgs };
  cliArgs.push(`--actor=${debateText(args.actor, 'actor', true, 64)}`);
  if (op === 'respond') cliArgs.push(`--dispute=${debateText(args.dispute, 'dispute', true, 64)}`);
  cliArgs.push('--stdin');
  return { cliArgs, input: debatePayload(op, args.stdin) };
}

export function createMcpRuntime({
  env = process.env,
  cwd = process.cwd(),
  runCli = runPerchCli,
  isTernLive = defaultIsTernBlockLive,
  closePane = defaultClosePaneRef,
  paneProcess = defaultPaneProcess,
  pollIntervalMs = 250,
  discoverTimeoutMs = 40000,
} = {}) {
  const runtimeCwd = cwd;
  const active = new Map();
  const owned = new Map();
  // 本连接打开的原生窗格。关闭后保留条目以禁止重绑，不使用看板 ownedBoardRoots。
  const ownedNative = new Map();
  const rightPaneStack = [];
  let nativeLaunchChain = Promise.resolve();
  const discoverMs = Number.isSafeInteger(discoverTimeoutMs) && discoverTimeoutMs >= 0 && discoverTimeoutMs <= 120000 ? discoverTimeoutMs : 40000;
  const pollMs = Number.isSafeInteger(pollIntervalMs) && pollIntervalMs > 0 && pollIntervalMs <= 5000 ? pollIntervalMs : 250;
  let starting = 0;
  let queryCount = 0, shuttingDown = false;
  // 关闭连接只中止尚未结束的查询，不关闭仍在运行的托管会话。
  const shutdown = () => { shuttingDown = true; for (const controller of active.values()) controller.abort(); };

  // 不删除已关闭的身份，避免同 ID 新会话被旧持有者重新绑定。
  function held(id) {
    validId(id);
    const session = owned.get(id);
    if (!session || session.closed) throw new Error('Session is not owned by this MCP connection or is closed');
    return session.identity;
  }
  // 串行打开原生窗格，让后一个右侧窗格能堆到前一个已经入栈的块上。
  async function withNativeLaunchLock(fn) {
    const prev = nativeLaunchChain;
    let release;
    const gate = new Promise(resolveGate => { release = resolveGate; });
    nativeLaunchChain = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // 从右栏栈顶找仍存活的 tern 块，并丢掉已经关闭的块。
  async function findLiveRightStackTarget() {
    for (let index = rightPaneStack.length - 1; index >= 0; index -= 1) {
      const candidate = rightPaneStack[index];
      if (await isTernLive(candidate.id)) return candidate.id;
      rightPaneStack.splice(index, 1);
    }
    return undefined;
  }

  // 会话关闭后从右栏栈移除对应块，避免下次堆到已关闭窗格。
  function removePaneFromStack(sessionId) {
    for (let index = rightPaneStack.length - 1; index >= 0; index -= 1) {
      if (rightPaneStack[index].sessionId === sessionId) rightPaneStack.splice(index, 1);
    }
  }

  // 占用一个查询槽执行已经校验过的 CLI 参数。
  async function runOwnedQuery(cliArgs, timeoutMs, signal, queryEnv = env, input = undefined) {
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    try {
      return await runCli(cliArgs, { timeoutMs, env: queryEnv, signal, cwd: runtimeCwd, ...(input === undefined ? {} : { input }) });
    } finally { queryCount--; }
  }

  // 超出 64 KiB 的包装消息自动改走 --stdin，避免在 Linux 上触发 argv MAX_ARG_STRLEN / E2BIG。
  function sendCliPayload(text) {
    return Buffer.byteLength(text, 'utf8') > 65536
      ? { args: ['--stdin'], input: text }
      : { args: ['--', text], input: undefined };
  }

  // 读取提供方会话列表。列表失败时按空结果处理，交给发现超时决定是否关窗。
  async function listProviderSessions(provider, signal) {
    const result = await runOwnedQuery(['list', '--provider', provider, '--json'], 10000, signal);
    if (result.code !== 0 || result.signal) return [];
    try {
      const parsed = JSON.parse(result.stdout);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }

  // 1. 回执没有进程号时，每个轮询都重新查窗格前台进程；2. 只接受该进程号的唯一会话；3. 超时前不提前放弃。
  async function waitForProcessSession(provider, paneRef, fixedPid, timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs;
    const pinned = positivePid(fixedPid);
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
      let pid = pinned;
      if (!pid && paneRef) {
        try { pid = positivePid((await paneProcess(paneRef))?.pid); } catch { pid = undefined; }
      }
      if (pid) {
        const rows = await listProviderSessions(provider, signal);
        const matches = rows.filter(row => row?.kind === 'session' && row?.send === true && typeof row?.id === 'string' && row.pid === pid);
        if (matches.length === 1) return matches[0].id;
        if (matches.length > 1) return undefined;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollMs, remaining));
    }
    return undefined;
  }


  // 从启动输出取出窗格。输出被截断或不是 JSON 时不编造窗格。
  function readStartup(stdout) {
    try {
      const parsed = JSON.parse(stdout);
      return { parsed, paneRef: normalizePaneRef(parsed?.pane) };
    } catch { return { parsed: undefined, paneRef: undefined }; }
  }

  // 尚未发现会话时用窗格身份做句柄，关闭后仍禁止同一个句柄重新绑定。
  function rememberPending(provider, paneRef, sessionCwd) {
    const id = `native-pane:${paneRef.backend}:${paneRef.id}`;
    const existing = ownedNative.get(id);
    if (existing && !existing.closed) return id;
    if (existing?.closed || owned.has(id)) return undefined;
    ownedNative.set(id, { provider, pane: paneRef, cwd: sessionCwd, closed: false, pending: true });
    if (paneRef.backend === 'tern') rightPaneStack.push({ id: paneRef.id, sessionId: id });
    return id;
  }

  // 带提示词的 AGY 留待本连接关闭；其余窗格立刻回收，并如实返回是否关掉。
  async function releaseOpenedPane(paneRef, keepPane, provider, sessionCwd) {
    if (!paneRef) return { pendingId: undefined, closed: false };
    if (keepPane) return { pendingId: rememberPending(provider, paneRef, sessionCwd), closed: false };
    return { pendingId: undefined, closed: await closePane(paneRef) === true };
  }


  // 已关闭的原生 ID 仍留在表中，调用时拒绝，避免重新绑定。
  function heldNative(id) {
    validId(id);
    const row = ownedNative.get(id);
    if (!row || row.closed) throw new Error('Session is not owned by this MCP connection or is closed');
    return row;
  }

  // 统一查表优先级：仍打开的托管身份优先，其次是原生窗格，最后是只能关闭的待登记句柄；已关闭的保留墓碑。
  function ownedKind(id) {
    if (typeof id !== 'string') return 'none';
    const managed = owned.get(id);
    if (managed && !managed.closed) return 'managed';
    const native = ownedNative.get(id);
    if (native && !native.closed) return native.pending ? 'pending' : 'native';
    return managed || native ? 'closed' : 'none';
  }

  // 只有已经绑定到真实会话的窗格可以发送、等待和输入。
  function heldLiveNative(id) {
    const row = heldNative(id);
    if (row.pending) throw new Error('Native session is not registered yet');
    return row;
  }


  // 区分仍打开的托管身份和原生窗格。都没有或已关闭时拒绝。
  function requireOwned(id) {
    validId(id);
    const kind = ownedKind(id);
    if (kind === 'pending') throw new Error('Native session is not registered yet');
    if (kind !== 'managed' && kind !== 'native') throw new Error('Session is not owned by this MCP connection or is closed');
    return kind;
  }

  // 只接受 true、false 或 null 的发送回执，损坏输出不当作成功。
  function deliveryReceipt(result) {
    let data;
    try { data = JSON.parse(result.stdout); } catch { return undefined; }
    if (!result.signal && isObject(data) && [true, false, null].includes(data.accepted) && (data.accepted === true ? result.code === 0 : result.code === 1)) return data;
    return undefined;
  }

  // 1. 未指定目标的右侧窗格向下堆叠；2. 提示词只通过 --prompt 传给主线；3. 取消时也回收已经打开的窗格。
  async function launchNativePane(spec) {
    const { args, provider, roleCfg, resolvedSkills, sessionCwd, promptText, signal } = spec;
    const stackTarget = args.pane === 'right' && args.target === undefined && args.split === undefined
      ? await findLiveRightStackTarget() : undefined;
    const cliArgs = ['start', provider, '--native', '--pane', args.pane, '--json', '--cwd', sessionCwd];
    if (args.role !== undefined) cliArgs.push('--role', args.role);
    if (args.role !== undefined && args.prompt !== undefined && Array.isArray(args.skills)) {
      for (const skill of args.skills) cliArgs.push('--skill', skill.trim());
    }
    if (args.model !== undefined) cliArgs.push('--model', args.model);
    if (args.executable !== undefined) cliArgs.push('--executable', args.executable);
    if (promptText !== undefined) cliArgs.push(`--prompt=${promptText}`);
    if (stackTarget) cliArgs.push('--split', 'down', '--target', stackTarget);
    else {
      if (args.split !== undefined) cliArgs.push('--split', args.split);
      if (args.target !== undefined) cliArgs.push('--target', args.target);
    }
    if (args.workspace !== undefined) cliArgs.push('--workspace', args.workspace);
    if (args.tab !== undefined) cliArgs.push('--tab', args.tab);
    const keepPane = provider === 'agy' && args.prompt !== undefined;
    let started;
    try {
      started = await runOwnedQuery(cliArgs, 45000, signal, { ...env, PERCH_PARENT_WRAPPED: '1' });
    } catch (error) {
      const recovered = readStartup(error?.stdout);
      if (recovered.paneRef) await releaseOpenedPane(recovered.paneRef, keepPane, provider, sessionCwd);
      throw error;
    }
    return bindStartedPane({ started, provider, roleCfg, skills: args.skills, resolvedSkills, sessionCwd, promptText, signal, keepPane });
  }

  // 1. 解析角色配置并在项目/用户配置了非空角色表时要求显式传 role（除非 allowNoRole: true）；2. 启动前完成 skills 校验与解析。
  function resolveStartConfig(args, sessionCwd) {
    if (args.allowNoRole !== undefined && typeof args.allowNoRole !== 'boolean') {
      throw new Error('allowNoRole must be a boolean');
    }
    const config = loadPerchConfig({ cwd: sessionCwd, env });
    let roleCfg;
    if (typeof args.role === 'string') {
      if (!Object.hasOwn(config.roles, args.role)) throw new Error(`Unknown role: ${args.role}`);
      roleCfg = config.roles[args.role];
    } else {
      const configuredRoles = Object.keys(config.roles);
      if (configuredRoles.length > 0 && args.allowNoRole !== true) {
        throw new Error(`role is required when perch roles are configured (available: ${configuredRoles.join(', ')}); pass role or set allowNoRole: true`);
      }
    }
    const resolvedSkills = resolveWorkerSkills({ config, roleCfg, skills: args.skills, cwd: sessionCwd, env });
    return { config, roleCfg, resolvedSkills };
  }

  // 空 prompt 启动的 worker 在首次 perch_send 时补注 workerPromptPrefix、角色提示和技能正文，且仅注入一次。
  function consumePendingPrefix(entry, rawText) {
    const pending = entry?.pendingPrefix;
    if (!pending) return { text: rawText, consumed: null, resolvedSkills: null };
    const config = loadPerchConfig({ cwd: pending.cwd, env });
    const roleCfg = typeof pending.role === 'string' && Object.hasOwn(config.roles, pending.role)
      ? config.roles[pending.role]
      : undefined;
    const resolvedSkills = resolveWorkerSkills({ config, roleCfg, skills: pending.skills, cwd: pending.cwd, env });
    entry.pendingPrefix = null;
    const wrapped = buildWorkerPrompt(rawText, config, roleCfg, undefined, { resolvedSkills });
    if (!wrapped.trim() || wrapped.includes('\0')) return { text: rawText, consumed: pending, resolvedSkills: null };
    return { text: wrapped, consumed: pending, resolvedSkills };
  }

  // 1. 取消或失败时登记或关闭已打开的窗格；2. 只用回执或该窗格的进程号绑定；3. 多个同号会话不猜测。
  async function bindStartedPane({ started, provider, roleCfg, skills, resolvedSkills, sessionCwd, promptText, signal, keepPane }) {
    const startup = readStartup(started.stdout);
    if (started.signal || signal?.aborted) {
      await releaseOpenedPane(startup.paneRef, keepPane, provider, sessionCwd);
      throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    }
    if (started.code !== 0) {
      if (startup.paneRef) await releaseOpenedPane(startup.paneRef, false, provider, sessionCwd);
      throw new Error(started.stderr.trim() || 'perch start --native failed');
    }
    const paneRef = startup.paneRef;
    if (!paneRef) throw new Error('Invalid native startup response');
    let discoveredId;
    try {
      discoveredId = await waitForProcessSession(provider, paneRef, receiptPid(startup.parsed), discoverMs, signal);
    } catch (error) {
      await releaseOpenedPane(paneRef, keepPane, provider, sessionCwd);
      throw error;
    }
    if (!discoveredId) {
      const released = await releaseOpenedPane(paneRef, keepPane, provider, sessionCwd);
      const seconds = Math.round(discoverMs / 1000);
      if (keepPane) throw new Error(`Native ${provider} session did not register in time (${seconds}s). The prompt may already be running; pane ${JSON.stringify(paneRef)} was left open.${released.pendingId ? ` pending ${released.pendingId}` : ''}`);
      throw new Error(released.closed
        ? `Native ${provider} pane opened, but no controllable session registered in time (${seconds}s). Orphan pane closed.`
        : `Native ${provider} pane opened, but no controllable session registered in time (${seconds}s). Orphan pane could not be closed; pane ${JSON.stringify(paneRef)} may still be open.`);
    }
    validId(discoveredId);
    if (owned.has(discoveredId) || ownedNative.has(discoveredId)) {
      const closed = await closePane(paneRef) === true;
      throw new Error(closed ? 'Native session ID is already owned; refusing rebind' : `Native session ID is already owned; refusing rebind. Pane ${JSON.stringify(paneRef)} could not be closed.`);
    }
    if (paneRef.backend === 'tern') rightPaneStack.push({ id: paneRef.id, sessionId: discoveredId });
    ownedNative.set(discoveredId, {
      provider,
      pane: paneRef,
      cwd: sessionCwd,
      closed: false,
      pending: false,
      pendingPrefix: promptText === undefined
        ? { cwd: sessionCwd, role: roleCfg?.name, ...(skills !== undefined ? { skills: [...skills] } : {}) }
        : null,
    });
    return {
      id: discoveredId,
      provider,
      mode: 'native',
      ...(roleCfg ? { role: roleCfg.name } : {}),
      ...skillReceiptMeta(resolvedSkills),
      pane: paneRef,
    };
  }


  // 1. 解析角色和提示词；2. 原生启动不进入托管私有入口；3. 整段发现都放在窗格锁里。
  async function startNative(args, signal) {
    if (!args.provider && !args.role) throw new Error('provider or role is required');
    for (const key of ['role', 'cwd', 'model', 'executable']) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim() || args[key].includes('\0'))) throw new Error(`${key} must be a non-empty string`);
    }
    const sessionCwd = typeof args.cwd !== 'string' ? runtimeCwd : isAbsolute(args.cwd) ? args.cwd : resolve(runtimeCwd, args.cwd);
    const { config, roleCfg, resolvedSkills } = resolveStartConfig(args, sessionCwd);
    let promptText;
    if (args.prompt !== undefined) {
      if (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.includes('\0') || Buffer.byteLength(args.prompt) > 65536) throw new Error('prompt must be non-empty and at most 64 KiB without NUL');
      promptText = roleCfg ? args.prompt : buildWorkerPrompt(args.prompt, config, roleCfg, undefined, { resolvedSkills });
      if (!promptText.trim() || promptText.includes('\0')) throw new Error('prompt must be non-empty and at most 64 KiB without NUL');
    }
    const provider = args.provider ?? roleCfg?.provider;
    if (!providers.has(provider)) throw new Error('Unsupported provider');
    if (!['omp', 'agy'].includes(provider)) throw new Error('native panes support only omp and agy');
    if (args.provider && roleCfg && args.provider !== roleCfg.provider) throw new Error(`Provider "${args.provider}" conflicts with role "${args.role}" provider "${roleCfg.provider}"`);
    if (owned.size + ownedNative.size + starting >= 128) throw new Error('Managed session ownership limit reached');
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    starting++;
    try {
      return await withNativeLaunchLock(async () => {
        if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
        return launchNativePane({ args, provider, roleCfg, resolvedSkills, sessionCwd, promptText, signal });
      });
    } finally { starting--; }
  }

  // 原生 AGY 的 steer 在进入 CLI 前拒绝；其他原生会话仍把 --steer 交给主线。
  async function sendNative(args, signal) {
    const row = heldLiveNative(args.id);
    if (typeof args.text !== 'string' || !args.text.trim() || args.text.includes('\0') || Buffer.byteLength(args.text) > 65536) throw new Error('text must be non-empty and at most 64 KiB without NUL');
    if (args.steer !== undefined && typeof args.steer !== 'boolean') throw new Error('steer must be a boolean');
    if (args.steer === true && row.provider === 'agy') throw new Error('--steer is supported only for OMP, Codex, Claude and managed AGY');
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    const { text: outgoing, consumed, resolvedSkills } = consumePendingPrefix(row, args.text);
    const payload = sendCliPayload(outgoing);
    let result;
    try {
      result = await runOwnedQuery(['send', args.id, '--json', ...(args.steer ? ['--steer'] : []), ...payload.args], 45000, signal, env, payload.input);
    } catch (error) {
      if (signal?.aborted) throw error;
      return { accepted: null, ...skillReceiptMeta(resolvedSkills) };
    }
    const receipt = deliveryReceipt(result) ?? { accepted: null };
    if (receipt.accepted === false && consumed && !row.pendingPrefix) {
      row.pendingPrefix = consumed;
      return receipt;
    }
    return { ...receipt, ...skillReceiptMeta(resolvedSkills) };
  }

  // 等待本连接的原生会话，不附带托管代际参数。
  async function waitNative(args, signal) {
    heldLiveNative(args.id);
    const seconds = waitSeconds(args.timeout);
    const result = await runOwnedQuery(['wait', args.id, '--json', '--timeout', String(seconds)], seconds * 1000 + 15000, signal);
    let data;
    try { data = JSON.parse(result.stdout); } catch { /* 坏回执在下面拒绝 */ }
    if (!result.signal && isObject(data) && data.id === args.id && Object.hasOwn(waitCodes, data.status) && waitCodes[data.status] === result.code) return data;
    throw new Error(result.stderr.trim() || 'perch wait failed');
  }

  // 读取本连接原生会话的历史。已关闭 ID 不能改走公开历史。
  async function historyNative(args, signal) {
    heldLiveNative(args.id);
    // limit 与 all 的边界由工具入口统一校验。
    const cliArgs = ['history', args.id, '--json', ...(args.all ? ['--all'] : args.limit !== undefined ? ['--limit', String(args.limit)] : [])];
    const result = await runOwnedQuery(cliArgs, 30000, signal);
    if (result.code !== 0 || result.signal) throw new Error(result.stderr.trim() || 'perch history failed');
    const data = JSON.parse(result.stdout);
    if (!Array.isArray(data)) throw new Error('Invalid Perch response');
    return data;
  }

  // 1. 只打到本连接的原生窗格；2. key 不能和文本或 enter 同时使用；3. 参数对齐主线 input。
  async function inputNative(args, signal) {
    heldLiveNative(args.id);
    let cliArgs;
    if (args.key !== undefined) {
      if (typeof args.key !== 'string' || !supportedTerminalKeys.includes(args.key.toLowerCase())) throw new Error('key must be a supported terminal key');
      if (args.text !== undefined || args.enter !== undefined) throw new Error('key cannot be combined with text or enter');
      cliArgs = ['input', args.id, '--key', args.key.toLowerCase(), '--json'];
    } else {
      if (typeof args.text !== 'string' || !args.text || Buffer.byteLength(args.text) > 64 * 1024 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(args.text)) {
        throw new Error('input requires nonempty single-line text without control characters (maximum 64 KiB)');
      }
      if (args.enter !== undefined && typeof args.enter !== 'boolean') throw new Error('enter must be a boolean');
      cliArgs = ['input', args.id, '--json', ...(args.enter ? ['--enter'] : []), '--', args.text];
    }
    let result;
    try { result = await runOwnedQuery(cliArgs, 15000, signal); }
    catch (error) {
      if (signal?.aborted) throw error;
      return { accepted: null };
    }
    return deliveryReceipt(result) ?? { accepted: null };
  }

  // 1. 校验 force 参数；2. 非挂起原生窗格未显式传 force 时检查 liveStatus，仍在 running 则拒杀；3. 关闭本连接打开的窗格。
  async function closeNative(args, signal) {
    if (args.force !== undefined && typeof args.force !== 'boolean') throw new Error('force must be a boolean');
    const row = heldNative(args.id);
    if (!row.pending && args.force !== true) {
      const liveRows = await listProviderSessions(row.provider, signal).catch(() => []);
      const live = liveRows.find(entry => entry?.id === args.id);
      if (live?.status === 'running') {
        throw new Error(`Session ${args.id} is still running (liveStatus: running); inspect it or pass force: true to close it.`);
      }
    }
    const paneClosed = row.pane ? await closePane(row.pane) === true : false;
    if (!paneClosed) throw new Error(`Pane close failed; pane ${JSON.stringify(row.pane)} may still be open.`);
    removePaneFromStack(args.id);
    row.closed = true;
    row.pane = undefined;
    return { id: args.id, closed: true };
  }


  // 1. 按启动目录加载角色配置并组装提示词与预加载技能；2. 用既有 send 参数投递；3. 取消、超限或传输不确定时只返回回执，不关闭已启动会话。
  async function deliverStartPrompt(identity, args, signal, resolvedSkills) {
    const cwd = typeof args.cwd !== 'string' ? runtimeCwd : isAbsolute(args.cwd) ? args.cwd : resolve(runtimeCwd, args.cwd);
    const config = loadPerchConfig({ cwd, env });
    if (typeof args.role === 'string' && !Object.hasOwn(config.roles, args.role)) throw new Error(`Unknown role: ${args.role}`);
    const roleCfg = typeof args.role === 'string' ? config.roles[args.role] : undefined;
    const skills = resolvedSkills ?? resolveWorkerSkills({ config, roleCfg, skills: args.skills, cwd, env });
    const text = buildWorkerPrompt(args.prompt, config, roleCfg, undefined, { resolvedSkills: skills });
    if (!text.trim() || text.includes('\0') || Buffer.byteLength(text) > 256 * 1024) return false;
    if (shuttingDown || signal?.aborted) return null;
    const sendPayload = sendCliPayload(text);
    let result;
    try {
      result = await runCli(
        ['--perch-internal-managed', JSON.stringify(identity), 'send', identity.id, '--json', ...sendPayload.args],
        { timeoutMs: 45000, env, signal, cwd: runtimeCwd, ...(sendPayload.input === undefined ? {} : { input: sendPayload.input }) },
      );
    } catch { return null; }
    let payload;
    try { payload = JSON.parse(result.stdout); } catch {}
    if (!result.signal && isObject(payload) && [true, false, null].includes(payload.accepted) && (payload.accepted === true ? result.code === 0 : result.code === 1)) return payload.accepted;
    return null;
  }

  // 1. 只用启动回执中的代际；2. 通过 CLI 私有入口传递；3. 保留投递不确定性。
  async function managedTool(name, args, signal) {
    let cliArgs, identity, timeoutMs = 45000, startSessionCwd, startSkills = null, consumedPrefix = null, consumedSkills = null, sendEntry = null, sendInput;
    if (name === 'perch_start') {
      if (args.provider !== undefined && !providers.has(args.provider)) throw new Error('Unsupported provider');
      if (!args.provider && !args.role) throw new Error('provider or role is required');
      for (const key of ['role', 'cwd', 'model', 'executable']) {
        if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim() || args[key].includes('\0'))) throw new Error(`${key} must be a non-empty string`);
      }
      if (args.prompt !== undefined && (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.includes('\0') || Buffer.byteLength(args.prompt) > 65536)) throw new Error('prompt must be non-empty and at most 64 KiB without NUL');
      if (validateNativePaneOptions(args)) throw new Error('pane options require native: true');
      startSessionCwd = typeof args.cwd !== 'string' ? runtimeCwd : isAbsolute(args.cwd) ? args.cwd : resolve(runtimeCwd, args.cwd);
      startSkills = resolveStartConfig(args, startSessionCwd).resolvedSkills;
      if (owned.size + ownedNative.size + starting >= 128) throw new Error('Managed session ownership limit reached');
      identity = null;
      cliArgs = ['start', ...(args.provider ? [args.provider] : []), '--json'];
      for (const key of ['role', 'cwd', 'model', 'executable']) if (args[key] !== undefined) cliArgs.push(`--${key}=${args[key]}`);
    } else {
      identity = held(args.id);
      cliArgs = [name.slice(6), args.id, '--json'];
      if (name === 'perch_send') {
        if (typeof args.text !== 'string' || !args.text.trim() || args.text.includes('\0') || Buffer.byteLength(args.text) > 65536) throw new Error('text must be non-empty and at most 64 KiB without NUL');
        if (args.steer !== undefined && typeof args.steer !== 'boolean') throw new Error('steer must be a boolean');
      } else if (name === 'perch_wait') {
        const seconds = waitSeconds(args.timeout);
        cliArgs.push('--timeout', String(seconds));
        timeoutMs = seconds * 1000 + 15000;
      } else if (name === 'perch_history') {
        cliArgs.push(...(args.all ? ['--all'] : args.limit !== undefined ? ['--limit', String(args.limit)] : []));
      } else if (name === 'perch_close') {
        if (args.force !== undefined && typeof args.force !== 'boolean') throw new Error('force must be a boolean');
        // 托管会话默认沿用既有 MCP 契约允许中断关闭；显式传 force: false 时启用运行态拒杀保护。
        if (args.force !== false) cliArgs.push('--force');
      }
    }
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    if (name === 'perch_send') {
      sendEntry = owned.get(args.id);
      const prepared = consumePendingPrefix(sendEntry, args.text);
      consumedPrefix = prepared.consumed;
      consumedSkills = prepared.resolvedSkills;
      const sendPayload = sendCliPayload(prepared.text);
      sendInput = sendPayload.input;
      cliArgs.push(...(args.steer ? ['--steer'] : []), ...sendPayload.args);
    }
    queryCount++;
    if (name === 'perch_start') starting++;
    try {
      let result;
      try { result = await runCli(['--perch-internal-managed', JSON.stringify(identity), ...cliArgs], { timeoutMs, env, signal, cwd: runtimeCwd, ...(sendInput === undefined ? {} : { input: sendInput }) }); }
      catch (error) { if (name === 'perch_send' && !signal?.aborted) return { accepted: null, ...skillReceiptMeta(consumedSkills) }; throw error; }
      let data;
      try { data = JSON.parse(result.stdout); } catch {}
      if (name === 'perch_send') {
        const receipt = deliveryReceipt(result) ?? { accepted: null };
        if (receipt.accepted === false && consumedPrefix && sendEntry && !sendEntry.pendingPrefix) {
          sendEntry.pendingPrefix = consumedPrefix;
          return receipt;
        }
        return { ...receipt, ...skillReceiptMeta(consumedSkills) };
      }
      if (name === 'perch_wait' && !result.signal && isObject(data) && data.id === args.id && Object.hasOwn(waitCodes, data.status) && waitCodes[data.status] === result.code) return data;
      if (result.code !== 0 || result.signal) throw new Error(result.stderr.trim() || `perch ${cliArgs[0]} failed`);
      if (name === 'perch_start') {
        if (!isObject(data) || !providers.has(data.provider) || !isObject(data._identity) || data._identity.id !== data.id || typeof data._identity.generation !== 'string' || !data._identity.generation) throw new Error('Invalid managed startup identity');
        validId(data.id);
        if (owned.has(data.id) || ownedNative.has(data.id)) {
          if (owned.get(data.id)?.identity.generation === data._identity.generation) throw new Error('Managed ID is already owned; refusing repeated startup receipt');
          // 只关闭刚返回的代际，绝不使用旧持有者或按 ID 无条件关闭。
          const cleanup = await runCli(['--perch-internal-managed', JSON.stringify(data._identity), 'close', data.id, '--force', '--json'], { timeoutMs: 15000, env, cwd: runtimeCwd });
          throw new Error(`Managed ID is already owned; replacement ${cleanup.code === 0 ? 'closed' : 'cleanup failed'}`);
        }
        owned.set(data.id, {
          identity: data._identity,
          closed: false,
          pendingPrefix: args.prompt === undefined
            ? { cwd: startSessionCwd, role: args.role, ...(args.skills !== undefined ? { skills: [...args.skills] } : {}) }
            : null,
        });
        const { _identity, ...publicResult } = data;
        if (args.prompt === undefined) return { ...publicResult, ...skillReceiptMeta(startSkills) };
        const accepted = await deliverStartPrompt(_identity, args, signal, startSkills);
        return { ...publicResult, ...(accepted === false ? {} : skillReceiptMeta(startSkills)), accepted };
      }
      if (name === 'perch_close') {
        if (data?.id !== args.id || data.closed !== true) throw new Error('Invalid managed close response');
        owned.get(args.id).closed = true;
      } else if (name === 'perch_history' ? !Array.isArray(data) : true) throw new Error('Invalid managed response');
      return data;
    } finally { queryCount--; if (name === 'perch_start') starting--; }
  }

  // 1. 先确认每个 ID 都属于本连接；2. 并行等到各项自己结束；3. 失败或取消只记录该 ID，不关闭仍在运行的会话。
  async function waitAll(args, signal) {
    const seconds = waitSeconds(args.timeout);
    if (!Array.isArray(args.ids) || !args.ids.length || args.ids.length > MAX_QUERIES || new Set(args.ids).size !== args.ids.length) throw new Error('ids must contain 1 to 8 unique owned session IDs');
    const kinds = args.ids.map(id => ({ id, kind: requireOwned(id) }));
    return Promise.all(kinds.map(async ({ id, kind }) => {
      try {
        return kind === 'native'
          ? await waitNative({ id, timeout: seconds }, signal)
          : await managedTool('perch_wait', { id, timeout: seconds }, signal);
      }
      catch (error) {
        const aborted = signal?.aborted || shuttingDown || error?.name === 'AbortError';
        return { id, status: aborted ? 'interrupted' : 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  // 1. 校验完成后再占用并发槽；2. 与只读查询共用取消和上限；3. 只返回对象 JSON。
  async function runDebate(args, signal) {
    const { cliArgs, input } = debateCommand(args);
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    try {
      const result = await runCli(cliArgs, { timeoutMs: 15000, env, signal, cwd: runtimeCwd, ...(input === undefined ? {} : { input }) });
      if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
      if (result.code !== 0 || result.signal) throw new Error(result.stderr.trim() || result.stdout.trim() || 'perch debate failed');
      let data;
      try { data = JSON.parse(result.stdout); } catch { throw new Error('Invalid Perch response'); }
      if (!isObject(data)) throw new Error('Invalid Perch response');
      return data;
    } finally { queryCount--; }
  }

  async function callTool(name, args = {}, signal) {
    if (!isObject(args)) throw new Error('Tool arguments must be an object');
    const tool = tools.find(entry => entry.name === name);
    if (!tool) throw new Error(`Unknown MCP tool: ${name}`);
    if (Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) throw new Error('Unsupported tool argument');
    if (name === 'perch_wait_all') return waitAll(args, signal);
    if (name === 'perch_debate') return runDebate(args, signal);
    if (name === 'perch_input') return inputNative(args, signal);
    if (name === 'perch_start') return validateNativePaneOptions(args) ? startNative(args, signal) : managedTool(name, args, signal);
    if (['perch_send', 'perch_wait', 'perch_close'].includes(name)) {
      const kind = ownedKind(args.id);
      if (kind === 'native' || kind === 'pending') {
        if (name === 'perch_send') return sendNative(args, signal);
        if (name === 'perch_wait') return waitNative(args, signal);
        return closeNative(args, signal);
      }
      return managedTool(name, args, signal);
    }
    let cliArgs, timeoutMs;
    if (name === 'perch_roles') {
      if (args.cwd !== undefined && (typeof args.cwd !== 'string' || !args.cwd || args.cwd.includes('\0'))) throw new Error('cwd must be a non-empty path');
      cliArgs = ['roles', `--cwd=${args.cwd ?? '.'}`, '--json'];
      timeoutMs = 15000;
    } else if (name === 'perch_list') {
      if (args.provider !== undefined && !providers.has(args.provider)) throw new Error('Unsupported provider');
      cliArgs = ['list', '--json', ...(args.provider ? ['--provider', args.provider] : [])];
      timeoutMs = 15000;
    } else {
      if (typeof args.id !== 'string' || !args.id.trim() || args.id.startsWith('-') || /[\x00-\x1f\x7f]/.test(args.id)) throw new Error('id must be a valid session ID');
      if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 500)) throw new Error('limit must be between 1 and 500');
      if (args.all !== undefined && typeof args.all !== 'boolean') throw new Error('all must be a boolean');
      if (args.all && args.limit !== undefined) throw new Error('all and limit cannot be combined');
      const historyKind = ownedKind(args.id);
      if (historyKind === 'managed') return managedTool(name, args, signal);
      if (historyKind === 'native' || historyKind === 'pending') return historyNative(args, signal);
      // 已关闭的 ID 不能改走公开历史，否则会绕过本连接的所有权墓碑。
      if (historyKind === 'closed') throw new Error('Session is not owned by this MCP connection or is closed');
      cliArgs = ['history', args.id, '--json', ...(args.all ? ['--all'] : args.limit !== undefined ? ['--limit', String(args.limit)] : [])];
      timeoutMs = 30000;
    }
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    try {
      const result = await runCli(cliArgs, { timeoutMs, env, signal, cwd: runtimeCwd });
      if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
      if (name === 'perch_list' && result.code === 1 && !result.signal) {
        let sessions;
        try { sessions = JSON.parse(result.stdout); } catch {}
        if (Array.isArray(sessions)) return { incomplete: true, sessions, error: 'Session discovery incomplete; one or more providers failed.' };
      }
      if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `perch ${cliArgs[0]} failed`);
      const data = JSON.parse(result.stdout);
      if (name === 'perch_roles' ? !isObject(data) || !Array.isArray(data.roles) : !Array.isArray(data)) throw new Error('Invalid Perch response');
      return data;
    } finally { queryCount--; }
  }

  // 通过原有有界查询通道读取渲染结果，共享并发、取消及进程回收约束。
  async function readSystem(signal) {
    if (shuttingDown || signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
    if (queryCount >= MAX_QUERIES) throw new Error('Perch query concurrency limit reached');
    queryCount++;
    try {
      const result = await runCli(['--perch-internal-system'], { timeoutMs: 15000, env, signal, cwd: runtimeCwd });
      if (signal?.aborted) throw Object.assign(new Error('Query cancelled'), { name: 'AbortError' });
      if (result.code !== 0 || result.signal) throw new Error(result.stderr.trim() || 'Perch system query failed');
      const data = JSON.parse(result.stdout);
      if (!isObject(data) || typeof data.prompt !== 'string') throw new Error('Invalid Perch system response');
      return data.prompt;
    } finally { queryCount--; }
  }

  async function tracked(id, fn) {
    if (active.has(id)) return rpcError(id, -32600, 'Request ID is already active');
    if (shuttingDown) return rpcError(id, -32000, 'MCP connection is closing');
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const response = await fn(controller.signal);
      const keep = isObject(response) && response.keepCancelled === true;
      if (isObject(response)) delete response.keepCancelled;
      if (controller.signal.aborted && !keep) return null;
      return response;
    } catch (error) {
      return controller.signal.aborted ? null : rpcError(id, -32000, error instanceof Error ? error.message : String(error));
    } finally { if (active.get(id) === controller) active.delete(id); }
  }

  async function handleOne(msg) {
    const id = isObject(msg) && Object.hasOwn(msg, 'id') ? msg.id : null;
    if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (id !== null && typeof id !== 'string' && !Number.isSafeInteger(id))) return rpcError(null, -32600, 'Invalid Request');
    const notification = !Object.hasOwn(msg, 'id');
    if (msg.params !== undefined && !isObject(msg.params)) return notification ? null : rpcError(id, -32602, 'Invalid params');
    if (notification) {
      if (msg.method === 'notifications/cancelled') active.get(msg.params?.requestId)?.abort();
      return null;
    }
    try {
      if (msg.method === 'initialize') {
        const requested = msg.params?.protocolVersion;
        const version = ['2024-11-05', '2025-03-26', '2025-06-18'].includes(requested) ? requested : '2025-06-18';
        return { jsonrpc: '2.0', id, result: { protocolVersion: version, capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }, serverInfo: { name: 'perch', version: await getVersion() } } };
      }
      if (msg.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (msg.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
      if (msg.method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [{ uri: 'perch://roles', name: 'Perch Roles', description: 'Configured Perch worker roles', mimeType: 'application/json' }, { uri: 'perch://system', name: 'Perch System', description: 'Rendered Perch system instructions for the working directory', mimeType: 'text/markdown' }] } };
      if (msg.method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      if (msg.method === 'resources/read') {
        if (msg.params?.uri === 'perch://system') return tracked(id, async signal => ({ jsonrpc: '2.0', id, result: { contents: [{ uri: 'perch://system', mimeType: 'text/markdown', text: await readSystem(signal) }] } }));
        if (msg.params?.uri !== 'perch://roles') return rpcError(id, -32002, `Unknown resource: ${msg.params?.uri}`);
        return tracked(id, async signal => ({ jsonrpc: '2.0', id, result: { contents: [{ uri: 'perch://roles', mimeType: 'application/json', text: JSON.stringify(await callTool('perch_roles', {}, signal), null, 2) }] } }));
      }
      if (msg.method === 'tools/call') {
        if (!tools.some(entry => entry.name === msg.params?.name) || (Object.hasOwn(msg.params ?? {}, 'arguments') && !isObject(msg.params.arguments))) return rpcError(id, -32602, 'Unknown tool or invalid arguments');
        return tracked(id, async signal => {
          try {
            const data = await callTool(msg.params.name, msg.params.arguments ?? {}, signal);
            const keepCancelled = signal.aborted && (msg.params.name === 'perch_wait_all' || (msg.params.name === 'perch_start' && isObject(data) && typeof data.id === 'string'));
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: toolFailed(msg.params.name, data) }, ...(keepCancelled ? { keepCancelled: true } : {}) };
          } catch (error) {
            return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
          }
        });
      }
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
    } catch (error) { return rpcError(id, -32000, error instanceof Error ? error.message : String(error)); }
  }
  async function handleMessage(msg) {
    if (!Array.isArray(msg)) return handleOne(msg);
    if (!msg.length) return rpcError(null, -32600, 'Invalid Request');
    if (msg.length > MAX_BATCH) return rpcError(null, -32600, `Batch item limit is ${MAX_BATCH}`);
    const responses = (await Promise.all(msg.map(handleOne))).filter(response => response !== null);
    return responses.length ? responses : null;
  }
  return { callTool, handleMessage, shutdown };
}

export async function runMcpStdio({ input = process.stdin, output = process.stdout, env = process.env, cwd = process.cwd(), runCli } = {}) {
  const runtime = createMcpRuntime({ env, cwd, ...(runCli ? { runCli } : {}) });
  let buffer = Buffer.alloc(0), stopped = false, ended = false, blocked = false, draining = false, reading = false, queuedBytes = 0, stallTimer;
  const pending = new Set(), queue = [];
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const close = () => { if (stopped) return; stopped = true; clearTimeout(stallTimer); runtime.shutdown(); input.destroy(); output.destroy(); output.unref?.(); finish(); };
  const frame = (body, header) => header ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : `${body}\n`;
  const replacement = response => Array.isArray(response)
    ? response.map(item => rpcError(item.id, -32000, 'Response exceeds output buffer limit'))
    : rpcError(response.id, -32000, 'Response exceeds output buffer limit');
  const finish = () => { if ((ended || stopped) && !pending.size && (!queue.length || stopped) && (!buffer.length || stopped) && (!blocked || stopped)) resolveDone(); };
  const pump = () => {
    if (!blocked && !stopped) {
      drain();
      finishEnd();
      if (!ended) readInput();
    }
    while (!blocked && queue.length && !stopped) {
      const item = queue[0];
      const chunk = item.wire.subarray(item.offset, item.offset + 1024);
      item.offset += chunk.length;
      queuedBytes -= chunk.length;
      if (item.offset === item.wire.length) queue.shift();
      blocked = true;
      stallTimer = setTimeout(close, 5000);
      stallTimer.unref?.();
      output.write(chunk, error => {
        clearTimeout(stallTimer);
        if (error) { close(); return; }
        blocked = false;
        pump();
      });
    }
    finish();
  };
  const write = (response, header) => {
    if (stopped) return;
    let wire = frame(JSON.stringify(response), header), bytes = Buffer.byteLength(wire);
    if (bytes + queuedBytes > MAX_QUEUED - MAX_REQUEST) {
      wire = frame(JSON.stringify(replacement(response)), header);
      bytes = Buffer.byteLength(wire);
    }
    if (bytes + queuedBytes > MAX_QUEUED) { close(); return; }
    queue.push({ wire: Buffer.from(wire), offset: 0 });
    queuedBytes += bytes;
    pump();
  };
  const dispatch = (body, header) => {
    let msg;
    try { msg = JSON.parse(body); } catch { write(rpcError(null, -32700, 'Parse error'), header); return; }
    const task = runtime.handleMessage(msg).then(response => { if (response) write(response, header); }).finally(() => { pending.delete(task); pump(); });
    pending.add(task);
  };
  const fail = header => {
    ended = true;
    buffer = Buffer.alloc(0);
    runtime.shutdown();
    input.destroy();
    write(rpcError(null, -32700, 'MCP message exceeds size limit or has invalid framing'), header);
  };
  const drain = () => {
    if (draining) return;
    draining = true;
    try {
    while (buffer.length && !stopped && !blocked && pending.size < MAX_FRAMES) {
      let start = 0;
      while (start < buffer.length && [13, 32, 9].includes(buffer[start])) start++;
      if (start > MAX_REQUEST) { fail(false); return; }
      if (start === buffer.length) return;
      if (buffer[start] === 10) { if (start + 1 > MAX_REQUEST) { fail(false); return; } buffer = buffer.subarray(start + 1); continue; }
      const prefix = buffer.subarray(start, start + 15).toString('ascii').toLowerCase();
      if ('content-length:'.startsWith(prefix) && prefix.length < 15) return;
      if (prefix === 'content-length:') {
        const end = buffer.indexOf('\r\n\r\n', start);
        if (end < 0) { if (buffer.length > MAX_HEADER + 3) fail(true); return; }
        if (end > MAX_HEADER) { fail(true); return; }
        const headers = buffer.subarray(start, end).toString('ascii').split('\r\n');
        const lengths = headers.filter(line => /^content-length\s*:/i.test(line));
        const match = lengths.length === 1 ? /^content-length:\s*(\d+)\s*$/i.exec(lengths[0]) : null;
        const len = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(len) || len > MAX_REQUEST) { fail(true); return; }
        const total = end + 4 + len;
        if (buffer.length < total) return;
        const body = buffer.subarray(end + 4, total).toString('utf8');
        buffer = buffer.subarray(total);
        dispatch(body, true);
      } else {
        const end = buffer.indexOf('\n');
        if (end < 0) { if (buffer.length > MAX_REQUEST) fail(false); return; }
        if (end + 1 > MAX_REQUEST) { fail(false); return; }
        const body = buffer.subarray(0, end).toString('utf8').trim();
        buffer = buffer.subarray(end + 1);
        if (body) dispatch(body, false);
      }
    }
    } finally { draining = false; }
  };
  const finishEnd = () => {
    if (!ended || stopped || blocked || draining || pending.size >= MAX_FRAMES || !buffer.length) return;
    const tail = buffer.toString('utf8').trim();
    buffer = Buffer.alloc(0);
    if (/^content-length:/i.test(tail)) write(rpcError(null, -32700, 'Incomplete MCP frame'), true);
    else if (tail) dispatch(tail, false);
  };
  output.once('error', close);
  output.once('close', close);
  const readInput = () => {
    if (reading || stopped || ended) return;
    reading = true;
    try {
      while (!blocked && pending.size < MAX_FRAMES && !stopped && !ended) {
        const available = input.readableLength;
        if (!available) { input.read(0); break; }
        const room = MAX_REQUEST + MAX_HEADER + 4 - buffer.length;
        if (room <= 0) { fail(false); break; }
        const chunk = input.read(Math.min(available, room, 65536));
        if (!chunk) break;
        buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        drain();
      }
      if ((blocked || pending.size >= MAX_FRAMES) && input.readableLength === 0) input.read(0);
    } finally { reading = false; }
    finish();
  };
  input.on('readable', readInput);
  input.once('end', () => {
    ended = true;
    runtime.shutdown();
    drain();
    finishEnd();
    finish();
  });
  input.once('error', close);
  const onTerm = () => { process.exitCode = 143; close(); };
  const onInt = () => { process.exitCode = 130; close(); };
  const ownsStdio = input === process.stdin && output === process.stdout;
  if (ownsStdio) { process.once('SIGTERM', onTerm); process.once('SIGINT', onInt); }
  try { await done; } finally {
    if (ownsStdio) { process.removeListener('SIGTERM', onTerm); process.removeListener('SIGINT', onInt); }
  }
  return { closed: stopped };
}
