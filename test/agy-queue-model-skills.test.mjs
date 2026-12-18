import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import perchExtension from '../omp-extension.ts';
import { createMcpRuntime } from '../mcp.mjs';

const agyFixtureSource = await readFile(new URL('../fixtures/agy.mjs', import.meta.url), 'utf8');

async function until(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  throw new Error('Timed out waiting for condition');
}

async function createOmpHarness(t, scenario = 'normal') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'perch-agy-qms-omp-')));
  const home = join(root, 'home');
  const cwd = join(root, 'repo');
  const bin = join(root, 'bin');
  const logPath = join(root, 'calls.jsonl');
  const releasePath = join(root, 'release');
  const sessionFile = join(home, '.omp', 'sessions', 'director.jsonl');
  await mkdir(join(home, '.omp', 'agent', 'managed-skills', 'fc-partition-pool-node-zero-triage'), { recursive: true });
  await mkdir(join(home, '.omp', 'sessions'), { recursive: true });
  await mkdir(join(cwd, '.perch'), { recursive: true });
  await mkdir(bin, { recursive: true });

  await writeFile(
    join(home, '.omp', 'agent', 'managed-skills', 'fc-partition-pool-node-zero-triage', 'SKILL.md'),
    '# Partition Triage\nTRIAGE_FALLBACK_MARKER\n',
  );
  await writeFile(
    join(cwd, '.perch', 'config.yml'),
    [
      'roles:',
      '  investigator:',
      '    provider: agy',
      '    model: gemini-4-neon:low',
      '    native: false',
      '    boardAutoCreate: false',
      '    prompt: Inspect carefully.',
    ].join('\n') + '\n',
  );

  const workerId = 'agy:11111111-1111-4111-8111-111111111111';
  const fakePerch = join(bin, 'perch');
  await writeFile(fakePerch, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const logPath = ${JSON.stringify(logPath)};
const releasePath = ${JSON.stringify(releasePath)};
const statePath = ${JSON.stringify(join(root, 'state.json'))};
const workerId = ${JSON.stringify(workerId)};
const scenario = ${JSON.stringify(scenario)};
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--perch-internal-managed' ? rawArgs.slice(2) : rawArgs;
const stdin = args.includes('--stdin') ? readFileSync(0, 'utf8') : '';
appendFileSync(logPath, JSON.stringify({ args, stdin }) + '\\n');
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { sends: 0, generation: 0 };
const save = () => writeFileSync(statePath, JSON.stringify(state));

if (args[0] === 'start') {
  state.generation += 1;
  save();
  console.log(JSON.stringify({ id: workerId, provider: 'agy', _identity: { id: workerId, generation: 'gen-' + state.generation } }));
  process.exit(0);
}
if (args[0] === 'resume') {
  state.generation += 1;
  save();
  console.log(JSON.stringify({ id: workerId, provider: 'agy', _identity: { id: workerId, generation: 'gen-' + state.generation } }));
  process.exit(0);
}
if (args[0] === 'send') {
  state.sends += 1;
  save();
  if (state.sends === 2) {
    if (scenario === 'unknown-busy-send') {
      console.log(JSON.stringify({ accepted: null }));
      console.error('Antigravity CLI did not confirm the prompt; do not resend');
      process.exit(1);
    } else if (scenario === 'abort-busy-send') {
      setInterval(() => {}, 1000);
    } else {
      console.log(JSON.stringify({ accepted: true, queued: true, queueLength: 1 }));
      process.exit(0);
    }
  } else {
    console.log(JSON.stringify({ accepted: true }));
    process.exit(0);
  }
} else if (args[0] === 'wait') {
  if (args.includes('0')) {
    if (scenario === 'unknown-busy-send' && !existsSync(releasePath)) {
      console.log(JSON.stringify({ id: workerId, status: 'timeout' }));
      process.exit(2);
    }
    console.log(JSON.stringify({ id: workerId, status: 'completed' }));
    process.exit(0);
  }
  const timer = setInterval(() => {
    if (!existsSync(releasePath)) return;
    clearInterval(timer);
    console.log(JSON.stringify({ id: workerId, status: 'completed' }));
    process.exit(0);
  }, 15);
} else if (args[0] === 'history') {
  console.log(JSON.stringify([{ role: 'assistant', text: 'FINAL_QUEUED_REPLY' }]));
  process.exit(0);
} else if (args[0] === 'list') {
  console.log(JSON.stringify([{ id: workerId, provider: 'agy', status: 'idle', send: true, history: true, wait: true, close: true }]));
  process.exit(0);
} else if (args[0] === 'close') {
  console.log(JSON.stringify({ id: workerId, closed: true }));
  process.exit(0);
} else {
  console.log(JSON.stringify({}));
}
`);
  await chmod(fakePerch, 0o755);

  const prev = { HOME: process.env.HOME, PERCH_BIN: process.env.PERCH_BIN, PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS };
  process.env.HOME = home;
  process.env.PERCH_BIN = fakePerch;
  process.env.PERCH_HEARTBEAT_MS = '0';

  const tools = new Map();
  const handlers = new Map();
  const messages = [];
  const api = {
    arktype: schema => schema,
    registerTool: tool => tools.set(tool.name, tool),
    registerCommand: () => {},
    on: (name, fn) => handlers.set(name, fn),
    sendMessage: msg => messages.push(msg),
    sendUserMessage: async () => {},
    getSessionName: () => 'test',
    getActiveTools: () => ['perch'],
    setActiveTools: async () => {},
  };
  perchExtension(api);
  const ctx = {
    cwd,
    mode: 'rpc',
    hasUI: false,
    agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'active' } }) },
    sessionManager: { getSessionId: () => 'main-test', getSessionFile: () => sessionFile, getBranch: () => [] },
    ui: { setStatus() {}, setWidget() {}, notify() {} },
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
  await handlers.get('session_start')?.({}, ctx);

  t.after(async () => {
    await handlers.get('session_shutdown')?.({}, ctx);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  });

  return {
    ctx,
    workerId,
    messages,
    release: () => writeFile(releasePath, 'go'),
    execute: (params, signal) => tools.get('perch').execute('test', params, signal, undefined, ctx),
    calls: async () => (await readFile(logPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse),
  };
}

test('OMP extension injects managed-skills fallback, preserves AGY queueLength on busy send, and forwards role model:effort on autoResumed and resume', async t => {
  const h = await createOmpHarness(t);

  // 1. start with role=investigator (gemini-4-neon:low) + skill stored only in ~/.omp/agent/managed-skills
  const started = await h.execute({
    op: 'start',
    role: 'investigator',
    name: 'inv',
    skills: ['fc-partition-pool-node-zero-triage'],
    prompt: 'turn 1 investigate',
    notify: true,
  });
  assert.equal(started.details.id, h.workerId);
  assert.deepEqual(started.details.injectedSkills, ['fc-partition-pool-node-zero-triage']);

  const firstSend = (await h.calls()).find(c => c.args[0] === 'send');
  assert.ok(firstSend?.stdin.includes('TRIAGE_FALLBACK_MARKER'), 'managed-skills fallback content must be inlined');

  // 2. busy send WITHOUT steer receives { accepted: true, queued: true, queueLength: 1 } and preserves notify
  await until(async () => (await h.calls()).filter(c => c.args[0] === 'wait').length >= 1);
  const queued = await h.execute({ op: 'send', id: 'inv', text: 'turn 2 follow-up', notify: false });
  assert.equal(queued.details.accepted, true);
  assert.equal(queued.details.queued, true);
  assert.equal(queued.details.queueLength, 1);
  assert.equal(queued.details.notify, true, 'queued follow-up with notify=false must preserve active watcher notification');

  await h.release();
  await until(() => h.messages.some(m => m.customType === 'perch-worker-event' && /FINAL_QUEUED_REPLY/.test(m.content)));

  // 3. close -> send triggers autoResumed with explicit --model gemini-4-neon:low
  await h.execute({ op: 'close', id: 'inv' });
  const revived = await h.execute({ op: 'send', id: 'inv', text: 'turn 3 after close', notify: false });
  assert.equal(revived.details.autoResumed, true);
  assert.equal(revived.details.accepted, true);

  // 4. close -> explicit op=resume also passes --model gemini-4-neon:low
  await h.execute({ op: 'close', id: 'inv' });
  const resumed = await h.execute({ op: 'resume', id: 'inv' });
  assert.equal(resumed.details.id, h.workerId);

  const resumeCalls = (await h.calls()).filter(c => c.args[0] === 'resume');
  assert.equal(resumeCalls.length, 2);
  for (const call of resumeCalls) {
    assert.deepEqual(call.args, ['resume', h.workerId, '--model', 'gemini-4-neon:low', '--json']);
  }
});

test('OMP extension preserves running managed AGY turn and watcher when ordinary busy send returns accepted:null with notify:false', async t => {
  const h = await createOmpHarness(t, 'unknown-busy-send');
  await h.execute({ op: 'start', role: 'investigator', name: 'inv', prompt: 'turn 1', notify: true });
  await until(async () => (await h.calls()).filter(c => c.args[0] === 'wait').length === 1);

  const result = await h.execute({ op: 'send', id: 'inv', text: 'turn 2 unknown', notify: false });
  assert.equal(result.details.accepted, null);
  assert.equal(result.details.running, true);
  assert.equal(result.details.notify, true, 'existing Turn 1 notifying watcher must be preserved');
  assert.match(result.details.warning, /Queued delivery is unknown/);

  await h.release();
  const event = await until(() => h.messages.find(m => m.customType === 'perch-worker-event'));
  assert.match(event.content, /turn #1\)/);
  assert.match(event.content, /FINAL_QUEUED_REPLY/);
  const waitCalls = (await h.calls()).filter(c => c.args[0] === 'wait');
  assert.equal(waitCalls.length, 2, 'only original Turn 1 watcher plus timeout=0 probe should run');
});

test('OMP extension preserves running managed AGY turn and watcher when ordinary busy send is aborted', async t => {
  const h = await createOmpHarness(t, 'abort-busy-send');
  await h.execute({ op: 'start', role: 'investigator', name: 'inv', prompt: 'turn 1', notify: true });
  await until(async () => (await h.calls()).filter(c => c.args[0] === 'wait').length === 1);

  const controller = new AbortController();
  const pendingSend = h.execute({ op: 'send', id: 'inv', text: 'turn 2 aborted', notify: false }, controller.signal);
  await until(async () => (await h.calls()).filter(c => c.args[0] === 'send').length === 2);
  controller.abort();
  await assert.rejects(pendingSend);

  await h.release();
  const event = await until(() => h.messages.find(m => m.customType === 'perch-worker-event'));
  assert.match(event.content, /turn #1\)/);
  assert.match(event.content, /FINAL_QUEUED_REPLY/);
  const waitCalls = (await h.calls()).filter(c => c.args[0] === 'wait');
  assert.equal(waitCalls.length, 1, 'Turn 1 watcher must stay intact without cancellation or restart');
});

test('MCP perch_send queues busy managed AGY follow-up without steer and returns queueLength', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'perch-agy-qms-mcp-')));
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const bin = join(root, 'bin');
  const state = join(home, '.local', 'state');
  const release = join(root, 'release');
  const log = join(root, 'acp.jsonl');
  await Promise.all([mkdir(home), mkdir(cwd), mkdir(bin)]);
  await writeFile(join(bin, 'agy'), agyFixtureSource.replace('#!/usr/bin/env node', `#!${process.execPath}`), { mode: 0o755 });

  const env = {
    HOME: home,
    PATH: bin,
    XDG_STATE_HOME: state,
    LC_ALL: 'C',
    AGY_FIXTURE_LOG: log,
    AGY_FIXTURE_RELEASE: release,
    AGY_FIXTURE_STORE: join(home, 'fixture-state'),
  };
  const rt = createMcpRuntime({ env, cwd });
  let startedId;
  t.after(async () => {
    try {
      if (startedId) await rt.callTool('perch_close', { id: startedId }).catch(() => {});
    } finally {
      rt.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  const started = await rt.callTool('perch_start', { provider: 'agy', model: 'fixture-model:low' });
  startedId = started.id;
  const sending = rt.callTool('perch_send', { id: startedId, text: 'fixture:gate' });
  await writeFile(`${release}-progress`, '');
  assert.deepEqual(await sending, { accepted: true });

  const queued1 = await rt.callTool('perch_send', { id: startedId, text: 'mcp queued 1' });
  const queued2 = await rt.callTool('perch_send', { id: startedId, text: 'mcp queued 2' });
  assert.deepEqual(queued1, { accepted: true, queued: true, queueLength: 1 });
  assert.deepEqual(queued2, { accepted: true, queued: true, queueLength: 2 });

  const waiting = rt.callTool('perch_wait', { id: startedId, timeout: 10 });
  await writeFile(`${release}-finish`, '');
  assert.deepEqual(await waiting, { id: startedId, status: 'completed' });

  const history = await rt.callTool('perch_history', { id: startedId, limit: 10 });
  assert.deepEqual(history.filter(m => m.role === 'user').map(m => m.text), ['fixture:gate', 'mcp queued 1', 'mcp queued 2']);
});
