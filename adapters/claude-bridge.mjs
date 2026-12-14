#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import net from 'node:net';
import { bridgeDir, privateBridgeDir, terminalSafeText, trackPending, validateNativeExecutable } from './claude.mjs';
import { systemLanguage } from '../locale.mjs';
import { translateDiagnostic } from '../diagnostics.mjs';
import { bridgeHandoff } from './launch.mjs';
import { privateStartupGroup, startupChildAvailable } from './processes.mjs';
import { confirmedChildClose } from '../worker-safety.mjs';

const lang = systemLanguage();

async function main() {
  let pendingRolePrefix = process.env.PERCH_PENDING_ROLE_PREFIX;
  delete process.env.PERCH_PENDING_ROLE_PREFIX;
  const [executable, ...options] = process.argv.slice(2);
  const managed = options[0] === '--managed';
  const model = managed && options[1] === '--model' && options.length === 3 ? options[2] : undefined;
  let beginClose, terminateUnclaimedGroup;
  const unclaimedConnections = new Set();
  const handoff = managed ? bridgeHandoff(() => {
    for (const socket of unclaimedConnections) socket.destroy();
    if (beginClose) {
      beginClose();
      terminateUnclaimedGroup();
    } else process.exit(1);
  }, { canAccept: () => running && !closing && server.listening && startupChildAvailable(child) }) : null;
  if (!executable || !isAbsolute(executable) ||
      (options.length && !(managed && (options.length === 1 || model)))) {
    throw new Error(translateDiagnostic('Pass the absolute path to the trusted native Claude executable, not a wrapper.', lang));
  }
  const binary = await validateNativeExecutable(executable).catch(error => {
    throw new Error(translateDiagnostic(error.message, lang));
  });
  await mkdir(bridgeDir, { recursive: true, mode: 0o700 });
  if (!await privateBridgeDir()) throw new Error(translateDiagnostic('Claude bridge directory is not private to the current user', lang));

  const id = randomUUID();
  const generation = randomUUID();
  const socketPath = join(bridgeDir, `${id}.sock`);
  const permissionArgs = managed
    ? ['--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions']
    : ['--permission-mode', 'dontAsk', '--permission-prompts', 'none'];
  const args = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages', '--session-id', id, ...permissionArgs];
  if (managed) args.push('--disable-slash-commands');
  if (model) args.push('--model', model);
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  const messages = [];
  const assistantEvents = new Set();
  const waiters = new Set();
  const followUpQueue = [];
  const maxFollowUpQueue = 32;
  let active = null;
  let lastResult = null;
  let running = true;
  let spawned = false;
  let listening = false;
  let ready = false;
  let closing = false;
  let serverClosed = false;
  let listenFailed = false;
  let killTimer;
  let expiryTimer;
  let admissionTimer;
  const stopChild = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    if (!killTimer) {
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
      killTimer.unref();
    }
  };
  const status = () => !running ? 'stopped' : managed ? (active ? 'running' : 'idle') : 'unknown';
  const row = () => ({ id: `claude:${id}`, provider: 'claude', pid: child.pid, cwd: process.cwd(), status: status(), send: true, history: true, historyMode: 'live', wait: true, close: true, _bridge: true, _managed: true, _generation: generation });
  const reply = (socket, value) => socket.end(JSON.stringify(value) + '\n');
  const reportReady = () => {
    if (managed && spawned && listening && !ready && running) {
      ready = true;
      handoff.ready(row());
    }
  };
  const watchAdmission = () => {
    if (admissionTimer || !active || active.acknowledged) return;
    admissionTimer = setTimeout(() => failActive('Claude active message was not acknowledged; delivery status is unknown'), 65000);
    admissionTimer.unref();
  };
  const failActive = error => {
    const unknown = !!active && !active.acknowledged;
    const entry = pending.get(active?.id);
    if (entry) {
      pending.delete(active.id);
      reply(entry.socket, { error, deliveryUnknown: true });
    }
    running = false;
    stopChild();
    finish({ status: 'failed', error, ...(unknown ? { deliveryUnknown: true } : {}) });
  };
  const dispatchSend = (text, socket) => {
    const messageId = randomUUID();
    if (managed) {
      active = { id: messageId, text, acknowledged: false, queued: !socket };
      assistantEvents.clear();
      if (!socket) watchAdmission();
    }
    if (socket) trackPending(pending, messageId, socket, text);
    const message = { type: 'user', uuid: messageId, session_id: id, message: { role: 'user', content: text }, parent_tool_use_id: null };
    child.stdin.write(JSON.stringify(message) + '\n', error => {
      if (error) {
        if (closing) return;
        running = false;
        stopChild();
        pending.delete(messageId);
        if (managed && active?.id === messageId) finish({ status: 'failed', error: 'Claude input failed; delivery status is unknown', deliveryUnknown: true });
        if (socket) reply(socket, { error: 'Claude input failed; delivery status is unknown', deliveryUnknown: true });
      }
    });
  };
  const finish = (result) => {
    clearTimeout(admissionTimer);
    admissionTimer = undefined;
    if (closing && result.status !== 'interrupted') return;
    if (!running && result.status === 'completed' && followUpQueue.length) result = { status: 'failed', error: 'Claude exited before queued messages could run' };
    active = null;
    if (managed && running && !closing && result.status === 'completed' && followUpQueue.length) {
      dispatchSend(followUpQueue.shift(), null);
      return;
    }
    if (followUpQueue.length) {
      result = { ...result, error: `${result.error || 'Claude session stopped'}; ${followUpQueue.length} queued message(s) not executed` };
      followUpQueue.length = 0;
    }
    lastResult = result;
    for (const waiter of waiters) waiter(result);
    waiters.clear();
  };
  child.stdin.on('error', () => {});
  child.on('spawn', () => { spawned = true; reportReady(); });
  child.on('error', () => { running = false; });
  let exitObserved = false;
  let exitSettled = false;
  let exitDrainTimer;
  const settleExit = () => {
    if (exitSettled) return;
    exitSettled = true;
    clearTimeout(exitDrainTimer);
    clearTimeout(killTimer);
    running = false;
    for (const { socket } of pending.values()) reply(socket, { error: 'Claude exited before acknowledgment; delivery status is unknown', deliveryUnknown: true });
    pending.clear();
    if (!closing && (active || lastResult === null)) {
      const unknown = !!active && !active.acknowledged;
      const error = unknown ? 'Claude exited before acknowledgment; delivery status is unknown' : active?.queued ? 'Claude exited during a queued turn; outcome is unknown' : active ? 'Claude exited during the active turn; outcome is unknown' : 'Claude exited before the first turn';
      finish({ status: 'failed', error, ...(unknown ? { deliveryUnknown: true } : {}) });
    }
    if (!child.stdout.destroyed) child.stdout.destroy();
    if (managed && !ready && process.connected) process.send({ ready: false, error: 'Claude exited before startup' }, () => {});
    if ((!managed || !ready || closing) && server.listening) server.close();
    else if (managed && ready && server.listening) expiryTimer = setTimeout(() => server.close(), 60000);
  };
  child.on('exit', () => {
    exitObserved = true;
    running = false;
    if (closing) { settleExit(); return; }
    exitDrainTimer = setTimeout(settleExit, 500);
    exitDrainTimer.unref();
  });
  child.on('close', settleExit);

  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    if (closing || (!running && (!exitObserved || exitSettled))) return;
    let event; try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'user' && event.isReplay && event.session_id === id && event.parent_tool_use_id == null && event.origin?.kind !== 'peer' && event.origin?.kind !== 'channel') {
      if (managed && (active?.id !== event.uuid || active.acknowledged)) return;
      const entry = pending.get(event.uuid);
      pending.delete(event.uuid);
      const content = event.message?.content;
      const text = entry?.text ?? (managed && active?.id === event.uuid ? active.text : null) ?? (typeof content === 'string' ? content : Array.isArray(content) ? content.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n') : '');
      if (text) messages.push({ role: 'user', text });
      if (managed && active?.id === event.uuid) {
        active.acknowledged = true;
        clearTimeout(admissionTimer);
        admissionTimer = undefined;
      }
      if (entry) reply(entry.socket, { accepted: true });
    } else if (event.type === 'assistant' && (!managed || event.session_id === id) && event.parent_tool_use_id == null) {
      if (managed && (!active?.acknowledged || (event.uuid && assistantEvents.has(event.uuid)))) return;
      if (managed && event.uuid) assistantEvents.add(event.uuid);
      const content = event.message?.content;
      const text = Array.isArray(content) ? content.filter(x => x?.type === 'text' && typeof x.text === 'string').map(x => x.text).join('\n') : '';
      if (text) {
        messages.push({ role: 'assistant', text });
        if (!managed) process.stdout.write(terminalSafeText(text) + '\n');
      }
    } else if (event.type === 'result' && (!managed || event.session_id === id)) {
      if (managed && active) {
        const ids = [event.user_message_uuid, ...(Array.isArray(event.user_message_uuids) ? event.user_message_uuids : [])].filter(value => typeof value === 'string' && value.length);
        if (ids.length && !ids.includes(active.id)) return;
        if (!ids.length && (active.queued || followUpQueue.length)) {
          if (event.origin?.kind && event.origin.kind !== 'human' && !active.acknowledged) return;
          failActive(active.acknowledged ? 'Claude result could not be attributed to the active message; outcome is unknown' : 'Claude result could not be attributed to the active message; delivery status is unknown');
        } else if (active.acknowledged) {
          if (event.is_error || event.subtype !== 'success') finish({ status: 'failed', error: 'Claude returned an error result' });
          else finish({ status: 'completed' });
        } else if (active.queued || followUpQueue.length) {
          failActive('Claude returned a result before acknowledgment; delivery status is unknown');
        }
      } else if (event.is_error && !managed) {
        process.stderr.write(translateDiagnostic('Claude returned an error result.', lang) + '\n');
      }
    }
  });

  const server = net.createServer(socket => {
    if (managed && handoff.cancelled) return socket.destroy();
    if (managed && !handoff.claimed) {
      unclaimedConnections.add(socket);
      socket.once('close', () => unclaimedConnections.delete(socket));
    }
    socket.setEncoding('utf8');
    socket.setTimeout(65000, () => socket.destroy());
    let input = '';
    let handled = false;
    socket.on('error', () => {});
    socket.on('data', data => {
      if (handled) return;
      input += data;
      if (input.length > 1024 * 1024) { socket.destroy(); return; }
      const end = input.indexOf('\n');
      if (end < 0) return;
      handled = true;
      let req; try { req = JSON.parse(input.slice(0, end)); } catch { reply(socket, { error: 'Invalid request' }); return; }
      if (managed && !handoff.claimed) { reply(socket, { error: 'Claude session is starting' }); return; }
      if (req?.op === 'guarded') {
        if (req.generation !== generation || !req.request || typeof req.request !== 'object' ||
            ['guarded', 'info'].includes(req.request.op)) {
          reply(socket, { error: 'Claude session generation changed' }); return;
        }
        req = req.request;
      } else if (req && Object.hasOwn(req, 'generation')) {
        reply(socket, { error: 'Invalid Claude session generation request' }); return;
      }
      if (req?.op === 'info') {
        reply(socket, { id, pid: child.pid, bridgePid: process.pid, cwd: process.cwd(), managed, running, status: status(), protocolVersion: 2, generation, ...(managed ? { steerQueue: true } : {}) });
      } else if (req?.op === 'history' && (req.limit === null || Number.isSafeInteger(req.limit) && req.limit > 0)) {
        reply(socket, { messages: req.limit === null ? messages : messages.slice(-req.limit) });
      } else if (managed && req?.op === 'waitIdle' && (req.timeoutMs === null || Number.isSafeInteger(req.timeoutMs) && req.timeoutMs >= 0 && req.timeoutMs <= 2147480000)) {
        if (!active && !(exitObserved && !exitSettled && lastResult === null)) { reply(socket, lastResult ?? { status: 'completed' }); return; }
        if (req.timeoutMs === 0) { reply(socket, { status: 'timeout' }); return; }
        socket.setTimeout(0);
        let timer;
        const done = result => { clearTimeout(timer); waiters.delete(done); reply(socket, result); };
        if (req.timeoutMs !== null) timer = setTimeout(() => done({ status: 'timeout' }), req.timeoutMs);
        waiters.add(done);
        socket.once('close', () => { clearTimeout(timer); waiters.delete(done); });
      } else if (managed && req?.op === 'close') {
        void confirmedChildClose(child, beginClose).then(result => reply(socket, result));
      } else if (!running) {
        reply(socket, { error: 'Claude is not running' });
      } else if (req?.op === 'send' && typeof req.text === 'string' && req.text.length > 0 && req.text.length <= 512 * 1024 && pending.size < 100) {
        if (!managed && req.steer === true) { reply(socket, { error: 'Claude --steer requires a managed session' }); return; }
        if (managed && active) {
          if (req.steer === true && followUpQueue.length < maxFollowUpQueue) {
            followUpQueue.push(req.text);
            watchAdmission();
            reply(socket, { accepted: true, queued: true });
          } else {
            reply(socket, { error: 'Claude session is busy' });
          }
          return;
        }
        const text = pendingRolePrefix ? `${pendingRolePrefix}\n\n${req.text}` : req.text;
        pendingRolePrefix = undefined;
        dispatchSend(text, socket);
      } else {
        reply(socket, { error: 'Invalid request' });
      }
    });
  });
  beginClose = () => {
    if (closing) return;
    closing = true;
    running = false;
    const unknown = !!active && !active.acknowledged;
    for (const { socket } of pending.values()) reply(socket, { error: 'Claude session closed before acknowledgment; delivery status is unknown', deliveryUnknown: true });
    pending.clear();
    finish({ status: 'interrupted', error: unknown ? 'Claude session closed before acknowledgment; delivery status is unknown' : active ? 'Claude session closed; active turn outcome is unknown' : 'Claude session closed', ...(unknown ? { deliveryUnknown: true } : {}) });
    stopChild();
    if (server.listening) server.close();
  };
  terminateUnclaimedGroup = () => {
    // 监听器关闭后才结束进程组，避免遗留 socket 或影响已接管的会话。
    if (!handoff?.requiresAck || !(handoff.proposed || handoff.disconnected) || !handoff.cancelled || handoff.claimed || !child.pid || !(serverClosed || listenFailed) || !privateStartupGroup()) return;
    try { process.kill(-process.pid, 'SIGKILL'); }
    catch { process.stderr.write('Could not terminate Claude startup process group\n'); }
  };
  server.on('error', () => {
    listenFailed = !listening && !server.listening;
    stopChild();
    if (managed && !ready && process.connected) process.send({ ready: false, error: 'Claude bridge could not start' }, () => {});
    process.stderr.write(translateDiagnostic('Claude bridge could not start.', lang) + '\n');
    process.exitCode = 1;
    terminateUnclaimedGroup();
  });
  server.on('close', () => {
    clearTimeout(expiryTimer);
    serverClosed = true;
    terminateUnclaimedGroup();
  });
  server.listen(socketPath, () => {
    listening = true;
    if (!running) { server.close(); return; }
    reportReady();
    if (!managed) process.stderr.write(`${translateDiagnostic('Claude bridge session:', lang)} claude:${id}\n`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, beginClose);
}

main().catch(error => {
  if (process.send && process.connected) process.send({ ready: false, error: error.message }, () => {});
  else process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
