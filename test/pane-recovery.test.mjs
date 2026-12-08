import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BoardStore } from '../board/store.ts';
import { directorHasExited } from '../board/runtime.ts';

// 每个主控在独立进程加载真实扩展；所有提供方、窗格和会话都是临时合成资源。
const director = `
import extension from ${JSON.stringify(new URL('../omp-extension.ts', import.meta.url).href)};
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const handlers = new Map(), tools = new Map();
const ctx = { mode: 'rpc', cwd: process.env.HOME, agent: { kind: 'main', id: 'main' },
  isIdle: () => true, hasPendingMessages: () => false, hasUI: false,
  ui: { notify() {}, setStatus() {} },
  sessionManager: { getSessionId: () => 'synthetic', getSessionFile: () => process.env.ROOT,
    getBranch: () => [], getEntries: () => [] } };
extension({ arktype: x => x, on: (event, fn) => handlers.set(event, fn),
  registerTool: tool => tools.set(tool.name, tool), registerCommand() {},
  getActiveTools: () => ['perch'], setActiveTools: async () => {},
  sendMessage() {}, sendUserMessage: async () => {}, appendEntry() {} });
let pending, controller;
process.on('message', async message => {
  try {
    if (message.op === 'start') await handlers.get('session_start')({}, ctx);
    if (message.op === 'launch') {
      controller = new AbortController();
      process.env.PENDING = message.pending ? '1' : '';
      pending = tools.get('perch').execute('launch', { op: 'start', provider: 'omp',
        native: true, item: message.item, boardRole: 'execute', prompt: 'synthetic task',
        name: 'synthetic', notify: false }, controller.signal, undefined, ctx);
      if (message.pending) {
        pending.catch(() => {});
        while (!existsSync(process.env.MARKER)) await delay(10);
      } else await pending;
    }
    if (message.op === 'shutdown') {
      controller?.abort();
      await pending?.catch(() => {});
      await handlers.get('session_shutdown')({}, ctx);
    }
    process.send({ ok: true });
    if (message.op === 'shutdown') process.exit(0);
  } catch (error) { process.send({ error: String(error) }); }
});
`;

