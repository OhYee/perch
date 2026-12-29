import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import extension from '../omp-extension.ts';
import { BoardStore } from '../board/store.ts';
import { boardPath } from '../board/runtime.ts';

async function until(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(15);
  }
  assert.fail('Timed out waiting for condition');
}

const fakePerchScript = `#!${process.execPath}
const { appendFileSync, existsSync } = require('node:fs');
const rawArgs = process.argv.slice(2);
const guard = rawArgs[0] === '--perch-internal-managed' ? JSON.parse(rawArgs[1]) : undefined;
const args = guard ? rawArgs.slice(2) : rawArgs;
const log = process.env.PERCH_FIXTURE_LOG;
const release = process.env.PERCH_FIXTURE_RELEASE;
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const stdin = Buffer.concat(chunks).toString('utf8');
  if (log) appendFileSync(log, JSON.stringify({ args, stdin, guard }) + '\\n');
  const cmd = args[0];
  if (cmd === 'list') {
    console.log(JSON.stringify([
      { id: 'agy:11111111-1111-4111-8111-111111111111', provider: 'agy', status: 'running', cwd: '/work' },
      { id: 'omp:22222222-2222-4222-8222-222222222222', provider: 'omp', status: 'idle', cwd: '/other-terminal' },
    ]));
    return;
  }
  if (cmd === 'start') {
    const provider = args[1];
    const id = provider + ':11111111-1111-4111-8111-111111111111';
    console.log(JSON.stringify({ id, provider, _identity: { id, generation: 'start:' + id } }));
    return;
  }
  if (cmd === 'send') {
    console.log(JSON.stringify({ accepted: true }));
    return;
  }
  if (cmd === 'wait') {
    const id = args[1];
    const timeoutIdx = args.indexOf('--timeout');
    if (timeoutIdx >= 0 && args[timeoutIdx + 1] === '0') {
      console.log(JSON.stringify({ id, status: 'timeout' }));
      process.exit(2);
    }
    const finish = () => {
      console.log(JSON.stringify({ id, status: 'completed' }));
      process.exit(0);
    };
    if (!release || existsSync(release)) return finish();
    const timer = setInterval(() => {
      if (!existsSync(release)) return;
      clearInterval(timer);
      finish();
    }, 10);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
    return;
  }
  if (cmd === 'history') {
    console.log(JSON.stringify([
      { role: 'user', text: 'check bug' },
      { role: 'assistant', text: 'Root cause found in adapter.mjs:42' },
    ]));
    return;
  }
  if (cmd === 'close') {
    console.log(JSON.stringify({ id: args[1], closed: true }));
    return;
  }
  if (cmd === 'resume') {
    const id = args[1];
    console.log(JSON.stringify({ id, provider: id.split(':')[0], _identity: { id, generation: 'resume:' + id } }));
    return;
  }
  process.stderr.write('unknown cmd\\n');
  process.exit(1);
});
`;

