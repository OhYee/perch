import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseAgyTranscript } from '../adapters/agy-native.mjs';
import extension from '../omp-extension.ts';

async function createPerchHarness(t, { agyHistoryFalse = false, agyLaunchTokenOnly = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'perch-cache-antipoll-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const cwd = join(root, 'work');
  const perchLog = join(root, 'perch-calls.jsonl');
  const perchState = join(root, 'perch-state.json');
  const sessionFile = join(home, '.omp', 'agent', 'sessions', '-work', 'director.jsonl');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(home, '.omp', 'agent', 'sessions', '-work'), { recursive: true });
  await mkdir(join(home, '.config', 'perch'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(sessionFile, `${JSON.stringify({ type: 'session', version: 3, id: 'director', cwd })}\n`);
  await writeFile(perchState, JSON.stringify({ sessions: [] }));
  await writeFile(join(home, '.config', 'perch', 'config.yml'), `
defaults:
  default: true
  native: true
  maxConcurrent: 3
roles:
  scout:
    provider: omp
    model: magpie/group/low
  architect:
    provider: agy
    model: gemini-4-neon
`);

  const fakePerch = join(bin, 'perch');
  await writeFile(fakePerch, `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const logFile = process.env.MOCK_PERCH_LOG;
const stateFile = process.env.MOCK_PERCH_STATE;
const args = process.argv.slice(2);
appendFileSync(logFile, JSON.stringify({ args }) + '\\n');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const cmd = args[0];
if (cmd === 'list') {
  const provIdx = args.indexOf('--provider');
  const prov = provIdx >= 0 ? args[provIdx + 1] : null;
  const rows = prov ? state.sessions.filter(s => s.provider === prov) : state.sessions;
  console.log(JSON.stringify(rows));
  process.exit(0);
}
if (cmd === 'start') {
  const provider = args[1];
  const isNative = args.includes('--native');
  if (provider === 'omp' && isNative) {
    const id = 'omp:22222222-2222-4222-8222-222222222222';
    state.sessions = state.sessions.filter(s => s.id !== id);
    state.sessions.push({ id, provider: 'omp', kind: 'session', cwd: ${JSON.stringify(cwd)}, send: true, history: true, wait: true, status: 'running', launchId: process.env.PERCH_LAUNCH_ID });
    writeFileSync(stateFile, JSON.stringify(state));
    console.log(JSON.stringify({ provider: 'omp', mode: 'native', pane: { backend: 'tern', id: 'pane-omp-1' } }));
    process.exit(0);
  }
  if (provider === 'agy' && isNative) {
    const id = 'agy:native-99999.0123456789abcdef-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    state.sessions = state.sessions.filter(s => s.id !== id);
    state.sessions.push({
      id,
      pid: 99999,
      provider: 'agy',
      kind: 'session',
      cwd: ${JSON.stringify(cwd)},
      send: true,
      history: ${agyHistoryFalse ? 'false' : 'true'},
      wait: ${agyHistoryFalse ? 'false' : 'true'},
      ${agyLaunchTokenOnly ? 'launchTokenOnly: true,' : ''}
      status: 'running',
    });
    writeFileSync(stateFile, JSON.stringify(state));
    console.log(JSON.stringify({ provider: 'agy', mode: 'native', pane: { backend: 'tern', id: 'pane-agy-1' } }));
    process.exit(0);
  }
}
if (cmd === 'send') {
  console.log(JSON.stringify({ id: args[1], accepted: true }));
  process.exit(0);
}
if (cmd === 'wait') {
  console.log(JSON.stringify({ id: args[1], status: 'timeout' }));
  process.exit(0);
}
if (cmd === 'history') {
  console.log(JSON.stringify([{ role: 'user', text: 'do work' }]));
  process.exit(0);
}
if (cmd === 'close') {
  state.sessions = state.sessions.filter(s => s.id !== args[1]);
  writeFileSync(stateFile, JSON.stringify(state));
  console.log(JSON.stringify({ id: args[1], closed: true }));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });
  await chmod(fakePerch, 0o755);

  const fakeTern = join(bin, 'tern');
  await writeFile(fakeTern, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'ls') console.log(JSON.stringify({ sessions: [{ tabs: [{ blocks: [] }] }] }));
if (args[0] === 'process' && args[1] === 'pane-agy-1') console.log(JSON.stringify({ pane: args[1], foreground: { pid: 99999 } }));
process.exit(0);
`, { mode: 0o755 });
  await chmod(fakeTern, 0o755);

  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
    PATH: process.env.PATH,
    PERCH_BIN: process.env.PERCH_BIN,
    MOCK_PERCH_LOG: process.env.MOCK_PERCH_LOG,
    MOCK_PERCH_STATE: process.env.MOCK_PERCH_STATE,
  };
  const handlers = new Map();
  const tools = new Map();
  let activeTools = ['ask', 'bash', 'edit', 'glob', 'grep', 'perch', 'read', 'task', 'todo', 'write'];

  const ctx = {
    mode: 'tui',
    cwd,
    agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'inactive' } }) },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => 'omp-cache-test',
      getSessionFile: () => sessionFile,
      getBranch: () => [],
      getEntries: () => [],
    },
    hasUI: true,
    ui: { notify: () => {}, setStatus: () => {} },
  };

  t.after(async () => {
    await handlers.get('session_shutdown')?.({}, ctx).catch(() => {});
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  });

  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  delete process.env.PERCH_CONFIG_DIR;
  process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  process.env.PERCH_BIN = fakePerch;
  process.env.MOCK_PERCH_LOG = perchLog;
  process.env.MOCK_PERCH_STATE = perchState;

  extension({
    arktype: s => s,
    on: (ev, fn) => handlers.set(ev, fn),
    registerCommand: () => {},
    registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'Director',
    getActiveTools: () => [...activeTools],
    setActiveTools: async next => { activeTools = [...next]; },
    appendEntry: () => {},
    sendMessage: () => {},
    sendUserMessage: async () => {},
  });

  await handlers.get('session_start')({}, ctx);
  return { handlers, tools, ctx, perchLog, perchState };
}

