#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import net from 'node:net';
import { managedDir, privateManagedDir } from './codex.mjs';
import { clientVersion } from '../portable-runtime.mjs';
import { bridgeHandoff } from './launch.mjs';
import { privateStartupGroup, startupChildAvailable } from './processes.mjs';

let pendingRolePrefix = process.env.PERCH_PENDING_ROLE_PREFIX;
delete process.env.PERCH_PENDING_ROLE_PREFIX;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const generation = randomUUID();
const startupGroupOwned = privateStartupGroup();
let child;
const handoff = bridgeHandoff(() => {
  child.stdin.destroy();
  child.stdout.destroy();
  void cancelStartup();
}, { canAccept: () => !closing && !childClosed && startupChildAvailable(child) && server?.listening === true });
child = spawn('codex', ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'] });
const requests = new Map();
const turns = new Map();
const approvals = new Map();
const connections = new Set();
const followUpQueue = [];
const maxFollowUpQueue = 32;
const turnStartTimeoutMs = 10000;
let nextId = 0;
let threadId;
let currentId = null;
let starting = false;
let drainingFollowUp = false;
let queuedTurnId = null;
let uncertainTurn = false;
let admission = null;
let followUpFailure = null;
let row;
let server;
let serverReady;
let serverStopped;
let socketPath;
let closing = false;
let shutdownPromise;
let childClosed = false;
let resolveChildClosed;
const childClosedPromise = new Promise(resolve => { resolveChildClosed = resolve; });

function nativeRequest(method, params, timeoutMs = null, attempt = null) {
  if (childClosed || closing) return Promise.reject(new Error('Codex app-server is no longer running'));
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    if (attempt) attempt.requestId = id;
    let unconfirmed = false;
    const timer = timeoutMs === null ? null : setTimeout(() => {
      if (!requests.has(id)) return;
      unconfirmed = true;
      const turn = attempt?.turnId && turns.get(attempt.turnId);
      if (!attempt || isTerminalTurn(turn)) requests.delete(id);
      reject(Object.assign(new Error('Codex app-server request timed out; delivery may be unknown'), { code: 'CODEX_START_TIMEOUT' }));
    }, timeoutMs);
    requests.set(id, {
      attempt,
      resolve: result => { clearTimeout(timer); if (unconfirmed) finishLateAdmission(attempt, null, result); else resolve(result); },
      reject: error => {
        clearTimeout(timer);
        if (unconfirmed) finishLateAdmission(attempt, error);
        else {
          if (attempt && error.code === 'CODEX_START_UNCONFIRMED' && requests.has(id)) unconfirmed = true;
          reject(error);
        }
      },
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => {
      if (!error) return;
      const request = requests.get(id);
      if (!request) return;
      requests.delete(id);
      request.reject(Object.assign(new Error('Codex app-server write failed; delivery may be unknown'), { code: 'CODEX_START_UNCONFIRMED' }));
    });
  });
}

function rememberTurn(turn) {
  if (!turn || typeof turn.id !== 'string' || !turn.id) throw new Error('Invalid Codex turn');
  let stored = turns.get(turn.id);
  if (!stored) {
    stored = { id: turn.id, status: 'inProgress', items: [] };
    turns.set(turn.id, stored);
  }
  const items = stored.items;
  const previousStatus = stored.status;
  const previousError = stored.error;
  Object.assign(stored, turn);
  if (previousStatus !== 'inProgress' && turn.status === 'inProgress') {
    stored.status = previousStatus;
    stored.error = previousError;
  }
  stored.items = items;
  if (Array.isArray(turn.items)) for (const item of turn.items) rememberItem(stored, item);
  return stored;
}

function rememberItem(turn, item) {
  if (!item || typeof item.id !== 'string') return;
  const index = turn.items.findIndex(previous => previous.id === item.id);
  if (index < 0) turn.items.push(item);
  else turn.items[index] = item;
}

function isTerminalTurn(turn) {
  return turn?.status === 'completed' || turn?.status === 'failed' || turn?.status === 'interrupted';
}

function observeAdmissionTurn(id) {
  if (!admission || typeof id !== 'string' || !id) return;
  if (!admission.turnId && !turns.has(id)) admission.turnId = id;
  if (admission.turnId === id) admission.observed = true;
}

function settleAdmission(attempt) {
  requests.delete(attempt.requestId);
  if (admission === attempt) admission = null;
  uncertainTurn = false;
  followUpFailure = attempt.discarded
    ? { status: 'failed', error: { message: 'Remaining queued turns were not delivered' } }
    : null;
}

