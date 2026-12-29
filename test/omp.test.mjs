import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import extension from '../omp-extension.ts';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const runFile = promisify(execFile);

let list, start, send, waitIdle, close, history, isInteractiveOmp, mergeSessions, parsePersistedHistory, readJournalTitle;
let environmentDir;
let originalEnvironment;
before(async () => {
  environmentDir = await mkdtemp(join(tmpdir(), 'agent-session-omp-env-'));
  originalEnvironment = Object.fromEntries(['HOME', 'PATH', 'XDG_STATE_HOME', 'PI_CODING_AGENT_DIR', 'OMP_FIXTURE_UI', 'OMP_FIXTURE_RELEASE'].map(key => [key, process.env[key]]));
  await writeFile(join(environmentDir, 'omp'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await symlink(process.execPath, join(environmentDir, 'node'));
  Object.assign(process.env, { HOME: environmentDir, PATH: environmentDir, XDG_STATE_HOME: environmentDir, PI_CODING_AGENT_DIR: environmentDir });
  delete process.env.OMP_FIXTURE_UI;
  delete process.env.OMP_FIXTURE_RELEASE;
  ({ list, start, send, waitIdle, close, history, isInteractiveOmp, mergeSessions, parsePersistedHistory, readJournalTitle } = await import('../adapters/omp.mjs'));
});
after(async () => {
  if (originalEnvironment) {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  if (environmentDir) await rm(environmentDir, { recursive: true, force: true });
});

async function waitAfterCancellation(session) {
  const deadline = Date.now() + 2000;
  let result;
  do {
    result = await waitIdle(session, 0);
    if (result.status !== 'needs_input' && result.status !== 'timeout') return result;
    await sleep(10);
  } while (Date.now() < deadline);
  return result;
}

test('extension discovers its live session, delivers once, follows branch and rejects stale identities', async () => {
  const handlers = new Map();
  const delivered = [];
  const commands = new Map();
  let title = 'Live title';
  let busy = false;
  let queued = false;
  const jobs = { running: [], recent: [], delivery: { queued: 0, delivering: false, pendingJobIds: [] } };
  const pi = { on: (event, handler) => handlers.set(event, handler), registerCommand: (name, command) => commands.set(name, command), getSessionName: () => title, sendUserMessage: async text => { delivered.push(text); } };
  const sessionId = randomUUID();
  let branch = [
    { type: 'message', message: { role: 'user', content: 'first' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }, { type: 'toolCall', name: 'ignored' }] } },
    { type: 'message', message: { role: 'toolResult', content: 'hidden' } },
  ];
  const context = { mode: 'tui', cwd: '/fixture', isIdle: () => !busy, hasPendingMessages: () => queued, getAsyncJobSnapshot: () => jobs, sessionManager: { getSessionId: () => sessionId, getBranch: () => branch } };
  extension(pi);
  await handlers.get('session_start')({}, context);
  try {
    let session;
    for (let attempt = 0; attempt < 50 && !session; attempt++) {
      session = (await list()).find(row => row._sessionId === sessionId);
      if (!session) await sleep(20);
    }
    assert.ok(session, 'extension endpoint was not discovered');
    assert.equal(session.title, 'Live title');
    assert.equal(session.status, 'idle');
    const stat = await lstat(session._path);
    assert.equal(stat.mode & 0o077, 0);
    assert.equal(session.send, true);
    assert.equal(session.history, true);
    assert.equal(session.wait, true);
    assert.equal(session.close, false);
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    // The director has yielded with an empty prompt queue, but its worker has not.
    const worker = { id: 'worker-turn', status: 'running' };
    jobs.running.push(worker);
    assert.equal((await list()).find(row => row.id === session.id).status, 'running');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    jobs.running.pop();
    jobs.recent.push({ ...worker, status: 'completed' });
    jobs.delivery.queued = 1;
    assert.equal((await list()).find(row => row.id === session.id).status, 'running');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    jobs.delivery.queued = 0;
    assert.equal((await list()).find(row => row.id === session.id).status, 'idle');
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    await assert.rejects(() => close(session), /not managed/);
    await send(session, 'hello');
    assert.deepEqual(delivered, ['hello']);
    queued = true;
    assert.equal((await list()).find(row => row.id === session.id).status, 'running');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    queued = false;
    const held = Promise.withResolvers();
    let released = false;
    pi.sendUserMessage = async (text, options) => {
      delivered.push(text);
      busy = true;
      if (options?.deliverAs !== 'steer') await held.promise;
    };
    try {
      const { stdout } = await runFile(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'send', session.id, 'held turn', '--json'], {
        env: { ...process.env }, signal: AbortSignal.timeout(10000),
      });
      assert.equal(JSON.parse(stdout).accepted, true);
      assert.equal(released, false, 'receipt must precede completion of the native turn');
      assert.deepEqual(delivered, ['hello', 'held turn']);
      assert.equal((await list()).find(row => row.id === session.id).status, 'running');
      assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
      const waiting = waitIdle(session, null);
      busy = false;
      released = true;
      held.resolve();
      assert.deepEqual(await waiting, { status: 'completed' });
    } finally {
      busy = false;
      held.resolve();
    }
    assert.deepEqual(await history(session, Infinity), [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'answer' }]);
    assert.deepEqual(await history(session, 1), [{ role: 'assistant', text: 'answer' }]);
    await assert.rejects(() => history(session, 0));
    await assert.rejects(() => send(session, ''));
    pi.sendUserMessage = async () => { throw new Error('prompt rejected'); };
    await assert.rejects(() => send(session, 'not admitted'));
    assert.deepEqual(delivered, ['hello', 'held turn']);
    await handlers.get('session_before_switch')({}, context);
    await assert.rejects(() => send(session, 'wrong session'));
    branch = [{ type: 'message', message: { role: 'user', content: 'other branch' } }];
    title = 'Renamed title';
    handlers.get('session_switch')({}, context);
    const replacement = (await list()).find(row => row._sessionId === sessionId);
    assert.ok(replacement);
    assert.equal(replacement.title, 'Renamed title');
    assert.equal(replacement.id, `omp:${sessionId}`);
    assert.equal(replacement.id, session.id);
    await assert.rejects(() => send(session, 'stale identity'));
    await assert.rejects(() => history(session, Infinity));
    assert.deepEqual(await history(replacement, Infinity), [{ role: 'user', text: 'other branch' }]);
    assert.deepEqual(delivered, ['hello', 'held turn']);
    await handlers.get('session_before_switch')({}, context);
    title = undefined;
    await assert.rejects(() => history(replacement, Infinity));
    await commands.get('perch-reconnect').handler('', context);
    const reconnected = (await list()).find(row => row._sessionId === sessionId);
    assert.ok(reconnected);
    assert.equal(reconnected.title, undefined);
    assert.equal(reconnected.id, replacement.id);
    assert.deepEqual(await history(reconnected, Infinity), [{ role: 'user', text: 'other branch' }]);
  } finally {
    await handlers.get('session_shutdown')({}, context);
  }
});

test('session transition waits for native queue admission and rejects stale requests', async () => {
  const handlers = new Map();
  const started = Promise.withResolvers();
  const admitted = Promise.withResolvers();
  const received = [];
  const pi = {
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: () => {},
    getSessionName: () => undefined,
    sendUserMessage: async (text, options) => {
      assert.equal(options.deliverAs, 'steer');
      started.resolve();
      await admitted.promise;
      received.push(text);
    },
  };
  const sessionId = randomUUID();
  const context = { mode: 'tui', cwd: '/fixture', isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } };
  extension(pi);
  await handlers.get('session_start')({}, context);
  try {
    let session;
    for (let attempt = 0; attempt < 50 && !session; attempt++) {
      session = (await list()).find(row => row._sessionId === sessionId);
      if (!session) await sleep(20);
    }
    assert.ok(session);
    const sending = send(session, 'before transition');
    await started.promise;
    assert.equal((await list()).find(row => row.id === session.id).status, 'running');
    let transitioned = false;
    const transition = handlers.get('session_before_switch')({}, context).then(() => { transitioned = true; });
    await assert.rejects(() => send(session, 'during transition'));
    assert.equal(transitioned, false);
    admitted.resolve();
    await sending;
    await transition;
    assert.deepEqual(received, ['before transition']);
    handlers.get('session_switch')({}, context);
    await assert.rejects(() => send(session, 'old identity'));
    assert.deepEqual(received, ['before transition']);
  } finally {
    admitted.resolve();
    await handlers.get('session_shutdown')({}, context);
  }
});