const provider = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
  if (args[0] === 'list') {
    if (process.env.PENDING) {
      fs.writeFileSync(process.env.MARKER, 'pending');
      setTimeout(() => process.exit(1), 15000);
    } else console.log(JSON.stringify(fs.existsSync(process.env.STATE) ? [{
      id: 'omp:' + process.env.WORKER, provider: 'omp', kind: 'session', send: true,
      status: 'idle', cwd: process.env.HOME }] : []));
  } else if (args[0] === 'start') {
    fs.writeFileSync(process.env.STATE, 'started');
    console.log(JSON.stringify({ mode: 'native', pane: { backend: 'tern', id: 801 } }));
  } else if (args[0] === 'send') console.log(JSON.stringify({ accepted: true }));
  else if (args[0] === 'wait') console.log(JSON.stringify({ status: 'timeout' }));
  else if (args[0] === 'close') console.log(JSON.stringify({ closed: true }));
});
`;

// 通过 IPC 确定生命周期边界，不探测本机真实会话。
async function request(child, message) {
  const response = once(child, 'message');
  child.send(message);
  const [result] = await response;
  assert.equal(result.error, undefined);
  return result;
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'perch-pane-recovery-'));
  const root = join(dir, 'session.jsonl'), db = join(dir, 'session', 'board.sqlite');
  await mkdir(dirname(db));
  await writeFile(root, JSON.stringify({ type: 'session' }) + '\n');
  await writeFile(join(dir, 'director.mjs'), director);
  await writeFile(join(dir, 'provider.cjs'), provider, { mode: 0o700 });
  const children = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    await chmod(dirname(db), 0o700);
    await rm(dir, { recursive: true, force: true });
  });
  const store = fn => { const s = new BoardStore(db); try { return fn(s); } finally { s.close(); } };
  const item = title => store(s => s.apply({ kind: 'main', id: 'main' }, { op: 'create', title, criteria: 'synthetic completion' }).items.find(i => i.title === title).id);
  const launch = async name => {
    const home = join(dir, name);
    await mkdir(home);
    const child = fork(join(dir, 'director.mjs'), [], { env: { ...process.env,
      HOME: home, PI_CODING_AGENT_DIR: join(home, 'agent'), PERCH_CONFIG_DIR: join(home, 'config'),
      PERCH_BIN: join(dir, 'provider.cjs'), ROOT: root, WORKER: name,
      STATE: join(home, 'state'), MARKER: join(home, 'marker'), PERCH_HEARTBEAT_MS: '0',
    }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.push(child);
    await request(child, { op: 'start' });
    return child;
  };
  const writable = async enabled => {
    await chmod(dirname(db), enabled ? 0o700 : 0o500);
    for (const file of await readdir(dirname(db))) await chmod(join(dirname(db), file), enabled ? 0o600 : 0o400);
  };
  return { store, item, launch, writable };
}

test('next process recovers native binding after read-only shutdown without releasing newer bindings', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const own = f.item('own'), newer = f.item('newer');
  const first = await f.launch('first');
  await request(first, { op: 'launch', item: own });
  const second = await f.launch('second');
  await request(second, { op: 'launch', item: newer });
  f.store(s => s.rebindWorker('omp:second', 'replacement'));
  await f.writable(false);
  const exited = once(first, 'exit');
  await request(first, { op: 'shutdown' });
  await exited;
  await f.writable(true);
  assert.equal(f.store(s => s.snapshot().items.find(i => i.id === own).state), 'working', 'failed shutdown leaves evidence to recover');
  const recovery = await f.launch('recovery');
  assert.equal(f.store(s => s.snapshot().items.find(i => i.id === own).state), 'unassigned', 'dead director binding must be released');
  assert.equal(f.store(s => s.snapshot().items.find(i => i.id === newer).owner), 'replacement');
  const snapshot = f.store(s => s.snapshot());
  await request(recovery, { op: 'shutdown' });
  await f.launch('repeat');
  assert.deepEqual(f.store(s => s.snapshot()), snapshot, 'recovery is idempotent');
});

test('recovery preserves live director and legacy reservations but releases dead director reservation', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const own = f.item('own'), live = f.item('live'), legacy = f.item('legacy');
  const first = await f.launch('first');
  await request(first, { op: 'launch', item: own, pending: true });
  const second = await f.launch('second');
  await request(second, { op: 'launch', item: live, pending: true });
  f.store(s => s.beginSpawn('legacy-token', legacy, 'execute'));
  await f.writable(false);
  const exited = once(first, 'exit');
  await request(first, { op: 'shutdown' });
  await exited;
  await f.writable(true);
  await f.launch('recovery');
  assert.doesNotThrow(() => f.store(s => s.beginSpawn('recovered-token', own, 'execute')));
  assert.throws(() => f.store(s => s.beginSpawn('must-not-steal-live', live, 'execute')), /pending/);
  assert.equal(f.store(s => s.getSpawn('legacy-token').state), 'pending', 'unowned legacy records are not evidence of a dead director');
});

test('instance recovery cannot release rebound workers, later attempts or another live director', async t => {
  const f = await fixture(t);
  const a = f.item('rebound'), b = f.item('later attempt'), c = f.item('live binding');
  const old = '100-11111111111111111111111111111111.sock';
  const live = '200-22222222222222222222222222222222.sock';
  f.store(s => {
    s.beginSpawn('a', a, 'execute', old);
    s.commitSpawn('a', 'old-a');
    s.beginSpawn('b', b, 'execute', old);
    s.commitSpawn('b', 'old-b');
    s.beginSpawn('c', c, 'execute', live);
    s.commitSpawn('c', 'live-c');
    s.rebindWorker('old-a', 'new-a', live);
    s.rebindWorker('new-a', 'old-a', live); // 同 ID 回归也必须属于新实例。
    assert.equal(s.releaseWorker('old-a', 'stale close', old), false);
    s.releaseWorker('old-b', 'handoff');
    s.rebindWorker('old-b', 'new-b', live);
    const before = s.snapshot();
    assert.equal(before.items.find(i => i.id === b).attempt, 2);
    s.recoverDirector(old, 'old director exited');
    s.recoverDirector(old, 'old director exited');
    assert.deepEqual(s.snapshot(), before);
    s.recoverDirector(live, 'live director explicitly shut down');
    assert.ok(s.snapshot().items.every(i => i.state === 'unassigned'));
  });
});

test('process liveness rejects unknown identities, permission errors and reused live PIDs', t => {
  const instance = `${process.pid}-11111111111111111111111111111111.sock`;
  assert.equal(directorHasExited(instance), false);
  assert.equal(directorHasExited('legacy'), false);
  assert.equal(directorHasExited('-1-11111111111111111111111111111111.sock'), false);
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  assert.equal(directorHasExited(instance), false);
  process.kill.mock.mockImplementation(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); });
  assert.equal(directorHasExited(instance), true);
});