function finishLateAdmission(attempt, error, result) {
  if (!attempt || admission !== attempt || closing || childClosed) return;
  if (!attempt.handled) {
    attempt.late = { error, result };
    return;
  }
  if (error) {
    if (error.code === 'CODEX_RPC_REJECTED' && !attempt.observed) {
      settleAdmission(attempt);
      followUpFailure = { status: 'failed', error: { message: attempt.discarded
        ? 'Codex rejected the turn; remaining queued turns were not delivered'
        : 'Codex rejected the turn' } };
    } else if (error.code === 'CODEX_RPC_REJECTED') {
      attempt.conflict = true;
      followUpFailure = { status: 'failed', error: { message: 'Codex rejection contradicts an observed turn; delivery is unknown' } };
    } else if (error.code === 'CODEX_START_CONFLICT') {
      attempt.conflict = true;
      followUpFailure = { status: 'failed', error: { message: error.message } };
    }
    return;
  }
  const id = result?.turn?.id;
  if (typeof id !== 'string' || !id) return;
  if ((attempt.turnId && attempt.turnId !== id) || (!attempt.turnId && turns.has(id))) {
    attempt.conflict = true;
    followUpFailure = { status: 'failed', error: { message: 'Codex turn receipt contradicts observed events; delivery is unknown' } };
    return;
  }
  attempt.turnId = id;
  const turn = rememberTurn(result.turn);
  if (turn.status === 'inProgress') {
    currentId = id;
    if (attempt.queued) queuedTurnId = id;
  }
  settleAdmission(attempt);
}

function handleNative(message) {
  if (message.method && Object.hasOwn(message, 'id')) {
    if (message.method === 'currentTime/read') {
      child.stdin.write(JSON.stringify({ id: message.id, result: { currentTimeAt: Math.floor(Date.now() / 1000) } }) + '\n');
      return;
    }
    const params = message.params ?? {};
    const isApproval = /(?:\/requestApproval|^execCommandApproval$|^applyPatchApproval$)/.test(message.method);
    const isInput = message.method === 'mcpServer/elicitation/request' ||
      (message.method === 'item/tool/requestUserInput' && params.isBlocking !== false);
    if ((isApproval || isInput) && (params.threadId ?? params.conversationId) === threadId) {
      approvals.set(message.id, params.turnId ?? currentId);
    }
    return;
  }
  if (Object.hasOwn(message, 'id')) {
    const request = requests.get(message.id);
    if (!request) return;
    const id = message.result?.turn?.id;
    const status = message.result?.turn?.status;
    const validId = typeof id === 'string' && !!id;
    const validStatus = status === undefined || status === 'inProgress' || isTerminalTurn(message.result?.turn);
    const invalid = !Object.hasOwn(message, 'result') || (request.attempt && (!validId || !validStatus));
    if (!message.error && invalid) {
      if (request.attempt && validId) {
        if (request.attempt.turnId ? request.attempt.turnId !== id : turns.has(id)) {
          requests.delete(message.id);
          request.reject(Object.assign(new Error('Codex turn receipt contradicts observed events; delivery is unknown'), { code: 'CODEX_START_CONFLICT' }));
          return;
        }
        request.attempt.turnId = id;
      }
      if (!request.attempt) requests.delete(message.id);
      request.reject(Object.assign(new Error('Invalid Codex app-server response'), { code: 'CODEX_START_UNCONFIRMED' }));
      return;
    }
    requests.delete(message.id);
    if (message.error) request.reject(Object.assign(new Error(`Codex app-server rejected ${message.error.code ?? 'the request'}`), { code: 'CODEX_RPC_REJECTED' }));
    else request.resolve(message.result);
    return;
  }
  const params = message.params ?? {};
  if (params.threadId !== threadId) return;
  if (message.method === 'turn/started') {
    observeAdmissionTurn(params.turn?.id);
    const turn = rememberTurn(params.turn);
    if (turn.status === 'inProgress') currentId = turn.id;
  } else if (message.method === 'item/completed' && typeof params.turnId === 'string') {
    observeAdmissionTurn(params.turnId);
    rememberItem(rememberTurn({ id: params.turnId, status: 'inProgress' }), params.item);
  } else if (message.method === 'turn/completed') {
    observeAdmissionTurn(params.turn?.id);
    const turn = rememberTurn(params.turn);
    if (currentId === turn.id) currentId = null;
    if (admission?.unresolved && admission.turnId === turn.id && isTerminalTurn(turn) && !admission.conflict) settleAdmission(admission);
    if (queuedTurnId === turn.id) queuedTurnId = null;
    for (const [id, pendingTurn] of approvals) if (pendingTurn === turn.id || pendingTurn === null) approvals.delete(id);
    if (turn.status === 'completed' && followUpQueue.length > 0 && !closing) {
      void drainFollowUp();
    } else if (turn.status !== 'completed') {
      followUpQueue.length = 0;
    }
  } else if (message.method === 'serverRequest/resolved') {
    approvals.delete(params.requestId);
  } else if (message.method === 'thread/name/updated' && row) {
    row.title = typeof params.threadName === 'string' ? params.threadName : null;
  }
}

