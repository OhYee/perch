import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import extension from '../omp-extension.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BoardStore } from '../board/store.ts';
import { boardPath, directorHasExited } from '../board/runtime.ts';

// 使用假 CLI、假终端和临时看板复现内联任务发现失败，不接触真实提供方。
async function inlineFixture(t, maxConcurrent = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'perch-inline-'));
  const bin = join(dir, 'perch-fixture'), closed = join(dir, 'closed');
  const promptPath = join(dir, 'prompt'), fail = join(dir, 'fail');
  const root = join(dir, 'main.jsonl');
  await mkdir(join(dir, '.perch'));
  await writeFile(join(dir, '.perch/config.yml'), `maxConcurrent: ${maxConcurrent}\n`);
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === 'list') console.log('[]');
else if (a[0] === 'send') { console.log(JSON.stringify({accepted:false})); console.error('Session is closed'); process.exit(1); }
else if (a[0] === 'start') {
  if (a[2] && !a[2].startsWith('--')) fs.writeFileSync(${JSON.stringify(promptPath)}, fs.readFileSync(a[2].split(':').pop()));
  if (fs.existsSync(${JSON.stringify(fail)})) { console.error('start failed'); process.exit(1); }
  console.log(JSON.stringify({pane:{backend:'tern',id:'pane-1'}}));
} else console.log('{}');
`, { mode: 0o700 });
  await writeFile(join(dir, 'tern'), `#!${process.execPath}
