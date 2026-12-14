import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { close, history, isInteractive, list, lookupBridge, managedDir, messagesFromThread, send, start, waitIdle } from '../adapters/codex.mjs';

const id = '01912345-1234-7123-8123-123456789abc';
const otherId = '01912345-1234-7123-8123-123456789abd';
const tuiId = '01912345-1234-7123-8123-123456789abe';
let dir;
let oldHome;
let oldMode;
let oldLog;
let server;
let wss;
let fixtureTurns;
let fixtureStatus;
let onThreadRead;
let readTurnFlags;

before(async () => {
  dir = await mkdtemp('/tmp/cx-');
  oldHome = process.env.CODEX_HOME;
  oldMode = process.env.CODEX_TEST_MODE;
  oldLog = process.env.CODEX_TEST_LOG;
  process.env.CODEX_HOME = join(dir, 'home');
  process.env.CODEX_TEST_LOG = join(dir, 'methods');
  delete process.env.CODEX_TEST_MODE;
  await writeFile(process.env.CODEX_TEST_LOG, '');
  const aliasDir = join(process.env.CODEX_HOME, 'app-server-control');
  const privateDir = join(dir, 'private');
  await mkdir(aliasDir, { recursive: true, mode: 0o700 });
  await mkdir(privateDir, { mode: 0o700 });
  const alias = join(await realpath(aliasDir), 'app-server-control.sock');
  const hash = createHash('sha256').update(alias).digest('hex');
  const socket = join(await realpath(privateDir), hash);
  server = createServer();
  wss = new WebSocketServer({ server });
  wss.on('connection', ws => ws.on('message', data => {
    const m = JSON.parse(data.toString());
    if (!('id' in m)) return;
    appendFileSync(process.env.CODEX_TEST_LOG, `${m.method}\n`);
    const mode = process.env.CODEX_TEST_MODE || '';
    let result;
    if (m.method === 'initialize') result = {};
    else if (m.method === 'thread/loaded/list') result = { data: mode === 'unloaded' ? [] : [id, otherId, tuiId], nextCursor: null };
    else if (m.method === 'thread/read') {
      if (readTurnFlags) readTurnFlags.push(m.params.includeTurns);
      if (m.params.includeTurns && mode === 'no-turn-history') {
        ws.send(JSON.stringify({ id: m.id, error: { code: -32601 } }));
        return;
      }
      if (m.params.includeTurns && mode === 'becomes-active') fixtureStatus = { type: 'active', activeFlags: [] };
      result = { thread: {
        id: m.params.threadId, source: m.params.threadId === id ? 'cli' : 'vscode',
        originator: m.params.threadId === tuiId ? 'codex-tui' : 'desktop',
        name: m.params.threadId === id ? 'Named thread' : null, preview: 'Not a title',
        status: fixtureStatus === undefined ? { type: 'idle' } : fixtureStatus, cwd: '/sample', ...(m.params.includeTurns ? { turns: fixtureTurns ?? [{ items: [
          { type: 'userMessage', content: [{ type: 'text', text: 'hello' }] }, { type: 'agentMessage', text: 'world' },
        ] }] } : {}),
      } };
      if (onThreadRead) { const callback = onThreadRead; onThreadRead = undefined; setTimeout(callback, 25); }
    }
    else if (m.method === 'turn/start') {
      if (mode === 'disconnect') { ws.terminate(); return; }
      if (mode === 'reject') { ws.send(JSON.stringify({ id: m.id, error: { code: -32600, message: 'rejected' } })); return; }
      result = { turn: { id: 'turn-1' } };
    } else throw new Error('unexpected method');
    ws.send(JSON.stringify({ id: m.id, result }));
  }));
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(socket, ok); });
  await chmod(socket, 0o600);
  await symlink(socket, alias);
});

after(async () => {
  for (const client of wss?.clients ?? []) client.terminate();
  if (server) await new Promise(ok => server.close(ok));
  if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
  if (oldMode === undefined) delete process.env.CODEX_TEST_MODE; else process.env.CODEX_TEST_MODE = oldMode;
  if (oldLog === undefined) delete process.env.CODEX_TEST_LOG; else process.env.CODEX_TEST_LOG = oldLog;
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('only terminal Codex processes are process clues, not helpers or desktop servers', () => {
  const p = { comm: '/bin/codex', tty: 'ttys001', args: 'codex -c model=example' };
  assert.equal(isInteractive(p), true);
  assert.equal(isInteractive({ ...p, tty: '?' }), false);
  assert.equal(isInteractive({ ...p, args: 'codex exec hello' }), false);
  assert.equal(isInteractive({ ...p, args: 'codex app-server --help' }), false);
  assert.equal(isInteractive({ ...p, comm: '/bin/other' }), false);
});

test('history includes only ordered user and assistant text and applies the limit', () => {
  const thread = { turns: [{ items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'question' }, { type: 'image', url: 'ignored' }] },
    { type: 'commandExecution', command: 'ignored' },
    { type: 'agentMessage', text: 'answer' },
  ] }] };
  assert.deepEqual(messagesFromThread(thread, Infinity), [{ role: 'user', text: 'question' }, { role: 'assistant', text: 'answer' }]);
  assert.deepEqual(messagesFromThread(thread, 1), [{ role: 'assistant', text: 'answer' }]);
});