child.stdin.on('error', () => {});
child.on('error', () => {});
child.once('close', () => {
  childClosed = true;
  resolveChildClosed();
  for (const request of requests.values()) request.reject(Object.assign(new Error('Codex app-server exited; delivery may be unknown'), { code: 'CODEX_START_UNCONFIRMED' }));
  requests.clear();
  if (!closing && (drainingFollowUp || followUpQueue.length > 0 || queuedTurnId || followUpFailure)) {
    followUpQueue.length = 0;
    followUpFailure ??= { status: 'failed', error: { message: queuedTurnId
      ? 'Codex app-server exited during a queued turn'
      : 'Codex app-server exited; queued turn delivery may be unknown' } };
    // 保留终态供等待者读取，直到调用方显式关闭会话。
  } else if (!closing) void shutdown();
});
createInterface({ input: child.stdout }).on('line', line => {
  try { handleNative(JSON.parse(line)); } catch {
    child.kill('SIGTERM');
  }
});

async function startTurn(text, queued = false) {
  starting = true;
  const attempt = { turnId: null, requestId: null, discarded: false, queued };
  admission = attempt;
  let turn;
  try {
    const result = await nativeRequest('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] }, turnStartTimeoutMs, attempt);
    const id = result?.turn?.id;
    if (attempt.turnId ? attempt.turnId !== id : turns.has(id)) {
      throw Object.assign(new Error('Codex turn receipt contradicts observed events; delivery is unknown'), { code: 'CODEX_START_CONFLICT' });
    }
    turn = rememberTurn(result?.turn);
    if (turn.status === 'inProgress') currentId = turn.id;
    return turn;
  } catch (error) {
    const observed = attempt.turnId && turns.get(attempt.turnId);
    if (attempt.late?.error?.code === 'CODEX_RPC_REJECTED' && attempt.observed) {
      error = Object.assign(new Error('Codex rejection contradicts an observed turn; delivery is unknown'), { code: 'CODEX_START_CONFLICT' });
    }
    if (attempt.late?.result?.turn?.id && attempt.turnId && attempt.late.result.turn.id !== attempt.turnId) {
      error = Object.assign(new Error('Codex turn receipt contradicts observed events; delivery is unknown'), { code: 'CODEX_START_CONFLICT' });
    }
    if ((error.code === 'CODEX_START_TIMEOUT' || error.code === 'CODEX_START_UNCONFIRMED') && isTerminalTurn(observed)) {
      turn = observed;
      return turn;
    }
    if (error.code === 'CODEX_RPC_REJECTED' && attempt.observed) {
      error = Object.assign(new Error('Codex rejection contradicts an observed turn; delivery is unknown'), { code: 'CODEX_START_CONFLICT' });
      attempt.conflict = true;
    }
    if (error.code === 'CODEX_START_CONFLICT') attempt.conflict = true;
    if (error.code !== 'CODEX_RPC_REJECTED') attempt.unresolved = true;
    error.attempt = attempt;
    throw error;
  } finally {
    starting = false;
    if (turn) requests.delete(attempt.requestId);
    if ((turn || !attempt.unresolved) && admission === attempt) admission = null;
    if (turn?.status === 'completed' && followUpQueue.length > 0) void drainFollowUp();
    else if (turn && turn.status !== 'inProgress' && turn.status !== 'completed') followUpQueue.length = 0;
  }
}

async function drainFollowUp() {
  if (drainingFollowUp || closing || starting || currentId || followUpQueue.length === 0) return;
  drainingFollowUp = true;
  try {
    while (!closing && !starting && !currentId && followUpQueue.length > 0) {
      const nextText = followUpQueue.shift();
      const turn = await startTurn(nextText, true);
      if (turn.status === 'inProgress') {
        queuedTurnId = turn.id;
        break;
      }
      if (turn.status !== 'completed') {
        followUpQueue.length = 0;
        break;
      }
    }
  } catch (error) {
    if (error.attempt) error.attempt.discarded = followUpQueue.length > 0;
    if (error.code !== 'CODEX_RPC_REJECTED') uncertainTurn = true;
    followUpQueue.length = 0;
    followUpFailure = {
      status: 'failed',
      error: { message: error.code === 'CODEX_RPC_REJECTED'
        ? 'Codex rejected a queued turn; remaining queued turns were not delivered'
        : error.code === 'CODEX_START_CONFLICT' ? error.message
          : 'Codex queued turn delivery is unknown; remaining queued turns were not delivered' },
    };
    if (error.attempt) {
      error.attempt.handled = true;
      if (error.attempt.late) finishLateAdmission(error.attempt, error.attempt.late.error, error.attempt.late.result);
    }
  } finally {
    drainingFollowUp = false;
  }
}

async function cancelStartup() {
  const shutdownResult = shutdown().catch(() => { process.exitCode = 1; });
  try {
    await serverStopped;
    // 提议前仅实际 IPC 断连可触发组清理，普通启动失败仍保留原有诊断。
    if (handoff.requiresAck && (handoff.proposed || handoff.disconnected) && handoff.cancelled && !handoff.claimed && startupGroupOwned && privateStartupGroup()) {
      try { process.kill(-process.pid, 'SIGKILL'); }
      catch { process.stderr.write('Could not terminate Codex startup process group\n'); }
    }
    await shutdownResult;
  } catch { process.exitCode = 1; }
}

async function shutdown(except) {
  if (shutdownPromise) return shutdownPromise;
  closing = true;
  followUpQueue.length = 0;
  serverStopped = (async () => {
    if (serverReady) await serverReady.catch(() => {});
    for (const connection of connections) if (connection !== except) connection.destroy();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
  })();
  shutdownPromise = (async () => {
    if (!except) await serverStopped;
    if (!childClosed) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      timer.unref();
      await childClosedPromise;
      clearTimeout(timer);
    }
  })();
  return shutdownPromise;
}