test('interactive process discovery excludes help, subcommands and unverified launches', () => {
  const proc = { comm: 'omp', tty: 'ttys001', args: 'omp' };
  assert.equal(isInteractiveOmp(proc), true);
  assert.equal(isInteractiveOmp({ ...proc, args: 'omp --model foo --offline' }), true);
  for (const args of ['omp --help', 'omp collab list', 'omp session lease --json', 'omp --print test', 'omp unknown']) {
    assert.equal(isInteractiveOmp({ ...proc, args }), false);
  }
  assert.equal(isInteractiveOmp({ ...proc, tty: '??' }), false);
  assert.equal(isInteractiveOmp({ ...proc, comm: 'other' }), false);
});

test('persisted history follows only the last saved chat branch and confirms ownership', async () => {
  const id = randomUUID();
  const rows = [
    { type: 'session', id },
    { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'one' } },
    { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'discarded' }] } },
    { type: 'message', id: 'c', parentId: 'a', message: { role: 'user', content: 'two' } },
    { type: 'message', id: 'd', parentId: 'c', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'three' }, { type: 'toolCall', arguments: { secret: 'private' } }] } },
    { type: 'message', id: 'e', parentId: 'd', message: { role: 'toolResult', content: 'private' } },
  ];
  const journal = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  let checks = 0;
  const result = await parsePersistedHistory(journal, id, Infinity, async () => { checks++; });
  assert.deepEqual(result, [{ role: 'user', text: 'one' }, { role: 'user', text: 'two' }, { role: 'assistant', text: 'three' }]);
  assert.equal(checks, 1);
  assert.deepEqual(await parsePersistedHistory(journal, id, 1, async () => {}), [{ role: 'assistant', text: 'three' }]);
  await assert.rejects(() => parsePersistedHistory(journal, randomUUID(), Infinity, async () => {}));
  await assert.rejects(() => parsePersistedHistory(journal.slice(0, -1), id, Infinity, async () => {}));
  await assert.rejects(() => parsePersistedHistory(journal, id, Infinity, async () => { throw new Error('lease lost'); }));
  const broken = rows.map(row => row.id === 'c' ? { ...row, parentId: 'missing' } : row).map(row => JSON.stringify(row)).join('\n') + '\n';
  await assert.rejects(() => parsePersistedHistory(broken, id, Infinity, async () => {}));
});

test('reads only native title metadata from bounded journal prefixes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-title-test-'));
  const path = join(dir, 'session.jsonl');
  const id = randomUUID();
  const header = title => JSON.stringify({ type: 'session', id, ...(title === undefined ? {} : { title }) }) + '\n';
  const slot = title => {
    const row = { type: 'title', v: 1, title, source: 'user', updatedAt: '2026-01-01T00:00:00Z', pad: '' };
    row.pad = ' '.repeat(256 - Buffer.byteLength(JSON.stringify(row) + '\n'));
    return JSON.stringify(row) + '\n';
  };
  try {
    await writeFile(path, slot('标题') + header('old title') + JSON.stringify({ type: 'message', title: 'not a title' }) + '\n');
    assert.equal(await readJournalTitle(path, id), '标题');
    assert.equal(await readJournalTitle(path, randomUUID()), undefined);
    await writeFile(path, header('Legacy title') + JSON.stringify({ type: 'message', title: 'not a title' }) + '\n');
    assert.equal(await readJournalTitle(path, id), 'Legacy title');
    await writeFile(path, header() + JSON.stringify({ type: 'message', title: 'not a title' }) + '\n');
    assert.equal(await readJournalTitle(path, id), undefined);
    await writeFile(path, slot('') + header('Header title'));
    assert.equal(await readJournalTitle(path, id), undefined);
    await writeFile(path, JSON.stringify({ type: 'title', title: 'invalid slot' }) + '\n' + header('Header title'));
    assert.equal(await readJournalTitle(path, id), undefined);
    await writeFile(path, JSON.stringify({ type: 'session', id, title: 'x'.repeat(4096) }) + '\n');
    assert.equal(await readJournalTitle(path, id), undefined);
    await writeFile(path, slot('valid') + JSON.stringify({ type: 'session', id, title: 'incomplete' }));
    assert.equal(await readJournalTitle(path, id), undefined);
    assert.equal(await readJournalTitle(join(dir, 'missing'), id), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deduplicates live and leased sessions while retaining the freshest native title', () => {
  const id = randomUUID();
  const local = { pid: 42, _sessionId: id.toUpperCase(), send: true };
  const lease = { pid: 42, _sessionId: id, title: 'Saved title', history: true };
  const collab = { pid: 42, _sessionId: id, title: 'Current title' };
  const rows = mergeSessions([local], [lease], [collab]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].send, true);
  assert.equal(rows[0].title, 'Current title');
  assert.equal(mergeSessions([], [{ ...lease }], [{ ...collab }])[0].history, true);
  assert.equal(mergeSessions([], [{ ...lease }], [{ ...collab }])[0].title, 'Current title');
  assert.equal(mergeSessions([{ ...local, title: 'Extension title' }], [{ ...lease }], [{ ...collab }])[0].title, 'Extension title');
  assert.equal(mergeSessions([{ ...local, title: undefined }], [{ ...lease }], [])[0].title, 'Saved title');
  assert.equal(mergeSessions([{ ...local, title: undefined }], [], [])[0].title, undefined);
});

test('native state enriches lease-only rows but not a live endpoint state', () => {
  const id = randomUUID();
  const lease = { pid: 42, _sessionId: id, status: 'unknown' };
  const native = { pid: 42, _sessionId: id, status: 'running' };
  assert.equal(mergeSessions([], [{ ...lease }], [native])[0].status, 'running');
  assert.equal(mergeSessions([{ ...lease, status: 'idle' }], [], [native])[0].status, 'idle');
});