test('shared server identifies only loaded CLI threads and accepts a turn without resume or queue', async () => {
  const sessions = await list();
  const session = sessions.find(s => s.id === `codex:${id}`);
  assert.ok(session);
  assert.equal(session.pid, null);
  assert.equal(session.historyMode, 'live');
  assert.equal(session.title, 'Named thread');
  assert.equal(sessions.find(s => s.id === `codex:${tuiId}`).title, null);
  assert.equal(sessions.some(s => s.id === `codex:${otherId}`), false);
  assert.equal(sessions.some(s => s.id === `codex:${tuiId}`), true);
  assert.deepEqual(await history(session, 1), [{ role: 'assistant', text: 'world' }]);
  assert.deepEqual(await send(session, 'a test message'), { turnId: 'turn-1' });
  const calls = (await readFile(process.env.CODEX_TEST_LOG, 'utf8')).trim().split('\n');
  assert.ok(calls.includes('turn/start'));
  assert.equal(calls.includes('thread/resume'), false);
  assert.equal(calls.includes('thread/queue/add'), false);
});

test('steer rejects a shared Codex session before native delivery', async () => {
  const before = await readFile(process.env.CODEX_TEST_LOG, 'utf8');
  await assert.rejects(send({ id: `codex:${id}`, _threadId: id }, 'do not deliver', { steer: true }), /managed Codex/);
  assert.equal(await readFile(process.env.CODEX_TEST_LOG, 'utf8'), before);
});

test('shared list maps native current status without requesting turns or extra state', async () => {
  const cases = [
    [{ type: 'idle' }, 'idle'],
    [{ type: 'active', activeFlags: [] }, 'running'],
    [{ type: 'active', activeFlags: ['waitingOnApproval'] }, 'blocked'],
    [{ type: 'active', activeFlags: ['waitingOnUserInput'] }, 'blocked'],
    [{ type: 'systemError' }, 'failed'],
    [{ type: 'futureStatus' }, 'unknown'],
    [null, 'unknown'],
  ];
  fixtureTurns = [{ id: 'failed-before', status: 'failed', items: [] }];
  try {
    for (const [nativeStatus, expected] of cases) {
      fixtureStatus = nativeStatus;
      readTurnFlags = [];
      await writeFile(process.env.CODEX_TEST_LOG, '');
      const sessions = await list();
      assert.equal(sessions.find(session => session.id === `codex:${id}`).status, expected);
      assert.deepEqual(readTurnFlags, [false, false, false]);
      assert.deepEqual((await readFile(process.env.CODEX_TEST_LOG, 'utf8')).trim().split('\n'),
        ['initialize', 'thread/loaded/list', 'thread/read', 'thread/read', 'thread/read']);
    }
  } finally {
    fixtureTurns = undefined;
    fixtureStatus = undefined;
    readTurnFlags = undefined;
  }
});

test('refuses unknown or unloaded thread and does not submit to stale identity', async () => {
  const session = { id: `codex:${id}`, _threadId: id };
  await assert.rejects(send({ id: 'codex:pid-1' }, 'hello'));
  await assert.rejects(send({ id: 'codex:../../bad', _threadId: '../../bad' }, 'hello'));
  process.env.CODEX_TEST_MODE = 'unloaded';
  await writeFile(process.env.CODEX_TEST_LOG, '');
  await assert.rejects(send(session, 'hello'), /no longer loaded/);
  const calls = await readFile(process.env.CODEX_TEST_LOG, 'utf8');
  assert.doesNotMatch(calls, /turn\/start/);
  delete process.env.CODEX_TEST_MODE;
});

test('rejection and unknown delivery are propagated without retry', async () => {
  const session = { id: `codex:${id}`, _threadId: id };
  for (const mode of ['reject', 'disconnect']) {
    process.env.CODEX_TEST_MODE = mode;
    await writeFile(process.env.CODEX_TEST_LOG, '');
    await assert.rejects(send(session, 'hello'), error => {
      assert.equal(error.deliveryUnknown === true, mode === 'disconnect');
      return true;
    });
    const calls = (await readFile(process.env.CODEX_TEST_LOG, 'utf8')).trim().split('\n');
    assert.equal(calls.filter(call => call === 'turn/start').length, 1);
  }
  delete process.env.CODEX_TEST_MODE;
});

test('rejects a forged socket rendezvous instead of sending user input', async () => {
  const alias = join(process.env.CODEX_HOME, 'app-server-control', 'app-server-control.sock');
  const original = await readlink(alias);
  await unlink(alias);
  try {
    await symlink(join(dir, 'untrusted.sock'), alias);
    await assert.rejects(send({ id: `codex:${id}`, _threadId: id }, 'hello'), /Untrusted/);
  } finally {
    await unlink(alias);
    await symlink(original, alias);
  }
});