test('A1: context skips perch-task-ledger during toolResult continuation and keeps workspace view static across seconds', async t => {
  const { handlers, tools, ctx } = await createPerchHarness(t);
  const perch = tools.get('perch');
  await perch.execute('s-1', { op: 'start', role: 'scout', name: 'w1', prompt: 'run check', notify: false }, undefined, undefined, ctx);

  // Mid-turn toolResult continuation must NOT append transient perch-task-ledger at tail
  const toolLoopCtx = handlers.get('context')({
    messages: [
      { role: 'user', content: 'check pools' },
      { role: 'assistant', content: [{ type: 'toolCall', name: 'perch' }] },
      { role: 'toolResult', toolName: 'perch', content: 'ok' },
    ],
  }, ctx);
  assert.equal(toolLoopCtx, undefined, 'toolResult continuation with no unhandled updates should not mutate messages');

  // New user turn view must be byte-identical 1.1s later (no ticking elapsed Xs)
  const userTurn1 = handlers.get('context')({ messages: [{ role: 'user', content: 'status?' }] }, ctx);
  const ledger1 = userTurn1?.messages?.find(m => m.customType === 'perch-task-ledger')?.content ?? '';
  assert.match(ledger1, /\[Perch workspace view\]/);
  assert.doesNotMatch(ledger1, /elapsed \d+s/);

  await sleep(1100);
  const userTurn2 = handlers.get('context')({ messages: [{ role: 'user', content: 'status?' }] }, ctx);
  const ledger2 = userTurn2?.messages?.find(m => m.customType === 'perch-task-ledger')?.content ?? '';
  assert.equal(ledger2, ledger1, 'workspace view content must remain byte-identical across seconds');
});

test('A2: repeated perch wait in the same turn switches to bounded blocking backoff and repeated history warns STOP POLLING', async t => {
  const { handlers, tools, ctx, perchLog } = await createPerchHarness(t);
  const perch = tools.get('perch');
  await perch.execute('s-1', { op: 'start', role: 'scout', name: 'w1', prompt: 'run check', notify: false }, undefined, undefined, ctx);

  // Start of agent turn
  handlers.get('agent_start')({}, ctx);

  // Invalid negative timeout must be rejected BEFORE clamping or polluting turnPollCounts
  await assert.rejects(
    perch.execute('w-bad', { op: 'wait', id: 'w1', timeout: -5 }, undefined, undefined, ctx),
    /timeout must be an integer/,
  );

  // 1st wait in turn: non-blocking (--timeout 0)
  const w1 = await perch.execute('w-1', { op: 'wait', id: 'w1', timeout: 60 }, undefined, undefined, ctx);
  assert.equal(w1.details.nonBlocking, true);

  // 2nd wait in SAME turn for same still-running worker: bounded blocking backoff (--timeout 1..30, NOT 0)
  await perch.execute('w-2', { op: 'wait', id: 'w1', timeout: 60 }, undefined, undefined, ctx);
  const callsAfterW2 = (await readFile(perchLog, 'utf8')).trim().split('\n').map(JSON.parse);
  const waitCalls = callsAfterW2.filter(c => c.args[0] === 'wait' && c.args.includes('--timeout'));
  assert.equal(waitCalls.length, 2);
  assert.equal(waitCalls[0].args[waitCalls[0].args.indexOf('--timeout') + 1], '0');
  const secondTimeout = Number(waitCalls[1].args[waitCalls[1].args.indexOf('--timeout') + 1]);
  assert.ok(secondTimeout >= 1 && secondTimeout <= 30, `expected bounded blocking timeout 1..30, got ${secondTimeout}`);

  // Repeated unchanged history in SAME turn for running worker includes explicit STOP POLLING guidance
  await perch.execute('h-1', { op: 'history', id: 'w1' }, undefined, undefined, ctx);
  const h2 = await perch.execute('h-2', { op: 'history', id: 'w1' }, undefined, undefined, ctx);
  assert.match(h2.content[0].text, /STOP POLLING/i);

  // New agent_start resets per-turn poll counter -> 1st wait is non-blocking again
  handlers.get('agent_start')({}, ctx);
  const w3 = await perch.execute('w-3', { op: 'wait', id: 'w1', timeout: 60 }, undefined, undefined, ctx);
  assert.equal(w3.details.nonBlocking, true);
});

