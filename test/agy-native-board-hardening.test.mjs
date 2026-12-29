import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNativeAdapter, nativeReceiptDirectory, recordPaneLaunch } from '../adapters/agy-native.mjs';
import { BoardStore } from '../board/store.ts';
import { boardPath, perchWorkerBoardPrompt } from '../board/runtime.ts';
import { handleBoardRequest } from '../board/bridge.ts';
import { loadPerchConfig, resolveWorkerSkills } from '../perch-config.mjs';
import extension from '../omp-extension.ts';

async function until(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(15);
  }
  assert.fail('Timed out waiting for condition');
}

async function createExtensionHarness(t, { configYaml = '', fakePerchScript, mode = 'tui', ternScript } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'perch-hardening-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const cwd = join(root, 'work');
  const perchLog = join(root, 'perch-calls.jsonl');
  const perchState = join(root, 'perch-state.json');
  const sessionFile = join(home, '.omp', 'agent', 'sessions', '-work', 'director.jsonl');
  await mkdir(join(home, '.omp', 'agent', 'sessions', '-work'), { recursive: true });
  await mkdir(join(home, '.config', 'perch'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(sessionFile, `${JSON.stringify({ type: 'session', version: 3, id: 'director', cwd })}\n`);
  await writeFile(perchState, JSON.stringify({ sessions: [] }));
  await writeFile(join(home, '.config', 'perch', 'config.yml'), configYaml || `
defaults:
  default: true
  native: true
  maxConcurrent: 4
board:
  enabled: true
  autoCreate: true
roles:
  scout:
    provider: omp
    model: magpie/group/low
    write: false
    boardAutoCreate: false
  architect:
    provider: agy
    model: gemini-4-neon
`);

  const fakePerch = join(bin, 'perch');
  await writeFile(fakePerch, fakePerchScript, { mode: 0o755 });
  await chmod(fakePerch, 0o755);

  const fakeTern = join(bin, 'tern');
  await writeFile(fakeTern, ternScript || `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'ls') console.log(JSON.stringify({ sessions: [{ tabs: [{ blocks: [] }] }] }));
if (args[0] === 'process') console.log(JSON.stringify({ pane: args[1], foreground: { pid: 99999 } }));
process.exit(0);
`, { mode: 0o755 });
  await chmod(fakeTern, 0o755);

  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PATH: process.env.PATH,
    PERCH_BIN: process.env.PERCH_BIN,
    MOCK_PERCH_LOG: process.env.MOCK_PERCH_LOG,
    MOCK_PERCH_STATE: process.env.MOCK_PERCH_STATE,
    PERCH_HEARTBEAT_MS: process.env.PERCH_HEARTBEAT_MS,
  };
  const handlers = new Map();
  const tools = new Map();
  const sentMessages = [];
  let activeTools = ['ask', 'bash', 'edit', 'glob', 'grep', 'perch', 'board', 'read', 'task', 'todo', 'write'];
  let failNextSendMessage = false;

  const ctx = {
    mode,
    cwd,
    agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'inactive' } }) },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => 'perch-hardening-session',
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
  process.env.PI_CODING_AGENT_DIR = join(home, '.omp', 'agent');
  process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  process.env.PERCH_BIN = fakePerch;
  process.env.MOCK_PERCH_LOG = perchLog;
  process.env.MOCK_PERCH_STATE = perchState;
  process.env.PERCH_HEARTBEAT_MS = '0';

  extension({
    arktype: s => s,
    on: (ev, fn) => handlers.set(ev, fn),
    registerCommand: () => {},
    registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'Director',
    getActiveTools: () => [...activeTools],
    setActiveTools: async next => { activeTools = [...next]; },
    appendEntry: () => {},
    sendMessage: (message, options) => {
      if (failNextSendMessage) {
        failNextSendMessage = false;
        throw new Error('transient delivery failure');
      }
      sentMessages.push({ message, options });
    },
    sendUserMessage: async () => {},
  });

  await handlers.get('session_start')({}, ctx);
  return {
    root, home, cwd, sessionFile, handlers, tools, ctx, perchLog, perchState, sentMessages,
    setFailNextSendMessage(v) { failNextSendMessage = v; },
    async calls() {
      const raw = await readFile(perchLog, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).map(JSON.parse);
    },
  };
}

