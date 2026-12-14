import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import extension from '../omp-extension.ts';
import { BoardStore } from '../board/store.ts';
import { boardPath } from '../board/runtime.ts';

const id = 'agy:11111111-1111-4111-8111-111111111111';
const fakeCli = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--perch-internal-managed' ? rawArgs.slice(2) : rawArgs;
const log = process.env.BLOCKER_LOG;
const prior = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse) : [];
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  appendFileSync(log, JSON.stringify({ args, text: Buffer.concat(chunks).toString('utf8') }) + '\\n');
  if (args[0] === 'start' || args[0] === 'resume') {
    const id = ${JSON.stringify(id)};
    return console.log(JSON.stringify({ id, provider: 'agy', _identity: { id, generation: 'agy-generation' } }));
  }
  if (args[0] === 'list') return console.log('[]');
  if (args[0] === 'close') return console.log(JSON.stringify({ id: args[1], closed: true }));
  if (args[0] === 'history') return console.log(JSON.stringify([{ role: 'assistant', text: 'PREVIOUS TURN REPLY' }]));
  if (args[0] === 'send') {
    const n = prior.filter(call => call.args[0] === 'send').length;
    if (n > 0 && process.env.BLOCKER_SCENARIO === 'unknown-steer') {
      console.log(JSON.stringify({ accepted: null }));
      process.stderr.write('Delivery status unknown\\n');
      process.exitCode = 1;
      return;
    }
    const extra = n > 0 && process.env.BLOCKER_SCENARIO === 'steered' ? { steered: true }
      : n > 0 && process.env.BLOCKER_SCENARIO === 'queued' ? { queued: true } : {};
    return console.log(JSON.stringify({ accepted: true, ...extra }));
  }
  if (args[0] === 'wait') {
    if (args.includes('--timeout') && args[args.indexOf('--timeout') + 1] === '0') {
      console.log(JSON.stringify({ id: args[1], status: 'timeout' }));
      process.exitCode = 2;
      return;
    }
    const timer = setInterval(() => {
      if (!existsSync(process.env.BLOCKER_RELEASE)) return;
      clearInterval(timer);
      const failed = process.env.BLOCKER_SCENARIO === 'queued';
      console.log(JSON.stringify(failed ? { id: args[1], status: 'failed', error: 'AGY rejected queued prompt', queuedNotDelivered: 2, reason: 'auth' } : { id: args[1], status: 'completed' }));
      process.exitCode = failed ? 1 : 0;
    }, 5);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
    return;
  }
  process.exitCode = 1;
});
`;

async function until(check) {
  const deadline = Date.now() + 2000;
  do {
    const value = await check();
    if (value) return value;
    await sleep(10);
  } while (Date.now() < deadline);
  assert.fail('timed out waiting for synthetic worker');
}

async function harness(t, scenario) {
  const root = await mkdtemp(join(tmpdir(), 'perch-blockers-'));
  const bin = join(root, 'perch');
  const log = join(root, 'calls.jsonl');
  const release = join(root, 'release');
  const sessionFile = join(root, 'main.jsonl');
  await writeFile(bin, fakeCli, { mode: 0o700 });
  await writeFile(sessionFile, '');
  const env = { HOME: root, PERCH_BIN: bin, PERCH_HEARTBEAT_MS: '0', BLOCKER_LOG: log, BLOCKER_RELEASE: release, BLOCKER_SCENARIO: scenario };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map();
  const tools = new Map();
  const messages = [];
  const ctx = {
    mode: 'rpc', cwd: root, agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'active' } }) },
    isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'main-test', getSessionFile: () => sessionFile, getBranch: () => [] },
    hasUI: false, ui: { notify() {} },
  };
  extension({
    arktype: schema => schema, on: (name, handler) => handlers.set(name, handler),
    registerCommand() {}, registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'test', getActiveTools: () => [], setActiveTools: async () => {},
    sendMessage: message => messages.push(message), sendUserMessage: async () => {},
  });
  await handlers.get('session_start')({}, ctx);
  t.after(async () => {
    await handlers.get('session_shutdown')?.({}, ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const execute = (tool, params) => tools.get(tool).execute('test', params, undefined, undefined, ctx);
  const calls = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse);
  return { execute, calls, messages, release, sessionFile };
}

test('busy steered message keeps the current turn and its existing watcher when notify is false', async t => {
  const h = await harness(t, 'steered');
  await h.execute('perch', { op: 'send', id: 'omp:existing', text: 'initial' });
  await until(async () => (await h.calls()).filter(call => call.args[0] === 'wait').length === 1);
  const result = await h.execute('perch', { op: 'send', id: 'omp:existing', text: 'steer', steer: true, notify: false });
  assert.equal(result.details.steered, true);
  await writeFile(h.release, 'release');
  await until(() => h.messages.length > 0);
  assert.match(h.messages[0].content, /turn #1\)/);
  assert.match(h.messages[0].content, /PREVIOUS TURN REPLY/);
  assert.equal((await h.calls()).filter(call => call.args[0] === 'wait').length, 1);
});

test('unknown steer keeps the running turn and its existing watcher when notify is false', async t => {
  const h = await harness(t, 'unknown-steer');
  await h.execute('perch', { op: 'send', id: 'omp:existing', text: 'initial' });
  await until(async () => (await h.calls()).filter(call => call.args[0] === 'wait').length === 1);
  const result = await h.execute('perch', { op: 'send', id: 'omp:existing', text: 'steer', steer: true, notify: false });
  assert.equal(result.details.accepted, null);
  assert.equal(result.details.running, true);
  await writeFile(h.release, 'release');
  await until(() => h.messages.length > 0);
  assert.match(h.messages[0].content, /turn #1\)/);
  assert.equal(result.details.notify, true);
  const calls = await h.calls();
  assert.equal(calls.filter(call => call.args[0] === 'send').length, 2);
  assert.equal(calls.filter(call => call.args[0] === 'wait').length, 2);
});

test('queued AGY rejection reports the unadmitted count without attributing previous reply to notification or board', async t => {
  const h = await harness(t, 'queued');
  const created = await h.execute('board', { op: 'create', title: 'Queue test', description: 'Test delivery', criteria: 'Report rejected prompt' });
  const item = created.details.item.id;
  await h.execute('perch', { op: 'start', provider: 'agy', native: false, item, boardRole: 'execute', prompt: 'initial' });
  await until(async () => (await h.calls()).filter(call => call.args[0] === 'wait').length === 1);
  const queued = await h.execute('perch', { op: 'send', id, text: 'next', steer: true });
  assert.equal(queued.details.queued, true);
  await until(async () => (await h.calls()).filter(call => call.args[0] === 'wait').length === 2);
  await writeFile(h.release, 'release');
  const message = await until(() => h.messages.find(entry => entry.customType === 'perch-worker-event'));
  assert.equal(message.details.workers[0].status, 'failed');
  assert.equal(message.details.workers[0].queuedNotDelivered, 2);
  assert.equal(message.details.workers[0].reason, 'auth');
  assert.match(message.content, /2.*not delivered/i);
  assert.doesNotMatch(message.content, /PREVIOUS TURN REPLY/);
  const store = new BoardStore(boardPath(h.sessionFile));
  try {
    const receipts = store.snapshot().items.find(entry => entry.id === item).history.filter(entry => entry.kind === 'receipt');
    assert.equal(receipts.length, 1);
    assert.match(receipts[0].text, /2.*not delivered/i);
    assert.doesNotMatch(receipts[0].text, /PREVIOUS TURN REPLY/);
  } finally { store.close(); }
});

test('null steer is equivalent to omission for every non-send operation', async t => {
  const h = await harness(t, 'normal');
  await writeFile(h.release, 'release');
  const omitted = await h.execute('perch', { op: 'list' });
  const nullable = await h.execute('perch', { op: 'list', steer: null });
  assert.deepEqual(nullable.details, omitted.details);
  for (const op of ['start', 'wait', 'history', 'resume', 'close']) {
    await h.execute('perch', { op, id, provider: 'agy', steer: null, notify: false });
  }
});
