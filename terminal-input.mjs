import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
// Without extended-key negotiation backends can collapse Ctrl+Enter into Enter.
const ctrlEnter = '\x1b[13;5u';
const keys = {
  enter: ['Enter', 'Enter', 'enter'],
  escape: ['Escape', 'Escape', 'esc'],
  tab: ['Tab', 'Tab', 'tab'],
  backspace: ['Backspace', 'BSpace', 'backspace'],
  up: ['ArrowUp', 'Up', 'up'],
  down: ['ArrowDown', 'Down', 'down'],
  left: ['ArrowLeft', 'Left', 'left'],
  right: ['ArrowRight', 'Right', 'right'],
  'ctrl+q': ['Ctrl+q', 'C-q', 'ctrl+q'],
  'ctrl+enter': [ctrlEnter, ctrlEnter, ctrlEnter],
};
export const supportedTerminalKeys = Object.freeze(Object.keys(keys));

async function command(file, args, options = {}) {
  const { stdout } = await exec(file, args, {
    timeout: options.timeout ?? 2500,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  return stdout;
}

function ternWindowArgs(windowKey) {
  return typeof windowKey === 'string' ? ['--window', windowKey] : [];
}

function normalizeTernAgent(agent) {
  if (!agent || typeof agent !== 'object') return null;
  if (!Number.isSafeInteger(agent.pane) || agent.pane <= 0) return null;
  if (!Number.isSafeInteger(agent.pid) || agent.pid <= 0) return null;
  return agent;
}

export async function ternAgents() {
  try {
    const data = JSON.parse(await command('tern', ['agents', '--all-windows', '--json']));
    return Array.isArray(data) ? data.map(normalizeTernAgent).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export async function ternAgentTranscript(paneId, windowKey, limit = 20) {
  const requested = limit === Infinity ? 1000 : Math.min(1000, Math.max(limit * 4, 50));
  const raw = await command('tern', ['agents', 'transcript', String(paneId), '--last', String(requested), ...ternWindowArgs(windowKey), '--json'], { timeout: 10000 });
  const data = JSON.parse(raw);
  if (!Array.isArray(data)) throw Error('invalid Tern transcript');
  return data
    .filter(item => item && (item.role === 'user' || item.role === 'assistant') && typeof item.text === 'string' && item.text.trim())
    .map(item => ({ role: item.role, text: item.text.trim() }));
}

export async function ternAgentWait(paneId, windowKey, timeoutSeconds = 30) {
  const seconds = Math.max(1, Math.min(3600, Math.ceil(timeoutSeconds)));
  let raw;
  try {
    raw = await command('tern', ['agents', 'wait', String(paneId), '--timeout', String(seconds), ...ternWindowArgs(windowKey), '--json'], { timeout: (seconds + 10) * 1000 });
  } catch (error) {
    if (error?.code === 124) return { status: 'timeout' };
    return { status: 'interrupted', error: 'Antigravity CLI stopped unexpectedly' };
  }
  let agent;
  try { agent = JSON.parse(raw); } catch { return { status: 'interrupted', error: 'Invalid Tern wait response' }; }
  if (!agent || typeof agent !== 'object') return { status: 'interrupted', error: 'Invalid Tern wait response' };
  if (agent.alive === false || agent.state === 'exited') return { status: 'interrupted', error: 'Antigravity CLI stopped unexpectedly' };
  if (agent.delivery_error) return { status: 'failed', error: String(agent.delivery_error) };
  if (agent.state === 'waiting_input') return { status: 'needs_input' };
  if (agent.state === 'idle') return { status: 'completed' };
  return { status: 'timeout' };
}

export async function sendTernPaneInput({ paneId, windowKey, mode, text, enter, confirm, lang, trackDelivery = false }) {
  const tr = (en, zh) => lang === 'zh' ? zh : en;
  let attempted = false;
  try {
    const id = String(paneId ?? '');
    if (!/^[1-9]\d*$/u.test(id) || typeof confirm !== 'function' || !['text', 'key'].includes(mode)) throw Error('invalid request');
    const key = mode === 'key' && typeof text === 'string' && Object.hasOwn(keys, text.toLowerCase()) ? keys[text.toLowerCase()] : null;
    if (mode === 'key' && !key) throw Error('invalid key');
    const windowArgs = ternWindowArgs(windowKey);
    const mutate = async (kind, value) => {
      await confirm();
      attempted = true;
      await command('tern', ['send', ...windowArgs, id, kind === 'text' ? 'text' : 'keys', value]);
    };
    if (mode === 'text') {
      await mutate('text', text);
      if (enter) await mutate('key', keys.enter[0]);
    } else {
      const value = key[0];
      await mutate(value === ctrlEnter ? 'text' : 'key', value);
    }
  } catch (error) {
    if (!attempted) {
      if (error && error.message && /busy|unavailable|identity|cannot/i.test(error.message)) throw error;
    }
    const wrapped = new Error(attempted
      ? tr('Terminal input may have been partially delivered; do not retry automatically.', '终端输入可能已部分送达；请勿自动重试。')
      : tr('Terminal input refused: could not verify the live Tern agent pane.', '终端输入已拒绝：无法验证当前 Tern 智能体窗格。'));
    if (attempted || trackDelivery) wrapped.deliveryUnknown = attempted;
    throw wrapped;
  }
}

async function processInfo(pid) {
  const row = (await command('ps', ['-p', String(pid), '-o', 'pid=,pgid=,tpgid=,tty='])).trim();
  const match = /^(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)$/.exec(row);
  if (!match || Number(match[1]) !== pid || match[4] === '?' || match[4] === '??') throw Error('process unavailable');
  return { pgid: Number(match[2]), tpgid: Number(match[3]), tty: match[4].replace(/^\/dev\//, '') };
}

async function tmuxPanes() {
  const rows = await command('tmux', ['-N', 'list-panes', '-a', '-F', '#{pane_id}|#{pane_pid}|#{pane_tty}|#{pane_dead}|#{pane_in_mode}']);
  return rows.trim().split('\n').filter(Boolean).map(row => {
    const match = /^(%\d+)\|(\d+)\|\/dev\/([^|]+)\|([01])\|([01])$/.exec(row);
    if (!match) throw Error('invalid tmux pane');
    return { id: match[1], pid: Number(match[2]), tty: match[3], dead: match[4] === '1', inMode: match[5] === '1' };
  });
}

// 返回指定 tmux 窗格当前前台进程，而不是窗格后台 pane_pid。
export async function tmuxForegroundPid(paneId) {
  const panes = (await tmuxPanes()).filter(pane => pane.id === String(paneId) && !pane.dead && !pane.inMode);
  if (panes.length !== 1) return undefined;
  const pane = panes[0];
  let owner;
  try { owner = await processInfo(pane.pid); } catch { return undefined; }
  if (owner.tty !== pane.tty || !Number.isSafeInteger(owner.tpgid) || owner.tpgid <= 0) return undefined;
  return owner.tpgid;
}

// 1. 只查调用方给出的那一个窗格；2. 取出它的前台进程号；3. 没有或有多个候选时不猜测。
export async function paneForegroundPid(pane) {
  const id = pane?.id === undefined || pane?.id === null ? '' : String(pane.id);
  if (!id || !['tern', 'tmux', 'herdr'].includes(pane?.backend)) return undefined;
  try {
    if (pane.backend === 'tmux') return await tmuxForegroundPid(id);
    if (pane.backend === 'tern') {
      const data = await ternProcess(id);
      const pid = data.foreground?.pid;
      return String(data.pane) === id && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
    }
    const info = await herdrProcess(id);
    if (!info || info.pane_id !== id || !Array.isArray(info.foreground_processes)) return undefined;
    const pids = info.foreground_processes.map(proc => proc?.pid).filter(pid => Number.isSafeInteger(pid) && pid > 0);
    return pids.length === 1 ? pids[0] : undefined;
  } catch { return undefined; }
}


async function ternSessions() {
  const data = JSON.parse(await command('tern', ['ls', '--json']));
  if (!Array.isArray(data.sessions)) throw Error('invalid Tern listing');
  return data.sessions;
}

function namedTarget(items, name, kind) {
  const matches = items.filter(item => item.name === name);
  if (matches.length > 1) throw Error(`Multiple matching Tern ${kind}`);
  return matches[0];
}

function ternId(id) {
  if (!Number.isSafeInteger(id) || id <= 0) throw Error('Invalid Tern ID');
  return String(id);
}

// 新会话先独立命名，再设置首个标签页。已有标签页只分屏，保留用户的命名。
export async function launchNamedTern({ workspace, tab }, cwd, argv, viewer) {
  const session = namedTarget(await ternSessions(), workspace, 'sessions');
  const existing = session && namedTarget(session.tabs, tab, 'tabs');
  const launch = ['--cwd', cwd, '--keep-open', '--json', '--', ...argv];
  let target;
  if (existing) {
    const block = existing.blocks.find(b => b.focused) ?? existing.blocks[0];
    target = ['split', ternId(block?.id), 'right'];
  } else {
    target = session ? ['new', 'tab', ternId(session.id)] : ['new', 'session', workspace];
  }
  let created;
  try {
    created = JSON.parse(await command('tern', [...target, ...launch], { timeout: 90000 }));
  } catch (error) {
    // execFile 的默认错误包含命令行，避免回显启动提示词。
    throw Error(error.stderr?.trim() || 'Failed to launch Tern pane');
  }
  const id = ternId(created.block);
  try {
    if (!session) await command('tern', ['rename', 'session', ternId(created.session), workspace, '--json']);
    if (!existing) await command('tern', ['rename', 'tab', id, tab, '--json']);
  } catch (error) {
    // 程序已经启动，仍需返回窗格 ID 供调用方登记，避免重复启动。
    console.error(`Tern pane ${id} opened but naming failed: ${error.stderr?.trim() || error.code || 'invalid response'}`);
  }
  if (viewer) {
    const deadline = Date.now() + 30000;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Error(`Timed out waiting for viewer in Tern pane ${id}`);
      const text = await command('tern', ['capture', id, '--surfaces', '--scrollback'], { timeout: remaining });
      if (text.includes('[as-ready]')) break;
      await delay(100);
    }
  }
  return { backend: 'tern', id: created.block };
}

async function ternBlocks() {
  const blocks = [];
  for (const session of await ternSessions()) {
    if (!Array.isArray(session.tabs)) throw Error('invalid Tern listing');
    for (const tab of session.tabs) {
      if (!Array.isArray(tab.blocks)) throw Error('invalid Tern listing');
      for (const block of tab.blocks) {
        if (block.live !== true || !block.program) continue;
        if (!Number.isSafeInteger(block.id) || block.id <= 0) throw Error('invalid Tern block');
        blocks.push(String(block.id));
      }
    }
  }
  return blocks;
}

async function ternProcess(id) {
  const data = JSON.parse(await command('tern', ['process', id, '--json']));
  if (String(data.pane) !== id || (data.foreground !== null && !Number.isSafeInteger(data.foreground?.pid))) throw Error('invalid Tern process');
  return data;
}

async function herdrPanes() {
  const data = JSON.parse(await command('herdr', ['pane', 'list']));
  const panes = data?.result?.panes;
  if (!Array.isArray(panes)) throw Error('invalid Herdr listing');
  return panes.map(pane => {
    if (typeof pane?.pane_id !== 'string' || !pane.pane_id) throw Error('invalid Herdr pane');
    return pane.pane_id;
  });
}

async function herdrProcess(id) {
  const data = JSON.parse(await command('herdr', ['pane', 'process-info', '--pane', id]));
  const info = data?.result?.process_info;
  if (!info || info.pane_id !== id || !Array.isArray(info.foreground_processes)) throw Error('invalid Herdr process');
  return info;
}

function herdrMatches(info, pid, pgid) {
  return info.foreground_process_group_id === pgid && info.foreground_processes.some(proc => proc?.pid === pid);
}

async function findTarget(pid) {
  const process = await processInfo(pid);
  if (process.pgid <= 0 || process.pgid !== process.tpgid) throw Error('not foreground');
  let panes;
  try { panes = await tmuxPanes(); } catch { panes = []; }
  const matching = panes.filter(pane => pane.tty === process.tty);
  if (matching.length) {
    if (matching.length !== 1) throw Error('ambiguous tmux pane');
    if (pid !== process.tpgid) throw Error('tmux foreground is not the target process');
    const pane = matching[0];
    if (pane.dead || pane.inMode) throw Error('tmux pane unavailable');
    const owner = await processInfo(pane.pid);
    if (owner.tty !== pane.tty || owner.tpgid !== process.pgid) throw Error('tmux pane mismatch');
    return { backend: 'tmux', id: pane.id, panePid: pane.pid, tty: pane.tty };
  }
  let blocks;
  try { blocks = await ternBlocks(); } catch { blocks = null; }
  if (blocks) {
    const results = await Promise.all(blocks.map(async id => ({ id, process: await ternProcess(id) })));
    const found = results.filter(row => row.process.foreground?.pid === pid);
    if (found.length === 1) return { backend: 'tern', id: found[0].id };
    if (found.length > 1) throw Error('Tern block ambiguous');
  }
  const herdrIds = await herdrPanes();
  const herdrResults = await Promise.all(herdrIds.map(async id => ({ id, info: await herdrProcess(id) })));
  const herdrFound = herdrResults.filter(row => herdrMatches(row.info, pid, process.pgid));
  if (herdrFound.length !== 1) throw Error('Terminal pane unavailable or ambiguous');
  return { backend: 'herdr', id: herdrFound[0].id };
}

async function recheck(target, pid) {
  const process = await processInfo(pid);
  if (process.pgid <= 0 || process.pgid !== process.tpgid) throw Error('not foreground');
  if (target.backend === 'tern') {
    if ((await ternProcess(target.id)).foreground?.pid !== pid) throw Error('foreground changed');
    return;
  }
  if (target.backend === 'herdr') {
    if (!herdrMatches(await herdrProcess(target.id), pid, process.pgid)) throw Error('Herdr foreground changed');
    return;
  }
  if (pid !== process.tpgid) throw Error('tmux foreground is not the target process');
  const panes = (await tmuxPanes()).filter(pane => pane.id === target.id || pane.tty === target.tty);
  if (panes.length !== 1) throw Error('tmux pane changed');
  const pane = panes[0];
  if (pane.id !== target.id || pane.pid !== target.panePid || pane.tty !== target.tty || pane.tty !== process.tty || pane.dead || pane.inMode) throw Error('tmux pane changed');
  const owner = await processInfo(pane.pid);
  if (owner.tty !== pane.tty || owner.tpgid !== process.pgid) throw Error('tmux foreground changed');
}

function keyIndex(backend) {
  return backend === 'tern' ? 0 : backend === 'tmux' ? 1 : 2;
}

// Success means the terminal acknowledged input, not that the application accepted it.
export async function sendTerminalInput({ pid, mode, text, enter, confirm, lang, trackDelivery = false }) {
  const tr = (en, zh) => lang === 'zh' ? zh : en;
  let attempted = false;
  try {
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof confirm !== 'function' || !['text', 'key'].includes(mode)) throw Error('invalid request');
    const key = mode === 'key' && typeof text === 'string' && Object.hasOwn(keys, text.toLowerCase()) ? keys[text.toLowerCase()] : null;
    if (mode === 'key' && !key) throw Error('invalid key');
    const target = await findTarget(pid);
    const mutate = async (kind, value) => {
      await recheck(target, pid);
      await confirm();
      // Tern/Herdr 没有与前台 PID 原子绑定的写入接口；最后一次检查后仍存在切换窗口。
      attempted = true;
      if (target.backend === 'tern') await command('tern', ['send', target.id, kind === 'text' ? 'text' : 'keys', value]);
      else if (target.backend === 'herdr') await command('herdr', ['pane', kind === 'text' ? 'send-text' : 'send-keys', target.id, value]);
      else if (kind === 'text') await command('tmux', ['-N', 'send-keys', '-t', target.id, '-l', '--', value]);
      else await command('tmux', ['-N', 'send-keys', '-t', target.id, value]);
    };
    const idx = keyIndex(target.backend);
    if (mode === 'text') {
      await mutate('text', text);
      if (enter) await mutate('key', keys.enter[idx]);
    } else {
      const value = key[idx];
      await mutate(value === ctrlEnter ? 'text' : 'key', value);
    }
  } catch {
    const error = new Error(attempted
      ? tr('Terminal input may have been partially delivered; do not retry automatically.', '终端输入可能已部分送达；请勿自动重试。')
      : tr('Terminal input refused: could not verify the live foreground session.', '终端输入已拒绝：无法验证当前前台会话。'));
    // AGY 需要明确的未写入证明以撤销预留；其他调用者保留原有错误字段形态。
    if (attempted || trackDelivery) error.deliveryUnknown = attempted;
    throw error;
  }
}