// A1: AGY native exit after Stop -> completed (no false interrupted), and history remains readable after process exit
test('A1: AGY native waitNative completes on Stop-then-fast-exit and historyNative reads exited transcripts', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'perch-agy-a1-')));
  const cwd = join(home, 'work');
  const prevHome = process.env.HOME;
  let receipts;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (receipts) await rm(receipts, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(cwd, { recursive: true });
  process.env.HOME = home;
  receipts = nativeReceiptDirectory();

  const pid = 62101;
  const convUuid = '11111111-2222-4333-8444-555555555555';
  const launchToken = '99999999-8888-4777-8666-555555555555';
  const transcript = join(home, '.gemini', 'antigravity-cli', 'brain', convUuid, '.system_generated', 'logs', 'transcript_full.jsonl');
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(transcript, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>find root cause</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Root cause confirmed at router.go:188.' }),
  ].join('\n') + '\n', { mode: 0o600 });

  const rows = new Map();
  rows.set(pid, { pid, ppid: 1, tty: 'pts/9', argv: [join(home, 'agy')], birth: 'boot:62101', cwd, isAgy: true });
  let hookSource;
  const api = createNativeAdapter({
    async inspectProcesses(q) { return q === undefined ? [...rows.values()] : [...rows.values()].filter(r => r.pid === q); },
    async inspectStatusSource() { return undefined; },
    async inspectHookSource() { return hookSource; },
    async paneForegroundPid() { return pid; },
  });

  await recordPaneLaunch({ backend: 'tern', id: 'pane-a1' }, { id: launchToken, role: 'architect' });
  const [beforeHook] = await api.listNative();
  assert.equal(beforeHook._nativeSource, 'launch');
  assert.equal(beforeHook.conversationId, undefined);

  hookSource = pid;
  await api.recordNativeHook({ conversationId: convUuid, cwd, transcriptPath: transcript, hookEventName: 'PreInvocation' });
  hookSource = undefined;

  const [afterHook] = await api.listNative();
  assert.equal(afterHook.id, beforeHook.id, 'launch alias id stays stable');
  assert.equal(afterHook.conversationId, convUuid, 'real conversationId is exposed as soon as hook arrives');

  // Start waiting while running, then emit Stop(idle) and immediately remove process before next poll
  const waiting = api.waitNative(afterHook, 3000);
  await sleep(30);
  hookSource = pid;
  await api.recordNativeHook({ conversationId: convUuid, cwd, transcriptPath: transcript, hookEventName: 'Stop', fullyIdle: true });
  hookSource = undefined;
  rows.delete(pid);
  const waitResult = await waiting;
  assert.deepEqual(waitResult, { status: 'completed' });

  // Session is no longer live, yet lookupExitedNative & historyNative still recover full transcript!
  assert.equal(await api.lookupNative(afterHook.id), undefined);
  const exited = await api.lookupExitedNative(afterHook.id);
  assert.ok(exited);
  assert.equal(exited._exited, true);
  assert.equal(exited.history, true);
  assert.equal(exited.conversationId, convUuid);
  const history = await api.historyNative(exited, 20);
  assert.deepEqual(history, [
    { role: 'user', text: 'find root cause' },
    { role: 'assistant', text: 'Root cause confirmed at router.go:188.' },
  ]);
});