// 文件闸门只控制合成 CLI 的回执顺序，不连接提供方或本地会话。
async function withRaceFixture(run, { config = '', mode = 'rpc', extOptions } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'perch-tool-race-'));
  const bin = join(dir, 'fake-perch');
  const previous = {};
  const env = { PERCH_BIN: bin, PERCH_RACE_DIR: dir, PERCH_HEARTBEAT_MS: '0', PERCH_MANAGED_WORKER: '0',
    PI_CODING_AGENT_DIR: join(dir, 'agent'), PERCH_CONFIG_DIR: join(dir, 'config') };
  for (const [key, value] of Object.entries(env)) { previous[key] = process.env[key]; process.env[key] = value; }
  await mkdir(join(dir, '.perch'));
  await writeFile(join(dir, '.perch/config.yml'), `maxConcurrent: 1\n${config}`);
  await writeFile(join(dir, 'plan.json'), '{}');
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.PERCH_RACE_DIR;
const rawArgs = process.argv.slice(2);
const guard = rawArgs[0] === '--perch-internal-managed' ? JSON.parse(rawArgs[1]) : undefined;
const args = guard ? rawArgs.slice(2) : rawArgs;
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const cmd = args[0];
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
  const key = cmd + (cmd === 'wait' && args.includes('--timeout') ? ':probe' : cmd === 'history' && (args.includes('--all') || args.includes('--limit')) ? ':watch' : '');
  const historyKey = cmd === 'history' && args.includes('--all') ? 'history:all' : cmd === 'history' && args.includes('--limit') ? 'history:tail' : '';
  const spec = plan[historyKey] || plan[key] || {};
  fs.appendFileSync(path.join(dir, 'calls'), JSON.stringify({args, guard, gate: spec.gate, text: Buffer.concat(chunks).toString()}) + '\\n');
  if (cmd === 'close' && spec.generation && guard && guard.generation !== spec.generation) { console.error('generation changed'); process.exit(1); }
  if (spec.stderr) { process.stderr.write(spec.stderr + '\\n'); }
  if (spec.overflow) { process.stdout.write('x'.repeat(17 * 1024 * 1024)); return; }
  let reply;
  if (cmd === 'start') {
    const countPath = path.join(dir, 'count');
    const count = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath)) + 1 : 1;
    fs.writeFileSync(countPath, String(count));
    const id = 'omp:race-' + count;
    reply = { id, provider: 'omp', _identity: { id, generation: 'generation:' + id } };
  } else if (cmd === 'send') reply = { accepted: true };
  else if (cmd === 'resume') reply = { id: args[1], provider: 'omp', _identity: { id: args[1], generation: 'generation:' + args[1] } };
  else if (cmd === 'close') reply = { id: args[1], closed: true };
  else if (cmd === 'wait') reply = { id: args[1], status: 'completed' };
  else reply = [];
  const finish = () => { console.log(JSON.stringify(spec.reply ?? reply)); process.exit(spec.code ?? 0); };
  if (!spec.gate) return finish();
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(dir, spec.gate))) return;
    clearInterval(timer); finish();
  }, 10);
});
`);
  await chmod(bin, 0o700);
  const h = createHarness(dir, extOptions);
  h.ctx.mode = mode;
  await h.handlers.get('session_start')({}, h.ctx);
  const pending = [];
  const call = (params, signal) => {
    const promise = h.tools.get('perch').execute('race', params, signal, undefined, h.ctx);
    pending.push(promise); promise.catch(() => {}); return promise;
  };
  const calls = async () => (await readFile(join(dir, 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
  const plan = value => writeFile(join(dir, 'plan.json'), JSON.stringify(value));
  const release = gate => writeFile(join(dir, gate), 'go');
  const entered = gate => until(async () => (await calls()).some(c => c.gate === gate));
  const state = async id => (await call({ op: 'list', owned: true })).details.find(row => row.id === id)?.state;
  try { await run({ h, call, calls, plan, release, entered, state, dir }); }
  finally {
    const plans = await calls();
    for (const entry of plans) if (entry.gate) await release(entry.gate);
    await plan({});
    await Promise.allSettled(pending);
    await h.handlers.get('session_shutdown')({}, h.ctx);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

// 显式观察两次不同状态，模拟未知关闭后的新证据。
async function observeCloseChange(f, id) {
  for (const status of ['idle', 'running']) {
    await f.plan({ list: { reply: [{ id, status, pid: 42, _identity: { id, generation: 'generation:' + id } }] } });
    await f.call({ op: 'list' });
  }
  await f.plan({});
}

test('native OMP role is scoped, restored only after rejection, and consumed once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-native-role-memory-'));
  await mkdir(join(dir, '.perch'));
  await writeFile(join(dir, '.perch/config.yml'), 'roles:\n  coder:\n    provider: omp\n    constraints: role-scope\n');
  const keys = ['HOME', 'PI_CODING_AGENT_DIR', 'PERCH_CONFIG_DIR', 'PERCH_MANAGED_WORKER', 'PERCH_NATIVE_ROLE_ID', 'PERCH_NATIVE_ROLE_NAME', 'PERCH_NATIVE_ROLE_RESUME'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'agent'), PERCH_CONFIG_DIR: join(dir, 'config'), PERCH_NATIVE_ROLE_ID: 'a'.repeat(32), PERCH_NATIVE_ROLE_NAME: 'coder' });
  delete process.env.PERCH_MANAGED_WORKER;
  delete process.env.PERCH_NATIVE_ROLE_RESUME;
  const shared = `/tmp/agent-session-${process.getuid()}`;
  const originals = { mkdirSync: fs.mkdirSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync, unlinkSync: fs.unlinkSync, createServer: net.createServer };
  let accept, server;
  fs.mkdirSync = (path, ...args) => path === shared ? undefined : originals.mkdirSync(path, ...args);
  fs.lstatSync = (path, ...args) => path === shared ? { isDirectory: () => true, uid: process.getuid(), mode: 0o700 } : originals.lstatSync(path, ...args);
  fs.chmodSync = (path, ...args) => String(path).startsWith(`${shared}/`) ? undefined : originals.chmodSync(path, ...args);
  fs.unlinkSync = (path, ...args) => String(path).startsWith(`${shared}/`) ? undefined : originals.unlinkSync(path, ...args);
  net.createServer = handler => {
    accept = handler;
    server = Object.assign(new EventEmitter(), { listening: false, listen(_path, ready) { this.listening = true; ready(); }, close() { this.listening = false; } });
    return server;
  };
  syncBuiltinESMExports();
  const handlers = new Map(), messages = [], branches = new Map();
  const firstId = '11111111-1111-4111-8111-111111111111', otherId = '22222222-2222-4222-8222-222222222222';
  let sessionId = firstId, mode = 'success', release;
  branches.set(firstId, []); branches.set(otherId, []);
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: () => {},
    appendEntry: (customType, data) => branches.get(sessionId).push({ type: 'custom', customType, data }),
    sendUserMessage: text => {
      messages.push(text);
      if (mode === 'reject') return Promise.reject(Object.assign(new Error('rejected'), { deliveryUnknown: false }));
      if (mode === 'unknown') return Promise.reject(new Error('unknown'));
      if (mode === 'hold') return new Promise(resolve => { release = resolve; });
      return Promise.resolve();
    },
  };
  const ctx = { cwd: dir, mode: 'tui', agent: { kind: 'main', id: 'main' }, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => sessionId, getBranch: () => branches.get(sessionId) } };
  const request = value => new Promise(resolve => {
    const socket = Object.assign(new EventEmitter(), { setEncoding() {}, setTimeout() {}, end(text) { resolve(JSON.parse(text)); } });
    accept(socket);
    socket.emit('data', `${JSON.stringify(value)}\n`);
  });
  try {
    extension(pi);
    assert.equal(process.env.PERCH_NATIVE_ROLE_ID, undefined);
    await handlers.get('session_start')({}, ctx);
    let id = (await request({ op: 'info' })).id;
    assert.equal((await request({ op: 'send', id, text: 'x'.repeat(512 * 1024) })).ok, false);
    assert.equal(messages.length, 0);
    await handlers.get('session_before_switch')({}, ctx); sessionId = otherId; await handlers.get('session_switch')({}, ctx);
    id = (await request({ op: 'info' })).id;
    assert.equal((await request({ op: 'send', id, text: 'other task' })).ok, true);
    assert.equal(messages.at(-1), 'other task');
    await handlers.get('session_before_switch')({}, ctx); sessionId = firstId; await handlers.get('session_switch')({}, ctx);
    id = (await request({ op: 'info' })).id;
    mode = 'reject';
    assert.equal((await request({ op: 'send', id, text: 'first' })).ok, false);
    assert.equal(branches.get(firstId).at(-1).data.state, 'pending');
    mode = 'hold';
    const first = request({ op: 'send', id, text: 'retry' });
    assert.equal((await request({ op: 'send', id, text: 'concurrent' })).ok, false);
    release();
    assert.equal((await first).ok, true);
    assert.equal(messages.at(-1).split('role-scope').length - 1, 1);
    mode = 'success';
    assert.equal((await request({ op: 'send', id, text: 'follow-up' })).ok, true);
    assert.equal(messages.at(-1), 'follow-up');
    branches.get(otherId).push({ type: 'custom', customType: 'perch-native-role', data: { sessionId: otherId, launchId: 'b'.repeat(32), role: 'coder', state: 'pending' } });
    await handlers.get('session_before_switch')({}, ctx); sessionId = otherId; await handlers.get('session_switch')({}, ctx);
    id = (await request({ op: 'info' })).id;
    mode = 'unknown';
    const beforeUnknown = messages.length;
    const unknown = await request({ op: 'send', id, text: 'unknown outcome' });
    assert.equal(unknown.deliveryUnknown, true);
    assert.equal(messages.length, beforeUnknown + 1);
    assert.equal(branches.get(otherId).at(-1).data.state, 'consumed');
    await handlers.get('session_before_switch')({}, ctx); sessionId = firstId; await handlers.get('session_switch')({}, ctx);
    await handlers.get('session_before_switch')({}, ctx); sessionId = otherId; await handlers.get('session_switch')({}, ctx);
    id = (await request({ op: 'info' })).id;
    mode = 'success';
    assert.equal((await request({ op: 'send', id, text: 'explicit follow-up' })).ok, true);
    assert.equal(messages.at(-1), 'explicit follow-up');
    await handlers.get('session_shutdown')({}, ctx);
    sessionId = firstId;
    branches.get(firstId).push({ type: 'custom', customType: 'perch-native-role', data: { sessionId: firstId, launchId: 'a'.repeat(32), role: 'coder', state: 'pending' } });
    const restart = async target => {
      sessionId = target;
      Object.assign(process.env, { PERCH_NATIVE_ROLE_ID: 'c'.repeat(32), PERCH_NATIVE_ROLE_NAME: 'coder', PERCH_NATIVE_ROLE_RESUME: '1' });
      handlers.clear(); extension(pi); await handlers.get('session_start')({}, ctx);
      return (await request({ op: 'info' })).id;
    };
    id = await restart(firstId);
    assert.equal((await request({ op: 'send', id, text: 'after resume' })).ok, true);
    assert.equal(messages.at(-1).split('role-scope').length - 1, 1);
    await handlers.get('session_shutdown')({}, ctx);
    id = await restart(firstId);
    assert.equal((await request({ op: 'send', id, text: 'already consumed' })).ok, true);
    assert.equal(messages.at(-1), 'already consumed');
    await handlers.get('session_shutdown')({}, ctx);
    const missing = '33333333-3333-4333-8333-333333333333';
    branches.set(missing, []);
    id = await restart(missing);
    const beforeMissing = messages.length;
    assert.equal((await request({ op: 'send', id, text: 'missing history' })).ok, false);
    assert.equal(messages.length, beforeMissing);
    await handlers.get('session_shutdown')({}, ctx);
  } finally {
    Object.assign(fs, { mkdirSync: originals.mkdirSync, lstatSync: originals.lstatSync, chmodSync: originals.chmodSync, unlinkSync: originals.unlinkSync });
    net.createServer = originals.createServer;
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP limit reserves idle send before its first asynchronous receipt', () => withRaceFixture(async f => {
  const a = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  const b = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ send: { gate: 'send-a' }, wait: { gate: 'background' } });
  const first = f.call({ op: 'send', id: a, text: 'first', notify: false });
  const second = f.call({ op: 'send', id: b, text: 'second', notify: false });
  // Observe rejection immediately; release both on the broken baseline so the test cannot hang.
  const secondResult = second.then(value => ({ value }), error => ({ error }));
  await f.entered('send-a');
  await f.release('send-a');
  await first;
  assert.match((await secondResult).error?.message ?? '', /maxConcurrent/);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'send').length, 1);
}));

test('OMP limit reserves explicit resume before its first asynchronous receipt', () => withRaceFixture(async f => {
  await f.plan({ resume: { gate: 'resume-a' } });
  const first = f.call({ op: 'resume', id: 'omp:resume-a' });
  const second = f.call({ op: 'start', provider: 'omp' }).then(value => ({ value }), error => ({ error }));
  await f.entered('resume-a'); await f.release('resume-a'); await first;
  assert.match((await second).error?.message ?? '', /maxConcurrent/);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'start').length, 0);
}));

test('OMP limit reserves start before its first asynchronous receipt and uses the director config', () => withRaceFixture(async f => {
  await f.plan({ start: { gate: 'starting' } });
  const first = f.call({ op: 'start', provider: 'omp' });
  const otherCwd = join(f.dir, 'other');
  await mkdir(otherCwd);
  const second = f.call({ op: 'start', provider: 'omp', cwd: otherCwd }).then(value => ({ value }), error => ({ error }));
  await f.entered('starting'); await f.release('starting'); await first;
  assert.match((await second).error?.message ?? '', /maxConcurrent/);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'start').length, 1);
}));

test('OMP same-turn confirmed completion survives a delayed timeout', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ wait: { gate: 'background' }, 'wait:probe': { gate: 'timeout', reply: { status: 'timeout' }, code: 2 } });
  await f.call({ op: 'send', id, text: 'work', notify: false });
  const pending = f.call({ op: 'wait', id, timeout: 0 });
  await f.entered('timeout');
  await f.plan({ wait: { gate: 'background' } });
  await f.call({ op: 'wait', id, timeout: 0 });
  await f.release('timeout'); await pending;
  assert.equal(await f.state(id), 'completed');
}));

test('OMP close with unknown outcome detaches idempotently, releases slot, and forbids send or resume', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ close: { reply: { id, closed: null } } });
  const closed = (await f.call({ op: 'close', id })).details;
  assert.equal(closed.closed, true);
  assert.equal(closed.detached, true);
  assert.equal(closed.closeConfirmed, false);
  assert.equal(closed.reason, 'close_outcome_unknown');
  assert.match(closed.warning, /detached/i);
  await f.plan({});
  // 已脱管 worker 禁止 send / resume（避免对不可控孤儿会话重复派发），且不触发 CLI send/resume
  await assert.rejects(f.call({ op: 'send', id, text: 'must not resend', notify: false }), /detached.*op=start/i);
  await assert.rejects(f.call({ op: 'resume', id }), /detached.*op=start/i);
  assert.equal((await f.calls()).filter(c => ['send', 'resume'].includes(c.args[0])).length, 0);
  // 再次 close 幂等收敛且不重调 CLI，同时并发槽位已释放可启动新 worker
  const secondClose = (await f.call({ op: 'close', id })).details;
  assert.equal(secondClose.closed, true);
  assert.equal(secondClose.detached, true);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
  const next = (await f.call({ op: 'start', provider: 'omp' })).details;
  assert.ok(next.id);
}));

test('unknown close is not retried 39 times and converges idempotently after detach', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ close: { reply: { id, closed: null } } });
  for (let i = 0; i < 39; i++) {
    const res = (await f.call({ op: 'close', id, force: true })).details;
    assert.equal(res.closed, true);
    assert.equal(res.detached, true);
    assert.equal(res.closeConfirmed, false);
  }
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
}));

test('owned first close cannot close a same-ID replacement or release its board item', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const item = (await f.h.tools.get('board').execute('board', { op: 'create', title: 'guarded', criteria: 'done' }, undefined, undefined, f.h.ctx)).details.item.id;
  const id = (await f.call({ op: 'start', provider: 'omp', item, boardRole: 'execute' })).details.id;
  await f.plan({ close: { generation: 'replacement-generation' } });
  const closed = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(closed.closed, true);
  assert.equal(closed.detached, true);
  assert.equal(closed.closeConfirmed, false);
  const close = (await f.calls()).find(call => call.args[0] === 'close');
  assert.equal(close.guard.generation, `generation:${id}`);
  const store = new BoardStore(boardPath(root));
  try {
    assert.equal(store.snapshot().items.find(row => row.id === item).state, 'working');
    assert.equal(store.snapshot().items.find(row => row.id === item).owner, id);
  } finally { store.close(); }
  // 脱管后触发 session_shutdown 仍须通过 preserveWorkers 保留原 board item 归属，不得误释放
  await f.h.handlers.get('session_shutdown')({}, f.h.ctx);
  const storeAfterShutdown = new BoardStore(boardPath(root));
  try {
    const after = storeAfterShutdown.snapshot().items.find(row => row.id === item);
    assert.equal(after.state, 'working');
    assert.equal(after.owner, id);
  } finally { storeAfterShutdown.close(); }
}));

test('owned close without a startup generation never calls the CLI and detaches idempotently', () => withRaceFixture(async f => {
  const id = 'omp:no-generation';
  await f.plan({ start: { reply: { id, provider: 'omp' } } });
  await f.call({ op: 'start', provider: 'omp' });
  await f.plan({});
  const closed = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(closed.closed, true);
  assert.equal(closed.detached, true);
  assert.equal(closed.closeConfirmed, false);
  assert.equal(closed.reason, 'generation_unavailable');
  assert.equal((await f.calls()).filter(call => call.args[0] === 'close').length, 0);
}));

test('shutdown retains board ownership when a same-ID replacement rejects the original generation', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const item = (await f.h.tools.get('board').execute('board', { op: 'create', title: 'shutdown guard', criteria: 'done' }, undefined, undefined, f.h.ctx)).details.item.id;
  const id = (await f.call({ op: 'start', provider: 'omp', item, boardRole: 'execute' })).details.id;
  await f.plan({ close: { generation: 'replacement-generation' } });
  await f.h.handlers.get('session_shutdown')({}, f.h.ctx);
  const close = (await f.calls()).find(call => call.args[0] === 'close');
  assert.equal(close.guard.generation, `generation:${id}`);
  const store = new BoardStore(boardPath(root));
  try {
    assert.equal(store.snapshot().items.find(row => row.id === item).state, 'working');
    assert.equal(store.snapshot().items.find(row => row.id === item).owner, id);
  } finally { store.close(); }
  // 脱管后触发 session_shutdown 仍须通过 preserveWorkers 保留原 board item 归属，不得误释放
  await f.h.handlers.get('session_shutdown')({}, f.h.ctx);
  const storeAfterShutdown = new BoardStore(boardPath(root));
  try {
    const after = storeAfterShutdown.snapshot().items.find(row => row.id === item);
    assert.equal(after.state, 'working');
    assert.equal(after.owner, id);
  } finally { storeAfterShutdown.close(); }
}));

test('automatic reviewer retains startup generation for shutdown', () => withRaceFixture(async f => {
  await writeFile(join(f.dir, '.perch/config.yml'), 'roles:\n  reviewer:\n    provider: omp\n    reviewMode: turn\n');
  f.h.ctx.sessionManager.getBranch = () => [{ type: 'custom', customType: 'perch-mode', data: { enabled: true } }];
  await f.h.handlers.get('session_switch')({}, f.h.ctx);
  f.h.handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'stop', content: 'review this reply' } }, f.h.ctx);
  await until(async () => (await f.calls()).some(call => call.args[0] === 'history'));
  await f.plan({ close: { generation: 'replacement-generation' } });
  await f.h.handlers.get('session_shutdown')({}, f.h.ctx);
  const calls = await f.calls();
  const started = calls.find(call => call.args[0] === 'start');
  const closed = calls.find(call => call.args[0] === 'close');
  assert.ok(started);
  assert.equal(closed.guard.generation, `generation:${closed.args[1]}`);
}));

test('close reserves target before its live status query', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ list: { gate: 'checking' } });
  const close = f.call({ op: 'close', id });
  await f.entered('checking');
  const second = f.call({ op: 'close', id, force: true }).then(() => null, error => error);
  await f.release('checking');
  assert.match((await second)?.message ?? '', /closing/i);
  await close;
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
}));

test('unknown close detaches cleanly and never retries CLI close even after list observations', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ close: { reply: { id, closed: null } } });
  const first = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(first.detached, true);
  await observeCloseChange(f, id);
  const second = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(second.closed, true);
  assert.equal(second.detached, true);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
}));

const idleReapOptions = { config: 'default: true\nidleCloseSeconds: 1\n', mode: 'tui' };

async function completeRaceWorker(f) {
  const id = (await f.call({ op: 'start', provider: 'omp', native: false })).details.id;
  await f.call({ op: 'send', id, text: 'first turn', notify: false });
  await until(async () => await f.state(id) === 'completed');
  return id;
}

test('idle reaper waits for a fresh completion after unknown delivery', t => withRaceFixture(async f => {
  const id = await completeRaceWorker(f);
  await f.plan({ 'wait:probe': { gate: 'previous-wait' } });
  const previousWait = f.call({ op: 'wait', id, timeout: 0 });
  await f.entered('previous-wait');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const reap = () => f.h.handlers.get('before_agent_start')({}, f.h.ctx);
  await f.plan({
    send: { code: 1, reply: { accepted: null } },
    'wait:probe': { code: 2, reply: { id, status: 'timeout', reason: 'monitor_not_ready' } },
  });
  const unknown = (await f.call({ op: 'send', id, text: 'next turn', notify: false })).details;
  assert.equal(unknown.accepted, null);
  assert.equal(unknown.running, undefined);
  await f.release('previous-wait');
  await previousWait;
  t.mock.timers.tick(1000);
  await reap();
  const closes = async () => (await f.calls()).filter(c => c.args[0] === 'close');
  assert.equal((await closes()).length, 0, 'the previous turn cannot authorize close');
  await f.plan({});
  await f.call({ op: 'wait', id, timeout: 0 });
  await reap();
  assert.equal((await closes()).length, 0, 'the idle threshold restarts at the fresh completion');
  t.mock.timers.tick(1000);
  await reap();
  assert.equal((await closes()).length, 1);
}, idleReapOptions));

for (const outcome of ['monitor not ready', 'aborted send', 'watcher stops during probe', 'watcher stops after probe']) {
  test(`unknown steer preserves completion notification and capacity after ${outcome}`, t => withRaceFixture(async f => {
    const id = await completeRaceWorker(f);
    const history = [{ role: 'user', text: 'active task' }, { role: 'assistant', text: 'active task completed' }];
    const watcherStops = outcome === 'watcher stops during probe';
    const watcherStopsAfterProbe = outcome === 'watcher stops after probe';
    const watcherNeedsRecovery = watcherStops || watcherStopsAfterProbe;
    const notReady = { code: 2, reply: { id, status: 'timeout', reason: 'monitor_not_ready', error: 'wait unavailable' } };
    await f.plan({ wait: { gate: 'active-steer-turn', ...(watcherNeedsRecovery ? notReady : {}) } });
    await f.call({ op: 'send', id, text: 'active task', notify: true });
    await f.entered('active-steer-turn');

    const aborted = outcome === 'aborted send';
    await f.plan({
      send: aborted ? { gate: 'steer-in-flight' } : { code: 1, reply: { accepted: null } },
      ...(watcherNeedsRecovery ? { wait: { gate: 'restarted-steer-turn' } } : {}),
      'wait:probe': { ...notReady, ...(watcherStops ? { gate: 'steer-probe' } : {}) },
      'history:all': { reply: history },
    });
    const controller = new AbortController();
    const steered = f.call({ op: 'send', id, text: 'extra instruction', steer: true, notify: false }, controller.signal);
    if (watcherStops) {
      await f.entered('steer-probe');
      await f.release('active-steer-turn');
      await until(async () => (await f.call({ op: 'list', owned: true })).details[0]?.error === 'wait unavailable');
      await f.release('steer-probe');
    }
    if (aborted) {
      await f.entered('steer-in-flight');
      controller.abort();
      await assert.rejects(steered, { name: 'AbortError' });
    } else {
      assert.equal((await steered).details.accepted, null);
    }
    if (watcherStopsAfterProbe) {
      await f.release('active-steer-turn');
      await f.entered('restarted-steer-turn');
    }

    const later = Date.now() + 1000;
    const clock = t.mock.method(Date, 'now', () => later);
    try { await f.h.handlers.get('before_agent_start')({}, f.h.ctx); }
    finally { clock.mock.restore(); }
    assert.equal((await f.calls()).some(c => c.args[0] === 'close'), false);
    const start = () => f.call({ op: 'start', provider: 'omp', native: false });
    await assert.rejects(start(), /maxConcurrent/);

    await f.release(watcherNeedsRecovery ? 'restarted-steer-turn' : 'active-steer-turn');
    await until(() => f.h.sentMessages.length === 1);
    const { message } = f.h.sentMessages[0];
    assert.equal(message.details.workers[0].status, 'completed');
    assert.match(message.content, /turn #2.*active task completed/);
    if (!aborted) assert.equal((await steered).details.notify, true);
    assert.equal(await f.state(id), 'completed');
    assert.ok((await start()).details.id);
    assert.equal((await f.calls()).some(c => c.args[0] === 'close'), false);
  }, idleReapOptions));
}

for (const gated of [false, true]) {
  test(`idle reaper protects a same-ID replacement${gated ? ' while resume is pending' : ''}`, t => withRaceFixture(async f => {
    const reap = () => f.h.handlers.get('before_agent_start')({}, f.h.ctx);
    const id = await completeRaceWorker(f);
    const generation = 'replacement-generation';
    await f.plan({ resume: { ...(gated ? { gate: 'resume' } : {}), reply: { id, provider: 'omp', _identity: { id, generation } } } });
    const resumed = f.call({ op: 'resume', id });
    if (gated) await f.entered('resume');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    if (gated) {
      t.mock.timers.tick(1000);
      const reaping = reap();
      await f.release('resume');
      await reaping;
    }
    await resumed;
    assert.equal(await f.state(id), 'idle');
    t.mock.timers.tick(1000);
    await reap();
    assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 0);
    await f.call({ op: 'close', id, force: true });
    assert.deepEqual((await f.calls()).find(c => c.args[0] === 'close').guard, { id, generation });
  }, idleReapOptions));
}

test('native AGY role requires an initial prompt before opening a pane', () => withRaceFixture(async f => {
  await assert.rejects(f.call({ op: 'start', role: 'scout', native: true }), /initial prompt|managed session/i);
  assert.equal((await f.calls()).some(c => c.args[0] === 'start'), false);
}, { config: 'roles:\n  scout:\n    provider: agy\n' }));

test('incomplete worker IDs cannot reach the close command', () => withRaceFixture(async f => {
  await assert.rejects(f.call({ op: 'close', id: 'omp:01a269e?', force: true }), /complete/i);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 0);
}));

test('a list started before unknown close does not re-trigger CLI close after detach', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ list: { gate: 'old-list', reply: [{ id, status: 'idle' }] }, close: { reply: { id, closed: null } } });
  const old = f.call({ op: 'list' });
  await f.entered('old-list');
  const first = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(first.detached, true);
  await f.release('old-list');
  await old;
  const second = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(second.detached, true);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
}));

test('shutdown does not repeat an unknown close', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ close: { reply: { id, closed: null } } });
  const closed = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(closed.detached, true);
  await f.h.handlers.get('session_shutdown')({}, f.h.ctx);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
}));

test('successful forced close does not add discovery queries', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.call({ op: 'close', id, force: true });
  assert.deepEqual((await f.calls()).map(call => call.args[0]), ['start', 'close']);
}));

test('a role started without a prompt wraps only its first send', () => withRaceFixture(async f => {
  await writeFile(join(f.dir, '.perch/config.yml'), 'maxConcurrent: 1\nworkerPromptPrefix: worker-prefix\nroles:\n  coder:\n    provider: omp\n    constraints: role-constraint\n');
  const id = (await f.call({ op: 'start', role: 'coder' })).details.id;
  await f.call({ op: 'send', id, text: 'first-task', notify: false });
  await f.call({ op: 'send', id, text: 'follow-up', notify: false });
  const sends = (await f.calls()).filter(call => call.args[0] === 'send');
  assert.match(sends[0].text, /worker-prefix/);
  assert.match(sends[0].text, /role-constraint/);
  assert.match(sends[0].text, /first-task/);
  assert.equal(sends[1].text, 'follow-up');
}));

test('role instructions survive a close and resume before the first message', () => withRaceFixture(async f => {
  await writeFile(join(f.dir, '.perch/config.yml'), 'maxConcurrent: 1\nworkerPromptPrefix: worker-prefix\nroles:\n  coder:\n    provider: omp\n    constraints: role-constraint\n');
  const id = (await f.call({ op: 'start', role: 'coder' })).details.id;
  await f.call({ op: 'close', id, force: true });
  await f.call({ op: 'send', id, text: 'first-task', notify: false });
  await f.call({ op: 'send', id, text: 'follow-up', notify: false });
  const sends = (await f.calls()).filter(call => call.args[0] === 'send');
  assert.equal(sends[0].text.split('role-constraint').length - 1, 1);
  assert.ok(sends[0].text.endsWith('first-task'));
  assert.equal(sends[1].text, 'follow-up');
}));

test('first send after board reassignment includes only the current binding', () => withRaceFixture(async f => {
  await writeFile(join(f.dir, '.perch/config.yml'), 'maxConcurrent: 1\nroles:\n  coder:\n    provider: omp\n    constraints: role-constraint\n');
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const board = f.h.tools.get('board');
  const create = title => board.execute('board', { op: 'create', title, criteria: 'done' }, undefined, undefined, f.h.ctx);
  const first = (await create('old task')).details.item.id;
  const second = (await create('new task')).details.item.id;
  const id = (await f.call({ op: 'start', role: 'coder', item: first, boardRole: 'execute' })).details.id;
  const store = new BoardStore(boardPath(root));
  try { store.apply({ kind: 'main', id: 'main' }, { op: 'release', item: first, text: 'reassigned' }); }
  finally { store.close(); }
  await f.call({ op: 'send', id, item: second, boardRole: 'execute', text: 'first', notify: false });
  await f.call({ op: 'send', id, text: 'follow-up', notify: false });
  const sends = (await f.calls()).filter(call => call.args[0] === 'send');
  assert.ok(!sends[0].text.includes(first));
  assert.ok(sends[0].text.includes(second));
  assert.equal(sends[0].text.split('role-constraint').length - 1, 1);
  assert.equal(sends[1].text, 'follow-up');
}));

test('OMP close waits for in-flight resume and prevents its prompt from being delivered', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.call({ op: 'close', id });
  await f.plan({ resume: { gate: 'resuming' } });
  const send = f.call({ op: 'send', id, text: 'must not be delivered', notify: false }).catch(error => error);
  await f.entered('resuming');
  const close = f.call({ op: 'close', id });
  await f.release('resuming');
  await close;
  assert.match((await send).message ?? '', /clos/i);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'send').length, 0);
  assert.equal(await f.state(id), 'stopped');
}));

test('OMP stale wait cannot overwrite a newer turn or same-turn confirmed completion', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await f.plan({ wait: { gate: 'background' }, 'wait:probe': { gate: 'old-wait', reply: { status: 'failed' }, code: 1 } });
  await f.call({ op: 'send', id, text: 'turn one', notify: false });
  const old = f.call({ op: 'wait', id, timeout: 0 });
  await f.entered('old-wait');
  await f.call({ op: 'send', id, text: 'turn two', notify: false });
  await f.release('old-wait'); await old;
  assert.equal(await f.state(id), 'running', 'old turn failure must not finish a newer turn');
  await f.plan({ wait: { gate: 'background' }, 'wait:probe': { gate: 'late-timeout', reply: { status: 'timeout' }, code: 2 } });
  const timeout = f.call({ op: 'wait', id, timeout: 0 });
  await f.entered('late-timeout');
  await f.plan({ wait: { gate: 'background' } });
  await f.call({ op: 'wait', id, timeout: 0 });
  await f.release('late-timeout'); await timeout;
  assert.equal(await f.state(id), 'completed', 'a timeout cannot revoke same-turn completion');
}));

test('OMP previous-generation recovery blocks a new holder until cleanup finishes', () => withRaceFixture(async f => {
  const id = 'omp:persisted';
  await f.plan({ resume: { gate: 'recovering' }, close: { gate: 'cleaning' } });
  const pending = f.call({ op: 'resume', id }).catch(error => error);
  await f.entered('recovering');
  await f.h.handlers.get('session_before_switch')({}, f.h.ctx);
  await f.h.handlers.get('session_switch')({}, f.h.ctx);
  await assert.rejects(f.call({ op: 'resume', id }), /previous session|closing|unknown/);
  await f.release('recovering');
  await f.entered('cleaning');
  await assert.rejects(f.call({ op: 'resume', id }), /previous session|closing|unknown/);
  await f.release('cleaning');
  await pending;
  await f.plan({});
  await f.call({ op: 'resume', id });
  assert.equal((await f.calls()).filter(c => c.args[0] === 'resume').length, 2);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
  assert.equal(await f.state(id), 'idle');
}));

test('OMP shutdown waits for late recovery cleanup before returning', () => withRaceFixture(async f => {
  await f.plan({ resume: { gate: 'recovering' }, close: { gate: 'cleaning' } });
  const pending = f.call({ op: 'resume', id: 'omp:persisted' }).catch(error => error);
  await f.entered('recovering');
  let stopped = false;
  const shutdown = f.h.handlers.get('session_shutdown')({}, f.h.ctx).then(() => { stopped = true; });
  await f.release('recovering');
  await f.entered('cleaning');
  assert.equal(stopped, false);
  await f.release('cleaning');
  await pending;
  await shutdown;
  assert.equal(stopped, true);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
}));

test('OMP unknown late-recovery cleanup keeps capacity reserved until explicit close', () => withRaceFixture(async f => {
  const id = 'omp:persisted';
  await f.plan({ resume: { gate: 'recovering' }, close: { reply: { id, closed: null } } });
  const pending = f.call({ op: 'resume', id }).catch(error => error);
  await f.entered('recovering');
  await f.h.handlers.get('session_before_switch')({}, f.h.ctx);
  await f.release('recovering');
  await pending;
  await assert.rejects(f.call({ op: 'resume', id }), /closing|unknown/);
  await assert.rejects(f.call({ op: 'start', provider: 'omp' }), /maxConcurrent/);
  await observeCloseChange(f, id);
  await f.call({ op: 'close', id });
  await f.call({ op: 'resume', id });
}));

test('OMP mismatched late recovery receipt never authorizes closing another identity', () => withRaceFixture(async f => {
  await f.plan({ resume: { gate: 'recovering', reply: { id: 'omp:replacement' } } });
  const pending = f.call({ op: 'resume', id: 'omp:persisted' }).catch(error => error);
  await f.entered('recovering');
  await f.h.handlers.get('session_before_switch')({}, f.h.ctx);
  await f.release('recovering');
  assert.match((await pending).message, /unknown/);
  await f.h.handlers.get('session_shutdown')({}, f.h.ctx);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 0);
}));

for (const event of ['session_switch', 'session_shutdown']) {
  for (const retired of [false, true]) {
    test(`OMP cleans confirmed late managed recovery after ${event} (${retired ? 'retired' : 'unowned'})`, () => withRaceFixture(async f => {
      const id = retired ? (await f.call({ op: 'start', provider: 'omp' })).details.id : 'omp:persisted';
      if (retired) await f.call({ op: 'close', id });
      const initialCloses = (await f.calls()).filter(c => c.args[0] === 'close').length;
      await f.plan({ resume: { gate: 'recovery' } });
      const pending = f.call(retired ? { op: 'send', id, text: 'must not send' } : { op: 'resume', id }).catch(error => error);
      await f.entered('recovery');
      if (event === 'session_switch') await f.h.handlers.get('session_before_switch')({}, f.h.ctx);
      const lifecycle = f.h.handlers.get(event)({}, f.h.ctx);
      if (event === 'session_switch') await lifecycle;
      await f.release('recovery');
      assert.match((await pending).message ?? '', /session|shutdown|changed/i);
      await lifecycle;
      const calls = await f.calls();
      assert.equal(calls.filter(c => c.args[0] === 'close' && c.args[1] === id).length, initialCloses + 1, 'confirmed recovery must be closed by its original generation');
      assert.equal(calls.filter(c => ['send', 'wait'].includes(c.args[0])).length, 0);
      await f.h.handlers.get('session_shutdown')({}, f.h.ctx);
      assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, initialCloses + 1, 'cleanup must not close the same recovery twice');
    }));
  }
}

for (const event of ['session_before_switch', 'session_shutdown']) {
  for (const operation of ['send', 'resume', 'start']) {
    test(`OMP isolates late ${operation} receipt after ${event}`, () => withRaceFixture(async f => {
      const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
      await f.plan({ [operation]: { gate: 'late' }, wait: { gate: 'background' } });
      const pending = f.call(operation === 'start' ? { op: operation, provider: 'omp', prompt: 'late' }
        : { op: operation, id, text: 'late', notify: true }).catch(error => error);
      await f.entered('late');
      const lifecycle = f.h.handlers.get(event)({}, f.h.ctx);
      if (event !== 'session_shutdown') await lifecycle;
      await f.release('late');
      const result = await pending;
      await lifecycle;
      assert.match(result.message ?? '', /session|shutdown|stale|changed/i);
      assert.equal(f.h.sentMessages.length, 0);
      assert.equal((await f.calls()).filter(c => c.args[0] === 'wait').length, 0, 'late receipt must not start a watcher');
      if (operation === 'start') assert.equal((await f.calls()).filter(c => c.args[0] === 'send').length, 0);
    }));
  }
}

test('OMP silent completion releases capacity only on a trusted terminal receipt', () => withRaceFixture(async f => {
  await f.plan({ wait: { gate: 'terminal' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work', notify: false })).details.id;
  await assert.rejects(f.call({ op: 'start', provider: 'omp', prompt: 'overflow' }), /maxConcurrent/);
  await f.release('terminal');
  await until(async () => await f.state(id) === 'completed');
  assert.equal(f.h.sentMessages.length, 0);
  await f.call({ op: 'start', provider: 'omp' });
}));

for (const closeReply of [{ closed: false }, { closed: true, id: 'omp:wrong' }, {}]) {
  test(`OMP unconfirmed close detaches idempotently and frees slot: ${JSON.stringify(closeReply)}`, () => withRaceFixture(async f => {
    const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
    await f.plan({ close: { reply: closeReply } });
    const closed = (await f.call({ op: 'close', id })).details;
    assert.equal(closed.closed, true);
    assert.equal(closed.detached, true);
    assert.equal(closed.closeConfirmed, false);
    await f.plan({});
    // 并发槽位已释放，可立即启动新 worker，且再次 close 幂等不再调 CLI
    const next = (await f.call({ op: 'start', provider: 'omp' })).details;
    assert.ok(next.id);
    const repeat = (await f.call({ op: 'close', id })).details;
    assert.equal(repeat.detached, true);
    assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
  }));
}

test('OMP contradictory watcher exit cannot release a running slot', () => withRaceFixture(async f => {
  await f.plan({ wait: { reply: { status: 'completed' }, code: 1 } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await until(() => f.h.sentMessages.length === 1);
  assert.equal(await f.state(id), 'running');
  await assert.rejects(f.call({ op: 'start', provider: 'omp' }), /maxConcurrent/);
  await f.plan({});
  await f.call({ op: 'wait', id, timeout: 0 });
  assert.equal(await f.state(id), 'completed');
  await f.call({ op: 'start', provider: 'omp' });
}));

test('OMP late-start cleanup with unknown close outcome retains its reserved slot', () => withRaceFixture(async f => {
  await f.plan({ start: { gate: 'late-start' }, close: { reply: { closed: null } } });
  const pending = f.call({ op: 'start', provider: 'omp', prompt: 'do not send' }).catch(error => error);
  await f.entered('late-start');
  await f.h.handlers.get('session_before_switch')({}, f.h.ctx);
  await f.release('late-start');
  assert.match((await pending).message ?? '', /session|changed/);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'send').length, 0);
  await observeCloseChange(f, 'omp:race-1');
  await assert.rejects(f.call({ op: 'start', provider: 'omp' }), /maxConcurrent/);
  await f.call({ op: 'close', id: 'omp:race-1' });
  await f.call({ op: 'start', provider: 'omp' });
}));

test('OMP unconfirmed native close detaches idempotently with diagnostic warning', () => withRaceFixture(async f => {
  await writeFile(join(f.dir, '.perch/config.yml'), 'maxConcurrent: 2\n');
  const conversation = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const oldId = `agy:native-111.0123456789abcdef-${conversation}`;
  await f.plan({ close: { reply: { id: oldId, closed: null } } });
  const closed = (await f.call({ op: 'close', id: oldId })).details;
  assert.equal(closed.closed, true);
  assert.equal(closed.detached, true);
  assert.equal(closed.closeConfirmed, false);
  assert.match(closed.warning, /detached/i);
  const repeat = (await f.call({ op: 'close', id: oldId })).details;
  assert.equal(repeat.detached, true);
  assert.equal((await f.calls()).filter(c => c.args[0] === 'close').length, 1);
}));

for (const delivery of ['steered', 'queued']) {
  test(`OMP full limit still admits an active ${delivery} message`, () => withRaceFixture(async f => {
    await f.plan({ wait: { gate: 'active-turn' } });
    const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
    await f.entered('active-turn');
    await f.plan({ send: { reply: { accepted: true, [delivery]: true } }, wait: { gate: 'active-turn' } });
    const sent = await f.call({ op: 'send', id, text: 'follow up', steer: true });
    assert.equal(sent.details[delivery], true);
    await assert.rejects(f.call({ op: 'start', provider: 'omp' }), /maxConcurrent/);
    await f.release('active-turn');
    await until(() => f.h.sentMessages.length === 1);
    assert.equal(await f.state(id), 'completed');
    await f.call({ op: 'start', provider: 'omp' });
  }));
}

test('OMP compresses unchanged worker reads and preserves new content and turns', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const firstReply = [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'same reply' }];
  await f.plan({ wait: { gate: 'poll-turn-one' }, history: { reply: firstReply }, 'wait:probe': { code: 2, reply: { id: 'omp:race-1', status: 'timeout' } } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'first' })).details.id;
  await f.entered('poll-turn-one');
  const firstList = await f.call({ op: 'list', owned: true });
  const secondList = await f.call({ op: 'list', owned: true });
  assert.match(firstList.content[0].text, /omp:race-1/);
  assert.match(secondList.content[0].text, /no change/i);
  assert.deepEqual(secondList.details, firstList.details);
  await sleep(1050);
  const laterList = await f.call({ op: 'list', owned: true });
  assert.ok(laterList.details[0].elapsedSeconds > firstList.details[0].elapsedSeconds);
  assert.match(laterList.content[0].text, /no change/i);
  assert.match((await f.call({ op: 'list', owned: true, full: true })).content[0].text, /omp:race-1/);
  const firstHistory = await f.call({ op: 'history', id });
  const secondHistory = await f.call({ op: 'history', id });
  assert.match(firstHistory.content[0].text, /same reply/);
  assert.match(secondHistory.content[0].text, /no change/i);
  assert.match((await f.call({ op: 'history', id, full: true })).content[0].text, /same reply/);
  assert.match((await f.call({ op: 'wait', id, timeout: 0 })).content[0].text, /timeout/);
  assert.match((await f.call({ op: 'wait', id, timeout: 0 })).content[0].text, /no change/i);
  assert.match((await f.call({ op: 'wait', id, timeout: 0, full: true })).content[0].text, /timeout/);
  await f.plan({ wait: { gate: 'poll-turn-one' }, history: { reply: [...firstReply, { role: 'assistant', text: 'new output' }] }, 'wait:probe': { code: 2, reply: { id, status: 'timeout' } } });
  assert.match((await f.call({ op: 'history', id })).content[0].text, /new output/);
  await f.plan({ wait: { gate: 'poll-turn-one' }, history: { reply: firstReply }, 'wait:probe': { code: 2, reply: { id, status: 'timeout' } } });
  await f.call({ op: 'history', id });
  await f.release('poll-turn-one');
  const changedList = await until(async () => {
    const result = await f.call({ op: 'list', owned: true });
    return result.details.find(row => row.id === id)?.state === 'completed' ? result : undefined;
  });
  assert.doesNotMatch(changedList.content[0].text, /no change/i);
  await f.plan({ 'wait:probe': { reply: { id, status: 'completed' } }, history: { reply: firstReply }, 'history:watch': { reply: firstReply } });
  assert.match((await f.call({ op: 'wait', id, timeout: 0 })).content[0].text, /completed/);
  await f.plan({ wait: { gate: 'poll-turn-two' }, history: { reply: firstReply }, 'wait:probe': { code: 2, reply: { id, status: 'timeout' } } });
  await f.call({ op: 'send', id, text: 'second' });
  await f.entered('poll-turn-two');
  assert.match((await f.call({ op: 'history', id })).content[0].text, /same reply/);
  assert.doesNotMatch((await f.call({ op: 'wait', id, timeout: 0 })).content[0].text, /no change/i);
}));

test('OMP does not cache a late history reply under a newer worker turn', () => withRaceFixture(async f => {
  const reply = [{ role: 'assistant', text: 'same reply' }];
  await f.plan({ wait: { gate: 'old-turn' }, 'history:tail': { gate: 'old-history', reply } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'first' })).details.id;
  await f.entered('old-turn');
  const oldHistory = f.call({ op: 'history', id, limit: 1 });
  await f.entered('old-history');
  await f.plan({ wait: { gate: 'new-turn' }, 'history:tail': { reply } });
  await f.call({ op: 'send', id, text: 'second' });
  await f.entered('new-turn');
  await f.release('old-history');
  assert.match((await oldHistory).content[0].text, /same reply/);
  assert.match((await f.call({ op: 'history', id, limit: 1 })).content[0].text, /same reply/);
  assert.match((await f.call({ op: 'history', id, limit: 1 })).content[0].text, /no change/i);
}));

test('OMP does not cache history across a worker completion', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const reply = [{ role: 'assistant', text: 'same reply' }];
  await f.plan({ wait: { gate: 'finish-worker' }, 'history:tail': { gate: 'finish-history', reply } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await f.entered('finish-worker');
  const oldHistory = f.call({ op: 'history', id, limit: 1 });
  await f.entered('finish-history');
  await f.release('finish-worker');
  await until(async () => (await f.state(id)) === 'completed');
  await f.plan({ 'history:tail': { reply } });
  await f.release('finish-history');
  assert.match((await oldHistory).content[0].text, /same reply/);
  assert.match((await f.call({ op: 'history', id, limit: 1 })).content[0].text, /same reply/);
  assert.match((await f.call({ op: 'history', id, limit: 1 })).content[0].text, /no change/i);
}));

test('OMP does not cache history across replacement of a worker with the same ID', () => withRaceFixture(async f => {
  const reply = [{ role: 'assistant', text: 'same reply' }];
  await f.plan({ wait: { gate: 'identity-old' }, 'history:tail': { gate: 'identity-history', reply } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'first' })).details.id;
  await f.entered('identity-old');
  const oldHistory = f.call({ op: 'history', id, limit: 1 });
  await f.entered('identity-history');
  await f.call({ op: 'close', id, force: true });
  await f.plan({ start: { reply: { id, provider: 'omp' } }, wait: { gate: 'identity-new' }, 'history:tail': { reply } });
  await f.call({ op: 'start', provider: 'omp', prompt: 'second' });
  await f.entered('identity-new');
  await f.release('identity-history');
  assert.match((await oldHistory).content[0].text, /same reply/);
  assert.match((await f.call({ op: 'history', id, limit: 1 })).content[0].text, /same reply/);
  assert.match((await f.call({ op: 'history', id, limit: 1 })).content[0].text, /no change/i);
}));

test('OMP board snapshot reappears when a receipt changes without an item status change', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const board = params => f.h.tools.get('board').execute('board', params, undefined, undefined, f.h.ctx);
  const item = (await board({ op: 'create', title: 'poll board', criteria: 'done' })).details.item.id;
  await f.plan({ wait: { gate: 'poll-board' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work', item, boardRole: 'execute' })).details.id;
  await f.entered('poll-board');
  const first = await board({ op: 'snapshot' });
  const repeated = await board({ op: 'snapshot' });
  assert.match(first.content[0].text, /poll board/);
  assert.match(repeated.content[0].text, /no change/i);
  assert.deepEqual(repeated.details, first.details);
  const store = new BoardStore(boardPath(root));
  try { store.receipt(id, 'new-receipt', 'new worker evidence'); } finally { store.close(); }
  const changed = JSON.parse((await board({ op: 'snapshot' })).content[0].text);
  assert.deepEqual(changed.receiptCounts, [{ item, count: 1 }]);
  assert.match((await board({ op: 'snapshot', item })).content[0].text, /new worker evidence/);
  assert.match((await board({ op: 'snapshot' })).content[0].text, /no change/i);
  assert.match((await board({ op: 'snapshot', full: true })).content[0].text, /poll board/);
  await board({ op: 'edit', item, title: 'updated board' });
  assert.match((await board({ op: 'snapshot' })).content[0].text, /updated board/);
}));

test('OMP retains full reads for an external session without a tracked generation', () => withRaceFixture(async f => {
  const reply = [{ role: 'assistant', text: 'external reply' }];
  await f.plan({ history: { reply } });
  assert.match((await f.call({ op: 'history', id: 'omp:external' })).content[0].text, /external reply/);
  assert.match((await f.call({ op: 'history', id: 'omp:external' })).content[0].text, /external reply/);
}));

test('OMP repeated terminal wait does not duplicate or skip a board receipt', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const board = params => f.h.tools.get('board').execute('board', params, undefined, undefined, f.h.ctx);
  const item = (await board({ op: 'create', title: 'wait receipt', criteria: 'done' })).details.item.id;
  await f.plan({ wait: { gate: 'receipt-watcher' }, 'history:watch': { reply: [{ role: 'assistant', text: 'receipt body' }] } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work', item, boardRole: 'execute' })).details.id;
  await f.entered('receipt-watcher');
  await f.plan({ wait: { gate: 'receipt-watcher' }, 'wait:probe': { reply: { id, status: 'completed' } }, 'history:watch': { reply: [{ role: 'assistant', text: 'receipt body' }] } });
  assert.match((await f.call({ op: 'wait', id, timeout: 0 })).content[0].text, /completed/);
  assert.match((await f.call({ op: 'wait', id, timeout: 0 })).content[0].text, /no change/i);
  const store = new BoardStore(boardPath(root));
  try {
    const receipts = store.snapshot().items.find(row => row.id === item).history.filter(entry => entry.kind === 'receipt');
    assert.equal(receipts.length, 1);
    assert.match(receipts[0].text, /receipt body/);
  } finally { store.close(); }
}));

test('OMP buffers a completed worker while the director is busy', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  await f.plan({ wait: { gate: 'busy-finish' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await f.entered('busy-finish');
  await f.release('busy-finish');
  await until(async () => (await f.state(id)) === 'completed');
  assert.equal(f.h.sentMessages.length, 0, 'busy director must not receive a queued follow-up');
}));

test('OMP flushes on agent_end with a fresh context for the same session', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  await f.plan({ wait: { gate: 'fresh-context' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await f.entered('fresh-context');
  await f.release('fresh-context');
  await until(async () => (await f.state(id)) === 'completed');
  await f.h.handlers.get('agent_end')({}, { ...f.h.ctx, isIdle: () => true });
  await until(() => f.h.sentMessages.length === 1);
}));

for (const consumed of [12, 7]) {
  test(`OMP coalesces twelve busy completions after ${consumed} histories`, () => withRaceFixture(async f => {
    await writeFile(join(f.dir, '.perch/config.yml'), 'maxConcurrent: 0\n');
    f.h.ctx.isIdle = () => false;
    const reply = [{ role: 'user', text: 'work' }, { role: 'assistant', text: 'done' }];
    await f.plan({ wait: { gate: 'batch-finish' }, history: { reply }, 'history:watch': { reply } });
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push((await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id);
    await f.release('batch-finish');
    await until(async () => (await f.call({ op: 'list', owned: true })).details.filter(row => row.state === 'completed').length === 12, 10000);
    for (const id of ids.slice(0, consumed)) await f.call({ op: 'history', id });
    assert.equal(f.h.sentMessages.length, 0);
    f.h.ctx.isIdle = () => true;
    await f.h.handlers.get('agent_end')({ willContinue: true }, f.h.ctx);
    await sleep(30);
    assert.equal(f.h.sentMessages.length, 0);
    await f.h.handlers.get('agent_end')({ willContinue: false }, f.h.ctx);
    if (consumed === 12) {
      await sleep(30);
      assert.equal(f.h.sentMessages.length, 0);
    } else {
      await until(() => f.h.sentMessages.length === 1);
      const message = f.h.sentMessages[0].message;
      assert.equal(message.customType, 'perch-worker-event');
      assert.equal(message.display, true);
      assert.equal(message.details.workers.length, 12 - consumed);
      assert.ok(ids.slice(consumed).every(id => message.content.includes(id)));
    }
  }));
}

test('OMP reads history by ID for an untracked session', () => withRaceFixture(async f => {
  const messages = [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'reply' }];
  await f.plan({ history: { reply: messages } });
  const result = await f.call({ op: 'history', id: 'omp:untracked' });
  assert.deepEqual(result.details, messages);
}));

test('OMP acknowledges a unique default history tail containing the current result', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const history = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `old-${index}` }));
  history.push({ role: 'user', text: 'work' }, { role: 'assistant', text: 'done' });
  await f.plan({ wait: { gate: 'long-history' }, 'history:watch': { reply: history }, history: { reply: history.slice(-20) } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await f.entered('long-history');
  await f.release('long-history');
  await until(async () => (await f.state(id)) === 'completed');
  await f.call({ op: 'history', id });
  assert.equal(f.h.handlers.get('context')({ messages: [] }, f.h.ctx), undefined);
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await sleep(30);
  assert.equal(f.h.sentMessages.length, 0);
}));

test('OMP history begun before completion does not consume the new result', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  await f.plan({ wait: { gate: 'finish-crossing' }, history: { gate: 'history-crossing', reply: [{ role: 'assistant', text: 'old' }] } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await f.entered('finish-crossing');
  const history = f.call({ op: 'history', id });
  await f.entered('history-crossing');
  await f.release('finish-crossing');
  await until(async () => (await f.state(id)) === 'completed');
  await f.release('history-crossing');
  await history;
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
  assert.match(f.h.sentMessages[0].message.content, new RegExp(id));
}));

test('OMP does not acknowledge an older reply returned by history', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  await f.plan({
    wait: { gate: 'fresh-finish' },
    'history:watch': { reply: [{ role: 'assistant', text: 'new reply' }] },
    history: { reply: [{ role: 'user', text: 'old prompt' }, { role: 'assistant', text: 'old reply' }] },
  });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'new prompt' })).details.id;
  await f.entered('fresh-finish');
  await f.release('fresh-finish');
  await until(async () => (await f.state(id)) === 'completed');
  await f.call({ op: 'history', id });
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
  assert.match(f.h.sentMessages[0].message.content, /new reply/);
}));

test('OMP retains a new same-text reply when history still contains the previous turn', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const old = [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'done' }];
  const fresh = [...old, { role: 'user', text: 'second' }, { role: 'assistant', text: 'done' }];
  await f.plan({ wait: { gate: 'same-first' }, 'history:watch': { reply: old }, history: { reply: old } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'first' })).details.id;
  await f.entered('same-first');
  await f.release('same-first');
  await until(async () => (await f.state(id)) === 'completed');
  await f.plan({ wait: { gate: 'same-second' }, 'history:watch': { reply: fresh }, history: { reply: old } });
  await f.call({ op: 'send', id, text: 'second' });
  await f.entered('same-second');
  await f.release('same-second');
  await until(async () => (await f.state(id)) === 'completed');
  await f.call({ op: 'history', id });
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, { ...f.h.ctx });
  await until(() => f.h.sentMessages.length === 1);
  assert.match(f.h.sentMessages[0].message.content, /turn #2/);
  await f.plan({ history: { reply: fresh } });
  await f.call({ op: 'history', id });
  assert.equal(f.h.handlers.get('context')({ messages: [] }, f.h.ctx), undefined);
}));

test('OMP retains the reminder when identical history windows occur in two turns', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const old = [{ role: 'user', text: 'same' }, { role: 'assistant', text: 'done' }];
  const fresh = [...old, ...old];
  await f.plan({ wait: { gate: 'identical-first' }, 'history:watch': { reply: old } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'same' })).details.id;
  await f.entered('identical-first');
  await f.release('identical-first');
  await until(async () => (await f.state(id)) === 'completed');
  await f.plan({ wait: { gate: 'identical-second' }, 'history:watch': { reply: fresh }, history: { reply: old } });
  await f.call({ op: 'send', id, text: 'same' });
  await f.entered('identical-second');
  await f.release('identical-second');
  await until(async () => (await f.state(id)) === 'completed');
  await f.call({ op: 'history', id });
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
}));

test('OMP preserves a reminder for an existing session without a proven history baseline', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const old = [{ role: 'user', text: 'same' }, { role: 'assistant', text: 'done' }];
  await f.plan({ wait: { gate: 'existing-finish' }, 'history:watch': { reply: old }, history: { reply: old } });
  const id = 'omp:existing';
  await f.call({ op: 'send', id, text: 'same' });
  await f.entered('existing-finish');
  await f.release('existing-finish');
  await until(async () => (await f.state(id)) === 'completed');
  await f.call({ op: 'history', id });
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
}));

test('OMP does not treat a previous reply as the result after a newer user message', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const history = [{ role: 'user', text: 'old' }, { role: 'assistant', text: 'old result' }, { role: 'user', text: 'new' }];
  await f.plan({ wait: { gate: 'no-new-reply' }, 'history:watch': { reply: history }, history: { reply: history } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'new' })).details.id;
  await f.entered('no-new-reply');
  await f.release('no-new-reply');
  await until(async () => (await f.state(id)) === 'completed');
  await f.call({ op: 'history', id });
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
  assert.doesNotMatch(f.h.sentMessages[0].message.content, /old result/);
}));

test('OMP records a late terminal wait after the AGY watcher times out', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const created = await f.h.tools.get('board').execute('board', { op: 'create', title: 'late receipt', criteria: 'done' }, undefined, undefined, f.h.ctx);
  const item = created.details.item.id;
  await f.plan({ wait: { code: 2, reply: { status: 'timeout', reason: 'monitor_not_ready', error: 'not ready' } } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work', item, boardRole: 'execute' })).details.id;
  await until(async () => (await f.call({ op: 'list', owned: true })).details.some(row => row.id === id && row.error === 'not ready'));
  await f.plan({ 'wait:probe': { reply: { id, status: 'completed' } }, 'history:all': { code: 1 }, 'history:tail': { reply: [{ role: 'assistant', text: 'late result' }] } });
  await f.call({ op: 'wait', id, timeout: 0 });
  const store = new BoardStore(boardPath(root));
  try {
    await until(() => store.snapshot().items.find(row => row.id === item)?.history.some(entry => entry.kind === 'receipt' && entry.text.includes('late result')));
    assert.equal(store.snapshot().items.find(row => row.id === item).history.filter(entry => entry.kind === 'receipt').length, 1);
  } finally { store.close(); }
}));

test('OMP records the reply when complete history exceeds the output limit', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const created = await f.h.tools.get('board').execute('board', { op: 'create', title: 'overflow receipt', criteria: 'done' }, undefined, undefined, f.h.ctx);
  const item = created.details.item.id;
  await f.plan({ wait: { code: 2, reply: { status: 'timeout', reason: 'monitor_not_ready', error: 'not ready' } } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work', item, boardRole: 'execute' })).details.id;
  await until(async () => (await f.call({ op: 'list', owned: true })).details.some(row => row.id === id && row.error === 'not ready'));
  await f.plan({ 'wait:probe': { reply: { id, status: 'completed' } }, 'history:all': { overflow: true }, 'history:tail': { reply: [{ role: 'assistant', text: 'overflow fallback result' }] } });
  await f.call({ op: 'wait', id, timeout: 0 });
  const store = new BoardStore(boardPath(root));
  try {
    const receipts = store.snapshot().items.find(row => row.id === item).history.filter(entry => entry.kind === 'receipt');
    assert.equal(receipts.length, 1);
    assert.match(receipts[0].text, /overflow fallback result/);
  } finally { store.close(); }
}));

test('OMP records failure details when explicit wait wins the watcher race', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const created = await f.h.tools.get('board').execute('board', { op: 'create', title: 'failed receipt', criteria: 'done' }, undefined, undefined, f.h.ctx);
  const item = created.details.item.id;
  await f.plan({ wait: { gate: 'failed-watcher' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work', item, boardRole: 'execute' })).details.id;
  await f.entered('failed-watcher');
  await f.plan({ wait: { gate: 'failed-watcher' }, 'wait:probe': { code: 1, reply: { id, status: 'failed', error: 'rejected', queuedNotDelivered: 2, reason: 'auth' } } });
  await f.call({ op: 'wait', id, timeout: 0 });
  await f.release('failed-watcher');
  const store = new BoardStore(boardPath(root));
  try {
    const receipts = store.snapshot().items.find(row => row.id === item).history.filter(entry => entry.kind === 'receipt');
    assert.equal(receipts.length, 1);
    assert.match(receipts[0].text, /rejected.*2.*not delivered.*auth/);
  } finally { store.close(); }
}));

test('OMP keeps only the latest worker turn and does not restart an aborted director', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  await f.plan({ wait: { gate: 'first-turn' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'first' })).details.id;
  await f.entered('first-turn');
  await f.release('first-turn');
  await until(async () => (await f.state(id)) === 'completed');
  await f.plan({ wait: { gate: 'second-turn' } });
  await f.call({ op: 'send', id, text: 'second' });
  await f.entered('second-turn');
  await f.release('second-turn');
  await until(async () => (await f.state(id)) === 'completed');
  f.h.handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'aborted' } }, f.h.ctx);
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await sleep(30);
  assert.equal(f.h.sentMessages.length, 0);
  f.h.handlers.get('agent_start')({}, f.h.ctx);
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
  assert.equal(f.h.sentMessages[0].message.details.workers.length, 1);
}));

test('OMP preserves an unconsumed completion when send delivery is unknown', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  await f.plan({ wait: { gate: 'prior-completion' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'first' })).details.id;
  await f.entered('prior-completion');
  await f.release('prior-completion');
  await until(async () => (await f.state(id)) === 'completed');
  await f.plan({ send: { code: 1, reply: { accepted: null } }, 'wait:probe': { code: 2, reply: { id, status: 'timeout' } }, wait: { gate: 'uncertain-turn' } });
  const result = await f.call({ op: 'send', id, text: 'second' });
  assert.equal(result.details.accepted, null);
  await f.entered('uncertain-turn');
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
  assert.match(f.h.sentMessages[0].message.content, /turn #1\)/);
}));

test('OMP distinguishes a later completion after unknown send delivery', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  const old = [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'done' }];
  const fresh = [...old, { role: 'user', text: 'second' }, { role: 'assistant', text: 'done' }];
  await f.plan({ wait: { gate: 'unknown-first' }, 'history:watch': { reply: old } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'first' })).details.id;
  await f.entered('unknown-first');
  await f.release('unknown-first');
  await until(async () => (await f.state(id)) === 'completed');
  await f.plan({ send: { code: 1, reply: { accepted: null } }, 'wait:probe': { code: 2, reply: { id, status: 'timeout' } }, wait: { gate: 'unknown-second' }, 'history:watch': { reply: fresh }, history: { reply: old } });
  await f.call({ op: 'send', id, text: 'second' });
  await f.entered('unknown-second');
  await f.release('unknown-second');
  await until(async () => (await f.state(id)) === 'completed');
  await f.call({ op: 'history', id });
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await until(() => f.h.sentMessages.length === 1);
}));

test('OMP clears buffered completions when changing sessions', () => withRaceFixture(async f => {
  f.h.ctx.isIdle = () => false;
  await f.plan({ wait: { gate: 'switch-finish' } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await f.entered('switch-finish');
  await f.release('switch-finish');
  await until(async () => (await f.state(id)) === 'completed');
  await f.h.handlers.get('session_before_switch')({}, f.h.ctx);
  f.h.ctx.isIdle = () => true;
  await f.h.handlers.get('agent_end')({}, f.h.ctx);
  await sleep(30);
  assert.equal(f.h.sentMessages.length, 0);
}));

test('OMP keeps a worker running when AGY monitoring is not ready', () => withRaceFixture(async f => {
  await f.plan({ wait: { code: 2, reply: { status: 'timeout', reason: 'monitor_not_ready', error: 'AGY monitoring is not ready; inspect the existing session before retrying' } } });
  const id = (await f.call({ op: 'start', provider: 'omp', prompt: 'work' })).details.id;
  await until(async () => (await f.call({ op: 'list', owned: true })).details.some(row => row.id === id && /monitoring is not ready/.test(row.error ?? '')));
  assert.equal(await f.state(id), 'running');
  assert.equal(f.h.sentMessages.length, 0);
}));

function createHarness(dir, extOptions) {
  const handlers = new Map();
  const tools = new Map();
  const sentMessages = [];
  const statuses = [];
  let activeTools = ['vibe_spawn', 'vibe_send', 'vibe_wait', 'vibe_list', 'vibe_kill'];
  const ctx = {
    mode: 'rpc',
    cwd: dir,
    agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'active' } }) },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'omp-main-test', getBranch: () => [] },
    hasUI: false,
    ui: { notify: () => {}, setStatus: (key, value) => statuses.push({ key, value }) },
  };
  const pi = {
    arktype: schema => schema,
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: () => {},
    registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'Director',
    getActiveTools: () => [...activeTools],
    setActiveTools: async names => { activeTools = [...names]; },
    sendMessage: (message, options) => { sentMessages.push({ message, options }); },
    sendUserMessage: async () => {},
  };
  extension(pi, extOptions);
  return { handlers, tools, sentMessages, statuses, ctx, getActiveTools: () => activeTools };
}

test('OMP extension registers perch tool, tracks ledger with name/owned, pushes async completion and cleans up on shutdown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-tool-'));
  const bin = join(dir, 'fake-perch');
  const logPath = join(dir, 'calls.jsonl');
  const releasePath = join(dir, 'release');
  const previous = {
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIXTURE_LOG: process.env.PERCH_FIXTURE_LOG,
    PERCH_FIXTURE_RELEASE: process.env.PERCH_FIXTURE_RELEASE,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
  };
  await writeFile(bin, fakePerchScript);
  await chmod(bin, 0o700);
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIXTURE_LOG = logPath;
  process.env.PERCH_FIXTURE_RELEASE = releasePath;
  process.env.PERCH_HEARTBEAT_MS = '0';
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
  process.env.PERCH_CONFIG_DIR = join(dir, 'config');

  const h = createHarness(dir);
  await h.handlers.get('session_start')({}, h.ctx);
  try {
    const perch = h.tools.get('perch');
    assert.ok(perch, 'perch tool must be registered');
    assert.equal(h.handlers.get('context')({ messages: [] }, h.ctx), undefined, 'idle ledger injects nothing');

    await h.handlers.get('mode_changed')({ state: { vibe: { status: 'active' } } }, h.ctx);
    assert.ok(h.getActiveTools().includes('perch'), 'perch tool must be activated in vibe mode');

    const started = await perch.execute('t1', {
      op: 'start',
      name: 'investigate-bug',
      provider: 'agy',
      model: 'gemini-4-neon',
      prompt: 'Investigate the root cause\nwith details',
    }, undefined, undefined, h.ctx);
    assert.equal(started.details.id, 'agy:11111111-1111-4111-8111-111111111111');
    assert.equal(started.details.name, 'investigate-bug');
    assert.equal(started.details.accepted, true);
    assert.equal(started.details.notify, true);

    const runningLedger = h.handlers.get('context')({ messages: [] }, h.ctx);
    assert.ok(runningLedger, 'running task must appear in context ledger');
    assert.match(runningLedger.messages[0].content, /investigate-bug/);
    assert.match(runningLedger.messages[0].content, /running/);

    const ownedList = await perch.execute('t1b', { op: 'list', owned: true }, undefined, undefined, h.ctx);
    assert.equal(ownedList.details.length, 1, 'owned=true excludes foreign terminal sessions');
    assert.equal(ownedList.details[0].name, 'investigate-bug');
    assert.equal(ownedList.details[0].state, 'running');

    const instantWait = await perch.execute('t2', { op: 'wait', id: started.details.id, timeout: 0 }, undefined, undefined, h.ctx);
    assert.deepEqual(instantWait.details, { id: started.details.id, status: 'timeout' });

    assert.equal(h.sentMessages.length, 0, 'notification must wait until background wait completes');
    await writeFile(releasePath, 'go');
    await until(() => h.sentMessages.length === 1);

    const pushed = h.sentMessages[0];
    assert.deepEqual(pushed.options, { triggerTurn: true, deliverAs: 'followUp' });
    assert.equal(pushed.message.customType, 'perch-worker-event');
    assert.match(pushed.message.content, /investigate-bug/);
    assert.match(pushed.message.content, /agy:11111111-1111-4111-8111-111111111111/);
    assert.match(pushed.message.content, /completed/);
    assert.match(pushed.message.content, /Root cause found in adapter\.mjs:42/);

    // Completed task stays UNHANDLED in ledger if the turn aborts or errors.
    const unhandledLedger = h.handlers.get('context')({ messages: [] }, h.ctx);
    assert.match(unhandledLedger.messages[0].content, /UNHANDLED/);
    h.handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'aborted' } }, h.ctx);
    const stillUnhandled = h.handlers.get('context')({ messages: [] }, h.ctx);
    assert.match(stillUnhandled.messages[0].content, /UNHANDLED/);

    // Clean stop acknowledges the ledger entry.
    h.handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'stop' } }, h.ctx);
    assert.equal(h.handlers.get('context')({ messages: [] }, h.ctx), undefined);

    const allListed = await perch.execute('t4', { op: 'list' }, undefined, undefined, h.ctx);
    assert.equal(allListed.details.length, 2);
    assert.equal(allListed.details[0].owned, true);
    assert.equal(allListed.details[0].name, 'investigate-bug');
    assert.equal(allListed.details[1].owned, undefined);

    await h.handlers.get('session_shutdown')({}, h.ctx);
    const calls = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(calls.some(c => c.args[0] === 'start' && c.args.includes('--model') && c.args.includes('gemini-4-neon')));
    assert.ok(calls.some(c => c.args[0] === 'send' && c.args.includes('--stdin')
      && c.stdin.startsWith('Investigate the root cause\nwith details')
      && c.stdin.includes('AGY read_file 必须传绝对路径（含工作目录前缀）')));
    const closed = calls.find(c => c.args[0] === 'close' && c.args[1] === started.details.id);
    assert.deepEqual(closed?.guard, { id: started.details.id, generation: `start:${started.details.id}` });
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP perch extension refreshes the status bar without waking the director', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-heartbeat-'));
  const bin = join(dir, 'fake-perch');
  const releasePath = join(dir, 'release');
  const previous = {
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIXTURE_RELEASE: process.env.PERCH_FIXTURE_RELEASE,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
  };
  await writeFile(bin, fakePerchScript);
  await chmod(bin, 0o700);
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIXTURE_RELEASE = releasePath;
  process.env.PERCH_HEARTBEAT_MS = '80';
  process.env.PERCH_CONFIG_DIR = join(dir, 'config');

  const h = createHarness(dir);
  await h.handlers.get('session_start')({}, h.ctx);
  try {
    const perch = h.tools.get('perch');
    await perch.execute('t1', {
      op: 'start',
      name: 'slow-design',
      provider: 'agy',
      model: 'gemini-4-neon',
      prompt: 'Design carefully',
    }, undefined, undefined, h.ctx);

    const initialCount = h.statuses.length;
    await until(() => h.statuses.length > initialCount);
    assert.equal(h.sentMessages.length, 0);

    await writeFile(releasePath, 'go');
    await until(() => h.sentMessages.some(m => m.message.customType === 'perch-worker-event'));
    await h.handlers.get('session_shutdown')({}, h.ctx);
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP perch extension cancels pending async watchers across session switch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-switch-'));
  const bin = join(dir, 'fake-perch');
  const releasePath = join(dir, 'release');
  const previous = {
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIXTURE_RELEASE: process.env.PERCH_FIXTURE_RELEASE,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
  };
  await writeFile(bin, fakePerchScript);
  await chmod(bin, 0o700);
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIXTURE_RELEASE = releasePath;
  process.env.PERCH_HEARTBEAT_MS = '0';
  process.env.PERCH_CONFIG_DIR = join(dir, 'config');

  const h = createHarness(dir);
  try {
    const perch = h.tools.get('perch');
    await perch.execute('t1', { op: 'send', id: 'agy:11111111-1111-4111-8111-111111111111', text: 'hello' }, undefined, undefined, h.ctx);
    await h.handlers.get('session_before_switch')({}, h.ctx);
    await writeFile(releasePath, 'go');
    await sleep(120);
    assert.equal(h.sentMessages.length, 0, 'cancelled watcher must not push into switched session');
    await h.handlers.get('session_shutdown')({}, h.ctx);
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP extension hides perch tool inside managed PERCH_MANAGED_WORKER sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-worker-guard-'));
  const previous = process.env.PERCH_MANAGED_WORKER;
  process.env.PERCH_MANAGED_WORKER = '1';
  try {
    const h = createHarness(dir);
    assert.equal(h.tools.has('perch'), false, 'managed worker must not register perch tool');
    await h.handlers.get('mode_changed')({ state: { vibe: { status: 'active' } } }, h.ctx);
    assert.equal(h.getActiveTools().includes('perch'), false, 'managed worker must not activate perch tool in vibe mode');
  } finally {
    if (previous === undefined) delete process.env.PERCH_MANAGED_WORKER;
    else process.env.PERCH_MANAGED_WORKER = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP perch tool defaults to native side pane in TUI mode, discovers new session, and skips close on shutdown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-native-'));
  const bin = join(dir, 'fake-perch');
  const logPath = join(dir, 'calls.jsonl');
  const launchedMarker = join(dir, 'launched');
  const releasePath = join(dir, 'release');
  const nativeScript = `#!${process.execPath}
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const log = process.env.PERCH_FIXTURE_LOG;
const launched = process.env.PERCH_FIXTURE_LAUNCHED;
const release = process.env.PERCH_FIXTURE_RELEASE;
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const stdin = Buffer.concat(chunks).toString('utf8');
  if (log) appendFileSync(log, JSON.stringify({ args, stdin, workerEnv: process.env.PERCH_MANAGED_WORKER }) + '\\n');
  const cmd = args[0];
  if (cmd === 'list') {
    const rows = [];
    if (existsSync(launched)) {
      rows.push({
        id: 'agy:native-999.0123456789abcdef-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        provider: 'agy',
        kind: 'session',
        pid: 999,
        status: 'idle',
        send: true,
        wait: true,
        history: true,
        cwd: ${JSON.stringify(dir)},
      });
    }
    console.log(JSON.stringify(rows));
    return;
  }
  if (cmd === 'start' && args.includes('--native')) {
    writeFileSync(launched, 'ok');
    console.log(JSON.stringify({ provider: args[1], mode: 'native', pane: { backend: 'tern', id: 'pane-42' } }));
    return;
  }
  if (cmd === 'send') {
    console.log(JSON.stringify({ accepted: true }));
    return;
  }
  if (cmd === 'wait') {
    const finish = () => { console.log(JSON.stringify({ id: args[1], status: 'completed' })); process.exit(0); };
    if (existsSync(release)) return finish();
    const timer = setInterval(() => { if (existsSync(release)) { clearInterval(timer); finish(); } }, 10);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
    return;
  }
  if (cmd === 'history') {
    console.log(JSON.stringify([{ role: 'assistant', text: 'Native AGY finished analysis.' }]));
    return;
  }
  process.exit(1);
});
`;
  const previous = {
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIXTURE_LOG: process.env.PERCH_FIXTURE_LOG,
    PERCH_FIXTURE_LAUNCHED: process.env.PERCH_FIXTURE_LAUNCHED,
    PERCH_FIXTURE_RELEASE: process.env.PERCH_FIXTURE_RELEASE,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
    PERCH_NATIVE_DISCOVER_MS: process.env.PERCH_NATIVE_DISCOVER_MS,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
    PATH: process.env.PATH,
  };
  await writeFile(bin, nativeScript);
  await chmod(bin, 0o700);
  await writeFile(join(dir, 'tern'), `#!${process.execPath}\nconsole.log(JSON.stringify({pane:'pane-42',foreground:{pid:999}}));\n`);
  await chmod(join(dir, 'tern'), 0o700);
  process.env.PATH = `${dir}:${process.env.PATH}`;
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIXTURE_LOG = logPath;
  process.env.PERCH_FIXTURE_LAUNCHED = launchedMarker;
  process.env.PERCH_FIXTURE_RELEASE = releasePath;
  process.env.PERCH_HEARTBEAT_MS = '0';
  process.env.PERCH_NATIVE_DISCOVER_MS = '3000';
  process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
  process.env.PERCH_CONFIG_DIR = join(dir, 'config');

  const h = createHarness(dir);
  h.ctx.mode = 'tui';
  await h.handlers.get('session_start')({}, h.ctx);
  try {
    const perch = h.tools.get('perch');
    const started = await perch.execute('n1', {
      op: 'start',
      name: 'native-neon',
      provider: 'agy',
      model: 'gemini-4-neon',
      prompt: 'Analyze repo',
    }, undefined, undefined, h.ctx);
    assert.equal(started.details.mode, 'native');
    assert.deepEqual(started.details.pane, { backend: 'tern', id: 'pane-42' });
    assert.equal(started.details.id, 'agy:native-999.0123456789abcdef-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    assert.equal(started.details.accepted, true);

    await writeFile(releasePath, 'go');
    await until(() => h.sentMessages.length === 1);
    assert.match(h.sentMessages[0].message.content, /Native AGY finished analysis\./);
    assert.match(h.sentMessages[0].message.content, /perch op=history/);

    await h.handlers.get('session_shutdown')({}, h.ctx);
    const calls = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse);
    const startCall = calls.find(c => c.args[0] === 'start' && c.args.includes('--native') && c.args.includes('--pane') && c.args.includes('right'));
    assert.ok(startCall, 'expected native start call');
    // AGY native launch with prompt passes a zero-space staged file reference as positional prompt and does not double-send.
    assert.ok(!startCall.args[2].includes(' '), 'staged AGY launch prompt must have no spaces for macOS argv discovery');
    const stagedMatch = /:(\S+\.md)$/.exec(startCall.args[2]);
    assert.ok(stagedMatch, `expected staged prompt path in ${startCall.args[2]}`);
    const stagedContent = await readFile(stagedMatch[1], 'utf8');
    assert.ok(stagedContent.startsWith('Analyze repo'));
    assert.ok(stagedContent.includes('AGY read_file 必须传绝对路径（含工作目录前缀）'));
    assert.ok(!calls.some(c => c.args[0] === 'send'), 'AGY native launch must not send duplicate prompt');
    assert.ok(!calls.some(c => c.args[0] === 'close'), 'native sessions must not be closed via perch close on shutdown');
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP perch tool attaches watcher when send returns deliveryUnknown (accepted: null) and worker is running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-unknown-'));
  const bin = join(dir, 'fake-perch');
  const releasePath = join(dir, 'release');
  const unknownScript = `#!${process.execPath}
const { existsSync } = require('node:fs');
const args = process.argv.slice(2);
const release = process.env.PERCH_FIXTURE_RELEASE;
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const cmd = args[0];
  if (cmd === 'send') {
    console.log(JSON.stringify({ accepted: null }));
    process.stderr.write('Antigravity CLI did not confirm the prompt; do not resend\\n');
    process.exit(1);
  }
  if (cmd === 'wait') {
    const timeoutIdx = args.indexOf('--timeout');
    if (timeoutIdx >= 0 && args[timeoutIdx + 1] === '0') {
      console.log(JSON.stringify({ id: args[1], status: 'timeout' }));
      process.exit(2);
    }
    const finish = () => { console.log(JSON.stringify({ id: args[1], status: 'completed' })); process.exit(0); };
    if (existsSync(release)) return finish();
    const timer = setInterval(() => { if (existsSync(release)) { clearInterval(timer); finish(); } }, 10);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
    return;
  }
  if (cmd === 'history') {
    console.log(JSON.stringify([{ role: 'assistant', text: 'Recovered slow turn completed.' }]));
    return;
  }
  process.exit(1);
});
`;
  const previous = {
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIXTURE_RELEASE: process.env.PERCH_FIXTURE_RELEASE,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
  };
  await writeFile(bin, unknownScript);
  await chmod(bin, 0o700);
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIXTURE_RELEASE = releasePath;
  process.env.PERCH_HEARTBEAT_MS = '0';
  process.env.PERCH_CONFIG_DIR = join(dir, 'config');

  const h = createHarness(dir);
  await h.handlers.get('session_start')({}, h.ctx);
  try {
    const perch = h.tools.get('perch');
    const sent = await perch.execute('u1', {
      op: 'send',
      id: 'agy:11111111-1111-4111-8111-111111111111',
      text: 'Long prompt',
    }, undefined, undefined, h.ctx);
    assert.equal(sent.details.accepted, null);
    assert.equal(sent.details.running, true);
    assert.equal(sent.details.notify, true);

    await writeFile(releasePath, 'go');
    await until(() => h.sentMessages.length === 1);
    assert.match(h.sentMessages[0].message.content, /Recovered slow turn completed\./);
    await h.handlers.get('session_shutdown')({}, h.ctx);
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP extension registers perch and board tools with strict: false and nullable optional params', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-strict-'));
  try {
    const h = createHarness(dir);
    const board = h.tools.get('board');
    const perch = h.tools.get('perch');
    assert.ok(board, 'board tool must be registered');
    assert.ok(perch, 'perch tool must be registered');
    assert.equal(board.strict, false, 'board tool must explicitly set strict: false because OMP enables strict mode unless strict === false');
    assert.equal(perch.strict, false, 'perch tool must explicitly set strict: false because OMP enables strict mode unless strict === false');
    for (const [toolName, tool] of [['board', board], ['perch', perch]]) {
      for (const [key, def] of Object.entries(tool.parameters)) {
        if (!key.endsWith('?')) continue;
        assert.match(String(def), /\|\s*null\b/, `${toolName} optional param "${key}" must allow null for strict-defaulting Responses API gateways`);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP perch and board treat null optional params as omitted and keep native side-pane default in TUI mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-null-params-'));
  const bin = join(dir, 'fake-perch');
  const logPath = join(dir, 'calls.jsonl');
  const sessionFile = join(dir, 'root-session.jsonl');
  const nativeScript = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const log = process.env.PERCH_FIXTURE_LOG;
const marker = process.env.PERCH_NATIVE_MARKER;
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const stdin = Buffer.concat(chunks).toString('utf8');
  if (log) appendFileSync(log, JSON.stringify({ args, stdin }) + '\\n');
  const cmd = args[0];
  if (cmd === 'list') {
    const rows = existsSync(marker)
      ? [{ id: 'omp:33333333-3333-4333-8333-333333333333', provider: 'omp', kind: 'session', status: 'idle', cwd: process.env.PERCH_TEST_CWD, send: true, launchId: readFileSync(marker, 'utf8') }]
      : [];
    console.log(JSON.stringify(rows));
    return;
  }
  if (cmd === 'start') {
    writeFileSync(marker, process.env.PERCH_LAUNCH_ID);
    console.log(JSON.stringify({ provider: args[1], mode: 'native', pane: { backend: 'tern', id: '99999' } }));
    return;
  }
  if (cmd === 'send') {
    console.log(JSON.stringify({ accepted: true }));
    return;
  }
  if (cmd === 'wait') {
    console.log(JSON.stringify({ id: args[1], status: 'completed' }));
    return;
  }
  if (cmd === 'history') {
    console.log(JSON.stringify([{ role: 'assistant', text: 'Done.' }]));
    return;
  }
  console.log(JSON.stringify({ ok: true }));
});
`;
  const previous = {
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIXTURE_LOG: process.env.PERCH_FIXTURE_LOG,
    PERCH_NATIVE_MARKER: process.env.PERCH_NATIVE_MARKER,
    PERCH_TEST_CWD: process.env.PERCH_TEST_CWD,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
  };
  await writeFile(bin, nativeScript);
  await chmod(bin, 0o700);
  await writeFile(sessionFile, '');
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIXTURE_LOG = logPath;
  process.env.PERCH_NATIVE_MARKER = join(dir, 'started');
  process.env.PERCH_TEST_CWD = dir;
  process.env.PERCH_HEARTBEAT_MS = '0';
  process.env.PERCH_CONFIG_DIR = join(dir, 'config');

  const h = createHarness(dir);
  h.ctx.mode = 'tui';
  h.ctx.sessionManager.getSessionFile = () => sessionFile;
  try {
    const board = h.tools.get('board');
    const perch = h.tools.get('perch');

    const created = await board.execute('b-null', {
      op: 'create',
      item: null,
      parentId: null,
      decision: null,
      title: 'Nullable params check',
      description: 'Verify board accepts null for all unused optional fields.',
      criteria: 'Item created cleanly.',
      text: null,
      worker: null,
      role: null,
      target: null,
      revision: null,
      source: null,
      items: null,
      priority: null,
      handoff: null,
      task: null,
      phase: null,
    }, undefined, undefined, h.ctx);
    assert.ok(created.details.item.id, 'board create with null optional fields must succeed');

    const started = await perch.execute('p-null', {
      op: 'start',
      role: null,
      provider: 'omp',
      id: null,
      name: 'null-worker',
      owned: null,
      native: null,
      cwd: null,
      model: null,
      executable: null,
      pane: null,
      workspace: null,
      tab: null,
      prompt: 'Run read-only check',
      text: null,
      item: null,
      boardRole: null,
      notify: false,
      heartbeatSeconds: null,
      timeout: null,
      limit: null,
      all: null,
    }, undefined, undefined, h.ctx);

    assert.equal(started.details.mode, 'native', 'native: null in TUI mode must fall back to default native side pane');
    assert.equal(started.details.id, 'omp:33333333-3333-4333-8333-333333333333');
    const calls = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const startCall = calls.find(c => c.args[0] === 'start');
    assert.ok(startCall, 'start CLI call must be recorded');
    assert.ok(startCall.args.includes('--native'), 'start must include --native');
    assert.ok(!startCall.args.includes('--executable'), 'start must not pass --executable');
    assert.ok(!startCall.args.includes('--workspace'), 'start must not pass --workspace');
    assert.ok(!startCall.args.includes('--tab'), 'start must not pass --tab');
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP perch start rejects executable for non-claude providers before reserving board spawn or invoking CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-exec-'));
  const bin = join(dir, 'fake-perch');
  const logPath = join(dir, 'calls.jsonl');
  const sessionFile = join(dir, 'root-session.jsonl');
  const previous = {
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIXTURE_LOG: process.env.PERCH_FIXTURE_LOG,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
  };
  await writeFile(bin, fakePerchScript);
  await chmod(bin, 0o700);
  await writeFile(sessionFile, '');
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIXTURE_LOG = logPath;
  process.env.PERCH_CONFIG_DIR = join(dir, 'config');

  const h = createHarness(dir);
  h.ctx.sessionManager.getSessionFile = () => sessionFile;
  try {
    const board = h.tools.get('board');
    const perch = h.tools.get('perch');
    const created = await board.execute('b1', {
      op: 'create',
      title: 'Verify executable validation',
      description: 'Ensure invalid executable fails before board spawn reservation.',
      criteria: 'No CLI invocation or pending spawn.',
    }, undefined, undefined, h.ctx);
    const itemId = created.details.item.id;

    await assert.rejects(
      perch.execute('p1', {
        op: 'start',
        provider: 'omp',
        executable: 'unused',
        item: itemId,
        boardRole: 'execute',
        prompt: 'Should fail before CLI',
      }, undefined, undefined, h.ctx),
      /--executable/i,
    );

    const logText = await readFile(logPath, 'utf8').catch(() => '');
    assert.equal(logText, '', 'perch CLI must not be invoked when executable is passed for non-claude provider');
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP watcher suppresses false interrupted while liveStatus is running, close guards running workers, and events report actual thinkingLevel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-guard-'));
  const home = join(dir, 'home');
  const bin = join(dir, 'fake-perch');
  const firstWaitMarker = join(dir, 'first-wait');
  const releaseGate = join(dir, 'release-wait');
  const forceRunningFlag = join(dir, 'force-running');
  await mkdir(join(home, '.config', 'perch'), { recursive: true });
  const script = `#!${process.execPath}
const { existsSync, writeFileSync } = require('node:fs');
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--perch-internal-managed' ? rawArgs.slice(2) : rawArgs;
const cmd = args[0];
const firstMarker = process.env.PERCH_FIRST_WAIT;
const releaseGate = process.env.PERCH_RELEASE_WAIT;
const forceRunning = process.env.PERCH_FORCE_RUNNING;
const liveStatus = () => (existsSync(forceRunning) || !existsSync(releaseGate)) ? 'running' : 'idle';
if (cmd === 'start') {
  const id = 'omp:44444444-4444-4444-8444-444444444444';
  console.log(JSON.stringify({ id, provider: 'omp', thinkingLevel: 'high', _identity: { id, generation: 'start:' + id } }));
} else if (cmd === 'send') {
  console.log(JSON.stringify({ accepted: true }));
} else if (cmd === 'list') {
  console.log(JSON.stringify([{ id: 'omp:44444444-4444-4444-8444-444444444444', provider: 'omp', kind: 'session', status: liveStatus(), thinkingLevel: 'high', send: true, history: true, wait: true, close: true }]));
} else if (cmd === 'wait') {
  if (!existsSync(firstMarker)) {
    writeFileSync(firstMarker, '1');
    console.log(JSON.stringify({ id: args[1], status: 'interrupted', error: 'Antigravity CLI stopped unexpectedly' }));
    process.exit(1);
  }
  writeFileSync(firstMarker, 'retried');
  const deadline = Date.now() + 5000;
  const poll = () => {
    if (existsSync(releaseGate) || Date.now() >= deadline) {
      console.log(JSON.stringify({ id: args[1], status: 'completed' }));
      return;
    }
    setTimeout(poll, 15);
  };
  poll();
} else if (cmd === 'history') {
  console.log(JSON.stringify([{ role: 'assistant', text: 'Real completion output' }]));
} else if (cmd === 'close') {
  if (liveStatus() === 'running' && !args.includes('--force')) {
    console.error(JSON.stringify({ error: 'Session is still running; pass --force' }));
    process.exit(1);
  }
  console.log(JSON.stringify({ id: args[1], closed: true }));
}
`;
  const previous = {
    HOME: process.env.HOME,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_FIRST_WAIT: process.env.PERCH_FIRST_WAIT,
    PERCH_RELEASE_WAIT: process.env.PERCH_RELEASE_WAIT,
    PERCH_FORCE_RUNNING: process.env.PERCH_FORCE_RUNNING,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
  };
  await writeFile(bin, script, { mode: 0o700 });
  process.env.HOME = home;
  process.env.PERCH_CONFIG_DIR = join(home, '.config', 'perch');
  process.env.PERCH_BIN = bin;
  process.env.PERCH_FIRST_WAIT = firstWaitMarker;
  process.env.PERCH_RELEASE_WAIT = releaseGate;
  process.env.PERCH_FORCE_RUNNING = forceRunningFlag;
  process.env.PERCH_HEARTBEAT_MS = '0';

  const h = createHarness(dir);
  await h.handlers.get('session_start')({}, h.ctx);
  try {
    const perch = h.tools.get('perch');
    const started = await perch.execute('s-1', {
      op: 'start',
      provider: 'omp',
      native: false,
      name: 'coder-1',
      model: 'magpie/group/medium:xhigh',
      prompt: 'Implement feature',
      notify: true,
    }, undefined, undefined, h.ctx);
    assert.equal(started.details.thinkingLevel, 'high');
    assert.equal(started.details.model, 'magpie/group/medium:high');
    assert.equal(started.details.requestedModel, 'magpie/group/medium:xhigh');

    // 等 watcher 忽略首次中断并重新等待，再验证未释放的运行任务拒绝普通关闭。
    await until(() => readFile(firstWaitMarker, 'utf8').then(value => value === 'retried', () => false));
    await assert.rejects(
      perch.execute('c-deny', { op: 'close', id: started.details.id }, undefined, undefined, h.ctx),
      /running.*force/i,
    );

    await writeFile(releaseGate, 'done');
    await until(() => h.sentMessages.some(entry => entry.message?.customType === 'perch-worker-event'));
    const workerEvents = h.sentMessages.filter(entry => entry.message?.customType === 'perch-worker-event');
    assert.equal(workerEvents.some(e => e.message?.details?.workers?.some(worker => worker.status === 'interrupted')), false, 'must never emit false interrupted when liveStatus is running');
    assert.equal(workerEvents.at(-1)?.message?.details?.workers?.[0]?.status, 'completed');

    // 切回 running 后，传 force: true 应允许强制关闭。
    await writeFile(forceRunningFlag, '1');
    const forced = await perch.execute('c-force', { op: 'close', id: started.details.id, force: true }, undefined, undefined, h.ctx);
    assert.equal(forced.details.closed, true);
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('missing-generation close detaches idempotently without calling CLI and releases slot', () => withRaceFixture(async f => {
  const id = 'omp:missing-gen-breaker';
  await f.plan({
    start: { reply: { id, provider: 'omp' } },
    list: { reply: [{ id, provider: 'omp', status: 'running', pid: 42 }] },
  });
  await f.call({ op: 'start', provider: 'omp' });
  await f.plan({
    list: { reply: [{ id, provider: 'omp', status: 'running', pid: 42 }] },
  });

  // 首次缺失代际关闭直接幂等脱管，不调用 CLI list/close，释放槽位并给出诊断警告
  const first = (await f.call({ op: 'close', id })).details;
  assert.equal(first.closed, true);
  assert.equal(first.detached, true);
  assert.equal(first.closeConfirmed, false);
  assert.equal(first.reason, 'generation_unavailable');
  assert.match(first.warning, /detached/i);

  // 重复 close（含 force=true）幂等收敛，依然 0 次调用 CLI close/list
  const second = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(second.closed, true);
  assert.equal(second.detached, true);
  const callsAfterDetach = await f.calls();
  assert.equal(callsAfterDetach.filter(c => c.args[0] === 'close').length, 0);
  assert.equal(callsAfterDetach.filter(c => c.args[0] === 'list').length, 0);

  // 槽位已释放，可立即启动新 worker
  await f.plan({
    start: { reply: { id: 'omp:fresh-after-detach', provider: 'omp', _identity: { id: 'omp:fresh-after-detach', generation: 'gen-fresh' } } },
  });
  const fresh = (await f.call({ op: 'start', provider: 'omp' })).details;
  assert.equal(fresh.id, 'omp:fresh-after-detach');
}));

test('OMP watcher reconnects on non-terminal wait while liveStatus is running instead of reporting false failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-wait-reconnect-'));
  const home = join(dir, 'home');
  const bin = join(dir, 'fake-perch');
  const waitCountFile = join(dir, 'wait-count');
  const releaseGate = join(dir, 'release-wait');
  const boardRoot = join(dir, 'main.jsonl');
  await mkdir(join(home, '.config', 'perch'), { recursive: true });
  const script = `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--perch-internal-managed' ? rawArgs.slice(2) : rawArgs;
const cmd = args[0];
const countFile = process.env.PERCH_WAIT_COUNT;
const releaseGate = process.env.PERCH_RELEASE_WAIT;
const id = 'omp:55555555-5555-4555-8555-555555555555';
if (cmd === 'start') {
  console.log(JSON.stringify({ id, provider: 'omp', _identity: { id, generation: 'start:' + id } }));
} else if (cmd === 'send') {
  console.log(JSON.stringify({ accepted: true }));
} else if (cmd === 'list') {
  const status = existsSync(releaseGate) ? 'idle' : 'running';
  console.log(JSON.stringify([{ id, provider: 'omp', kind: 'session', status, send: true, history: true, wait: true, close: true }]));
} else if (cmd === 'wait') {
  const n = existsSync(countFile) ? Number(readFileSync(countFile, 'utf8')) + 1 : 1;
  writeFileSync(countFile, String(n));
  if (n <= 2) {
    // 模拟流卡顿导致的非终态退出（空 stdout / 非法回执，触发 !terminalReceipt）
    console.error('OMP local endpoint timed out');
    process.exit(1);
  }
  const deadline = Date.now() + 5000;
  const poll = () => {
    if (existsSync(releaseGate) || Date.now() >= deadline) {
      console.log(JSON.stringify({ id, status: 'completed' }));
      return;
    }
    setTimeout(poll, 15);
  };
  poll();
} else if (cmd === 'history') {
  console.log(JSON.stringify([{ role: 'user', text: 'long task' }, { role: 'assistant', text: 'Completed after reconnect' }]));
} else if (cmd === 'close') {
  console.log(JSON.stringify({ id, closed: true }));
}
`;
  const previous = {
    HOME: process.env.HOME,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_WAIT_COUNT: process.env.PERCH_WAIT_COUNT,
    PERCH_RELEASE_WAIT: process.env.PERCH_RELEASE_WAIT,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
  };
  await writeFile(bin, script, { mode: 0o700 });
  process.env.HOME = home;
  process.env.PERCH_CONFIG_DIR = join(home, '.config', 'perch');
  process.env.PERCH_BIN = bin;
  process.env.PERCH_WAIT_COUNT = waitCountFile;
  process.env.PERCH_RELEASE_WAIT = releaseGate;
  process.env.PERCH_HEARTBEAT_MS = '0';

  const h = createHarness(dir);
  h.ctx.sessionManager.getSessionFile = () => boardRoot;
  await h.handlers.get('session_start')({}, h.ctx);
  try {
    const board = h.tools.get('board');
    const perch = h.tools.get('perch');
    const item = (await board.execute('b-1', { op: 'create', title: 'Reconnect task', criteria: 'done' }, undefined, undefined, h.ctx)).details.item.id;
    await perch.execute('s-1', {
      op: 'start', provider: 'omp', native: false, prompt: 'long task', item, boardRole: 'execute', notify: true,
    }, undefined, undefined, h.ctx);

    // 等待第 3 次重连后的 wait 就绪，期间绝不能向主控发送 false failed 或写失败回执
    await until(() => readFile(waitCountFile, 'utf8').then(v => Number(v) >= 3, () => false), 5000);
    assert.equal(h.sentMessages.some(e => e.message?.details?.workers?.some(w => w.status === 'failed')), false);
    const storeDuring = new BoardStore(boardPath(boardRoot));
    try {
      const receipts = storeDuring.snapshot().items.find(row => row.id === item).history.filter(entry => entry.kind === 'receipt');
      assert.equal(receipts.length, 0, 'must not record false failure receipt while liveStatus is running');
    } finally { storeDuring.close(); }

    await writeFile(releaseGate, 'done');
    await until(() => h.sentMessages.some(e => e.message?.customType === 'perch-worker-event'), 5000);
    assert.equal(h.sentMessages.at(-1)?.message?.details?.workers?.[0]?.status, 'completed');
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('OMP watcher emits non-terminal running notice instead of failed when wait disconnects exceed reconnect ceiling while liveStatus is running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-omp-wait-ceiling-'));
  const home = join(dir, 'home');
  const bin = join(dir, 'fake-perch');
  const boardRoot = join(dir, 'main.jsonl');
  await mkdir(join(home, '.config', 'perch'), { recursive: true });
  const script = `#!${process.execPath}
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--perch-internal-managed' ? rawArgs.slice(2) : rawArgs;
const cmd = args[0];
const id = 'omp:66666666-6666-4666-8666-666666666666';
if (cmd === 'start') {
  console.log(JSON.stringify({ id, provider: 'omp', _identity: { id, generation: 'start:' + id } }));
} else if (cmd === 'send') {
  console.log(JSON.stringify({ accepted: true }));
} else if (cmd === 'list') {
  console.log(JSON.stringify([{ id, provider: 'omp', kind: 'session', status: 'running', send: true, history: true, wait: true, close: true }]));
} else if (cmd === 'wait') {
  console.error('OMP local endpoint timed out');
  process.exit(1);
} else if (cmd === 'close') {
  console.log(JSON.stringify({ id, closed: true }));
}
`;
  const previous = {
    HOME: process.env.HOME,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
    PERCH_BIN: process.env.PERCH_BIN,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
  };
  await writeFile(bin, script, { mode: 0o700 });
  process.env.HOME = home;
  process.env.PERCH_CONFIG_DIR = join(home, '.config', 'perch');
  process.env.PERCH_BIN = bin;
  process.env.PERCH_HEARTBEAT_MS = '0';

  const h = createHarness(dir);
  h.ctx.sessionManager.getSessionFile = () => boardRoot;
  await h.handlers.get('session_start')({}, h.ctx);
  try {
    const board = h.tools.get('board');
    const perch = h.tools.get('perch');
    const item = (await board.execute('b-1', { op: 'create', title: 'Ceiling task', criteria: 'done' }, undefined, undefined, h.ctx)).details.item.id;
    const started = await perch.execute('s-1', {
      op: 'start', provider: 'omp', native: false, prompt: 'long task', item, boardRole: 'execute', notify: true,
    }, undefined, undefined, h.ctx);

    await until(() => h.sentMessages.some(e => e.message?.customType === 'perch-worker-event'), 15000);
    const workerEvents = h.sentMessages.filter(e => e.message?.customType === 'perch-worker-event');
    assert.equal(workerEvents.some(e => e.message?.details?.workers?.some(w => w.status === 'failed')), false, 'must never emit terminal failed while liveStatus is running');
    assert.equal(workerEvents.at(-1)?.message?.details?.workers?.[0]?.status, 'running');
    const listed = (await perch.execute('l-1', { op: 'list', owned: true }, undefined, undefined, h.ctx)).details;
    assert.equal(listed.find(r => r.id === started.details.id)?.state, 'running');
    const store = new BoardStore(boardPath(boardRoot));
    try {
      const receipts = store.snapshot().items.find(row => row.id === item).history.filter(entry => entry.kind === 'receipt');
      assert.equal(receipts.length, 0, 'must not write Worker failed receipt when worker is still running');
    } finally { store.close(); }
  } finally {
    await h.handlers.get('session_shutdown')?.({}, h.ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('perch start/send item+boardRole validation gives actionable parameter examples and tool description warns against pre-assign', () => withRaceFixture(async f => {
  const perchTool = f.h.tools.get('perch');
  assert.match(perchTool.description, /item.*boardRole/i);
  assert.match(perchTool.description, /board op=assign/i);

  await assert.rejects(
    f.call({ op: 'start', provider: 'omp', item: 'i-123' }),
    /Binding a board item requires both item and boardRole \(execute or review\)\..*boardRole="execute".*item="i-123"/i,
  );
  await assert.rejects(
    f.call({ op: 'start', provider: 'omp', boardRole: 'review' }),
    /Binding a board item requires both item and boardRole \(execute or review\)\..*item="<board-item-id>".*boardRole="review"/i,
  );
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  await assert.rejects(
    f.call({ op: 'send', id, text: 'work', item: 'i-456' }),
    /Binding a board item requires both item and boardRole \(execute or review\)\..*boardRole="execute".*item="i-456"/i,
  );
}));

test('OMP perch start injects role defaultSkills + explicit skills, fails fast on missing explicit skills, and consumes pending skills once on first send', () => withRaceFixture(async f => {
  const skillsDir = join(f.dir, 'skills');
  await mkdir(join(skillsDir, 'alpha'), { recursive: true });
  await mkdir(join(skillsDir, 'beta'), { recursive: true });
  await writeFile(join(skillsDir, 'alpha', 'SKILL.md'), '# Alpha\nUse alpha flow.\n\n---\n\n**team-context metadata**\n- scope: shared\n');
  await writeFile(join(skillsDir, 'beta', 'SKILL.md'), '# Beta\nUse beta flow.\n');

  const prevSkillsDir = process.env.PERCH_SKILLS_DIR;
  process.env.PERCH_SKILLS_DIR = skillsDir;
  try {
    const perchTool = f.h.tools.get('perch');
    assert.equal(perchTool.parameters['skills?'], 'string[] | null');
    assert.match(perchTool.description, /skills.*op=start.*defaultSkills/i);

    // 非 start 操作不允许传 skills
    await assert.rejects(f.call({ op: 'list', skills: ['alpha'] }), /skills is only supported for perch start/i);

    // 1. 显式 skill 缺失或非法时，先校验再启动（不得留下空进程）
    const beforeBad = (await f.calls()).length;
    await assert.rejects(f.call({ op: 'start', role: 'dev', skills: ['missing-explicit'], prompt: 'work' }), /missing-explicit/);
    await assert.rejects(f.call({ op: 'start', role: 'dev', skills: ['../escape'] }), /Invalid skill name/);
    assert.equal((await f.calls()).length, beforeBad, 'must not spawn worker when explicit skills fail validation');

    // 2. 带 prompt 启动：合并 defaultSkills + explicit skills（去重），剥离降噪尾注，透出 injectedSkills 与 missingDefaultSkills
    const withPrompt = (await f.call({
      op: 'start',
      role: 'dev',
      skills: ['beta', 'alpha'],
      prompt: 'implement feature',
      notify: false,
    })).details;
    assert.deepEqual(withPrompt.injectedSkills, ['alpha', 'beta']);
    assert.deepEqual(withPrompt.missingDefaultSkills, ['absent-default']);
    const firstSendCall = (await f.calls()).filter(c => c.args[0] === 'send').at(-1);
    assert.ok(firstSendCall.text.includes('[Skill: alpha |'));
    assert.ok(firstSendCall.text.includes('[Skill: beta |'));
    assert.ok(firstSendCall.text.includes('# Alpha\nUse alpha flow.'));
    assert.doesNotMatch(firstSendCall.text, /team-context metadata/);
    assert.ok(firstSendCall.text.endsWith('implement feature'));
    await f.call({ op: 'close', id: withPrompt.id, force: true });

    // 3. 不带 prompt 启动：存入 pendingRolePrompt，首次 send 注入一次，后续 send 绝不重复注入
    const withoutPrompt = (await f.call({
      op: 'start',
      role: 'dev',
      skills: ['beta'],
    })).details;
    assert.deepEqual(withoutPrompt.injectedSkills, ['alpha', 'beta']);
    assert.deepEqual(withoutPrompt.missingDefaultSkills, ['absent-default']);

    const turn1 = (await f.call({ op: 'send', id: withoutPrompt.id, text: 'first message', notify: false })).details;
    assert.deepEqual(turn1.injectedSkills, ['alpha', 'beta']);
    assert.deepEqual(turn1.missingDefaultSkills, ['absent-default']);
    const send1 = (await f.calls()).filter(c => c.args[0] === 'send').at(-1);
    assert.ok(send1.text.includes('[Skill: alpha |'));
    assert.ok(send1.text.includes('[Skill: beta |'));
    assert.ok(send1.text.endsWith('first message'));

    const turn2 = (await f.call({ op: 'send', id: withoutPrompt.id, text: 'second message', notify: false })).details;
    assert.equal(turn2.injectedSkills, undefined);
    assert.equal(turn2.missingDefaultSkills, undefined);
    const send2 = (await f.calls()).filter(c => c.args[0] === 'send').at(-1);
    assert.equal(send2.text, 'second message');
    await f.call({ op: 'close', id: withoutPrompt.id, force: true });

    // 4. 无 role 仅传 skills 且无 prompt：同样通过 pendingRolePrompt 在首次 send 注入一次
    const noRole = (await f.call({ op: 'start', provider: 'omp', skills: ['beta'] })).details;
    assert.deepEqual(noRole.injectedSkills, ['beta']);
    const noRoleTurn1 = (await f.call({ op: 'send', id: noRole.id, text: 'plain first', notify: false })).details;
    assert.deepEqual(noRoleTurn1.injectedSkills, ['beta']);
    const noRoleSend1 = (await f.calls()).filter(c => c.args[0] === 'send').at(-1);
    assert.ok(noRoleSend1.text.includes('[Skill: beta |'));
    assert.ok(noRoleSend1.text.endsWith('plain first'));
    const noRoleTurn2 = (await f.call({ op: 'send', id: noRole.id, text: 'plain second', notify: false })).details;
    assert.equal(noRoleTurn2.injectedSkills, undefined);
    assert.equal((await f.calls()).filter(c => c.args[0] === 'send').at(-1).text, 'plain second');
  } finally {
    if (prevSkillsDir === undefined) delete process.env.PERCH_SKILLS_DIR;
    else process.env.PERCH_SKILLS_DIR = prevSkillsDir;
  }
}, {
  config: 'roles:\n  dev:\n    provider: omp\n    defaultSkills:\n      - alpha\n      - absent-default\n',
}));

test('perch entrypoint rejects illegal parameter combinations with actionable guidance before CLI calls', () => withRaceFixture(async f => {
  // 1. 非 claude provider 传 executable
  await assert.rejects(
    f.call({ op: 'start', provider: 'omp', executable: '/usr/local/bin/omp' }),
    /--executable is only supported for provider "claude".*got provider "omp".*remove executable/i,
  );
  // 2. 非 start 传 executable / boardAutoCreate / item+boardRole
  await assert.rejects(
    f.call({ op: 'send', id: 'omp:x', text: 'hi', executable: '/usr/local/bin/claude' }),
    /executable is only supported for perch start.*got op="send"/i,
  );
  await assert.rejects(
    f.call({ op: 'list', boardAutoCreate: false }),
    /boardAutoCreate is only supported for perch start.*got op="list".*remove boardAutoCreate/i,
  );
  await assert.rejects(
    f.call({ op: 'close', id: 'omp:x', item: 'w-1', boardRole: 'execute' }),
    /item and boardRole are only supported for perch start or send.*got op="close"/i,
  );
  // 3. start/send 传 item 但缺失 boardRole
  await assert.rejects(
    f.call({ op: 'start', provider: 'omp', item: 'w-1' }),
    /Binding a board item requires both item and boardRole \(execute or review\).*boardRole="execute"/i,
  );
  await assert.rejects(
    f.call({ op: 'send', id: 'omp:x', text: 'hi', item: 'w-2' }),
    /Binding a board item requires both item and boardRole \(execute or review\).*boardRole="execute"/i,
  );
  assert.equal((await f.calls()).length, 0, 'all illegal parameter combinations must fail before invoking CLI');
}));

test('PERCH_FORCE_HEADLESS=1 forces managed headless mode in TUI even when native=true is requested or configured', () => withRaceFixture(async f => {
  const prev = process.env.PERCH_FORCE_HEADLESS;
  process.env.PERCH_FORCE_HEADLESS = '1';
  try {
    const started = (await f.call({ op: 'start', role: 'coder', native: true, prompt: 'alert check', notify: false })).details;
    assert.equal(started.pane, undefined, 'must not open a native pane when PERCH_FORCE_HEADLESS=1');
    assert.notEqual(started.mode, 'native');
    const startCall = (await f.calls()).find(c => c.args[0] === 'start');
    assert.ok(startCall, 'expected perch start CLI call');
    assert.equal(startCall.args.includes('--native'), false, 'must not pass --native when PERCH_FORCE_HEADLESS=1');
    assert.equal(startCall.args.includes('--pane'), false, 'must not pass --pane when PERCH_FORCE_HEADLESS=1');
    const listed = (await f.call({ op: 'list', owned: true, full: true })).details;
    const row = listed.find(entry => entry.id === started.id);
    assert.equal(row?.mode, 'managed');
  } finally {
    if (prev === undefined) delete process.env.PERCH_FORCE_HEADLESS;
    else process.env.PERCH_FORCE_HEADLESS = prev;
  }
}, {
  mode: 'tui',
  config: 'native: true\nroles:\n  coder:\n    provider: omp\n    native: true\n',
}));

test('close rejected as still-running by external wakeup (e.g. irc:incoming) does not poison uncertainCloses or detach worker', () => withRaceFixture(async f => {
  const id = (await f.call({ op: 'start', provider: 'omp' })).details.id;
  // Pre-check list reports idle, but CLI close rejects because worker flipped to running in the race window
  await f.plan({
    list: { reply: [{ id, provider: 'omp', status: 'idle', pid: 42 }] },
    close: { code: 1, reply: {}, stderr: 'Session is still running; inspect it or pass --force to close it' },
  });
  await assert.rejects(f.call({ op: 'close', id }), /still running.*force=true/i);

  // Worker must still be tracked (NOT detached) and recoverable via force=true close!
  await f.plan({ close: { reply: { id, closed: true } } });
  const forced = (await f.call({ op: 'close', id, force: true })).details;
  assert.equal(forced.closed, true);
  assert.equal(forced.detached, undefined);
}));

async function getDeadPid() {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise(resolve => child.once('exit', resolve));
  return child.pid;
}

test('close converges cleanly when worker already exited (Session no longer listed) or after uncertain boardHandoff close', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;
  const item = (await f.h.tools.get('board').execute('board', { op: 'create', title: 'handoff recover', criteria: 'done' }, undefined, undefined, f.h.ctx)).details.item.id;
  const deadPid1 = await getDeadPid();
  const id1 = 'omp:dead-handoff-1';
  const gen1 = `omp:${deadPid1}:${'a'.repeat(32)}`;
  await f.plan({ start: { reply: { id: id1, provider: 'omp', _pid: deadPid1, _identity: { id: id1, generation: gen1 } } } });
  const id = (await f.call({ op: 'start', provider: 'omp', item, boardRole: 'execute' })).details.id;

  // 1. Transient close failure with boardHandoff puts id in uncertainCloses
  await f.plan({ close: { reply: { id, closed: null } } });
  await assert.rejects(f.call({ op: 'close', id, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);

  // 2. If a DIFFERENT generation replacement appears, boardHandoff close MUST still refuse and keep board ownership!
  await f.plan({ list: { reply: [{ id, provider: 'omp', status: 'idle', pid: 99, _identity: { id, generation: 'replacement-gen' } }] } });
  await assert.rejects(f.call({ op: 'close', id, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);

  // 3. Even if list returns [], a lingering managed socket file MUST block verifiedAlreadyExited!
  const ompSocketDir = `/tmp/agent-session-${process.getuid()}`;
  const staleSocket = join(ompSocketDir, `${deadPid1}-${'b'.repeat(32)}.sock`);
  await mkdir(ompSocketDir, { recursive: true, mode: 0o700 });
  await writeFile(staleSocket, '');
  try {
    await f.plan({ list: { reply: [] } });
    await assert.rejects(f.call({ op: 'close', id, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);
  } finally {
    await unlink(staleSocket).catch(() => {});
  }

  // 4. Once PID is dead (ESRCH) AND managed socket is absent AND list is empty, retrying boardHandoff close converges and hands off!
  await f.plan({ list: { reply: [] } });
  const converged = (await f.call({ op: 'close', id, force: true, boardHandoff: 'director' })).details;
  assert.equal(converged.closed, true);
  assert.equal(converged.boardHandoff?.assignee, 'main');
  assert.equal(converged.boardHandoff?.item, item);

  // 5. Already-exited worker (dead PID + absent socket) reporting "Session no longer listed" during close converges as closed:true (not detached)
  const deadPid2 = await getDeadPid();
  const id2 = 'omp:dead-gone-2';
  const gen2 = `omp:${deadPid2}:${'c'.repeat(32)}`;
  await f.plan({ start: { reply: { id: id2, provider: 'omp', _pid: deadPid2, _identity: { id: id2, generation: gen2 } } } });
  await f.call({ op: 'start', provider: 'omp' });
  await f.plan({
    list: { reply: [] },
    close: { code: 1, reply: {}, stderr: `Session no longer listed: '${id2}'` },
  });
  const goneClose = (await f.call({ op: 'close', id: id2, force: true })).details;
  assert.equal(goneClose.closed, true);
  assert.equal(goneClose.detached, undefined);
}));

test('P1-1: uncertainCloses never trusts empty list without dead PID, locks closingWorkers across probeLiveCloseState, and op=list cleans fully while respecting external board bindings', () => withRaceFixture(async f => {
  const root = join(f.dir, 'main.jsonl');
  f.h.ctx.sessionManager.getSessionFile = () => root;

  // Case A: live PID (current process.pid) or missing PID must NEVER be treated as exited when list returns []
  const itemLive = (await f.h.tools.get('board').execute('board', { op: 'create', title: 'live pid guard', criteria: 'done' }, undefined, undefined, f.h.ctx)).details.item.id;
  const liveId = 'omp:live-hung-bridge';
  await f.plan({ start: { reply: { id: liveId, provider: 'omp', _pid: process.pid, _identity: { id: liveId, generation: `omp:${process.pid}:${'1'.repeat(32)}` } } } });
  await f.call({ op: 'start', provider: 'omp', item: itemLive, boardRole: 'execute' });
  await f.plan({ close: { reply: { id: liveId, closed: null } } });
  await assert.rejects(f.call({ op: 'close', id: liveId, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);
  // Hung bridge dropped from list -> list returns [], yet PID is alive -> MUST refuse boardHandoff close AND op=list MUST NOT converge it!
  await f.plan({ list: { reply: [] } });
  await assert.rejects(f.call({ op: 'close', id: liveId, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);
  const listWithLive = (await f.call({ op: 'list', owned: true, full: true })).details;
  assert.ok(listWithLive.some(r => r.id === liveId), 'live PID worker must remain tracked when list drops its row');
  // Detach liveId so slot is freed for subsequent subcases
  await f.call({ op: 'close', id: liveId, force: true });

  // Case B: missing PID (no _pid and non-omp-pid generation) must NEVER be assumed exited on empty list
  const itemNoPid = (await f.h.tools.get('board').execute('board', { op: 'create', title: 'no pid guard', criteria: 'done' }, undefined, undefined, f.h.ctx)).details.item.id;
  const noPidId = 'omp:no-pid-worker';
  await f.plan({ start: { reply: { id: noPidId, provider: 'omp', _identity: { id: noPidId, generation: 'opaque-gen-without-pid' } } } });
  await f.call({ op: 'start', provider: 'omp', item: itemNoPid, boardRole: 'execute' });
  await f.plan({ close: { reply: { id: noPidId, closed: null } } });
  await assert.rejects(f.call({ op: 'close', id: noPidId, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);
  await f.plan({ list: { reply: [] } });
  await assert.rejects(f.call({ op: 'close', id: noPidId, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);
  await f.call({ op: 'close', id: noPidId, force: true });

  // Case C: closingWorkers barrier MUST be held BEFORE await probeLiveCloseState so concurrent op=close cannot detach & lose boardHandoff
  const itemRace = (await f.h.tools.get('board').execute('board', { op: 'create', title: 'probe race handoff', criteria: 'done' }, undefined, undefined, f.h.ctx)).details.item.id;
  const deadPidRace = await getDeadPid();
  const raceId = 'omp:probe-barrier-worker';
  await f.plan({ start: { reply: { id: raceId, provider: 'omp', _pid: deadPidRace, _identity: { id: raceId, generation: `omp:${deadPidRace}:${'2'.repeat(32)}` } } } });
  await f.call({ op: 'start', provider: 'omp', item: itemRace, boardRole: 'execute' });
  await f.plan({ close: { reply: { id: raceId, closed: null } } });
  await assert.rejects(f.call({ op: 'close', id: raceId, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);

  // Gate probeLiveCloseState (`list`) inside closeTrackedWorker
  await f.plan({ list: { gate: 'probe-barrier', reply: [] } });
  const closeWithHandoff = f.call({ op: 'close', id: raceId, force: true, boardHandoff: 'director' });
  await f.entered('probe-barrier');
  // Concurrent close without boardHandoff MUST be rejected by closingWorkers barrier instead of detaching!
  await assert.rejects(f.call({ op: 'close', id: raceId, force: true }), /already closing/i);
  // Concurrent op=list must also skip closingWorkers target instead of deleting it underneath closeWithHandoff!
  await f.plan({ list: { reply: [] } });
  const listDuringClose = (await f.call({ op: 'list', owned: true, full: true })).details;
  assert.ok(listDuringClose.some(r => r.id === raceId), 'op=list must skip in-flight closingWorkers target');
  await f.release('probe-barrier');
  const raceRes = (await closeWithHandoff).details;
  assert.equal(raceRes.closed, true);
  assert.equal(raceRes.boardHandoff?.assignee, 'main');
  assert.equal(raceRes.boardHandoff?.item, itemRace);

  // Case D: op=list uncertainCloses respects EXTERNAL board binding (board op=assign without tracked.boardItem)
  const itemExt = (await f.h.tools.get('board').execute('board', { op: 'create', title: 'external assign', criteria: 'done' }, undefined, undefined, f.h.ctx)).details.item.id;
  const deadPidExt = await getDeadPid();
  const extId = 'omp:external-board-worker';
  await f.plan({ start: { reply: { id: extId, provider: 'omp', _pid: deadPidExt, _identity: { id: extId, generation: `omp:${deadPidExt}:${'3'.repeat(32)}` } } } });
  await f.call({ op: 'start', provider: 'omp', boardAutoCreate: false });
  // Externally bind worker to board item (task.boardItem stays undefined)
  await f.h.tools.get('board').execute('board', { op: 'assign', item: itemExt, worker: extId, role: 'execute' }, undefined, undefined, f.h.ctx);
  await f.plan({ close: { reply: { id: extId, closed: null } } });
  await assert.rejects(f.call({ op: 'close', id: extId, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);
  // op=list sees dead PID + empty list, MUST NOT delete extId because external board binding exists!
  await f.plan({ list: { reply: [] } });
  const listWithExt = (await f.call({ op: 'list', owned: true, full: true })).details;
  assert.ok(listWithExt.some(r => r.id === extId), 'op=list must not drop uncertainClose worker with external board binding');
  await f.call({ op: 'close', id: extId, force: true });

  // Case E: op=list uncertainCloses converges cleanly when PID is dead, socket absent, and no board binding, calling updatePerchUi()
  const deadPidClean = await getDeadPid();
  const cleanId = 'omp:clean-converge-worker';
  await f.plan({ start: { reply: { id: cleanId, provider: 'omp', _pid: deadPidClean, _identity: { id: cleanId, generation: `omp:${deadPidClean}:${'4'.repeat(32)}` } } } });
  await f.call({ op: 'start', provider: 'omp', boardAutoCreate: false });
  // Trigger uncertainCloses via boardHandoff failure (no board item, fails on CLI close)
  await f.plan({ close: { reply: { id: cleanId, closed: null } } });
  await assert.rejects(f.call({ op: 'close', id: cleanId, force: true, boardHandoff: 'director' }), /Close outcome for .* is unknown/);
  let statusUpdated = false;
  const origSetStatus = f.h.ctx.ui.setStatus;
  f.h.ctx.ui.setStatus = (...args) => { statusUpdated = true; return origSetStatus?.(...args); };
  await f.plan({ list: { reply: [] } });
  const listAfterConverge = (await f.call({ op: 'list', owned: true, full: true })).details;
  assert.equal(listAfterConverge.some(r => r.id === cleanId && r.state !== 'stopped'), false, 'dead unbound worker converges out of active owned list');
  assert.equal(statusUpdated, true, 'op=list convergence must call updatePerchUi()');
}, { config: 'maxConcurrent: 2\n' }));

test('perch tool appends single-line [STALE_EXTENSION] notice to text content without mutating details', () => {
  const notice = '[STALE_EXTENSION] Loaded perch extension v0.5.7 differs from installed v0.5.8; start a new session or reload to pick up fixes.';
  let activeNotice = undefined;
  return withRaceFixture(async f => {
    const clean = await f.call({ op: 'start', provider: 'omp' });
    assert.doesNotMatch(clean.content[0].text, /\[STALE_EXTENSION\]/);

    activeNotice = notice;
    const listed = await f.call({ op: 'list', owned: true, full: true });
    assert.ok(Array.isArray(listed.details), 'details remains unmodified array');
    assert.ok(listed.content[0].text.endsWith(`\n${notice}`), 'content appends single-line [STALE_EXTENSION] notice');

    const closed = await f.call({ op: 'close', id: clean.details.id, force: true });
    assert.equal(closed.details.closed, true);
    assert.ok(closed.content[0].text.endsWith(`\n${notice}`));
  }, { extOptions: { driftDetector: { check: () => activeNotice } } });
});
