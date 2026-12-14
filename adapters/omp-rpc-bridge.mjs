import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeHandoff } from './launch.mjs';
import { privateStartupGroup, startupChildAvailable } from './processes.mjs';

const uid = process.getuid();
const socketDir = `/tmp/agent-session-${uid}`;
const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
const stateDir = join(stateHome, 'agent-session');
// Constructed by the OMP adapter; never accept launch arguments over the session socket.
const startupArgs = process.argv.slice(2);
const resuming = startupArgs[0] === '--resume';
const savedPath = resuming ? startupArgs[1] : undefined;
const savedId = resuming ? startupArgs.pop() : undefined;
let child, server, socketPath, identity, sessionId, sessionFile;
let pendingRolePrefix = process.env.PERCH_PENDING_ROLE_PREFIX;
delete process.env.PERCH_PENDING_ROLE_PREFIX;
let ready = false, stopped = false, invalid = false, active = null, latest = null;
let startupGroupOwned = false, startupFailed = false, serverBound = false, serverListening = false, serverClosed = false;
let chunked = null;
const pending = new Map();
const pendingSteers = new Set();
const unclaimedConnections = new Set();
const activeConnections = new Set();
let closeRequester = null;
let socketCleanup = null;
let steerGeneration = 0;

function cleanupSocket() {
  if (!socketPath) return Promise.resolve();
  return (socketCleanup ??= unlink(socketPath).catch(() => {}));
}

function destroyOtherConnections(except = null) {
  for (const conn of activeConnections) {
    if (conn !== except) conn.destroy();
  }
}
const decoder = new TextDecoder('utf-8', { fatal: true });
const handoff = bridgeHandoff(() => failStartup('OMP startup disconnected'), {
  canAccept: () => !stopped && startupChildAvailable(child) && server?.listening === true,
});
function terminateUnclaimedGroup() {
  if (!handoff.cancelled || handoff.claimed || (handoff.proposed && !handoff.requiresAck) || !startupGroupOwned || !child?.pid || (serverBound && !serverClosed) || !privateStartupGroup()) return;
  try { process.kill(-process.pid, 'SIGKILL'); }
  catch { process.stderr.write('Could not terminate OMP startup process group\n'); }
}

function failStartup(message) {
  if (startupFailed) { terminateUnclaimedGroup(); return; }
  startupFailed = true;
  if (!ready && process.connected) process.send({ ready: false, error: message }, () => {});
  stopped = true;
  child?.kill('SIGKILL');
  child?.stdin.destroy();
  child?.stdout.destroy();
  for (const socket of unclaimedConnections) socket.destroy();
  destroyOtherConnections();
  if (server?.listening) server.close();
  void cleanupSocket();
  process.exitCode = 1;
  terminateUnclaimedGroup();
}

function endTurn(turn, result) {
  if (turn.done) return;
  turn.done = true;
  turn.result = result;
  if (active === turn) active = null;
}

function needsInput(turn) {
  if (!turn || turn.done) return;
  turn.result = { turnId: turn.id, status: 'needs_input' };
}

function rpc(type, fields = {}, id = randomUUID(), timeoutMs) {
  if (stopped || !child?.stdin.writable) return Promise.reject(new Error('OMP RPC process unavailable'));
  const isDelivery = type === 'prompt' || type === 'steer';
  const effectiveTimeout = timeoutMs ?? (isDelivery ? 110000 : 15000);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      const error = new Error(isDelivery ? 'OMP prompt admission timed out; delivery status is unknown' : 'OMP RPC request timed out');
      if (isDelivery) error.deliveryUnknown = true;
      reject(error);
    }, effectiveTimeout);
    timer.unref?.();
    if (type === 'steer') { pendingSteers.add(id); steerGeneration++; }
    pending.set(id, { type, resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n', error => {
      if (!error) return;
      const entry = pending.get(id);
      if (entry) {
        clearTimeout(entry.timer); pending.delete(id);
        const failure = new Error('OMP RPC transport failed; delivery status may be unknown');
        if (isDelivery) failure.deliveryUnknown = true;
        entry.reject(failure);
      }
    });
  });
}

async function checkedState(timeoutMs) {
  if (invalid) throw new Error('OMP session identity changed');
  const state = (await rpc('get_state', {}, randomUUID(), timeoutMs)).data;
  if (!state || state.sessionId !== sessionId || state.sessionFile !== sessionFile) {
    invalid = true;
    if (active) endTurn(active, { turnId: active.id, status: 'failed', error: 'OMP session identity changed' });
    throw new Error('OMP session identity changed');
  }
  return state;
}