async function handleClient(message) {
  if (closing) throw new Error('Codex managed session is closing');
  if (message.method === 'info') {
    const pending = currentId && [...approvals.values()].some(id => id === currentId || id === null);
    return { ...row, status: childClosed || followUpFailure ? 'failed' : pending ? 'blocked' : starting || currentId || drainingFollowUp || followUpQueue.length > 0 ? 'running' : 'idle' };
  }
  if (message.method === 'history') return { turns: [...turns.values()] };
  if (message.method === 'idle') {
    const turn = followUpFailure ?? turns.get(currentId ?? [...turns.keys()].at(-1)) ?? null;
    const pending = currentId && [...approvals.values()].some(id => id === currentId || id === null);
    return { active: !followUpFailure && (starting || !!currentId || drainingFollowUp || followUpQueue.length > 0), pending: !!pending, turn };
  }
  if (message.method !== 'send') throw new Error('Unsupported Codex managed request');
  if (childClosed) throw new Error('Codex app-server is no longer running');
  const text = message.params?.text;
  if (typeof text !== 'string' || !text.trim()) throw new Error('Message must not be empty');
  if (message.params?.steer !== undefined && typeof message.params.steer !== 'boolean') throw new Error('Invalid steer option');
  if (uncertainTurn || (followUpFailure && (starting || currentId || drainingFollowUp))) {
    throw new Error(`${followUpFailure.error.message}; cannot queue while the turn is unresolved`);
  }
  if (starting || currentId || drainingFollowUp || followUpQueue.length > 0) {
    if (message.params?.steer === true && followUpQueue.length < maxFollowUpQueue) {
      followUpQueue.push(text);
      return { queued: true };
    }
    throw new Error('Codex session is busy');
  }
  const previousFailure = followUpFailure;
  followUpFailure = null;
  const rolePrefix = pendingRolePrefix;
  pendingRolePrefix = undefined;
  try {
    const turn = await startTurn(rolePrefix ? `${rolePrefix}\n\n${text}` : text);
    return { turnId: turn.id };
  } catch (error) {
    if (rolePrefix && error.code === 'CODEX_RPC_REJECTED') pendingRolePrefix = rolePrefix;
    if (error.attempt) error.attempt.discarded = followUpQueue.length > 0;
    if (followUpQueue.length > 0) {
      followUpQueue.length = 0;
      followUpFailure = { status: 'failed', error: { message: error.code === 'CODEX_RPC_REJECTED'
        ? 'Codex rejected the preceding turn; queued turns were not delivered'
        : error.code === 'CODEX_START_CONFLICT' ? error.message : 'Codex preceding turn delivery is unknown; queued turns were not delivered' } };
    } else if (!childClosed) {
      followUpFailure = error.code === 'CODEX_RPC_REJECTED' ? previousFailure
        : { status: 'failed', error: { message: error.code === 'CODEX_START_CONFLICT' ? error.message : 'Codex turn delivery is unknown' } };
    }
    if (error.code !== 'CODEX_RPC_REJECTED') {
      uncertainTurn = true;
      error.deliveryUnknown = true;
    }
    if (error.attempt) {
      error.attempt.handled = true;
      if (error.attempt.late) finishLateAdmission(error.attempt, error.attempt.late.error, error.attempt.late.result);
    }
    throw error;
  }
}