const [op, pane] = process.argv.slice(2);
if (pane !== 'pane-1') process.exit(1);
if (op === 'process') console.log(JSON.stringify({ pane, foreground: null }));
else if (op === 'close') require('node:fs').appendFileSync(${JSON.stringify(closed)}, 'closed\\n');
else process.exit(1);
`, { mode: 0o700 });
  const env = { HOME: dir, PERCH_CONFIG_DIR: join(dir, 'config'), PI_CODING_AGENT_DIR: join(dir, 'agent'),
    PERCH_BIN: bin, PERCH_NATIVE_DISCOVER_MS: '100', PERCH_HEARTBEAT_MS: '0', PATH: `${dir}:${process.env.PATH}` };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map(), tools = new Map();
  const ctx = { mode: 'rpc', cwd: dir, agent: { kind: 'main', id: 'main' }, isIdle: () => true,
    hasPendingMessages: () => false, hasUI: false, ui: {}, sessionManager: {
      getSessionId: () => 'test', getSessionFile: () => root, getBranch: () => [], getEntries: () => [] } };
  extension({ arktype: x => x, on: (name, fn) => handlers.set(name, fn), registerCommand() {},
    registerTool: tool => tools.set(tool.name, tool), getSessionName: () => 'test' });
  await mkdir(dirname(boardPath(root)), { recursive: true });
  const store = new BoardStore(boardPath(root));
  const shutdown = () => handlers.get('session_shutdown')({}, ctx);
  t.after(async () => {
    try { await shutdown(); }
    finally {
      store.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
  const call = params => tools.get('perch').execute('test', params, undefined, undefined, ctx);
  const item = title => store.apply({ kind: 'main', id: 'main' }, { op: 'create', title, criteria: 'done' }).items.find(i => i.title === title).id;
  const snapshotGrant = async () => {
    const prompt = await readFile(promptPath, 'utf8');
    const socketPath = /--socket ['"]?(\S+?\.sock)['"]?/.exec(prompt)?.[1];
    const token = /--token ['"]?([0-9a-f]{48})/.exec(prompt)?.[1];
    assert.ok(socketPath && token);
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let data = '';
      socket.on('connect', () => socket.write(JSON.stringify({ token, op: 'snapshot' }) + '\n'));
      socket.on('data', chunk => { data += chunk; });
      socket.on('end', () => resolve(JSON.parse(data)));
      socket.on('error', reject);
    });
  };
  return { call, item, store, fail, shutdown, snapshotGrant, promptPath,
    wasClosed: () => readFile(closed, 'utf8').then(() => true, () => false),
    start: item => call({ op: 'start', provider: 'agy', native: true, prompt: 'work', name: 'inline', notify: false,
      ...(item ? { item, boardRole: 'execute' } : {}) }) };
}

test('OMP extension discovery timeout preserves native AGY pane already given work', async t => {
  const f = await inlineFixture(t);
  await assert.rejects(f.start(), /pane|session/i);
  assert.equal(await f.wasClosed(), false, 'discovery timeout must not close an inline task');
});

test('unregistered native AGY keeps its board grant while failed launch revokes it', async t => {
  const f = await inlineFixture(t);
  const first = f.item('first');
  await assert.rejects(f.start(first), /pane|session/i);
  assert.equal((await f.snapshotGrant()).ok, true);
  assert.equal(f.store.snapshot().items.find(i => i.id === first).state, 'working');
  const second = f.item('second');
  await writeFile(f.fail, 'fail');
  await assert.rejects(f.start(second), /start failed/);
  const revoked = await f.snapshotGrant();
  assert.equal(revoked.ok, false);
  assert.match(revoked.error, /invalid or expired/);
  assert.equal(f.store.snapshot().items.find(i => i.id === second).state, 'unassigned');
});

test('native AGY auto-resume timeout keeps pane given inline work', async t => {
  const f = await inlineFixture(t, 1);
  const id = 'agy:native-123.0123456789abcdef-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await assert.rejects(f.call({ op: 'send', id, text: 'work' }), /pane|session/i);
  assert.match(await readFile(f.promptPath, 'utf8'), /work/);
  assert.equal(await f.wasClosed(), false);
  await assert.rejects(f.call({ op: 'send', id, text: 'retry' }), /unknown/);
  await assert.rejects(f.call({ op: 'start', provider: 'omp', native: false }), /maxConcurrent/);
  await f.call({ op: 'close', id });
  assert.equal(await f.wasClosed(), true);
});

test('perch-pending inline worker occupies maxConcurrent until manually closed', async t => {
  const f = await inlineFixture(t, 1);
  await assert.rejects(f.start(f.item('pending')), /pane|session/i);
  const pending = (await f.call({ op: 'list', owned: true })).details[0];
  assert.match(pending.id, /^perch-pending:/);
  assert.equal(pending.state, 'running');
  await assert.rejects(f.call({ op: 'start', provider: 'omp', native: false }), /maxConcurrent/);
  await f.call({ op: 'close', id: pending.id });
  assert.equal(await f.wasClosed(), true);
  assert.equal((await f.snapshotGrant()).ok, false);
  await writeFile(f.fail, 'fail');
  await assert.rejects(f.call({ op: 'start', provider: 'omp', native: false }), /start failed/);
});

test('session_shutdown preserves its pending binding when the pane is not confirmed closed', async t => {
  const f = await inlineFixture(t);
  const own = f.item('own'), other = f.item('other');
  f.store.beginSpawn('other-token', other, 'execute', 'other-director');
  f.store.commitSpawn('other-token', 'perch-pending:other-token');
  await assert.rejects(f.start(own), /pane|session/i);
  assert.equal(f.store.snapshot().items.find(i => i.id === own).state, 'working');
  await f.shutdown();
  const pending = f.store.snapshot().items.find(i => i.id === own);
  assert.equal(pending.state, 'working');
  assert.match(pending.owner, /^perch-pending:/);
  assert.equal(await f.wasClosed(), false);
  assert.equal(f.store.snapshot().items.find(i => i.id === other).owner, 'perch-pending:other-token');
});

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
      status: 'idle', cwd: process.env.HOME, launchId: fs.readFileSync(process.env.STATE, 'utf8') }] : []));
  } else if (args[0] === 'start') {
    fs.writeFileSync(process.env.STATE, process.env.PERCH_LAUNCH_ID);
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