test('older and unrecognized OMP endpoints report unknown without probing again', async () => {
  const dir = `/tmp/agent-session-${process.getuid()}`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${process.pid}-${randomUUID().replaceAll('-', '')}.sock`);
  const sessionId = randomUUID();
  const id = `omp:${process.pid}:${randomUUID().replaceAll('-', '')}`;
  let status;
  const operations = [];
  const server = createServer(socket => {
    socket.once('data', data => {
      operations.push(JSON.parse(data).op);
      socket.end(JSON.stringify({ ok: true, pid: process.pid, sessionId, id, cwd: '/fixture', status }) + '\n');
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
  await chmod(path, 0o600);
  try {
    assert.equal((await list()).find(row => row.id === `omp:${sessionId}`).status, 'unknown');
    status = 'unexpected';
    assert.equal((await list()).find(row => row.id === `omp:${sessionId}`).status, 'unknown');
    status = 'blocked';
    assert.equal((await list()).find(row => row.id === `omp:${sessionId}`).status, 'blocked');
    assert.deepEqual(operations, ['info', 'info', 'info']);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(path, { force: true });
  }
});

const fakeOmp = String.raw`#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { join } = require('node:path');
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'collab') { console.log(JSON.stringify({ version: 1, hosts: [] })); process.exit(0); }
if (args[0] === 'session') { console.log(JSON.stringify({ held: [], unknown: [] })); process.exit(0); }
if (args[0] !== '--mode' || args[1] !== 'rpc' || args[2] !== '--session-dir' || !args[3] || args[4] !== '--approval-mode' || args[5] !== 'yolo' || args.includes('--no-ui') || args.includes('--auto-approve') || process.env.PERCH_MANAGED_WORKER !== '1') process.exit(4);
const file = join(args[3], 'fixture.jsonl');
let sessionId = 'fixture-original', busy = false, asyncPending = false, uiTurn, uiDelay = 150, uiLocal = false;
let stateRequests = 0, staleRequests = 0, terminalTurn, heldSteer;
const messages = [];
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const reply = (req, data) => emit({ type: 'response', id: req.id, command: req.type, success: true, data });
function answer(id, text, chunk) {
  const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] };
  messages.push(message);
  const event = { type: 'message_end', message };
  if (chunk) {
    const bytes = Buffer.from(JSON.stringify(event));
    const split = Math.floor(bytes.length / 2);
    [bytes.subarray(0, split), bytes.subarray(split)].forEach((part, index) => emit({ type: 'rpc_chunk', chunkId: 'chunk-1', index, count: 2, byteLength: bytes.length, data: part.toString('base64') }));
  } else emit(event);
  busy = false;
  emit({ type: 'prompt_result', id, agentInvoked: true, status: 'completed', sessionSettled: true });
}
emit({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.type === 'negotiate_protocol') return reply(req, { protocolVersion: 2 });
  if (req.type === 'get_state') {
    const state = () => reply(req, { sessionId, sessionFile: file, sessionName: 'Fixture', messageCount: messages.length, isStreaming: busy, hasPendingAsyncWork: asyncPending, isSettled: !busy && !asyncPending });
    if (heldSteer && existsSync(join(process.cwd(), 'stale-snapshot-trigger')) && ++staleRequests === 2) {
      const stateFrame = { type: 'response', id: req.id, command: req.type, success: true, data: { sessionId, sessionFile: file, sessionName: 'Fixture', messageCount: messages.length, isStreaming: false, hasPendingAsyncWork: false, isSettled: true } };
      const steerFrame = { type: 'response', id: heldSteer.id, command: 'steer', success: true };
      heldSteer = null;
      process.stdout.write(JSON.stringify(stateFrame) + '\n' + JSON.stringify(steerFrame) + '\n');
      busy = true;
      writeFileSync(join(process.cwd(), 'stale-snapshot-sent'), 'yes');
      const timer = setInterval(() => {
        if (!existsSync(join(process.cwd(), 'stale-work-release'))) return;
        clearInterval(timer);
        busy = false;
      }, 5);
      return;
    }
    if (++stateRequests === 2 && process.env.OMP_ADMISSION_GATE === 'state') {
      writeFileSync(join(process.cwd(), 'admission-held'), 'state');
      const timer = setInterval(() => {
        if (!existsSync(join(process.cwd(), 'admission-release'))) return;
        clearInterval(timer);
        state();
      }, 5);
      return;
    }
    return state();
  }
  if (req.type === 'get_messages') return reply(req, { messages });
  if (req.type === 'steer') {
    if (req.message === 'do-not-overtake') appendFileSync(join(process.cwd(), 'overtook'), req.message);
    if (req.message === 'stale-snapshot-steer') {
      heldSteer = req;
      appendFileSync(join(process.cwd(), 'stale-steer-received'), req.message);
      return;
    }
    if (req.message === 'terminal-race-steer') {
      busy = false;
      emit({ type: 'prompt_result', id: terminalTurn, status: process.env.OMP_STEER_TERMINAL, error: { message: 'terminal failure' }, sessionSettled: true });
      return reply(req);
    }
    if (req.message === 'late-steer') {
      appendFileSync(join(process.cwd(), 'late-steer-received'), req.message);
      const timer = setInterval(() => {
        if (!existsSync(join(process.cwd(), 'late-steer-release'))) return;
        clearInterval(timer);
        if (process.env.OMP_LATE_STEER === 'reject') return emit({ type: 'response', id: req.id, command: req.type, success: false, error: 'late rejection' });
        reply(req);
      }, 5);
      return;
    }
    if (req.message === 'reject-steer') return emit({ type: 'response', id: req.id, command: req.type, success: false, error: 'steer rejected' });
    if (req.message === 'exit-before-steer-receipt') {
      appendFileSync(join(process.cwd(), 'steer-received'), req.message);
      return process.exit(0);
    }
    if (req.message === 'steer-timeout' || req.message === 'steer-write-failure') {
      appendFileSync(join(process.cwd(), req.message + '-received'), req.message);
      return;
    }
    messages.push({ role: 'user', content: 'steer:' + req.message });
    return reply(req);
  }
  if (req.type === 'extension_ui_response') {
    writeFileSync(process.env.OMP_FIXTURE_UI, JSON.stringify(req));
    return setTimeout(() => {
      if (uiLocal) { busy = false; emit({ type: 'prompt_result', id: uiTurn, agentInvoked: false, status: 'completed', sessionSettled: true }); }
      else answer(uiTurn, 'after cancellation');
    }, uiDelay);
  }
  if (req.type !== 'prompt') return emit({ type: 'response', id: req.id, command: req.type, success: false, error: 'unsupported' });
  if (req.message === '/local-reject') return emit({ type: 'response', id: req.id, command: req.type, success: false, error: 'local command rejected' });
  if (req.message === '/local-sync' || req.message === '/local-switch') {
    messages.push({ role: 'user', content: req.message });
    if (req.message === '/local-switch') sessionId = 'fixture-rebound';
    return reply(req, { agentInvoked: false });
  }
  if (req.message === '/local-background') {
    messages.push({ role: 'user', content: req.message });
    asyncPending = true;
    reply(req);
    emit({ type: 'prompt_result', id: req.id, agentInvoked: false, status: 'completed', sessionSettled: false });
    return setTimeout(() => { asyncPending = false; emit({ type: 'session_settled' }); }, 100);
  }
  if (req.message === '/local-error' || req.message === '/local-abort' || req.message === '/local-complete') {
    messages.push({ role: 'user', content: req.message });
    reply(req);
    const status = req.message === '/local-error' ? 'error' : req.message === '/local-abort' ? 'aborted' : 'completed';
    return emit({ type: 'prompt_result', id: req.id, agentInvoked: false, status, ...(status === 'error' ? { error: { message: 'local command failed' } } : {}), sessionSettled: true });
  }
  busy = true;
  messages.push({ role: 'user', content: req.message });
  if (req.message === 'admission-held' && process.env.OMP_ADMISSION_GATE === 'ack') {
    writeFileSync(join(process.cwd(), 'admission-held'), 'ack');
    const timer = setInterval(() => {
      if (!existsSync(join(process.cwd(), 'admission-release'))) return;
      clearInterval(timer);
      reply(req);
      setTimeout(() => answer(req.id, 'after admission'), 50);
    }, 5);
    return;
  }
  reply(req);
  if (req.message !== '/local-approval') emit({ type: 'agent_start' });
  if (req.message === 'terminal-race') { terminalTurn = req.id; return; }
  if (req.message === 'approval' || req.message === 'approval-held' || req.message === '/local-approval') {
    uiDelay = req.message === 'approval-held' ? 10000 : 150;
    uiTurn = req.id;
    uiLocal = req.message === '/local-approval';
    return emit({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Approve?', message: 'Tool requires approval' });
  }
  if (req.message === 'abort') { busy = false; return emit({ type: 'prompt_result', id: req.id, agentInvoked: true, status: 'aborted', sessionSettled: true }); }
  if (req.message === 'failure') { busy = false; return emit({ type: 'prompt_result', id: req.id, agentInvoked: true, status: 'error', error: { message: 'fixture failure' }, sessionSettled: true }); }
  if (req.message === 'switch') { sessionId = 'fixture-rebound'; return answer(req.id, 'wrong session'); }
  if (req.message === 'delayed') return setTimeout(() => answer(req.id, 'late answer'), 100);
  if (req.message === 'yielded-background') {
    busy = false;
    asyncPending = true;
    emit({ type: 'prompt_result', id: req.id, agentInvoked: true, status: 'completed', sessionSettled: false });
    const timer = setInterval(() => {
      if (!existsSync(process.env.OMP_FIXTURE_RELEASE)) return;
      clearInterval(timer);
      asyncPending = false;
      if (process.env.OMP_LATE_STEER) writeFileSync(join(process.cwd(), 'background-settled'), 'yes');
      emit({ type: 'session_settled' });
    }, 10);
    return;
  }
  if (req.message === 'background') {
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'intermediate' }] } });
    emit({ type: 'prompt_result', id: req.id, agentInvoked: true, status: 'completed', sessionSettled: false });
    return setTimeout(() => {
      emit({ type: 'agent_start' });
      const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'background final' }] };
      messages.push(message); emit({ type: 'message_end', message }); busy = false; emit({ type: 'session_settled' });
    }, 100);
  }
  return answer(req.id, req.message === 'chunk' ? 'chunked answer' : 'answer:' + req.message, req.message === 'chunk');
});
`;

test('managed OMP RPC tracks only its own admitted turns and never approves UI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-rpc-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_FIXTURE_UI: process.env.OMP_FIXTURE_UI };
  const fixture = join(dir, 'omp');
  const uiPath = join(dir, 'ui.json');
  let session;
  try {
    await writeFile(fixture, fakeOmp);
    await chmod(fixture, 0o700);
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.OMP_FIXTURE_UI = uiPath;
    session = await start({ cwd: dir });
    assert.equal(session.provider, 'omp');
    assert.equal(session.wait, true);
    assert.equal(session.close, true);
    const listed = (await list()).filter(row => row.id === session.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]._sessionId, session._sessionId);
    assert.equal(listed[0].status, 'idle');
    assert.equal(listed[0]._path, session._path);
    assert.equal((await lstat(session._path)).mode & 0o077, 0);
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    await assert.rejects(() => send({ ...session, id: 'omp:wrong' }, 'wrong'), /identity/);
    await send(session, '/skill:fixture task');
    assert.deepEqual(await waitIdle(session, null), { status: 'completed' });
    await send(session, '/skill:fixture task');
    assert.deepEqual(await waitIdle(session, null), { status: 'completed' });
    await send(session, '  /skill:fixture spaced');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, '/new');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, '/local-sync');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, '/local-complete');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, '/local-background');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    await assert.rejects(() => send(session, '/local-sync'), /busy/);
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, '/local-error');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'failed', error: 'local command failed' });
    await assert.rejects(() => send(session, '/local-reject'), /local command rejected/);
    assert.deepEqual(await waitIdle(session, 1000), { status: 'failed', error: 'local command failed' });
    await send(session, '/local-abort');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'interrupted' });
    await send(session, '/local-approval');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'needs_input' });
    assert.deepEqual(JSON.parse(await readFile(uiPath, 'utf8')), { type: 'extension_ui_response', id: 'ui-1', cancelled: true });
    assert.deepEqual(await waitIdle(session, 1000), { status: 'needs_input' });
    assert.deepEqual(await waitAfterCancellation(session), { status: 'completed' });
    await send(session, 'repeat');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, 'repeat');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, 'delayed');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    await assert.rejects(() => send(session, 'busy'), /busy/);
    assert.deepEqual(await waitIdle(session, null), { status: 'completed' });
    await send(session, 'background');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, 'chunk');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, 'abort');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'interrupted' });
    assert.equal((await list()).find(row => row.id === session.id).status, 'idle');
    await send(session, 'failure');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'failed', error: 'fixture failure' });
    assert.equal((await list()).find(row => row.id === session.id).status, 'idle');
    await send(session, 'approval');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'needs_input' });
    assert.deepEqual(JSON.parse(await readFile(uiPath, 'utf8')), { type: 'extension_ui_response', id: 'ui-1', cancelled: true });
    assert.deepEqual(await waitAfterCancellation(session), { status: 'completed' });
    const rows = await history(session, Infinity);
    assert.ok(rows.every(row => ['user', 'assistant'].includes(row.role)));
    assert.deepEqual(rows.slice(0, 6), [
      { role: 'user', text: '/skill:fixture task' }, { role: 'assistant', text: 'answer:/skill:fixture task' },
      { role: 'user', text: '/skill:fixture task' }, { role: 'assistant', text: 'answer:/skill:fixture task' },
      { role: 'user', text: '  /skill:fixture spaced' }, { role: 'assistant', text: 'answer:  /skill:fixture spaced' },
    ]);
    assert.deepEqual(await history(session, 1), [{ role: 'assistant', text: 'after cancellation' }]);
    await close(session);
    session = null;
    assert.equal((await list()).some(row => row.id === listed[0].id), false);
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP bridge applies role instructions only to the first admitted turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-role-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, PERCH_PENDING_ROLE_PREFIX: process.env.PERCH_PENDING_ROLE_PREFIX };
  let session;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp);
    await chmod(join(dir, 'omp'), 0o700);
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.PERCH_PENDING_ROLE_PREFIX = 'role instructions';
    session = await start({ cwd: dir });
    await send(session, 'first task');
    await waitIdle(session, 1000);
    await send(session, 'follow up');
    await waitIdle(session, 1000);
    const users = (await history(session, 20)).filter(entry => entry.role === 'user').map(entry => entry.text);
    assert.deepEqual(users, ['role instructions\n\nfirst task', 'follow up']);
  } finally {
    if (session) await close(session).catch(() => {});
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});
test('managed OMP reports running after a cancelled UI request, not the latched wait outcome', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-status-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_FIXTURE_UI: process.env.OMP_FIXTURE_UI };
  let session;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp);
    await chmod(join(dir, 'omp'), 0o700);
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.OMP_FIXTURE_UI = join(dir, 'ui.json');
    session = await start({ cwd: dir });
    assert.equal(session.status, 'idle');
    await send(session, 'approval-held');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'needs_input' });
    assert.equal((await list()).find(row => row.id === session.id).status, 'running');
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP remains running after yield while native async work is pending', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-async-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_FIXTURE_RELEASE: process.env.OMP_FIXTURE_RELEASE };
  let session;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp);
    await chmod(join(dir, 'omp'), 0o700);
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.OMP_FIXTURE_RELEASE = join(dir, 'release');
    session = await start({ cwd: dir });
    await send(session, 'yielded-background');
    assert.equal((await list()).find(row => row.id === session.id).status, 'running');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    await writeFile(process.env.OMP_FIXTURE_RELEASE, '');
    assert.deepEqual(await waitIdle(session, 2000), { status: 'completed' });
    assert.equal((await list()).find(row => row.id === session.id).status, 'idle');
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});


test('managed OMP RPC supports explicit steer while busy and normal prompt when idle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-steer-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  let session;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    session = await start({ cwd: dir });
    assert.deepEqual(await send(session, 'idle-steer', { steer: true }), {});
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    await send(session, 'delayed');
    await assert.rejects(() => send(session, 'blocked-without-steer'), /busy/);
    assert.deepEqual(await send(session, 'skip slow suite', { steer: true }), { steered: true });
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    const rows = await history(session, Infinity);
    assert.ok(rows.some(r => r.role === 'user' && r.text === 'idle-steer'));
    assert.ok(rows.some(r => r.role === 'user' && r.text === 'steer:skip slow suite'));
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP rejects steer until the initial prompt is admitted', async () => {
  for (const gate of ['state', 'ack']) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-admission-'));
    const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_ADMISSION_GATE: process.env.OMP_ADMISSION_GATE };
    let session, first;
    try {
      await writeFile(join(dir, 'omp'), fakeOmp, { mode: 0o700 });
      process.env.PATH = `${dir}:${before.PATH}`;
      process.env.XDG_STATE_HOME = dir;
      process.env.OMP_ADMISSION_GATE = gate;
      session = await start({ cwd: dir });
      first = send(session, 'admission-held');
      const deadline = Date.now() + 2000;
      while (!(await readFile(join(dir, 'admission-held'), 'utf8').catch(() => null))) {
        if (Date.now() >= deadline) throw Error(`fixture failed to hold ${gate}`);
        await sleep(5);
      }
      await assert.rejects(() => send(session, 'do-not-overtake', { steer: true }), error => /admi/i.test(error.message) && error.deliveryUnknown !== true);
      await assert.rejects(() => readFile(join(dir, 'overtook')), { code: 'ENOENT' });
      await writeFile(join(dir, 'admission-release'), '');
      await first;
      assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
      const rows = await history(session, Infinity);
      assert.ok(rows.some(row => row.role === 'user' && row.text === 'admission-held'));
      assert.ok(!rows.some(row => row.text === 'steer:do-not-overtake'));
    } finally {
      await writeFile(join(dir, 'admission-release'), '').catch(() => {});
      if (first) await first.catch(() => {});
      if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
      for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('managed OMP wait retains a terminal failure that precedes a steer acknowledgment', async () => {
  for (const [status, expected] of [['error', 'failed'], ['aborted', 'interrupted']]) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-terminal-'));
    const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_STEER_TERMINAL: process.env.OMP_STEER_TERMINAL };
    let session;
    try {
      await writeFile(join(dir, 'omp'), fakeOmp, { mode: 0o700 });
      process.env.PATH = `${dir}:${before.PATH}`;
      process.env.XDG_STATE_HOME = dir;
      process.env.OMP_STEER_TERMINAL = status;
      session = await start({ cwd: dir });
      await send(session, 'terminal-race');
      assert.deepEqual(await send(session, 'terminal-race-steer', { steer: true }), { steered: true });
      const result = await waitIdle(session, 1000);
      assert.equal(result.status, expected);
      if (status === 'error') assert.equal(result.error, 'terminal failure');
    } finally {
      if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
      for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('managed OMP wait ignores a settled snapshot preceding steer admission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-stale-snapshot-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_FIXTURE_RELEASE: process.env.OMP_FIXTURE_RELEASE, OMP_LATE_STEER: process.env.OMP_LATE_STEER };
  let session, steering;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.OMP_FIXTURE_RELEASE = join(dir, 'release');
    process.env.OMP_LATE_STEER = 'snapshot';
    session = await start({ cwd: dir });
    await send(session, 'yielded-background');
    steering = send(session, 'stale-snapshot-steer', { steer: true });
    const waitForFile = async name => {
      const deadline = Date.now() + 2000;
      while (!(await readFile(join(dir, name), 'utf8').catch(() => null))) {
        if (Date.now() >= deadline) throw Error(`fixture did not create ${name}`);
        await sleep(5);
      }
    };
    await waitForFile('stale-steer-received');
    await writeFile(process.env.OMP_FIXTURE_RELEASE, '');
    await waitForFile('background-settled');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    await writeFile(join(dir, 'stale-snapshot-trigger'), '');
    assert.deepEqual(await waitIdle(session, 100), { status: 'timeout' });
    await waitForFile('stale-snapshot-sent');
    assert.deepEqual(await steering, { steered: true });
    assert.equal(await readFile(join(dir, 'stale-steer-received'), 'utf8'), 'stale-snapshot-steer');
    await writeFile(join(dir, 'stale-work-release'), '');
    assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
  } finally {
    await writeFile(join(dir, 'stale-work-release'), '').catch(() => {});
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    if (steering) await steering.catch(() => {});
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP wait remains pending after unknown steer until its late receipt', async () => {
  for (const outcome of ['accept', 'reject', 'write-failure']) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-late-steer-'));
    const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_FIXTURE_RELEASE: process.env.OMP_FIXTURE_RELEASE, OMP_LATE_STEER: process.env.OMP_LATE_STEER, NODE_OPTIONS: process.env.NODE_OPTIONS };
    let session;
    try {
      await writeFile(join(dir, 'omp'), fakeOmp, { mode: 0o700 });
      const preload = join(dir, 'timeout.cjs');
      await writeFile(preload, String.raw`
        if (process.argv[1]?.endsWith('/omp-rpc-bridge.mjs')) {
          const fs = require('node:fs');
          const path = require('node:path');
          const originalTimeout = global.setTimeout;
          global.setTimeout = (fn, ms, ...args) => {
            if (ms !== 110000 || process.env.OMP_LATE_STEER === 'write-failure') return originalTimeout(fn, ms, ...args);
            const timer = setInterval(() => {
              if (!fs.existsSync(path.join(process.cwd(), 'late-steer-received'))) return;
              clearInterval(timer);
              fn(...args);
            }, 5);
            return timer;
          };
          if (process.env.OMP_LATE_STEER === 'write-failure') {
            const cp = require('node:child_process');
            const originalSpawn = cp.spawn;
            cp.spawn = (...args) => {
              const child = originalSpawn(...args);
              const write = child.stdin.write.bind(child.stdin);
              child.stdin.write = (data, callback) => {
                const frame = JSON.parse(data);
                if (frame.type !== 'steer') return write(data, callback);
                return write(data, error => {
                  if (error) return callback(error);
                  const timer = setInterval(() => {
                    if (!fs.existsSync(path.join(process.cwd(), 'late-steer-received'))) return;
                    clearInterval(timer);
                    callback(new Error('synthetic write failure'));
                  }, 5);
                });
              };
              return child;
            };
            require('node:module').syncBuiltinESMExports();
          }
        }
      `);
      process.env.PATH = `${dir}:${before.PATH}`;
      process.env.XDG_STATE_HOME = dir;
      process.env.OMP_FIXTURE_RELEASE = join(dir, 'release');
      process.env.OMP_LATE_STEER = outcome;
      process.env.NODE_OPTIONS = `--require=${preload}`;
      session = await start({ cwd: dir });
      await send(session, 'yielded-background');
      await assert.rejects(() => send(session, 'late-steer', { steer: true }), error => error.deliveryUnknown === true && (outcome !== 'write-failure' || /transport failed/.test(error.message)));
      await writeFile(process.env.OMP_FIXTURE_RELEASE, '');
      const deadline = Date.now() + 2000;
      while (!(await readFile(join(dir, 'background-settled'), 'utf8').catch(() => null))) {
        if (Date.now() >= deadline) throw Error('fixture failed to settle the original turn');
        await sleep(5);
      }
      assert.deepEqual(await waitIdle(session, 100), { status: 'timeout' });
      assert.equal(await readFile(join(dir, 'late-steer-received'), 'utf8'), 'late-steer');
      await writeFile(join(dir, 'late-steer-release'), '');
      assert.deepEqual(await waitIdle(session, 1000), { status: 'completed' });
    } finally {
      if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
      for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('managed OMP reports unknown when a received steer loses its acknowledgment on exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-steer-exit-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_FIXTURE_RELEASE: process.env.OMP_FIXTURE_RELEASE };
  let session;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.OMP_FIXTURE_RELEASE = join(dir, 'release');
    session = await start({ cwd: dir });
    await send(session, 'yielded-background');
    await assert.rejects(() => send(session, 'reject-steer', { steer: true }), error => error.message === 'steer rejected' && error.deliveryUnknown !== true);
    await assert.rejects(() => send(session, 'exit-before-steer-receipt', { steer: true }), error => error.deliveryUnknown === true);
    assert.equal(await readFile(join(dir, 'steer-received'), 'utf8'), 'exit-before-steer-receipt');
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP reports unknown after received steer times out or transport write fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-steer-transport-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, OMP_FIXTURE_RELEASE: process.env.OMP_FIXTURE_RELEASE, NODE_OPTIONS: process.env.NODE_OPTIONS };
  let session;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp, { mode: 0o700 });
    const preload = join(dir, 'faults.cjs');
    await writeFile(preload, String.raw`
      if (process.argv[1]?.endsWith('/omp-rpc-bridge.mjs')) {
        const fs = require('node:fs');
        const path = require('node:path');
        const cp = require('node:child_process');
        const originalTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...args) => {
          if (ms !== 110000) return originalTimeout(fn, ms, ...args);
          const timer = setInterval(() => {
            if (!fs.existsSync(path.join(process.cwd(), 'steer-timeout-received'))) return;
            clearInterval(timer);
            fn(...args);
          }, 5);
          return timer;
        };
        const originalSpawn = cp.spawn;
        cp.spawn = (...args) => {
          const child = originalSpawn(...args);
          const write = child.stdin.write.bind(child.stdin);
          child.stdin.write = (data, callback) => {
            const frame = JSON.parse(data);
            if (frame.type !== 'steer' || frame.message !== 'steer-write-failure') return write(data, callback);
            return write(data, error => {
              if (error) return callback(error);
              const timer = setInterval(() => {
                if (!fs.existsSync(path.join(process.cwd(), 'steer-write-failure-received'))) return;
                clearInterval(timer);
                callback(new Error('synthetic write failure'));
              }, 5);
            });
          };
          return child;
        };
        require('node:module').syncBuiltinESMExports();
      }
    `);
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.OMP_FIXTURE_RELEASE = join(dir, 'release');
    process.env.NODE_OPTIONS = `--require=${preload}`;
    session = await start({ cwd: dir });
    await send(session, 'yielded-background');
    await assert.rejects(() => send(session, 'steer-timeout', { steer: true }), error => error.deliveryUnknown === true && /timed out/.test(error.message));
    assert.equal(await readFile(join(dir, 'steer-timeout-received'), 'utf8'), 'steer-timeout');
    await rm(join(dir, 'steer-timeout-received'));
    await assert.rejects(() => send(session, 'steer-write-failure', { steer: true }), error => error.deliveryUnknown === true && /transport failed/.test(error.message));
    assert.equal(await readFile(join(dir, 'steer-write-failure-received'), 'utf8'), 'steer-write-failure');
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP refuses a native session switch instead of rebinding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-switch-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  let session;
  try {
    await writeFile(join(dir, 'omp'), fakeOmp);
    await chmod(join(dir, 'omp'), 0o700);
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    for (const command of ['switch', '/local-switch']) {
      session = await start({ cwd: dir });
      await send(session, command);
      await assert.rejects(() => waitIdle(session, 1000), /identity/);
      await assert.rejects(() => send(session, 'must not be delivered'), /identity/);
      await assert.rejects(() => close(session), /identity/);
      assert.equal((await list()).some(row => row.id === session.id), false);
      try { process.kill(session.pid, 'SIGKILL'); } catch {}
      session = null;
    }
  } finally {
    if (session) { try { process.kill(session.pid, 'SIGKILL'); } catch {} }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP exposes actual effective thinkingLevel from get_state and CLI close protects running sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-thinking-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const clampedOmp = `#!${process.execPath}
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1];
const modelArg = process.argv[process.argv.indexOf('--model') + 1] || '';
const sessionId = randomUUID();
const sessionFile = join(sessionDir, '2026-01-01_' + sessionId + '.jsonl');
// 模拟 OMP 依据模型 efforts 将 :xhigh 静默钳制到 high。
const thinkingLevel = modelArg.endsWith(':xhigh') ? 'high' : 'low';
let isSettled = true;
const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
send({ type: 'ready', supportedProtocolVersions: [1, 2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.type === 'negotiate_protocol') return send({ type: 'response', id: req.id, command: req.type, success: true, data: { protocolVersion: 2 } });
  if (req.type === 'get_state') return send({
    type: 'response', id: req.id, command: req.type, success: true,
    data: { sessionId, sessionFile, messageCount: 0, isSettled, thinkingLevel, model: { provider: 'magpie', id: 'group/medium' } },
  });
  if (req.type === 'prompt') {
    isSettled = false;
    return send({ type: 'response', id: req.id, command: 'prompt', success: true, data: { agentInvoked: true } });
  }
});
`;
  let session;
  try {
    await writeFile(join(dir, 'omp'), clampedOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    session = await start({ cwd: dir, model: 'magpie/group/medium:xhigh' });
    assert.equal(session.thinkingLevel, 'high', 'start receipt must expose actual thinkingLevel from OMP get_state');
    const listed = (await list()).find(row => row.id === session.id);
    assert.equal(listed?.thinkingLevel, 'high', 'list must expose actual thinkingLevel from OMP info');

    // 启动中发送任务使其进入 running 状态，验证公开 CLI perch close 默认拒杀、--force 放行。
    await send(session, 'hold-running');
    await assert.rejects(
      runFile(process.execPath, [cliPath, 'close', session.id, '--json'], { env: process.env }),
      /running|--force/i,
    );
    const forced = await runFile(process.execPath, [cliPath, 'close', session.id, '--force', '--json'], { env: process.env });
    assert.deepEqual(JSON.parse(forced.stdout), { id: session.id, closed: true });
    session = null;
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('closing a managed OMP session terminates omp-rpc-bridge and removes its socket even when wait is open or omp hangs get_state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-orphan-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  const bridgePidFile = join(dir, 'bridge.pid');
  const hungOmp = `#!${process.execPath}