test('shared wait uses native session state, including empty, pending and terminal states', async () => {
  const session = { id: `codex:${id}`, _threadId: id };
  fixtureTurns = [];
  fixtureStatus = { type: 'idle' };
  try {
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    fixtureTurns = [{ id: 'older', status: 'completed', items: [{ type: 'agentMessage', text: 'old answer' }] }];
    fixtureStatus = { type: 'active', activeFlags: [] };
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    fixtureStatus.activeFlags = ['waitingOnApproval'];
    assert.deepEqual(await waitIdle(session, 0), { status: 'needs_input' });
    fixtureStatus.activeFlags = ['waitingOnUserInput'];
    assert.deepEqual(await waitIdle(session, 0), { status: 'needs_input' });
    fixtureStatus = { type: 'idle' };
    fixtureTurns.push({ id: 'current', status: 'failed', error: { message: 'failed' }, items: [] });
    assert.deepEqual(await waitIdle(session, 0), { status: 'failed', error: 'failed' });
    fixtureTurns[1] = { id: 'current', status: 'interrupted', items: [] };
    assert.deepEqual(await waitIdle(session, 0), { status: 'interrupted' });
    fixtureStatus = { type: 'systemError' };
    assert.deepEqual(await waitIdle(session, 0), { status: 'failed', error: 'Codex thread reported a system error' });
  } finally {
    fixtureTurns = undefined;
    fixtureStatus = undefined;
  }
});

test('shared wait follows the session across active turn transitions until idle', async () => {
  const session = { id: `codex:${id}`, _threadId: id };
  fixtureTurns = [{ id: 'first', status: 'completed', items: [] }];
  fixtureStatus = { type: 'active', activeFlags: [] };
  onThreadRead = () => {
    fixtureTurns.push({ id: 'second', status: 'inProgress', items: [] });
    onThreadRead = () => {
      fixtureTurns[1] = { id: 'second', status: 'completed', items: [{ type: 'agentMessage', text: 'answer' }] };
      fixtureStatus = { type: 'idle' };
    };
  };
  try {
    assert.deepEqual(await waitIdle(session), { status: 'completed' });
    assert.deepEqual(await history(session, 1), [{ role: 'assistant', text: 'answer' }]);
  } finally {
    fixtureTurns = undefined;
    fixtureStatus = undefined;
    onThreadRead = undefined;
  }
});

test('shared wait reads turns only when idle and propagates unsupported history', async () => {
  const session = { id: `codex:${id}`, _threadId: id };
  fixtureTurns = [];
  fixtureStatus = { type: 'active', activeFlags: [] };
  readTurnFlags = [];
  try {
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    assert.deepEqual(readTurnFlags, [false]);
    readTurnFlags = [];
    fixtureStatus = { type: 'idle' };
    process.env.CODEX_TEST_MODE = 'no-turn-history';
    await assert.rejects(waitIdle(session, 0), /rejected -32601/);
    assert.deepEqual(readTurnFlags, [false, true]);
    fixtureStatus = { type: 'idle' };
    process.env.CODEX_TEST_MODE = 'becomes-active';
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
  } finally {
    delete process.env.CODEX_TEST_MODE;
    fixtureTurns = undefined;
    fixtureStatus = undefined;
    readTurnFlags = undefined;
  }
});

test('dangling aliases and stopped daemons do not suppress process hints', async () => {
  const previousHome = process.env.CODEX_HOME;
  const home = join(dir, 'stale-home');
  const aliasDir = join(home, 'app-server-control');
  const privateDir = join(dir, 'stale-private');
  await mkdir(aliasDir, { recursive: true, mode: 0o700 });
  await mkdir(privateDir, { mode: 0o700 });
  const alias = join(await realpath(aliasDir), 'app-server-control.sock');
  const socket = join(await realpath(privateDir), createHash('sha256').update(alias).digest('hex'));
  await symlink(socket, alias);
  process.env.CODEX_HOME = home;
  let child;
  try {
    assert.ok(Array.isArray(await list()));
    child = spawn(process.execPath, ['-e', 'require(\"node:net\").createServer().listen(process.argv[1], () => console.log(\"ready\"))', socket], { stdio: ['ignore', 'pipe', 'ignore'] });
    await once(child.stdout, 'data');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await chmod(socket, 0o600);
    assert.ok(Array.isArray(await list()));
  } finally {
    child?.kill('SIGKILL');
    process.env.CODEX_HOME = previousHome;
  }
});

async function withManagedFixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'codex-managed-test-'));
  const home = join(root, 'home');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  await Promise.all([mkdir(home), mkdir(work), mkdir(bin)]);
  await symlink(fileURLToPath(new URL('../fixtures/codex.mjs', import.meta.url)), join(bin, 'codex'));
  await symlink(process.execPath, join(bin, 'node'));
  const previous = { home: process.env.CODEX_HOME, path: process.env.PATH, log: process.env.CODEX_FIXTURE_LOG, release: process.env.CODEX_FIXTURE_RELEASE };
  process.env.CODEX_HOME = home;
  process.env.PATH = bin;
  process.env.CODEX_FIXTURE_LOG = join(root, 'fixture.log');
  process.env.CODEX_FIXTURE_RELEASE = join(root, 'release');
  let session;
  try {
    session = await start({ cwd: work, model: 'fixture-model' });
    await run(session, { root, work, log: process.env.CODEX_FIXTURE_LOG });
  } finally {
    if (session && await lookupBridge(session.id)) await close(session);
    await rm(managedDir(), { recursive: true, force: true });
    if (previous.home === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous.home;
    if (previous.path === undefined) delete process.env.PATH; else process.env.PATH = previous.path;
    if (previous.log === undefined) delete process.env.CODEX_FIXTURE_LOG; else process.env.CODEX_FIXTURE_LOG = previous.log;
    if (previous.release === undefined) delete process.env.CODEX_FIXTURE_RELEASE; else process.env.CODEX_FIXTURE_RELEASE = previous.release;
    await rm(root, { recursive: true, force: true });
  }
}