async function finishCompleted(turn) {
  if (turn.finalizing || turn.done) return;
  turn.finalizing = true;
  try {
    await checkedState();
    endTurn(turn, { turnId: turn.id, status: 'completed' });
  } catch (error) {
    endTurn(turn, { turnId: turn.id, status: 'failed', error: error.message });
  }
}

function acceptFrame(frame) {
  if (!frame || typeof frame !== 'object') throw new Error('Invalid OMP RPC frame');
  if (frame.type === 'rpc_chunk') {
    if (typeof frame.chunkId !== 'string' || !Number.isSafeInteger(frame.index) || !Number.isSafeInteger(frame.count) || frame.count < 1 || frame.count > 65536 || !Number.isSafeInteger(frame.byteLength) || frame.byteLength < 1 || frame.byteLength > 64 * 1024 * 1024 || typeof frame.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(frame.data)) throw new Error('Invalid OMP RPC chunk');
    if (!chunked) {
      if (frame.index !== 0) throw new Error('Invalid OMP RPC chunk order');
      chunked = { id: frame.chunkId, count: frame.count, length: frame.byteLength, parts: [], size: 0 };
    }
    if (frame.chunkId !== chunked.id || frame.count !== chunked.count || frame.byteLength !== chunked.length || frame.index !== chunked.parts.length) throw new Error('Invalid OMP RPC chunk sequence');
    const part = Buffer.from(frame.data, 'base64');
    chunked.size += part.length;
    if (chunked.size > chunked.length) throw new Error('Invalid OMP RPC chunk size');
    chunked.parts.push(part);
    if (chunked.parts.length === chunked.count) {
      if (chunked.size !== chunked.length) throw new Error('Invalid OMP RPC chunk size');
      const bytes = Buffer.concat(chunked.parts, chunked.size);
      chunked = null;
      acceptFrame(JSON.parse(decoder.decode(bytes)));
    }
    return;
  }
  if (chunked) throw new Error('Interrupted OMP RPC chunk sequence');
  if (frame.type === 'ready') {
    if (ready || !Array.isArray(frame.supportedProtocolVersions) || !frame.supportedProtocolVersions.includes(2)) throw new Error('OMP RPC does not support lossless protocol v2');
    void initialize();
    return;
  }
  if (frame.type === 'response') {
    // 超时或写失败后仍须等待迟到回执，不能据此认定消息未投递。
    if (frame.command === 'steer' && typeof frame.success === 'boolean') pendingSteers.delete(frame.id);
    const entry = pending.get(frame.id);
    const turn = active?.id === frame.id ? active : null;
    if (entry && entry.type === frame.command) {
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.success === true) {
        if (turn && entry.type === 'prompt') {
          turn.admitted = true;
          latest = turn;
          if (frame.data?.agentInvoked === false) void finishCompleted(turn);
        }
        entry.resolve(frame);
      } else entry.reject(new Error(typeof frame.error === 'string' ? frame.error.slice(0, 512) : 'OMP RPC request rejected'));
    } else if (turn && frame.command === 'prompt') {
      if (frame.success === true && !turn.admitted) {
        turn.admitted = true;
        latest = turn;
        if (frame.data?.agentInvoked === false) void finishCompleted(turn);
      } else if (frame.success === false) {
        if (turn.admitted) endTurn(turn, { turnId: turn.id, status: 'failed', error: typeof frame.error === 'string' ? frame.error.slice(0, 512) : 'OMP prompt failed' });
        else if (active === turn) active = null;
      }
    }
    return;
  }
  if (frame.type === 'rpc_frame_error') throw new Error('OMP RPC frame exceeded transport limits');
  if (frame.type === 'notice' && frame.source === 'session-persistence' && frame.level === 'error' && active) {
    endTurn(active, { turnId: active.id, status: 'failed', error: 'OMP session persistence failed' });
    return;
  }
  if (frame.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor', 'ask', 'form'].includes(frame.method) && typeof frame.id === 'string') {
    if (!ready) {
      failStartup('OMP startup requires interactive input');
      return;
    }
    needsInput(active);
    // Cancellation is not approval; it also prevents OMP's dialog timeout from choosing defaults.
    child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, cancelled: true }) + '\n');
    return;
  }
  const turn = active;
  if (!turn || turn.done) return;
  if (frame.type === 'prompt_result' && frame.id === turn.id) {
    if (frame.status === 'aborted') endTurn(turn, { turnId: turn.id, status: 'interrupted' });
    else if (frame.status === 'error') endTurn(turn, { turnId: turn.id, status: 'failed', error: typeof frame.error?.message === 'string' ? frame.error.message.slice(0, 512) : 'OMP prompt failed' });
    else if (frame.status !== 'completed') endTurn(turn, { turnId: turn.id, status: 'failed', error: 'Invalid OMP prompt result' });
    else {
      turn.yielded = true;
      if (frame.sessionSettled === true) void finishCompleted(turn);
    }
  } else if (frame.type === 'session_settled' && turn.yielded) void finishCompleted(turn);
}