function accept(socket) {
  if (closing || handoff.cancelled) return socket.destroy();
  connections.add(socket);
  socket.on('close', () => connections.delete(socket));
  socket.on('error', () => {});
  socket.setEncoding('utf8');
  socket.setTimeout(30000, () => socket.destroy());
  let input = '';
  let handled = false;
  socket.on('data', chunk => {
    if (handled) return;
    input += chunk;
    if (input.length > 2 * 1024 * 1024) return socket.destroy();
    const end = input.indexOf('\n');
    if (end < 0) return;
    handled = true;
    let message;
    try { message = JSON.parse(input.slice(0, end)); } catch { socket.end(JSON.stringify({ error: 'Invalid Codex managed request' }) + '\n'); return; }
    if (!handoff.claimed) {
      socket.end(JSON.stringify({ error: 'Codex managed session is starting', code: 'CODEX_STARTING' }) + '\n');
      return;
    }
    if (message && Object.hasOwn(message, 'legacyBridge')) {
      socket.end(JSON.stringify({ error: 'Codex session generation changed' }) + '\n');
      return;
    }
    if (message?.method === 'guarded') {
      if (message.generation !== generation || !message.request || typeof message.request !== 'object' ||
          ['guarded', 'info'].includes(message.request.method)) {
        socket.end(JSON.stringify({ error: 'Codex session generation changed' }) + '\n');
        return;
      }
      message = message.request;
    } else if (message && Object.hasOwn(message, 'generation')) {
      socket.end(JSON.stringify({ error: 'Invalid Codex session generation request' }) + '\n');
      return;
    }
    if (message?.method === 'close') {
      shutdown(socket).then(() => socket.end(JSON.stringify({ result: true }) + '\n'), () => socket.end(JSON.stringify({ error: 'Codex managed shutdown failed' }) + '\n'));
      return;
    }
    handleClient(message).then(result => socket.end(JSON.stringify({ result }) + '\n'), error => socket.end(JSON.stringify({ error: error.message, deliveryUnknown: error.deliveryUnknown === true }) + '\n'));
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void shutdown(); });

try {
  await mkdir(managedDir(), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await privateManagedDir();
  if (closing || handoff.cancelled) throw new Error('Codex startup cancelled');
  await nativeRequest('initialize', { clientInfo: { name: 'agent-session', version: clientVersion }, capabilities: { experimentalApi: true } });
  if (closing || handoff.cancelled) throw new Error('Codex startup cancelled');
  child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
  const params = { cwd: process.cwd(), approvalPolicy: 'never', sandbox: 'danger-full-access' };
  if (process.argv[2]) params.model = process.argv[2];
  const started = await nativeRequest('thread/start', params);
  if (closing || handoff.cancelled) throw new Error('Codex startup cancelled');
  const thread = started?.thread;
  if (!uuid.test(thread?.id ?? '')) throw new Error('Invalid Codex thread identity');
  threadId = thread.id;
  socketPath = join(managedDir(), `${threadId}.sock`);
  row = { id: `codex:${threadId}`, provider: 'codex', pid: child.pid, cwd: thread.cwd ?? process.cwd(), title: typeof thread.name === 'string' ? thread.name : null,
    send: true, history: true, wait: true, close: true, historyMode: 'live', _threadId: threadId, _managed: true, _socket: socketPath, _protocolVersion: 2, _steerQueue: true, _generation: generation };
  server = net.createServer(accept);
  serverReady = new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  await serverReady;
  if (closing || handoff.cancelled) throw new Error('Codex startup cancelled');
  await chmod(socketPath, 0o600);
  if (childClosed || closing || handoff.cancelled) throw new Error('Codex app-server exited during startup');
  handoff.ready(row);
} catch {
  await shutdown().catch(() => {});
  if (process.send && process.connected) process.send({ ready: false, error: 'Could not start the private Codex app-server' }, () => {});
  process.exitCode = 1;
}