test('managed native bridge preserves event-correlated turns and zero-timeout snapshots', async () => {
  await withManagedFixture(async (session, fixture) => {
    assert.equal(session.provider, 'codex');
    assert.equal(session.close, true);
    assert.equal((await lookupBridge(session.id)).id, session.id);
    const aliasDir = join(process.env.CODEX_HOME, 'app-server-control');
    await mkdir(aliasDir, { mode: 0o700 });
    const alias = join(aliasDir, 'app-server-control.sock');
    await symlink('/tmp/untrusted-codex.sock', alias);
    try { assert.equal((await lookupBridge(session.id)).id, session.id); } finally { await unlink(alias); }
    assert.equal((await list()).find(row => row.id === session.id)?.close, true);
    assert.deepEqual(await history(session, 20), []);
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    const early = await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    assert.deepEqual((await history(session, 1))[0], { role: 'assistant', text: `answer ${early.turnId}` });
    await send(session, 'partial');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const legacy = await send(session, 'legacy');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    assert.deepEqual((await history(session, 1))[0], { role: 'assistant', text: `answer ${legacy.turnId}` });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    const threadStart = entries.find(entry => entry.method === 'thread/start');
    assert.deepEqual(threadStart.params, { cwd: await realpath(fixture.work), approvalPolicy: 'never', sandbox: 'danger-full-access', model: 'fixture-model' });
    assert.equal(entries.some(entry => entry.method === 'thread/resume'), false);
    assert.equal(entries.some(entry => entry.method === 'thread/read'), false);
    const pid = session.pid;
    await close(session);
    assert.equal(await lookupBridge(session.id), null);
    assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
  });
});

test('managed list reports current state without extra native requests or using last turn outcome', async () => {
  await withManagedFixture(async (session, fixture) => {
    const status = async () => (await list()).find(row => row.id === session.id).status;
    assert.equal(await status(), 'idle');
    await send(session, 'fail');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'failed', error: 'fixture failure' });
    assert.equal(await status(), 'idle');
    await send(session, 'hold');
    const before = await readFile(fixture.log, 'utf8');
    assert.equal(await status(), 'running');
    assert.equal(await readFile(fixture.log, 'utf8'), before);
  });
});

test('legacy managed bridge is discoverable but cannot claim idle wait support', async () => {
  await withManagedFixture(async () => {
    const socketPath = join(managedDir(), `${id}.sock`);
    const row = { id: `codex:${id}`, provider: 'codex', send: true, history: true, wait: true, close: true,
      _threadId: id, _managed: true, _socket: socketPath };
    const legacy = createNetServer(socket => socket.once('data', () => socket.end(JSON.stringify({ result: row }) + '\n')));
    await new Promise((resolve, reject) => { legacy.once('error', reject); legacy.listen(socketPath, resolve); });
    await chmod(socketPath, 0o600);
    try {
      const discovered = await lookupBridge(row.id);
      assert.equal(discovered.wait, false);
      assert.equal(discovered.status, 'unknown');
      assert.equal((await list()).find(session => session.id === row.id).wait, false);
      assert.equal((await list()).find(session => session.id === row.id).status, 'unknown');
      await assert.rejects(waitIdle(discovered, 0), /does not support/);
    } finally {
      await new Promise(resolve => legacy.close(resolve));
    }
  });
});

test('managed approval stays pending without an automatic permission response', async () => {
  await withManagedFixture(async (session, fixture) => {
    await send(session, 'pending');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'needs_input' });
    assert.equal((await list()).find(row => row.id === session.id).status, 'blocked');
    await assert.rejects(send(session, 'another message'), /busy/);
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.some(entry => entry.reply === 'approval-1'), false);
    assert.equal(entries.filter(entry => entry.method === 'turn/start').length, 1);
    await assert.rejects(close({ ...session, _managed: false }), /Only managed/);
  });
});

test('managed wait sees a submission in progress rather than the previous completed turn', async () => {
  await withManagedFixture(async (session, fixture) => {
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session), { status: 'completed' });
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    assert.equal((await list()).find(row => row.id === session.id).status, 'running');
    const waiting = waitIdle(session);
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    assert.deepEqual(await waiting, { status: 'completed' });
    assert.deepEqual((await history(session, 1))[0], { role: 'assistant', text: 'answer fixture-turn-2' });
  });
});

test('managed submission distinguishes native rejection from unknown delivery', async () => {
  await withManagedFixture(async (session, fixture) => {
    for (const [text, unknown] of [['reject', false], ['unconfirmed', true]]) {
      await assert.rejects(send(session, text), error => {
        assert.equal(error.deliveryUnknown === true, unknown);
        return true;
      });
    }
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(entry => entry.method === 'turn/start').length, 2);
  });
});