// A1 (OMP extension): flush reply before exit and fall back to cached history when CLI reports session no longer listed
test('A1: OMP extension flushes reply on interrupted exit and serves cached history after session disappears', async t => {
  const script = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.MOCK_PERCH_LOG, JSON.stringify({ args }) + '\\n');
const state = JSON.parse(readFileSync(process.env.MOCK_PERCH_STATE, 'utf8'));
const cmd = args[0];
if (cmd === 'list') {
  console.log(JSON.stringify(state.sessions));
  process.exit(0);
}
if (cmd === 'start') {
  const id = 'agy:native-99999.0123456789abcdef-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  state.sessions = [{ id, pid: 99999, provider: 'agy', kind: 'session', cwd: process.cwd(), send: true, history: true, wait: true, status: 'running', conversationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }];
  state.historyAlive = true;
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ provider: 'agy', mode: 'native', pane: { backend: 'tern', id: 'pane-1' } }));
  process.exit(0);
}
if (cmd === 'wait') {
  // Simulate process disappearing right after producing output
  state.sessions = [];
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ id: args[1], status: 'interrupted', error: 'Antigravity CLI stopped unexpectedly' }));
  process.exit(1);
}
if (cmd === 'history') {
  if (state.historyAlive) {
    // Allow watcher flush read once, then simulate session disappearing completely from CLI
    state.historyAlive = false;
    writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
    console.log(JSON.stringify([
      { role: 'user', text: 'diagnose crash' },
      { role: 'assistant', text: 'Root cause found at service.go:77' },
    ]));
    process.exit(0);
  }
  process.stderr.write('会话已不在列表中：' + args[1] + '\\n');
  process.exit(1);
}
process.exit(0);
`;
  const h = await createExtensionHarness(t, { fakePerchScript: script });
  const perch = h.tools.get('perch');
  const started = await perch.execute('s-1', { op: 'start', role: 'architect', name: 'diag', prompt: 'diagnose crash', notify: true }, undefined, undefined, h.ctx);
  await until(() => h.sentMessages.some(m => m.message?.customType === 'perch-worker-event'));
  assert.match(h.sentMessages[0].message.content, /Root cause found at service\.go:77/);

  // Subsequent history call when CLI throws "会话已不在列表中" falls back to flushed buffer!
  const hist = await perch.execute('h-1', { op: 'history', id: started.details.id }, undefined, undefined, h.ctx);
  assert.deepEqual(hist.details, [
    { role: 'user', text: 'diagnose crash' },
    { role: 'assistant', text: 'Root cause found at service.go:77' },
  ]);
});

// A2: concurrent busy / aborted turn must never swallow undelivered perch-worker-event or clear UNHANDLED
test('A2: undelivered perch-worker-event and UNHANDLED survive concurrent turn stop and abort until delivered', async t => {
  const gatePath = join(tmpdir(), `perch-a2-gate-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  t.after(() => rm(gatePath, { force: true }));
  const script = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