test('A3: launch-token-only agy:native session is not marked resumable and send refuses blind auto-resume', async t => {
  const { handlers, tools, ctx, perchLog } = await createPerchHarness(t, { agyHistoryFalse: true });
  const perch = tools.get('perch');
  await perch.execute('a-1', { op: 'start', role: 'architect', name: 'arch1', prompt: 'review design', notify: false }, undefined, undefined, ctx);
  await perch.execute('a-close', { op: 'close', id: 'arch1', force: true }, undefined, undefined, ctx);

  // Closed launch-token-only AGY must NOT be listed as resumable
  const viewCtx = handlers.get('context')({ messages: [{ role: 'user', content: 'next' }] }, ctx);
  const viewText = viewCtx?.messages?.find(m => m.customType === 'perch-task-ledger')?.content ?? '';
  assert.doesNotMatch(viewText, /Closed resumable workers.*arch1/);

  // Sending to closed launch-token-only AGY (and op=resume without text) must fail fast and NOT invoke --resume
  await assert.rejects(
    perch.execute('a-resume', { op: 'resume', id: 'arch1' }, undefined, undefined, ctx),
    /op=start|launch token/i,
  );
  await assert.rejects(
    perch.execute('a-send', { op: 'send', id: 'arch1', text: 'continue', notify: false }, undefined, undefined, ctx),
    /op=start|launch token/i,
  );
  const calls = (await readFile(perchLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.some(c => c.args[0] === 'start' && c.args.includes('--resume')), false, 'must not spawn doomed --resume pane');
});

test('A3: post-hook launchTokenOnly agy:native session (history:true) is also non-resumable', async t => {
  const { tools, ctx, perchLog } = await createPerchHarness(t, { agyHistoryFalse: false, agyLaunchTokenOnly: true });
  const perch = tools.get('perch');
  await perch.execute('a-1', { op: 'start', role: 'architect', name: 'arch2', prompt: 'review design', notify: false }, undefined, undefined, ctx);
  await perch.execute('a-close', { op: 'close', id: 'arch2', force: true }, undefined, undefined, ctx);
  await assert.rejects(
    perch.execute('a-send', { op: 'send', id: 'arch2', text: 'continue', notify: false }, undefined, undefined, ctx),
    /op=start|launch token/i,
  );
  const calls = (await readFile(perchLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.some(c => c.args[0] === 'start' && c.args.includes('--resume')), false);
});

test('A3: parseAgyTranscript surfaces role:progress only when includeRunningProgress is true and never pollutes terminal history', () => {
  const runningJsonl = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST> review diff </USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-10T12:09:20Z', tool_calls: [{ name: 'read_file' }, { name: 'run_command' }] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-10T12:11:05Z', tool_calls: [{ name: 'read_file' }] }),
  ].join('\n');

  // Default (non-running / terminal check): must NOT fabricate synthetic progress
  assert.deepEqual(parseAgyTranscript(runningJsonl, 20), [{ role: 'user', text: 'review diff' }]);

  // Running with limit >= 2: appends role:'progress' (never role:'assistant')
  const runningMsgs = parseAgyTranscript(runningJsonl, 20, { includeRunningProgress: true });
  assert.equal(runningMsgs.length, 2);
  assert.equal(runningMsgs[0].role, 'user');
  assert.equal(runningMsgs[1].role, 'progress');
  assert.match(runningMsgs[1].text, /\[running\].*3 tool call/i);
  assert.match(runningMsgs[1].text, /read_file/);
  assert.match(runningMsgs[1].text, /2026-12-10T12:11:05Z/);

  // limit=1 preserves the real message instead of replacing it with synthetic progress
  assert.deepEqual(parseAgyTranscript(runningJsonl, 1, { includeRunningProgress: true }), [{ role: 'user', text: 'review diff' }]);

  const doneJsonl = `${runningJsonl}\n${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'LGTM, no blocking issues.' })}`;
  const doneMsgs = parseAgyTranscript(doneJsonl, 20, { includeRunningProgress: true });
  assert.deepEqual(doneMsgs, [
    { role: 'user', text: 'review diff' },
    { role: 'assistant', text: 'LGTM, no blocking issues.' },
  ]);
});