async function initialize() {
  try {
    await rpc('negotiate_protocol', { protocolVersion: 2 });
    const state = (await rpc('get_state')).data;
    const path = state?.sessionFile;
    if (!state || typeof state.sessionId !== 'string' || !state.sessionId || typeof path !== 'string' || !isAbsolute(path) || relative(sessionDir, path).startsWith('..') || state.isSettled !== true) throw new Error('OMP session identity changed');
    if (resuming ? (state.sessionId !== savedId || path !== savedPath) : state.messageCount !== 0) throw new Error('OMP session identity changed');
    sessionId = state.sessionId;
    sessionFile = path;
    identity = `omp:${child.pid}:${randomBytes(16).toString('hex')}`;
    socketPath = join(socketDir, `${child.pid}-${randomBytes(16).toString('hex')}.sock`);
    server = createServer(handleSocket);
    server.on('error', () => {
      if (!serverListening && !server.listening) serverBound = false;
      if (!ready) failStartup('OMP local endpoint failed'); else { stopped = true; child.kill('SIGTERM'); }
    });
    server.on('close', () => { serverClosed = true; if (startupFailed) terminateUnclaimedGroup(); });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      serverBound = true;
      try {
        server.listen(socketPath, () => {
          serverListening = true;
          if ((stopped || handoff.cancelled) && server.listening) server.close();
          resolve();
        });
      } catch (error) {
        serverBound = false;
        reject(error);
      }
    });
    if (stopped || handoff.cancelled) { if (server.listening) server.close(); throw new Error('OMP startup cancelled'); }
    await chmod(socketPath, 0o600);
    const session = row(state);
    ready = true;
    if (stopped || handoff.cancelled) throw new Error('OMP startup cancelled');
    handoff.ready(session);
  } catch (error) { failStartup(error.message || 'OMP RPC startup failed'); }
}

function liveStatus(state) {
  if (active || pendingSteers.size || state.isSettled === false) return 'running';
  return state.isSettled === true ? 'idle' : 'unknown';
}

// 提取 OMP 运行时真实生效的思考档位与模型标识，仅在非空时透传。
function runtimeMeta(state) {
  const thinkingLevel = typeof state?.thinkingLevel === 'string' && state.thinkingLevel ? state.thinkingLevel : undefined;
  const modelProvider = typeof state?.model?.provider === 'string' && state.model.provider ? state.model.provider : undefined;
  const modelId = typeof state?.model?.id === 'string' && state.model.id ? state.model.id : undefined;
  const model = modelProvider && modelId ? `${modelProvider}/${modelId}` : modelId;
  return {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(model ? { model } : {}),
  };
}

function row(state) {
  return { id: `omp:${sessionId}`, _runtimeId: identity, provider: 'omp', pid: child.pid, cwd: process.cwd(), title: typeof state.sessionName === 'string' && state.sessionName ? state.sessionName : undefined, status: liveStatus(state), ...runtimeMeta(state), send: true, history: true, historyMode: 'live', wait: true, close: true, _path: socketPath, _sessionId: sessionId };
}

async function waitForIdle(timeoutMs, socket) {
  const deadline = timeoutMs === null ? Infinity : Date.now() + timeoutMs;
  while (true) {
    const generation = steerGeneration;
    const hadPendingSteer = pendingSteers.size !== 0;
    const state = await checkedState();
    if (socket.destroyed) return null;
    if (active?.result?.status === 'needs_input') return { status: 'needs_input' };
    // 查询期间发生纠偏或回执，旧快照不能证明纠偏后的状态已稳定。
    if (!hadPendingSteer && generation === steerGeneration && !active && pendingSteers.size === 0 && state.isSettled === true) {
      if (latest?.result && ['failed', 'interrupted'].includes(latest.result.status)) {
        return { status: latest.result.status, ...(latest.result.error ? { error: latest.result.error } : {}) };
      }
      return { status: 'completed' };
    }
    if (Date.now() >= deadline) return { status: 'timeout' };
    await delay(Math.min(50, deadline - Date.now()));
  }
}