const stdin = Buffer.concat(chunks).toString('utf8');
appendFileSync(process.env.MOCK_PERCH_LOG, JSON.stringify({ args, stdin }) + '\\n');
const state = JSON.parse(readFileSync(process.env.MOCK_PERCH_STATE, 'utf8'));
const cmd = args[0];
if (cmd === 'list') { console.log(JSON.stringify(state.sessions)); process.exit(0); }
if (cmd === 'start') {
  const id = 'omp:11111111-1111-4111-8111-111111111111';
  state.sessions = [{ id, provider: 'omp', kind: 'session', send: true, history: true, wait: true, status: 'running', launchId: process.env.PERCH_LAUNCH_ID }];
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ provider: 'omp', mode: 'native', pane: { backend: 'tern', id: 'pane-a2' } }));
  process.exit(0);
}
if (cmd === 'send') {
  state.lastPrompt = stdin;
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ accepted: true }));
  process.exit(0);
}
if (cmd === 'wait') {
  const finish = () => { console.log(JSON.stringify({ id: args[1], status: 'completed' })); process.exit(0); };
  if (existsSync(${JSON.stringify(gatePath)})) return finish();
  const timer = setInterval(() => { if (existsSync(${JSON.stringify(gatePath)})) { clearInterval(timer); finish(); } }, 15);
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
  return;
}
if (cmd === 'history') {
  console.log(JSON.stringify([{ role: 'user', text: state.lastPrompt || 'review' }, { role: 'assistant', text: 'Review complete: 2 bugs' }]));
  process.exit(0);
}
if (cmd === 'close') { console.log(JSON.stringify({ id: args[1], closed: true })); process.exit(0); }
process.exit(0);
});
`;
  const h = await createExtensionHarness(t, { fakePerchScript: script });
  const perch = h.tools.get('perch');

  // Director is busy while worker completes
  h.ctx.isIdle = () => false;
  const started = await perch.execute('s-a2', { op: 'start', role: 'scout', name: 'rev1', prompt: 'review', notify: true }, undefined, undefined, h.ctx);
  await writeFile(gatePath, 'go');
  await until(async () => (await perch.execute('l-1', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx)).details[0]?.state === 'completed');

  // Concurrent director turn renders context (sees UNHANDLED) and finishes with stopReason:'stop' BEFORE agent_end delivers perch-worker-event!
  const ctxRes = h.handlers.get('context')({ messages: [{ role: 'user', content: 'concurrent user question' }] }, h.ctx);
  assert.match(ctxRes.messages.find(m => m.customType === 'perch-task-ledger').content, /UNHANDLED/);
  h.handlers.get('message_end')({ message: { role: 'assistant', stopReason: 'stop', content: 'answering user' } }, h.ctx);

  // Undelivered completion MUST STILL be marked unhandled in list and pending for agent_end!
  const listedBeforeFlush = await perch.execute('l-2', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
  assert.equal(listedBeforeFlush.details[0].unhandled, true, 'unhandled must stay true until perch-worker-event is delivered or history/close consumed');

  // Even if first pushAgentEvent throws transiently, pendingEvents must survive and retry on next agent_end
  h.ctx.isIdle = () => true;
  h.setFailNextSendMessage(true);
  await h.handlers.get('agent_end')({ willContinue: false }, h.ctx);
  await sleep(30);
  assert.equal(h.sentMessages.length, 0);

  await h.handlers.get('agent_end')({ willContinue: false }, h.ctx);
  await until(() => h.sentMessages.length === 1);
  assert.equal(h.sentMessages[0].message.customType, 'perch-worker-event');
  assert.match(h.sentMessages[0].message.content, /Review complete: 2 bugs/);

  // Explicit history consumes unhandled cleanly
  await perch.execute('h-a2', { op: 'history', id: started.details.id }, undefined, undefined, h.ctx);
  const listedAfterHistory = await perch.execute('l-3', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
  assert.equal(listedAfterHistory.details[0].unhandled, false);
});

// A3 & A4: explicit resumable:false on launchTokenOnly, early conversationId backfill, and non-blocking monitor_not_ready
test('A3+A4: launch-token AGY reports resumable:false, monitor_not_ready stays non-blocking with watcher, and real UUID backfill enables resume', async t => {
  const realUuid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const script = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.MOCK_PERCH_LOG, JSON.stringify({ args }) + '\\n');
const state = JSON.parse(readFileSync(process.env.MOCK_PERCH_STATE, 'utf8'));
const cmd = args[0];
if (cmd === 'list') {
  console.log(JSON.stringify(state.sessions));
  process.exit(0);
}
if (cmd === 'start') {
  const resumeIdx = args.indexOf('--resume');
  const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
  if (resumeId) {
    const id = 'agy:native-99999.fedcba9876543210-' + resumeId;
    state.sessions = [{ id, pid: 99999, provider: 'agy', kind: 'session', cwd: process.cwd(), send: true, history: true, wait: true, status: 'running', conversationId: resumeId }];
    writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
    console.log(JSON.stringify({ provider: 'agy', mode: 'native', pane: { backend: 'tern', id: 'pane-resumed' } }));
    process.exit(0);
  }
  const id = 'agy:native-99999.0123456789abcdef-11111111-1111-4111-8111-111111111111';
  state.sessions = [{ id, pid: 99999, provider: 'agy', kind: 'session', cwd: process.cwd(), send: true, history: false, wait: false, launchTokenOnly: true, resumable: false, status: 'running' }];
  state.hookReady = false;
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ provider: 'agy', mode: 'native', pane: { backend: 'tern', id: 'pane-agy' } }));
  process.exit(0);
}
if (cmd === 'wait') {
  if (!state.hookReady) {
    console.log(JSON.stringify({ id: args[1], status: 'timeout', reason: 'monitor_not_ready', error: 'AGY monitoring is not ready' }));
    process.exit(2);
  }
  console.log(JSON.stringify({ id: args[1], status: 'completed' }));
  process.exit(0);
}
if (cmd === 'history') {
  console.log(JSON.stringify([{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'done' }]));
  process.exit(0);
}
process.exit(0);
`;
  const h = await createExtensionHarness(t, { fakePerchScript: script });
  const perch = h.tools.get('perch');

  const started = await perch.execute('s-a3', { op: 'start', role: 'architect', name: 'arch', prompt: 'design check', notify: false }, undefined, undefined, h.ctx);

  // A3: live list explicitly marks resumable:false while launchTokenOnly
  const liveList = await perch.execute('l-a3-1', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
  assert.equal(liveList.details[0].resumable, false);

  // A4: repeated wait in the same turn while monitor_not_ready must stay non-blocking (timeout=0) and attach watcher!
  h.handlers.get('agent_start')({}, h.ctx);
  const w1 = await perch.execute('w-1', { op: 'wait', id: 'arch' }, undefined, undefined, h.ctx);
  assert.equal(w1.details.status, 'running');
  assert.equal(w1.details.reason, 'monitor_not_ready');
  assert.equal(w1.details.nonBlocking, true);
  assert.equal(w1.details.watcherAttached, true);

  const w2 = await perch.execute('w-2', { op: 'wait', id: 'arch', full: true }, undefined, undefined, h.ctx);
  assert.equal(w2.details.nonBlocking, true);
  assert.equal(w2.details.watcherAttached, true);
  const waitCalls = (await h.calls()).filter(c => c.args[0] === 'wait' && c.args.includes('--timeout'));
  assert.ok(waitCalls.every(c => c.args[c.args.indexOf('--timeout') + 1] === '0'), 'monitor_not_ready must never degrade to 30s blocking');

  // Now hook arrives and exposes real conversationId -> list backfills resumeId!
  const st = JSON.parse(await readFile(h.perchState, 'utf8'));
  st.hookReady = true;
  st.sessions[0] = { ...st.sessions[0], history: true, wait: true, launchTokenOnly: undefined, resumable: undefined, conversationId: realUuid };
  await writeFile(h.perchState, JSON.stringify(st));

  const updatedList = await perch.execute('l-a3-2', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
  assert.equal(updatedList.details[0].conversationId, realUuid);
  assert.notEqual(updatedList.details[0].resumable, false);

  // Close and send -> auto-resumes with the backfilled real conversation UUID!
  await perch.execute('c-a3', { op: 'close', id: 'arch', force: true }, undefined, undefined, h.ctx);
  const revived = await perch.execute('send-a3', { op: 'send', id: 'arch', text: 'follow up', notify: false }, undefined, undefined, h.ctx);
  assert.equal(revived.details.autoResumed, true);
  assert.ok(revived.details.id.endsWith(`-${realUuid}`), `expected backfilled UUID ${realUuid}, got ${revived.details.id}`);
  assert.equal(started.details.id !== revived.details.id, true);
});

