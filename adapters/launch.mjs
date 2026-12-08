import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { bridgeInvocation } from '../portable-runtime.mjs';

// 父进程确认前，桥只拥有本次启动的资源；旧 launcher 仍使用单次 ready。
export function bridgeHandoff(cancel, { canAccept = () => true } = {}) {
  const requiresAck = process.env.PERCH_LAUNCH_ACK === '1';
  delete process.env.PERCH_LAUNCH_ACK;
  const token = randomUUID();
  let proposed = false, claimed = false, cancelled = false, accepting = false, disconnected = false;
  const rollback = () => {
    if (claimed || cancelled) return;
    cancelled = true;
    cancel();
  };
  const reject = () => {
    accepting = false;
    claimed = false;
    rollback();
    if (process.connected) process.disconnect();
  };
  // 回执写入期间的断连不能抢在写入结果之前撤销交接。
  process.once('disconnect', () => { disconnected = true; if (!accepting) rollback(); });
  process.on('message', message => {
    if (!requiresAck || !proposed || accepting || claimed || cancelled || message?.accept !== token) return;
    let acceptable;
    try {
      acceptable = canAccept();
    } catch {
      return reject();
    }
    if (!acceptable) return reject();
    accepting = true;
    try {
      process.send({ accepted: token }, error => {
        if (error) return reject();
        accepting = false;
        claimed = true;
      });
    } catch {
      reject();
    }
  });
  if (!process.connected) queueMicrotask(rollback);
  return {
    get requiresAck() { return requiresAck; },
    get proposed() { return proposed; },
    get claimed() { return claimed; },
    get cancelled() { return cancelled; },
    get disconnected() { return disconnected; },
    ready(session) {
      if (cancelled || !process.connected) { rollback(); return; }
      proposed = true;
      if (!requiresAck) claimed = true;
      process.send({ ready: true, session, ...(requiresAck ? { startupToken: token } : {}) }, error => {
        if (error && (!claimed || !requiresAck)) { claimed = false; rollback(); }
      });
    },
  };
}

// Only invoked by `start` with an adapter-owned module. The child reports its
// identity over the inherited pipe, never via a title/PID search or a log.
export function launchBridge(moduleURL, { cwd, env = process.env, args = [] }) {
  return new Promise((resolve, reject) => {
    const [executable, ...entry] = bridgeInvocation(moduleURL);
    const child = spawn(executable, [...entry, ...args], {
      cwd, env: { ...env, PERCH_LAUNCH_ACK: '1' }, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let proposal, finished = false;
    const timer = setTimeout(() => fail(new Error('Timed out starting agent')), 30000);
    function cleanup() {
      clearTimeout(timer);
      child.off('exit', exited);
      child.off('message', ready);
      child.off('error', fail);
      child.off('disconnect', disconnected);
    }
    function fail(error) {
      if (finished) return;
      finished = true;
      cleanup();
      if (proposal) {
        // 已发出接管确认时由桥自行判断是否收到，避免误杀已接管的会话。
        if (child.connected) child.disconnect();
        child.unref();
      } else if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') return reject(e); }
      }
      reject(error);
    }
    function disconnected() {
      fail(new Error(proposal ? 'Agent startup could not be confirmed' : 'Agent disconnected before startup completed'));
    }
    function exited() { fail(new Error('Agent exited before startup completed')); }
    function ready(msg) {
      if (proposal) {
        if (msg?.accepted !== proposal.token) return fail(new Error('Invalid agent startup acknowledgment'));
        finished = true;
        cleanup();
        child.disconnect();
        child.unref();
        return resolve(proposal.session);
      }
      if (msg?.ready !== true || !msg.session?.id || !msg.session?.send || !msg.session?.wait) {
        return fail(new Error(msg?.error || 'Agent startup failed'));
      }
      if (typeof msg.startupToken === 'string' && msg.startupToken) {
        proposal = { token: msg.startupToken, session: msg.session };
        child.send({ accept: proposal.token }, error => { if (error) fail(error); });
        return;
      }
      finished = true;
      cleanup();
      child.disconnect();
      child.unref();
      resolve(msg.session);
    }
    child.once('error', fail);
    child.once('exit', exited);
    child.once('disconnect', disconnected);
    child.on('message', ready);
  });
}