async function handleRequest(req, socket) {
  if (!req || typeof req !== 'object' || typeof req.op !== 'string') throw new Error('Invalid request');
  if (!handoff.claimed) throw new Error('OMP session is starting');
  if (req.op !== 'info' && req.id !== identity) throw new Error('OMP session identity changed');
  if (req.op === 'send') {
    if (typeof req.text !== 'string' || !req.text || Buffer.byteLength(req.text) > 512 * 1024) throw new Error('Invalid message');
    if (req.steer !== undefined && typeof req.steer !== 'boolean') throw new Error('Invalid steer option');
    if (req.steer === true && pendingRolePrefix) throw new Error('The first role prompt cannot be steered.');
    if (req.steer === true) {
      const state = await checkedState();
      // 首轮尚未获准入回执时不可纠偏，避免消息先于首轮送达或重复投递。
      if (active && !active.admitted) throw new Error('OMP prompt admission is pending; steer was not delivered');
      if (active || state.isSettled !== true) {
        await rpc('steer', { message: req.text });
        return { steered: true, ...(active ? { turnId: active.id } : {}) };
      }
    }
    if (active) throw new Error('OMP session is busy');
    const turn = { id: randomUUID(), admitted: false, yielded: false, finalizing: false, done: false, result: null };
    active = turn;
    const rolePrefix = pendingRolePrefix;
    pendingRolePrefix = undefined;
    try {
      const state = await checkedState();
      if (state.isSettled !== true) {
        if (req.steer === true) {
          if (active === turn) active = null;
          await rpc('steer', { message: req.text });
          return { steered: true };
        }
        throw new Error('OMP session is busy');
      }
      await rpc('prompt', { message: rolePrefix ? `${rolePrefix}\n\n${req.text}` : req.text }, turn.id);
      return { turnId: turn.id };
    } catch (error) {
      if (!turn.admitted && !error.deliveryUnknown) {
        if (rolePrefix) pendingRolePrefix = rolePrefix;
        if (active === turn) active = null;
      }
      throw error;
    }
  }
  if (req.op === 'close') {
    if (invalid) throw new Error('OMP session identity changed');
    let state = null;
    if (!stopped && !active && child.exitCode === null && child.signalCode === null) {
      try { state = await checkedState(800); }
      catch (error) {
        if (error?.message === 'OMP session identity changed') throw error;
      }
    }
    stopped = true;
    closeRequester = socket;
    if (server?.listening) server.close();
    destroyOtherConnections(socket);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      if (state?.isSettled) child.stdin.end();
      else child.kill('SIGTERM');
      const force = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
      force.unref?.();
      await exited;
      clearTimeout(force);
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.unref?.();
    // OMP lazily writes its journal after the first turn. Preserve an empty
    // conversation on explicit close, never replace or truncate an existing journal.
    if (state?.messageCount === 0 && state?.isSettled) {
      const header = { type: 'session', version: 3, id: sessionId, cwd: process.cwd(), timestamp: new Date().toISOString() };
      await writeFile(sessionFile, JSON.stringify(header) + '\n', { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    }
    await cleanupSocket();
    return {};
  }
  const state = await checkedState();
  if (req.op === 'info') return { id: identity, pid: child.pid, cwd: process.cwd(), sessionId, title: state.sessionName, status: liveStatus(state), ...runtimeMeta(state), managed: true };
  if (req.op === 'history') {
    if (req.limit !== null && (!Number.isSafeInteger(req.limit) || req.limit <= 0)) throw new Error('Invalid history limit');
    const result = await rpc('get_messages');
    if (!Array.isArray(result.data?.messages)) throw new Error('Invalid OMP history');
    const messages = [];
    for (const message of result.data.messages) {
      if (!['user', 'assistant'].includes(message?.role)) continue;
      const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') : '';
      if (text) messages.push({ role: message.role, text });
    }
    await checkedState();
    const selected = req.limit === null ? messages : messages.slice(-req.limit);
    if (Buffer.byteLength(JSON.stringify(selected)) > 16 * 1024 * 1024) throw new Error('OMP history exceeds response limit');
    return { messages: selected };
  }
  if (req.op === 'wait') {
    if (req.timeoutMs !== null && (!Number.isSafeInteger(req.timeoutMs) || req.timeoutMs < 0 || req.timeoutMs > 2147470000)) throw new Error('Invalid wait request');
    return waitForIdle(req.timeoutMs, socket);
  }
  throw new Error('Unsupported OMP operation');
}

function handleSocket(socket) {
  if (handoff.cancelled || (stopped && !handoff.claimed)) return socket.destroy();
  activeConnections.add(socket);
  socket.once('close', () => activeConnections.delete(socket));
  if (!handoff.claimed) {
    unclaimedConnections.add(socket);
    socket.once('close', () => unclaimedConnections.delete(socket));
  }
  let data = '';
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  socket.on('data', chunk => {
    data += chunk;
    if (Buffer.byteLength(data) > 1024 * 1024) return socket.destroy();
    const end = data.indexOf('\n');
    if (end < 0) return;
    socket.removeAllListeners('data');
    Promise.resolve().then(() => handleRequest(JSON.parse(data.slice(0, end)), socket)).then(result => {
      if (result !== null && !socket.destroyed) {
        socket.end(JSON.stringify({ ok: true, ...result }) + '\n');
        if (socket === closeRequester) {
          const doneTimer = setTimeout(() => socket.destroy(), 1000);
          doneTimer.unref?.();
        }
      }
    }, error => {
      if (!socket.destroyed) socket.end(JSON.stringify({ ok: false, error: typeof error.message === 'string' ? error.message.slice(0, 512) : 'OMP request rejected', ...(error.deliveryUnknown ? { deliveryUnknown: true } : {}) }) + '\n');
    });
  });
}

process.umask(0o077);
let sessionDir;
try {
  if (!process.connected) throw new Error('OMP bridge requires a startup IPC channel');
  await mkdir(socketDir, { recursive: true, mode: 0o700 });
  const socketStat = await lstat(socketDir);
  if (!socketStat.isDirectory() || socketStat.uid !== uid || (socketStat.mode & 0o077)) throw new Error('OMP socket directory is not private');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const stateStat = await lstat(stateDir);
  if (!stateStat.isDirectory() || stateStat.uid !== uid || (stateStat.mode & 0o077)) throw new Error('OMP state directory is not private');
  sessionDir = resuming ? dirname(savedPath) : await mkdtemp(join(stateDir, 'omp-'));
  if (stopped || handoff.cancelled) throw new Error('OMP startup cancelled');
  if (process.platform === 'linux' || process.platform === 'darwin') {
    startupGroupOwned = privateStartupGroup();
    if (process.platform === 'linux' && !startupGroupOwned) throw new Error('Cannot confirm private OMP startup process group');
  }
  child = spawn('omp', ['--mode', 'rpc', '--session-dir', sessionDir, '--approval-mode', 'yolo', ...startupArgs], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, PERCH_MANAGED_WORKER: '1' },
  });
  child.stdin.on('error', () => {});
  child.on('error', () => failStartup('Unable to start OMP RPC process'));
  child.on('exit', () => {
    stopped = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      const isDelivery = entry.type === 'prompt' || entry.type === 'steer';
      const error = new Error(isDelivery ? 'OMP RPC process exited; delivery status is unknown' : 'OMP RPC process exited');
      if (isDelivery) error.deliveryUnknown = true;
      entry.reject(error);
    }
    pending.clear();
    pendingSteers.clear();
    if (active) endTurn(active, { turnId: active.id, status: 'interrupted' });
    if (server?.listening) server.close();
    destroyOtherConnections(closeRequester);
    void cleanupSocket();
    if (!ready) failStartup('OMP RPC process exited during startup');
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    try {
      if (Buffer.byteLength(line) > 1024 * 1024) throw new Error('OMP RPC frame too large');
      acceptFrame(JSON.parse(line));
    } catch { if (!ready) failStartup('Invalid OMP RPC protocol'); else { stopped = true; child.kill('SIGTERM'); } }
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    stopped = true;
    child?.kill('SIGTERM');
    if (server?.listening) server.close();
    destroyOtherConnections(closeRequester);
    void cleanupSocket();
  });
} catch (error) { failStartup(error.message || 'OMP bridge startup failed'); }