// B5 & B6: board op=reopen and board op=complete
test('B5+B6: board op=reopen atomically returns items for rework and op=complete closes working/awaiting_review directly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-board-b5b6-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessionFile = join(dir, 'main.jsonl');
  await mkdir(join(dir, 'main'), { recursive: true });
  const store = new BoardStore(boardPath(sessionFile));
  t.after(() => store.close());

  const main = { kind: 'main', id: 'main' };
  const execWorker = 'omp:exec-1';
  const revWorker = 'omp:rev-1';

  // B5: awaiting_review -> reopen(same) -> working (attempt incremented, binding updated so worker progress+submit works!)
  const item1 = store.apply(main, { op: 'create', title: 'Rework flow', criteria: 'all pass' }).items[0];
  store.apply(main, { op: 'assign', item: item1.id, worker: execWorker, role: 'execute' });
  store.apply({ kind: 'worker', id: execWorker, attempt: 1 }, { op: 'submit', item: item1.id, text: 'v1 ready' });

  // Worker cannot call reopen
  assert.throws(() => store.apply({ kind: 'worker', id: execWorker, attempt: 1 }, { op: 'reopen', item: item1.id, text: 'nope' }), /only main or user/);

  const reopened1 = store.apply(main, { op: 'reopen', item: item1.id, text: 'fix edge case' }).items.find(i => i.id === item1.id);
  assert.equal(reopened1.state, 'working');
  assert.equal(reopened1.owner, execWorker);
  assert.equal(reopened1.reviewer, null);
  assert.equal(reopened1.attempt, 2);
  assert.deepEqual(store.bindingForWorker(execWorker), { item: item1.id, role: 'execute', attempt: 2 });

  // Worker bridge progress + submit immediately work on attempt 2 with zero state conflicts!
  const grants = new Map([['tok-1', { root: sessionFile, item: item1.id, role: 'execute', worker: execWorker }]]);
  const progRes = handleBoardRequest(grants, { token: 'tok-1', op: 'progress', text: 'fixing edge case' });
  assert.equal(progRes.ok, true);
  const subRes = handleBoardRequest(grants, { token: 'tok-1', op: 'submit', text: 'v2 ready' });
  assert.equal(subRes.ok, true);

  // perchWorkerBoardPrompt includes reopen entry in recent
  const promptBlock = perchWorkerBoardPrompt(sessionFile, item1.id, 'execute');
  assert.match(promptBlock, /Reopened to same: fix edge case/);

  // B5: reviewing -> reopen(pool) -> unassigned
  store.apply(main, { op: 'assign', item: item1.id, worker: revWorker, role: 'review' });
  const reopenedPool = store.apply(main, { op: 'reopen', item: item1.id, target: 'pool', text: 'reassign to specialist' }).items.find(i => i.id === item1.id);
  assert.equal(reopenedPool.state, 'unassigned');
  assert.equal(reopenedPool.owner, null);
  assert.equal(reopenedPool.reviewer, null);

  // B6: complete directly closes working -> done and awaiting_review -> done, frees executor for hot-reuse, allows archive
  const item2 = store.apply(main, { op: 'create', title: 'Read-only scout', criteria: 'report lines' }).items.find(i => i.title === 'Read-only scout');
  store.apply(main, { op: 'assign', item: item2.id, worker: 'omp:scout-1', role: 'execute' });
  assert.throws(() => store.apply({ kind: 'worker', id: 'omp:scout-1', attempt: 1 }, { op: 'complete', item: item2.id, text: 'done' }), /only main or user/);
  const completed2 = store.apply(main, { op: 'complete', item: item2.id, text: 'Scout reported lines 10-20' }).items.find(i => i.id === item2.id);
  assert.equal(completed2.state, 'done');
  assert.equal(store.hasWorker('omp:scout-1'), false, 'executor is immediately free for hot-reuse');
  store.apply(main, { op: 'archive', item: item2.id });
  assert.equal(store.snapshot().items.find(i => i.id === item2.id)?.state, 'archived');

  // Cannot complete unassigned or reviewing items directly
  const item3 = store.apply(main, { op: 'create', title: 'Unassigned item', criteria: 'c3' }).items.find(i => i.title === 'Unassigned item');
  assert.throws(() => store.apply(main, { op: 'complete', item: item3.id, text: 'skip' }), /cannot be completed directly/);
});