test('managed timeout leaves a live turn running and rejects another send', async () => {
  await withManagedFixture(async session => {
    await send(session, 'hold');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    await assert.rejects(send(session, 'another message'), /busy/);
  });
});

test('managed failed and interrupted turns do not return an earlier answer', async () => {
  await withManagedFixture(async session => {
    await send(session, 'early');
    await waitIdle(session, 1000);
    await send(session, 'fail');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'failed', error: 'fixture failure' });
    await send(session, 'interrupt');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'interrupted' });
  });
});

test('managed Codex accepts a steer while a turn is running', async () => {
  await withManagedFixture(async session => {
    await send(session, 'hold');
    assert.deepEqual(await send(session, 'follow-up', { steer: true }), { queued: true });
  });
});

test('managed Codex queues follow-up on steer while busy and runs it after current turn completes', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await assert.rejects(send(session, 'blocked'), /busy/);
    assert.deepEqual(await send(session, 'codex-queued', { steer: true }), { queued: true });
    const waiting = waitIdle(session, 5000);
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    assert.deepEqual(await waiting, { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(entries.some(e => e.method === 'turn/start' && e.params?.input?.[0]?.text === 'codex-queued'));
  });
});

test('managed queue drains after completion precedes the start receipt and preserves order', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'early-slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"early-slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive early-slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'early', { steer: true }), { queued: true });
    assert.deepEqual(await send(session, 'hold', { steer: true }), { queued: true });
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    await assert.rejects(send(session, 'later'), /busy/);
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    while (!(await readFile(fixture.log, 'utf8')).includes('"hold"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive queued hold');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(entries.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text), ['early-slow-start', 'early', 'hold']);
  });
});

test('managed wait reports queued delivery failure instead of a previous success', async () => {
  for (const [text, message] of [['reject', /rejected/], ['unconfirmed', /delivery.*unknown/i]]) {
    await withManagedFixture(async (session, fixture) => {
      const sending = send(session, 'slow-start');
      const deadline = Date.now() + 3000;
      while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
        if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.deepEqual(await send(session, text, { steer: true }), { queued: true });
      assert.deepEqual(await send(session, 'not-delivered', { steer: true }), { queued: true });
      await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
      await sending;
      const result = await waitIdle(session, 3000);
      assert.equal(result.status, 'failed');
      assert.match(result.error, message);
      const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'not-delivered'), false);
      if (text === 'reject') {
        await send(session, 'early');
        assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
      } else {
        await assert.rejects(send(session, 'early'), /delivery.*unknown/i);
      }
    });
  }
});

test('managed queue stops when a turn fails before its start receipt', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'early-slow-fail');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"early-slow-fail"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive early-slow-fail');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'not-delivered', { steer: true }), { queued: true });
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    assert.deepEqual(await waitIdle(session, 1000), { status: 'failed', error: 'fixture failure' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'not-delivered'), false);
  });
});