const { randomUUID } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1];
const sessionId = randomUUID();
const sessionFile = join(sessionDir, '2026-01-01_' + sessionId + '.jsonl');
writeFileSync(${JSON.stringify(bridgePidFile)}, String(process.ppid));
let hangState = false;
process.stdout.write(JSON.stringify({ type: 'ready', supportedProtocolVersions: [2] }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'negotiate_protocol') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'negotiate_protocol', success: true, data: { protocolVersion: 2 } }) + '\\n');
  } else if (msg.type === 'get_state') {
    if (hangState) return;
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'get_state', success: true, data: { sessionId, sessionFile, isSettled: true, messageCount: 0 } }) + '\\n');
  } else if (msg.type === 'prompt') {
    hangState = true;
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { agentInvoked: true } }) + '\\n');
  }
});
`;
  let session;
  let bridgePid;
  try {
    await writeFile(join(dir, 'omp'), hungOmp);
    await chmod(join(dir, 'omp'), 0o700);
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    session = await start({ cwd: dir });
    bridgePid = Number((await readFile(bridgePidFile, 'utf8')).trim());
    assert.ok(Number.isSafeInteger(bridgePid) && bridgePid > 0);
    await send(session, 'trigger hang');
    // 打开并发 wait 连接，同时 child 不再响应 get_state；close 必须仍成功退出并清理 bridge 与 socket。
    const waiter = waitIdle(session, 30000).catch(() => null);
    await close(session);
    await waiter;
    const deadline = Date.now() + 3000;
    let bridgeAlive = true;
    while (Date.now() < deadline) {
      try { process.kill(bridgePid, 0); } catch (error) { if (error.code === 'ESRCH') { bridgeAlive = false; break; } }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(bridgeAlive, false, 'omp-rpc-bridge must exit promptly after close instead of remaining orphaned');
    await assert.rejects(() => readFile(session._path), { code: 'ENOENT' });
    session = null;
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    if (bridgePid) { try { process.kill(bridgePid, 'SIGKILL'); } catch {} }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP bridge does not report completed on stopReason=error or during auto-retry and exposes running toolCall progress in history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-stall-progress-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  const releaseRetry = join(dir, 'release-retry');
  const stallOmp = `#!${process.execPath}
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1];
const sessionId = randomUUID();
const sessionFile = join(sessionDir, '2026-01-01_' + sessionId + '.jsonl');
const releaseFile = ${JSON.stringify(releaseRetry)};
const messages = [];
let busy = false;
let retrying = false;
const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
send({ type: 'ready', supportedProtocolVersions: [2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.type === 'negotiate_protocol') return send({ type: 'response', id: req.id, command: req.type, success: true, data: { protocolVersion: 2 } });
  if (req.type === 'get_state') return send({
    type: 'response', id: req.id, command: req.type, success: true,
    data: { sessionId, sessionFile, messageCount: messages.length, isStreaming: busy, isRetrying: retrying, isSettled: !busy && !retrying },
  });
  if (req.type === 'get_messages') return send({ type: 'response', id: req.id, command: req.type, success: true, data: { messages } });
  if (req.type === 'prompt') {
    busy = true;
    messages.push({ role: 'user', content: req.message });
    send({ type: 'response', id: req.id, command: 'prompt', success: true, data: { agentInvoked: true } });
    if (req.message === 'stall-and-retry') {
      messages.push({
        role: 'assistant',
        timestamp: '2026-12-14T16:10:00Z',
        content: [
          { type: 'toolCall', name: 'bash', arguments: { command: 'SECRET_TOKEN=xyz' } },
          { type: 'toolCall', name: 'read', arguments: { path: '/secret/file' } },
        ],
      });
      send({ type: 'tool_execution_start', toolName: 'bash' });
      // 模拟流卡顿：先收到 stopReason=error，随即进入自动重试且短暂上报 prompt_result(completed)
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'stream stalled' } });
      retrying = true;
      send({ type: 'auto_retry_start' });
      send({ type: 'prompt_result', id: req.id, agentInvoked: true, status: 'completed', sessionSettled: true });
      const timer = setInterval(() => {
        if (!existsSync(releaseFile)) return;
        clearInterval(timer);
        retrying = false;
        const okMsg = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Recovered final answer' }] };
        messages.push(okMsg);
        send({ type: 'message_end', message: okMsg });
        send({ type: 'auto_retry_end', success: true });
        busy = false;
        send({ type: 'session_settled' });
      }, 15);
      return;
    }
    if (req.message === 'terminal-stop-error') {
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'upstream 502' } });
      busy = false;
      send({ type: 'prompt_result', id: req.id, agentInvoked: true, status: 'completed', sessionSettled: true });
      return;
    }
  }
});
`;
  let session;
  try {
    await writeFile(join(dir, 'omp'), stallOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    session = await start({ cwd: dir });

    await send(session, 'stall-and-retry');
    await sleep(40);
    // 流卡顿自动重试期间必须仍处于 running，且 waitIdle(0) 返回 timeout（绝不能误报 completed）
    assert.equal((await list()).find(row => row.id === session.id)?.status, 'running');
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });

    // 运行期 history 应暴露 toolCall 进度摘要（role: 'progress'），且不泄露工具参数；limit=1 保留真实消息
    const runningHistory = await history(session, 20);
    assert.equal(runningHistory.length, 2);
    assert.deepEqual(runningHistory[0], { role: 'user', text: 'stall-and-retry' });
    assert.equal(runningHistory[1].role, 'progress');
    assert.match(runningHistory[1].text, /\[running\].*tool call\(s\) in progress.*bash.*read/i);
    assert.doesNotMatch(runningHistory[1].text, /SECRET_TOKEN|\/secret\/file/);
    assert.deepEqual(await history(session, 1), [{ role: 'user', text: 'stall-and-retry' }]);

    // 重试恢复成功后，waitIdle 返回 completed，且终态 history 不含 synthetic progress
    await writeFile(releaseRetry, 'go');
    assert.deepEqual(await waitIdle(session, 2000), { status: 'completed' });
    const doneHistory = await history(session, 20);
    assert.deepEqual(doneHistory, [
      { role: 'user', text: 'stall-and-retry' },
      { role: 'assistant', text: 'Recovered final answer' },
    ]);

    // 最终 assistant 消息停在 stopReason=error 且未恢复时，不能误报 completed，必须报 failed
    await send(session, 'terminal-stop-error');
    const failed = await waitIdle(session, 2000);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /upstream 502/);

    await close(session);
    session = null;
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('native OMP TUI history surfaces active toolCall progress only while running', async () => {
  const handlers = new Map();
  let busy = true;
  const sessionId = randomUUID();
  const branch = [
    { type: 'message', message: { role: 'user', content: 'run tests' } },
    { type: 'message', timestamp: '2026-12-14T16:12:00Z', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'secret' } }] } },
    { type: 'message', message: { role: 'toolResult', content: 'ok' } },
  ];
  const pi = { on: (event, handler) => handlers.set(event, handler), registerCommand: () => {}, getSessionName: () => 'NativeTool', sendUserMessage: async () => {} };
  const context = { mode: 'tui', cwd: '/fixture', isIdle: () => !busy, hasPendingMessages: () => false, sessionManager: { getSessionId: () => sessionId, getBranch: () => branch } };
  extension(pi);
  await handlers.get('session_start')({}, context);
  try {
    let session;
    for (let attempt = 0; attempt < 50 && !session; attempt++) {
      session = (await list()).find(row => row._sessionId === sessionId);
      if (!session) await sleep(20);
    }
    assert.ok(session);
    const running = await history(session, 20);
    assert.equal(running.length, 2);
    assert.equal(running[1].role, 'progress');
    assert.match(running[1].text, /\[running\] 1 tool call\(s\) in progress.*bash.*2026-12-14T16:12:00Z/i);
    assert.doesNotMatch(running[1].text, /secret/);
    assert.deepEqual(await history(session, 1), [{ role: 'user', text: 'run tests' }]);
    busy = false;
    assert.deepEqual(await history(session, 20), [{ role: 'user', text: 'run tests' }]);

    // 非法越界数字时间戳不应触发 RangeError 导致 history 失败
    branch.push({ type: 'message', timestamp: 1e20, message: { role: 'assistant', content: [{ type: 'toolCall', name: 'edit' }] } });
    busy = true;
    const withBadTs = await history(session, 20);
    assert.equal(withBadTs.length, 2);
    assert.equal(withBadTs[1].role, 'progress');
    assert.match(withBadTs[1].text, /\[running\] 2 tool call\(s\) in progress.*edit/i);
  } finally {
    await handlers.get('session_shutdown')({}, context);
  }
});

test('managed OMP bridge avoids same-chunk finalize deadlock and surfaces latest live tool calls when ahead of get_messages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-race-progress-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  const raceOmp = `#!${process.execPath}
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1];
const sessionId = randomUUID();
const sessionFile = join(sessionDir, '2026-01-01_' + sessionId + '.jsonl');
const messages = [];
let busy = false;
let retrying = false;
let sameChunkMode = false;
let sameChunkStateCalls = 0;
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
emit({ type: 'ready', supportedProtocolVersions: [2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.type === 'negotiate_protocol') return emit({ type: 'response', id: req.id, command: req.type, success: true, data: { protocolVersion: 2 } });
  if (req.type === 'get_state') {
    if (sameChunkMode) {
      sameChunkStateCalls += 1;
      if (sameChunkStateCalls === 1) {
        // 同 chunk 竞态：先发 auto_retry_end + session_settled（落入 finalizing===true），紧接着返回旧的未稳定 get_state 快照。
        retrying = false;
        busy = false;
        const okMsg = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'same-chunk recovered' }] };
        messages.push(okMsg);
        const burst = [
          { type: 'message_end', message: okMsg },
          { type: 'auto_retry_end', success: true },
          { type: 'session_settled' },
          { type: 'response', id: req.id, command: 'get_state', success: true, data: { sessionId, sessionFile, messageCount: messages.length, isStreaming: false, isRetrying: true, isSettled: false } },
        ];
        sameChunkMode = false;
        process.stdout.write(burst.map(f => JSON.stringify(f)).join('\\n') + '\\n');
        return;
      }
    }
    return emit({
      type: 'response', id: req.id, command: req.type, success: true,
      data: { sessionId, sessionFile, messageCount: messages.length, isStreaming: busy, isRetrying: retrying, isSettled: !busy && !retrying },
    });
  }
  if (req.type === 'get_messages') return emit({ type: 'response', id: req.id, command: req.type, success: true, data: { messages } });
  if (req.type === 'prompt') {
    busy = true;
    messages.push({ role: 'user', content: req.message });
    emit({ type: 'response', id: req.id, command: 'prompt', success: true, data: { agentInvoked: true } });
    if (req.message === 'same-chunk-race') {
      retrying = true;
      sameChunkMode = true;
      sameChunkStateCalls = 0;
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'transient' } });
      emit({ type: 'auto_retry_start' });
      emit({ type: 'prompt_result', id: req.id, agentInvoked: true, status: 'completed', sessionSettled: true });
      return;
    }
    if (req.message === 'multi-tool-live') {
      // 历史消息仅有 1 条较早的 read 工具调用，实时 RPC 已推进到 grep/edit/bash 共 3 次调用
      messages.push({
        role: 'assistant',
        timestamp: '2020-01-01T00:00:00Z',
        content: [{ type: 'toolCall', name: 'read', arguments: { path: '/tmp/a' } }],
      });
      emit({ type: 'tool_execution_start', toolName: 'grep' });
      emit({ type: 'tool_execution_start', toolName: 'edit' });
      emit({ type: 'tool_execution_start', toolName: 'bash' });
      return;
    }
    if (req.message === 'text-resets-live') {
      emit({ type: 'tool_execution_start', toolName: 'bash' });
      const textOnly = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'mid-turn update' }] };
      messages.push(textOnly);
      emit({ type: 'message_end', message: textOnly });
      return;
    }
  }
});
`;
  let session;
  try {
    await writeFile(join(dir, 'omp'), raceOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    session = await start({ cwd: dir });

    // 1. 同 chunk 竞态下必须重查 get_state 并收敛为 completed，不能永久死锁在 running
    await send(session, 'same-chunk-race');
    assert.deepEqual(await waitIdle(session, 2000), { status: 'completed' });
    assert.equal((await list()).find(r => r.id === session.id)?.status, 'idle');

    // 2. 实时工具调用计数领先 get_messages 时，latest 优先展示实时最新工具且时间戳为较新值
    await send(session, 'multi-tool-live');
    await sleep(30);
    const liveHist = await history(session, 20);
    const progress = liveHist.at(-1);
    assert.equal(progress?.role, 'progress');
    assert.match(progress.text, /\[running\] 3 tool call\(s\) in progress \(latest: grep, edit, bash @ /);
    assert.doesNotMatch(progress.text, /2020-01-01T00:00:00Z/);

    await close(session);
    session = null;

    // 3. 纯文本 assistant message_end 后重置 liveToolCalls，不再残留旧工具计数
    session = await start({ cwd: dir });
    await send(session, 'text-resets-live');
    await sleep(30);
    const afterText = await history(session, 20);
    assert.deepEqual(afterText, [
      { role: 'user', text: 'text-resets-live' },
      { role: 'assistant', text: 'mid-turn update' },
    ]);
    await close(session);
    session = null;
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed OMP bridge rejects concurrent send during close and keeps close idempotent when child exits early', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-close-race-'));
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  const slowStateOmp = `#!${process.execPath}
const path = require('node:path');
const readline = require('node:readline');
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1];
const sessionId = '33333333-3333-4333-8333-333333333333';
const sessionFile = path.join(sessionDir, '2026-01-01_' + sessionId + '.jsonl');
let stateCalls = 0;
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
emit({ type: 'ready', supportedProtocolVersions: [2] });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'negotiate_protocol') return emit({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: { protocolVersion: 2 } });
  if (cmd.type === 'get_state') {
    stateCalls += 1;
    const reply = () => emit({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { sessionId, sessionFile, isStreaming: false, isRetrying: false, isSettled: true, pendingMessageCount: 0, messageCount: 0 } });
    if (stateCalls >= 2) setTimeout(reply, 120);
    else reply();
    return;
  }
  if (cmd.type === 'prompt') {
    emit({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: { agentInvoked: true } });
    return;
  }
});
`;
  let session;
  try {
    await writeFile(join(dir, 'omp'), slowStateOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    session = await start({ cwd: dir });

    // Trigger close (which enters 120ms get_state wait) and concurrently race send + second close
    const close1 = close(session);
    await sleep(20);
    const sendRace = send(session, 'late wakeup').then(() => 'accepted', err => err.message);
    const close2 = close(session).then(() => 'closed', err => err.message);

    await close1;
    session = null;
    const sendRaceResult = await sendRace;
    const close2Result = await close2;
    assert.match(sendRaceResult, /closing|unavailable|closed/i, 'concurrent send during close must be rejected');
    assert.ok(close2Result === 'closed' || /closing|unavailable/i.test(close2Result), `unexpected concurrent close result: ${close2Result}`);
    assert.equal((await list()).some(r => r.id === 'omp:33333333-3333-4333-8333-333333333333'), false);
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2-1: OMP bridge blocks in-flight send(steer:true) after checkedState when close enters, and keeps closing barrier when post-stopped close fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-omp-p21-'));
  const logFile = join(dir, 'rpc-log.jsonl');
  const before = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, P21_LOG: process.env.P21_LOG };
  const raceOmp = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1];
const sessionId = '44444444-4444-4444-8444-444444444444';
const sessionFile = path.join(sessionDir, '2026-01-01_' + sessionId + '.jsonl');
let stateCalls = 0;
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
emit({ type: 'ready', supportedProtocolVersions: [2] });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const cmd = JSON.parse(line);
  fs.appendFileSync(process.env.P21_LOG, JSON.stringify({ type: cmd.type, message: cmd.message }) + '\\n');
  if (cmd.type === 'negotiate_protocol') return emit({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: { protocolVersion: 2 } });
  if (cmd.type === 'get_state') {
    stateCalls += 1;
    // Call 1: initialize (immediate, settled)
    // Call 2: send(steer:true) checkedState -> returns after 60ms while child is STILL ALIVE and close's get_state (Call 3, 220ms) is still pending!
    const reply = (settled) => emit({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { sessionId, sessionFile, isStreaming: !settled, isRetrying: false, isSettled: settled, pendingMessageCount: 0, messageCount: 0 } });
    if (stateCalls === 1) return reply(true);
    if (stateCalls === 2) return setTimeout(() => reply(false), 60);
    return setTimeout(() => reply(true), 220);
  }
  if (cmd.type === 'prompt' || cmd.type === 'steer') {
    emit({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: {} });
    return;
  }
});
`;
  let session;
  try {
    await writeFile(join(dir, 'omp'), raceOmp, { mode: 0o700 });
    process.env.PATH = `${dir}:${before.PATH}`;
    process.env.XDG_STATE_HOME = dir;
    process.env.P21_LOG = logFile;
    session = await start({ cwd: dir });

    // Fire send(steer:true) (suspends 60ms in checkedState), then 15ms later fire close (sets closing=true, suspends 220ms in checkedState).
    // At t=60ms, send(steer:true)'s checkedState resolves while child is still alive; post-checkedState `if (closing)` MUST reject it!
    const steerPromise = send(session, 'should-not-pierce-close', { steer: true }).then(() => 'steered', err => err.message);
    await sleep(15);
    const closePromise = close(session);
    const [steerOutcome] = await Promise.all([steerPromise, closePromise]);
    session = null;
    assert.match(steerOutcome, /closing/i, `steer racing with close must be rejected by closing barrier, got: ${steerOutcome}`);
    const events = (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(events.some(e => e.type === 'steer' || e.type === 'prompt'), false, 'steer/prompt RPC must NEVER be sent to child after closing barrier is set');

    // Use a missing journal parent so close fails after stopping the child, even as root.
    const dir2 = join(dir, 'part2');
    await mkdir(dir2, { recursive: true, mode: 0o700 });
    const simpleOmp = `#!${process.execPath}
const path = require('node:path');
const readline = require('node:readline');
const sessionDir = process.argv[process.argv.indexOf('--session-dir') + 1];
const sessionId = '55555555-5555-4555-8555-555555555555';
const sessionFile = path.join(sessionDir, 'missing', '2026-01-01_' + sessionId + '.jsonl');
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
emit({ type: 'ready', supportedProtocolVersions: [2] });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'negotiate_protocol') return emit({ type: 'response', id: cmd.id, command: cmd.type, success: true, data: { protocolVersion: 2 } });
  if (cmd.type === 'get_state') return emit({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { sessionId, sessionFile, isStreaming: false, isRetrying: false, isSettled: true, pendingMessageCount: 0, messageCount: 0 } });
});
`;
    await writeFile(join(dir, 'omp'), simpleOmp, { mode: 0o700 });
    process.env.XDG_STATE_HOME = dir2;
    session = await start({ cwd: dir });
    await assert.rejects(close(session), /ENOENT/);
    await assert.rejects(send(session, 'after-stopped-close-failure'), /closing|unavailable|closed/i);
    session = null;
  } finally {
    if (session) { try { await close(session); } catch { try { process.kill(session.pid, 'SIGKILL'); } catch {} } }
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  }
});