// B6 (T0 boardAutoCreate) & B7 (descriptions, wait inference, repo skills lookup, AGY read_file hint)
test('B6+B7: role/param boardAutoCreate, tool descriptions, wait unique-worker inference, repo skills fallback, and AGY read_file hint', async t => {
  const script = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  const stdin = Buffer.concat(chunks).toString('utf8');
  appendFileSync(process.env.MOCK_PERCH_LOG, JSON.stringify({ args, stdin }) + '\\n');
  const state = JSON.parse(readFileSync(process.env.MOCK_PERCH_STATE, 'utf8'));
  const cmd = args[0];
  if (cmd === 'list') { console.log(JSON.stringify(state.sessions)); process.exit(0); }
  if (cmd === 'start') {
    const provider = args[1];
    state.n = (state.n || 0) + 1;
    const id = provider + ':' + String(state.n).repeat(8) + '-1111-4111-8111-111111111111';
    state.sessions.push({ id, provider, kind: 'session', send: true, history: true, wait: true, status: 'running' });
    writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
    console.log(JSON.stringify({ id, provider, _identity: { id, generation: 'gen:' + id } }));
    process.exit(0);
  }
  if (cmd === 'send') { console.log(JSON.stringify({ accepted: true })); process.exit(0); }
  if (cmd === 'wait') { console.log(JSON.stringify({ id: args[1], status: 'timeout' })); process.exit(2); }
  if (cmd === 'close') { console.log(JSON.stringify({ id: args[1], closed: true })); process.exit(0); }
  process.exit(0);
});
`;
  const h = await createExtensionHarness(t, { fakePerchScript: script });
  const boardTool = h.tools.get('board');
  const perchTool = h.tools.get('perch');

  // B7-1: descriptions include required criteria, reopen/complete, cwd vs workspace, wait id/name
  assert.match(boardTool.description, /criteria \(REQUIRED non-empty/);
  assert.match(boardTool.description, /reopen:/);
  assert.match(boardTool.description, /complete:/);
  assert.match(perchTool.description, /cwd.*workspace.*--pane/i);
  assert.match(perchTool.description, /wait.*id or name/i);

  // B7-3: repo-level <cwd>/.agents/skills/<name>/SKILL.md takes precedence over ~/.agents/skills/<name>/SKILL.md
  await mkdir(join(h.cwd, '.agents', 'skills', 'repo-deploy'), { recursive: true });
  await writeFile(join(h.cwd, '.agents', 'skills', 'repo-deploy', 'SKILL.md'), '# Repo Deploy\nREPO_DEPLOY_RULE\n');
  await mkdir(join(h.home, '.agents', 'skills', 'repo-deploy'), { recursive: true });
  await writeFile(join(h.home, '.agents', 'skills', 'repo-deploy', 'SKILL.md'), '# Global Deploy\nGLOBAL_DEPLOY_RULE\n');
  await mkdir(join(h.home, '.agents', 'skills', 'global-only'), { recursive: true });
  await writeFile(join(h.home, '.agents', 'skills', 'global-only', 'SKILL.md'), '# Global Only\nGLOBAL_ONLY_RULE\n');

  const cfg = loadPerchConfig({ cwd: h.cwd, env: process.env });
  const resolved = resolveWorkerSkills({ config: cfg, skills: ['repo-deploy', 'global-only'], cwd: h.cwd, env: process.env });
  assert.deepEqual(resolved.injectedSkills, ['repo-deploy', 'global-only']);
  assert.match(resolved.prompt, /REPO_DEPLOY_RULE/);
  assert.doesNotMatch(resolved.prompt, /GLOBAL_DEPLOY_RULE/);
  assert.match(resolved.prompt, /GLOBAL_ONLY_RULE/);

  // Symlink escape inside <cwd>/.agents/skills must be rejected
  const outsideDir = join(h.root, 'outside-skill');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'SKILL.md'), 'SECRET_ESCAPE');
  await symlink(outsideDir, join(h.cwd, '.agents', 'skills', 'escaped-skill'));
  assert.throws(() => resolveWorkerSkills({ config: cfg, skills: ['escaped-skill'], cwd: h.cwd, env: process.env }), /escape project root/);

  // B6: role with boardAutoCreate:false skips auto-creating board item
  const scoutStart = await perchTool.execute('s-scout', {
    op: 'start', role: 'scout', native: false, name: 's1', prompt: 'delete tmp file', skills: ['repo-deploy'], notify: false,
  }, undefined, undefined, h.ctx);
  assert.equal(scoutStart.details.boardItem, undefined, 'role boardAutoCreate=false should skip auto-creating board item');
  assert.deepEqual(scoutStart.details.injectedSkills, ['repo-deploy']);

  // B7-2: op=wait without id/name auto-infers the single active worker!
  const inferredWait = await perchTool.execute('w-infer', { op: 'wait' }, undefined, undefined, h.ctx);
  assert.equal(inferredWait.details.id, scoutStart.details.id);
  assert.equal(inferredWait.details.nonBlocking, true);

  // B6 param boardAutoCreate:false + B7-4 AGY read_file hint (both direct prompt and deferred first send)
  const agyStart = await perchTool.execute('s-agy', {
    op: 'start', provider: 'agy', native: false, name: 'a1', prompt: 'check src/index.ts', boardAutoCreate: false, notify: false,
  }, undefined, undefined, h.ctx);
  assert.equal(agyStart.details.boardItem, undefined, 'param boardAutoCreate=false should skip auto-creating board item');

  // With 2 running workers, op=wait without id/name must reject (no guessing)
  await assert.rejects(perchTool.execute('w-ambig', { op: 'wait' }, undefined, undefined, h.ctx), /perch wait requires id or name/);

  const calls = await h.calls();
  const scoutSend = calls.find(c => c.args[0] === 'send' && c.args[1] === scoutStart.details.id);
  const agySend = calls.find(c => c.args[0] === 'send' && c.args[1] === agyStart.details.id);
  assert.ok(scoutSend?.stdin.includes('REPO_DEPLOY_RULE'));
  assert.ok(!scoutSend?.stdin.includes('AGY read_file'), 'non-agy worker should not receive AGY read_file hint');
  assert.ok(agySend?.stdin.includes('AGY read_file 必须传绝对路径（含工作目录前缀）'), 'agy worker first turn must include read_file absolute path hint');
  assert.ok(agySend?.stdin.startsWith('check src/index.ts'));
});

test('AGY managed start/list/close/resume persist and return native conversationId across active and retired states', async t => {
  const nativeConvId = 'dddddddd-eeee-4fff-8aaa-111111111111';
  const script = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const rawArgs = process.argv.slice(2);
const guard = rawArgs[0] === '--perch-internal-managed' ? JSON.parse(rawArgs[1]) : undefined;
const args = guard ? rawArgs.slice(2) : rawArgs;
appendFileSync(process.env.MOCK_PERCH_LOG, JSON.stringify({ args }) + '\\n');
const state = JSON.parse(readFileSync(process.env.MOCK_PERCH_STATE, 'utf8'));
const cmd = args[0];
const id = 'agy:11111111-2222-4333-8444-555555555555';
if (cmd === 'start') {
  state.sessions = [{ id, provider: 'agy', kind: 'session', cwd: process.cwd(), status: 'idle', conversationId: ${JSON.stringify(nativeConvId)}, send: true, history: true, wait: true, close: true }];
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ id, provider: 'agy', conversationId: ${JSON.stringify(nativeConvId)}, _identity: { id, generation: 'gen-1' } }));
  process.exit(0);
}
if (cmd === 'resume') {
  state.sessions = [{ id, provider: 'agy', kind: 'session', cwd: process.cwd(), status: 'idle', conversationId: ${JSON.stringify(nativeConvId)}, send: true, history: true, wait: true, close: true }];
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ id, provider: 'agy', conversationId: ${JSON.stringify(nativeConvId)}, _identity: { id, generation: 'gen-2' } }));
  process.exit(0);
}
if (cmd === 'list') {
  console.log(JSON.stringify(state.sessions));
  process.exit(0);
}
if (cmd === 'send') {
  console.log(JSON.stringify({ accepted: true }));
  process.exit(0);
}
if (cmd === 'wait') {
  console.log(JSON.stringify({ id: args[1], status: 'completed' }));
  process.exit(0);
}
if (cmd === 'history') {
  console.log(JSON.stringify([{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok' }]));
  process.exit(0);
}
if (cmd === 'close') {
  state.sessions = [];
  writeFileSync(process.env.MOCK_PERCH_STATE, JSON.stringify(state));
  console.log(JSON.stringify({ id: args[1], closed: true }));
  process.exit(0);
}
process.exit(0);
`;
  const h = await createExtensionHarness(t, { fakePerchScript: script });
  const perch = h.tools.get('perch');

  const started = await perch.execute('agym-start', {
    op: 'start', provider: 'agy', native: false, name: 'agy-mgr', boardAutoCreate: false, prompt: 'hello', notify: false,
  }, undefined, undefined, h.ctx);
  assert.equal(started.details.conversationId, nativeConvId);

  const activeList = await perch.execute('agym-list-1', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
  assert.equal(activeList.details[0].conversationId, nativeConvId);

  await perch.execute('agym-close', { op: 'close', id: 'agy-mgr', force: true }, undefined, undefined, h.ctx);

  const retiredList = await perch.execute('agym-list-2', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
  assert.equal(retiredList.details[0].state, 'stopped');
  assert.equal(retiredList.details[0].conversationId, nativeConvId, 'retired AGY worker retains conversationId in op=list');

  const resumed = await perch.execute('agym-resume', { op: 'resume', id: 'agy-mgr' }, undefined, undefined, h.ctx);
  assert.equal(resumed.details.conversationId, nativeConvId);
});