test('managed wait reports failure when a preceding unconfirmed turn prevents queued delivery', async () => {
  for (const [text, message, unknown] of [['slow-reject', /rejected/, false], ['slow-unconfirmed', /delivery.*unknown/i, true]]) {
    await withManagedFixture(async (session, fixture) => {
      const sending = assert.rejects(send(session, text), error => (error.deliveryUnknown === true) === unknown);
      const deadline = Date.now() + 3000;
      while (!(await readFile(fixture.log, 'utf8')).includes(`"${text}"`)) {
        if (Date.now() >= deadline) throw new Error(`fixture did not receive ${text}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.deepEqual(await send(session, 'not-delivered', { steer: true }), { queued: true });
      await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
      await sending;
      const result = await waitIdle(session, 1000);
      assert.equal(result.status, 'failed');
      assert.match(result.error, message);
      const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'not-delivered'), false);
    });
  }
});

test('managed queued turn without a receipt eventually reports unknown delivery without retry', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'no-receipt', { steer: true }), { queued: true });
    assert.deepEqual(await send(session, 'not-delivered', { steer: true }), { queued: true });
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    const result = await waitIdle(session, 12000);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /delivery.*unknown/i);
    await assert.rejects(send(session, 'must-not-queue', { steer: true }), /delivery.*unknown/i);
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'no-receipt').length, 1);
    assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'not-delivered'), false);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const recoveryDeadline = Date.now() + 3000;
    while (!(await history(session, 20)).some(message => message.text === 'answer fixture-turn-2')) {
      if (Date.now() >= recoveryDeadline) throw new Error('late completion was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.match((await waitIdle(session, 0)).error, /not delivered/i);
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('older protocol v2 managed bridge rejects steer but accepts ordinary sends', async () => {
  await withManagedFixture(async () => {
    const socketPath = join(managedDir(), `${id}.sock`);
    const row = { id: `codex:${id}`, provider: 'codex', send: true, history: true, wait: true, close: true,
      _threadId: id, _managed: true, _socket: socketPath, _protocolVersion: 2 };
    const calls = [];
    const legacy = createNetServer(socket => socket.once('data', data => {
      const request = JSON.parse(data.toString());
      calls.push(request);
      socket.end(JSON.stringify({ result: request.method === 'info' ? row : { turnId: 'legacy-turn' } }) + '\n');
    }));
    await new Promise((resolve, reject) => { legacy.once('error', reject); legacy.listen(socketPath, resolve); });
    await chmod(socketPath, 0o600);
    try {
      const session = await lookupBridge(row.id);
      assert.equal(session.wait, true);
      await assert.rejects(send(session, 'do not deliver', { steer: true }), /does not support.*(?:restart|restart.*session)/i);
      assert.equal(calls.some(call => call.method === 'send'), false);
      assert.deepEqual(await send(session, 'ordinary'), { turnId: 'legacy-turn' });
      assert.deepEqual(calls.filter(call => call.method === 'send').map(call => call.params), [{ text: 'ordinary' }]);
    } finally {
      await new Promise(resolve => legacy.close(resolve));
    }
  });
});

test('waiting sees unknown queued delivery after provider exits until explicit close', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'exit-before-receipt', { steer: true }), { queued: true });
    const waiting = waitIdle(session, 5000);
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    const result = await waiting;
    assert.equal(result.status, 'failed');
    assert.match(result.error, /delivery.*unknown/i);
    await new Promise(resolve => setTimeout(resolve, 2400));
    assert.deepEqual(await waitIdle(session, 0), result);
    assert.equal((await lookupBridge(session.id)).status, 'failed');
    await assert.rejects(send(session, 'another'), /no longer running/);
    await close(session);
    assert.equal(await lookupBridge(session.id), null);
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'exit-before-receipt').length, 1);
  });
});

test('waiting sees failure if provider exits during an admitted queued turn', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'exit-after-receipt', { steer: true }), { queued: true });
    const waiting = waitIdle(session, 5000);
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    const result = await waiting;
    assert.equal(result.status, 'failed');
    assert.match(result.error, /app-server exited/i);
  });
});

test('ordinary admission without a receipt fails accepted follow-ups with unknown delivery', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = assert.rejects(send(session, 'no-receipt'), error => error.deliveryUnknown === true);
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"no-receipt"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive no-receipt');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'not-delivered', { steer: true }), { queued: true });
    const result = await waitIdle(session, 12000);
    await sending;
    assert.equal(result.status, 'failed');
    assert.match(result.error, /delivery.*unknown/i);
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'no-receipt').length, 1);
    assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'not-delivered'), false);
  });
});

test('unknown ordinary submission cannot accept a later steer while the turn is unresolved', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'no-receipt'), error => error.deliveryUnknown === true);
    const result = await waitIdle(session, 2000);
    assert.equal(result.status, 'failed');
    await assert.rejects(send(session, 'must-not-queue', { steer: true }), /delivery.*unknown/i);
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'must-not-queue'), false);
  });
});

test('completion before a missing receipt drains accepted follow-ups', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'early-slow-start').catch(error => {
      assert.equal(error.deliveryUnknown, true);
    });
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"early-slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive early-slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'early', { steer: true }), { queued: true });
    assert.deepEqual(await waitIdle(session, 12000), { status: 'completed' });
    await sending;
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(entries.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text), ['early-slow-start', 'early']);
  });
});

test('late rejection resolves a timed out ordinary admission without retry', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'late-reject'), error => error.deliveryUnknown === true);
    assert.equal((await lookupBridge(session.id)).status, 'failed');
    await assert.rejects(send(session, 'blocked', { steer: true }), /delivery.*unknown/i);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const deadline = Date.now() + 3000;
    let result;
    do {
      result = await waitIdle(session, 0);
      if (/rejected/i.test(result.error ?? '')) break;
      if (Date.now() >= deadline) throw new Error('late rejection was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (true);
    assert.equal(result.status, 'failed');
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'late-reject').length, 1);
  });
});

test('late success cannot hide follow-ups discarded after a queued timeout', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'late-success', { steer: true }), { queued: true });
    assert.deepEqual(await send(session, 'not-delivered', { steer: true }), { queued: true });
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    assert.equal((await waitIdle(session, 12000)).status, 'failed');
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const doneDeadline = Date.now() + 3000;
    while (!(await history(session, 20)).some(message => message.text === 'answer fixture-turn-2')) {
      if (Date.now() >= doneDeadline) throw new Error('late turn did not finish');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const result = await waitIdle(session, 0);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /not delivered/i);
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'late-success').length, 1);
    assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'not-delivered'), false);
  });
});

test('queued turn completed before its missing receipt releases later queued work', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'early-no-receipt', { steer: true }), { queued: true });
    assert.deepEqual(await send(session, 'early', { steer: true }), { queued: true });
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    assert.deepEqual(await waitIdle(session, 12000), { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(entries.filter(e => e.method === 'turn/start').map(e => e.params.input[0].text), ['slow-start', 'early-no-receipt', 'early']);
  });
});

test('late rejection after a started event remains an unresolved protocol conflict', async () => {
  await withManagedFixture(async session => {
    await assert.rejects(send(session, 'late-reject-after-start'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const deadline = Date.now() + 3000;
    let result;
    do {
      result = await waitIdle(session, 0);
      if (/contradict/i.test(result.error ?? '')) break;
      if (Date.now() >= deadline) throw new Error('late contradictory rejection was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (true);
    assert.equal(result.status, 'failed');
    assert.equal((await lookupBridge(session.id)).status, 'failed');
    await assert.rejects(send(session, 'blocked', { steer: true }), /contradict/i);
  });
});

test('an old turn completion does not attach to an unresolved admission', async () => {
  await withManagedFixture(async session => {
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await assert.rejects(send(session, 'late-reject-stale'), error => error.deliveryUnknown === true);
    // 客户端 socket 可能先超时，等 bridge 也记录投递结果未知再释放迟到回执。
    const unresolved = await waitIdle(session, 3000);
    assert.equal(unresolved.status, 'failed');
    assert.match(unresolved.error ?? '', /delivery is unknown/i);
    assert.equal((await lookupBridge(session.id)).status, 'failed');
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const deadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= deadline) throw new Error('late rejection was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('observed completion resolves an unconfirmed malformed receipt', async () => {
  await withManagedFixture(async session => {
    await assert.rejects(send(session, 'unconfirmed-then-start'), error => error.deliveryUnknown === true);
    assert.equal((await lookupBridge(session.id)).status, 'failed');
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const deadline = Date.now() + 3000;
    while ((await waitIdle(session, 0)).status !== 'completed') {
      if (Date.now() >= deadline) throw new Error('completion did not resolve delivery');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('late success resolves an ordinary admission without retry', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'late-success'), error => error.deliveryUnknown === true);
    assert.equal((await lookupBridge(session.id)).status, 'failed');
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const deadline = Date.now() + 3000;
    while ((await waitIdle(session, 0)).status !== 'completed') {
      if (Date.now() >= deadline) throw new Error('late success was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal((await lookupBridge(session.id)).status, 'idle');
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'late-success').length, 1);
  });
});

test('late rejection resolves a timed out queued admission', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'late-reject', { steer: true }), { queued: true });
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    assert.equal((await waitIdle(session, 12000)).status, 'failed');
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const rejectionDeadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= rejectionDeadline) throw new Error('late rejection was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'late-reject').length, 1);
  });
});

test('late queued acceptance retains failure if the provider then exits', async () => {
  await withManagedFixture(async (session, fixture) => {
    const sending = send(session, 'slow-start');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
      if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await send(session, 'late-success-exit', { steer: true }), { queued: true });
    await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
    await sending;
    assert.equal((await waitIdle(session, 12000)).status, 'failed');
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const exitDeadline = Date.now() + 3000;
    let result;
    do {
      result = await waitIdle(session, 0);
      if (/app-server exited/i.test(result.error ?? '')) break;
      if (Date.now() >= exitDeadline) throw new Error('provider exit was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (true);
    assert.equal(result.status, 'failed');
    assert.equal((await lookupBridge(session.id)).status, 'failed');
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'late-success-exit').length, 1);
  });
});

test('completed events settle an immediate receipt missing a turn ID', async () => {
  await withManagedFixture(async (session, fixture) => {
    assert.deepEqual(await send(session, 'completed-missing-id'), { turnId: 'fixture-turn-1' });
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    assert.deepEqual((await history(session, 1))[0], { role: 'assistant', text: 'answer fixture-turn-1' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'completed-missing-id').length, 1);
  });
});

test('late receipt missing a turn ID remains unknown until observed completion', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'late-missing-id'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"reply":"fixture-barrier"')) {
      if (Date.now() >= deadline) throw new Error('bridge did not process the missing-ID receipt');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const unknown = await waitIdle(session, 0);
    assert.equal(unknown.status, 'failed');
    assert.match(unknown.error, /delivery.*unknown/i);
    assert.doesNotMatch(unknown.error, /contradict/i);
    await assert.rejects(send(session, 'blocked', { steer: true }), /delivery.*unknown/i);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
    const completionDeadline = Date.now() + 3000;
    while ((await waitIdle(session, 0)).status !== 'completed') {
      if (Date.now() >= completionDeadline) throw new Error('completion did not resolve delivery');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'late-missing-id').length, 1);
  });
});

test('completed events settle an immediate response without result', async () => {
  await withManagedFixture(async (session, fixture) => {
    assert.deepEqual(await send(session, 'completed-no-result'), { turnId: 'fixture-turn-1' });
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    assert.deepEqual((await history(session, 1))[0], { role: 'assistant', text: 'answer fixture-turn-1' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'completed-no-result').length, 1);
  });
});

test('late response without result stays unknown until observed completion', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'late-no-result'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const deadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"reply":"fixture-barrier"')) {
      if (Date.now() >= deadline) throw new Error('bridge did not process the response without result');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const unknown = await waitIdle(session, 0);
    assert.equal(unknown.status, 'failed');
    assert.match(unknown.error, /delivery.*unknown/i);
    assert.doesNotMatch(unknown.error, /contradict/i);
    await assert.rejects(send(session, 'blocked', { steer: true }), /delivery.*unknown/i);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
    const completionDeadline = Date.now() + 3000;
    while ((await waitIdle(session, 0)).status !== 'completed') {
      if (Date.now() >= completionDeadline) throw new Error('completion did not resolve delivery');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'late-no-result').length, 1);
  });
});

test('explicit rejection after observed completion remains a protocol conflict', async () => {
  await withManagedFixture(async session => {
    await assert.rejects(send(session, 'completed-then-reject'), error => error.deliveryUnknown === true && /contradict/i.test(error.message));
    const result = await waitIdle(session, 0);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /contradict/i);
    await assert.rejects(send(session, 'blocked', { steer: true }), /contradict/i);
  });
});

test('explicit rejection resolves an immediate response without result', async () => {
  await withManagedFixture(async session => {
    await assert.rejects(send(session, 'no-result-then-reject'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
    const deadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= deadline) throw new Error('rejection after missing result was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('explicit rejection resolves a late response without result', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'late-no-result-then-reject'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const barrierDeadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"reply":"fixture-barrier"')) {
      if (Date.now() >= barrierDeadline) throw new Error('bridge did not process the response without result');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
    const deadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= deadline) throw new Error('rejection after late missing result was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('explicit rejection resolves an immediate response missing turn ID', async () => {
  await withManagedFixture(async session => {
    await assert.rejects(send(session, 'missing-id-then-reject'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
    const deadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= deadline) throw new Error('rejection after missing turn ID was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('explicit rejection resolves a late response missing turn ID', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'late-missing-id-then-reject'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.late`, '');
    const barrierDeadline = Date.now() + 3000;
    while (!(await readFile(fixture.log, 'utf8')).includes('"reply":"fixture-barrier"')) {
      if (Date.now() >= barrierDeadline) throw new Error('bridge did not process the missing-ID receipt');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
    const deadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= deadline) throw new Error('rejection after late missing turn ID was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('adjacent malformed and rejected responses resolve without retry', async () => {
  await withManagedFixture(async (session, fixture) => {
    await assert.rejects(send(session, 'adjacent-no-result-reject'), error => error.deliveryUnknown === true);
    const deadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= deadline) throw new Error('adjacent rejection was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(entries.filter(e => e.params?.input?.[0]?.text === 'adjacent-no-result-reject').length, 1);
  });
});

test('invalid turn receipt status remains unknown until a matching terminal event', async () => {
  for (const [text, terminal] of [['invalid-status-null', { status: 'completed' }], ['invalid-status-future', { status: 'failed', error: 'fixture failure' }]]) {
    await withManagedFixture(async (session, fixture) => {
      await assert.rejects(send(session, text), error => error.deliveryUnknown === true);
      const unknown = await waitIdle(session, 0);
      assert.equal(unknown.status, 'failed');
      assert.match(unknown.error, /delivery.*unknown/i);
      assert.equal((await lookupBridge(session.id)).status, 'failed');
      await assert.rejects(send(session, 'blocked', { steer: true }), /delivery.*unknown/i);
      await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
      const deadline = Date.now() + 3000;
      while (true) {
        const result = await waitIdle(session, 0);
        if (result.status === terminal.status && result.error === terminal.error) break;
        if (Date.now() >= deadline) throw new Error('terminal event did not resolve invalid status');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(entries.filter(e => e.params?.input?.[0]?.text === text).length, 1);
      await send(session, 'early');
      assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    });
  }
});

test('invalid queued receipt status reports unknown and preserves discarded follow-ups', async () => {
  for (const text of ['invalid-status-null', 'invalid-status-future']) {
    await withManagedFixture(async (session, fixture) => {
      const sending = send(session, 'slow-start');
      const deadline = Date.now() + 3000;
      while (!(await readFile(fixture.log, 'utf8')).includes('"slow-start"')) {
        if (Date.now() >= deadline) throw new Error('fixture did not receive slow-start');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.deepEqual(await send(session, text, { steer: true }), { queued: true });
      assert.deepEqual(await send(session, 'not-delivered', { steer: true }), { queued: true });
      await writeFile(process.env.CODEX_FIXTURE_RELEASE, '');
      await sending;
      const result = await waitIdle(session, 3000);
      assert.equal(result.status, 'failed');
      assert.match(result.error, /delivery.*unknown/i);
      await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
      const completionDeadline = Date.now() + 3000;
      while (!(await readFile(fixture.log, 'utf8')).includes('"reply":"fixture-terminal"')) {
        if (Date.now() >= completionDeadline) throw new Error('terminal event was not processed');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.match((await waitIdle(session, 0)).error, /not delivered/i);
      await send(session, 'early');
      assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
      const entries = (await readFile(fixture.log, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(entries.filter(e => e.params?.input?.[0]?.text === text).length, 1);
      assert.equal(entries.some(e => e.params?.input?.[0]?.text === 'not-delivered'), false);
    });
  }
});

test('an omitted turn status retains existing compatibility', async () => {
  await withManagedFixture(async session => {
    assert.deepEqual(await send(session, 'omitted-status'), { turnId: 'fixture-turn-1' });
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});

test('explicit rejection resolves an invalid status with no observed execution', async () => {
  await withManagedFixture(async session => {
    await assert.rejects(send(session, 'invalid-status-reject'), error => error.deliveryUnknown === true);
    await writeFile(`${process.env.CODEX_FIXTURE_RELEASE}.finish`, '');
    const deadline = Date.now() + 3000;
    while (!/rejected/i.test((await waitIdle(session, 0)).error ?? '')) {
      if (Date.now() >= deadline) throw new Error('rejection after invalid status was not observed');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await send(session, 'early');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  });
});
