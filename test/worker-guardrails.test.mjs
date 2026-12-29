import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import extension from '../omp-extension.ts';
import { isWriteRole } from '../perch-config.mjs';
import {
  checkNonBlockingWaitCooldown,
  extractToolTargetPaths,
  filterWorkerActiveTools,
  findWorktreeWriteConflict,
  formatBusySendError,
  formatWorktreeWriteConflict,
  INSTALLED_SKILL_WRITE_BLOCK_REASON,
  isInstalledSkillPath,
  isNestedTaskDisabled,
  NESTED_TASK_BLOCK_REASON,
} from '../worker-safety.mjs';
import { createBoardBridge } from '../board/bridge.ts';
import { BoardStore } from '../board/store.ts';
import { boardPath } from '../board/runtime.ts';

async function until(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await sleep(15);
  }
  assert.fail('timed out waiting for condition');
}

function createFakePerchScript() {
  return `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--perch-internal-managed' ? rawArgs.slice(2) : rawArgs;
const logFile = process.env.GUARD_LOG;
const stateFile = process.env.GUARD_STATE;
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  const stdin = Buffer.concat(chunks).toString('utf8');
  appendFileSync(logFile, JSON.stringify({
    args,
    stdin,
    env: {
      PERCH_MANAGED_WORKER: process.env.PERCH_MANAGED_WORKER,
      PERCH_WORKER_ROLE: process.env.PERCH_WORKER_ROLE,
      PERCH_ALLOW_NESTED_TASK: process.env.PERCH_ALLOW_NESTED_TASK,
    },
  }) + '\\n');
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
    const cwdIdx = args.indexOf('--cwd');
    const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : process.cwd();
    const finishStart = () => {
      const latest = JSON.parse(readFileSync(stateFile, 'utf8'));
      const seq = ++latest.seq;
      const id = provider + ':00000000-0000-4000-8000-' + String(seq).padStart(12, '0');
      if (args.includes('--native')) {
        latest.sessions.push({
          id,
          provider,
          kind: 'session',
          cwd,
          send: true,
          history: true,
          wait: true,
          status: 'idle',
          launchId: process.env.PERCH_LAUNCH_ID,
        });
        writeFileSync(stateFile, JSON.stringify(latest));
        console.log(JSON.stringify({ provider, mode: 'native', pane: { backend: 'tern', id: 'pane-' + seq } }));
        process.exit(0);
      }
      latest.sessions.push({ id, provider, kind: 'session', cwd, send: true, history: true, wait: true, status: 'idle' });
      writeFileSync(stateFile, JSON.stringify(latest));
      console.log(JSON.stringify({ id, provider, _identity: { id, generation: 'gen-' + seq } }));
      process.exit(0);
    };
    if (state.startDelayMs > 0) {
      setTimeout(finishStart, state.startDelayMs);
      return;
    }
    finishStart();
    return;
  }
  if (cmd === 'resume') {
    const id = args[1];
    const existing = state.sessions.find(s => s.id === id);
    if (!existing) {
      state.sessions.push({ id, provider: id.split(':')[0], kind: 'session', cwd: process.cwd(), send: true, history: true, wait: true, status: 'idle' });
      writeFileSync(stateFile, JSON.stringify(state));
    }
    console.log(JSON.stringify({ id, provider: id.split(':')[0], _identity: { id, generation: 'gen-resumed' } }));
    process.exit(0);
  }
  if (cmd === 'send') {
    const id = args[1];
    const finishSend = () => {
      const latest = JSON.parse(readFileSync(stateFile, 'utf8'));
      const session = latest.sessions.find(s => s.id === id);
      if (session && session.status === 'running' && latest.queuedSendIds && latest.queuedSendIds.includes(id)) {
        latest.histories[id] = latest.histories[id] || [];
        latest.histories[id].push({ role: 'user', text: stdin });
        writeFileSync(stateFile, JSON.stringify(latest));
        console.log(JSON.stringify({ accepted: true, queued: true, queueLength: 1 }));
        process.exit(0);
      }
      if (session && session.status === 'running' && !args.includes('--steer')) {
        console.log(JSON.stringify({ accepted: false }));
        process.stderr.write('OMP session is busy\\n');
        process.exit(1);
      }
      if (session) session.status = 'running';
      latest.histories[id] = latest.histories[id] || [];
      latest.histories[id].push({ role: 'user', text: stdin });
      writeFileSync(stateFile, JSON.stringify(latest));
      console.log(JSON.stringify({ accepted: true, ...(args.includes('--steer') ? { steered: true } : {}) }));
      process.exit(0);
    };
    if (state.sendGateFile && stdin.includes('gated-queued')) {
      const timer = setInterval(() => {
        if (!existsSync(state.sendGateFile)) return;
        clearInterval(timer);
        finishSend();
      }, 10);
      return;
    }
    finishSend();
    return;
  }
  if (cmd === 'wait') {
    const id = args[1];
    const timeoutIdx = args.indexOf('--timeout');
    const timeout = timeoutIdx >= 0 ? Number(args[timeoutIdx + 1]) : null;
    if (timeout === 0) {
      const s = state.sessions.find(x => x.id === id);
      if (s && s.status === 'running') {
        console.log(JSON.stringify({ id, status: 'timeout' }));
        process.exit(2);
      }
      const term = s?.terminal;
      console.log(JSON.stringify({ id, status: term?.status || 'completed', ...(term?.error ? { error: term.error } : {}) }));
      process.exit(term?.status && term.status !== 'completed' ? 1 : 0);
    }
    const timer = setInterval(() => {
      const latest = JSON.parse(readFileSync(stateFile, 'utf8'));
      const release = latest.releases?.[id];
      if (!release) return;
      if (release.watcherGateFile && !existsSync(release.watcherGateFile)) return;
      clearInterval(timer);
      delete latest.releases[id];
      const sess = latest.sessions.find(x => x.id === id);
      if (sess) {
        sess.status = release.status === 'completed' ? 'idle' : release.status;
        sess.terminal = { status: release.status, ...(release.error ? { error: release.error } : {}) };
      }
      if (release.reply) {
        latest.histories[id] = latest.histories[id] || [];
        latest.histories[id].push({ role: 'assistant', text: release.reply });
      }
      writeFileSync(stateFile, JSON.stringify(latest));
      console.log(JSON.stringify({ id, status: release.status, ...(release.error ? { error: release.error } : {}) }));
      process.exit(release.status === 'completed' ? 0 : 1);
    }, 10);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
    return;
  }
  if (cmd === 'history') {
    const id = args[1];
    console.log(JSON.stringify(state.histories[id] || []));
    process.exit(0);
  }
  if (cmd === 'close') {
    const id = args[1];
    const finishClose = () => {
      const latest = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (latest.failCloseIds && latest.failCloseIds.includes(id)) {
        process.stderr.write('simulated close failure\\n');
        process.exit(1);
      }
      latest.sessions = latest.sessions.filter(x => x.id !== id);
      writeFileSync(stateFile, JSON.stringify(latest));
      console.log(JSON.stringify({ id, closed: true }));
      process.exit(0);
    };
    if (state.closeGateFile && (!state.closeGateIds || state.closeGateIds.includes(id))) {
      const timer = setInterval(() => {
        if (!existsSync(state.closeGateFile)) return;
        clearInterval(timer);
        finishClose();
      }, 10);
      return;
    }
    finishClose();
    return;
  }
  process.exit(1);
});
`;
}

async function createGuardrailHarness(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'perch-guardrails-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const cwd = options.cwd ?? join(root, 'repo');
  const logFile = join(root, 'calls.jsonl');
  const stateFile = join(root, 'state.json');
  const sessionFile = join(home, '.omp', 'agent', 'sessions', '-work', 'director.jsonl');
  await mkdir(join(home, '.omp', 'agent', 'sessions', '-work'), { recursive: true });
  await mkdir(join(home, '.config', 'perch'), { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(sessionFile, `${JSON.stringify({ type: 'session', version: 3, id: 'director-guard', cwd })}\n`);
  await writeFile(stateFile, JSON.stringify({ seq: 0, sessions: [], histories: {}, releases: {} }));
  await writeFile(join(home, '.config', 'perch', 'config.yml'), `
defaults:
  default: true
  native: ${options.native === true ? 'true' : 'false'}
  maxConcurrent: 5
roles:
  coder:
    provider: omp
    model: test/coder
  writer:
    provider: omp
    model: test/writer
  scout:
    provider: omp
    model: test/scout
  reviewer:
    provider: omp
    model: test/reviewer
  custom_ro_coder:
    provider: omp
    writeCapability: false
`);

  const fakePerch = join(bin, 'perch');
  await writeFile(fakePerch, createFakePerchScript(), { mode: 0o755 });
  await chmod(fakePerch, 0o755);

  const fakeTern = join(bin, 'tern');
  await writeFile(fakeTern, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'ls') console.log(JSON.stringify({ sessions: [{ tabs: [{ blocks: [] }] }] }));
process.exit(0);
`, { mode: 0o755 });
  await chmod(fakeTern, 0o755);

  const envVars = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    PERCH_CONFIG_DIR: undefined,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    PERCH_BIN: fakePerch,
    PERCH_HEARTBEAT_MS: '0',
    GUARD_LOG: logFile,
    GUARD_STATE: stateFile,
    PERCH_MANAGED_WORKER: options.managedWorker ? '1' : undefined,
    PERCH_WORKER_ROLE: options.workerRole,
    PERCH_ALLOW_NESTED_TASK: options.allowNestedTaskEnv,
  };
  const prev = Object.fromEntries(Object.keys(envVars).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(envVars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const handlers = new Map();
  const tools = new Map();
  const messages = [];
  let activeTools = options.initialTools ?? ['ask', 'bash', 'edit', 'glob', 'grep', 'perch', 'board', 'read', 'task', 'write'];

  const ctx = {
    mode: options.mode ?? 'tui',
    cwd,
    agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'inactive' } }) },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => 'guardrail-test-session',
      getSessionFile: () => sessionFile,
      getBranch: () => [],
      getEntries: () => [],
    },
    hasUI: true,
    ui: { notify: () => {}, setStatus: () => {} },
  };

  extension({
    arktype: s => s,
    on: (ev, fn) => handlers.set(ev, fn),
    registerCommand: () => {},
    registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'Director',
    getActiveTools: () => [...activeTools],
    setActiveTools: async next => { activeTools = [...next]; },
    appendEntry: () => {},
    sendMessage: msg => messages.push(msg),
    sendUserMessage: async () => {},
  });

  await handlers.get('session_start')({}, ctx);

  t.after(async () => {
    await handlers.get('session_shutdown')?.({}, ctx).catch(() => {});
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  });

  const calls = async () => (await readFile(logFile, 'utf8').catch(() => ''))
    .trim().split('\n').filter(Boolean).map(JSON.parse);
  const release = async (id, payload) => {
    const st = JSON.parse(await readFile(stateFile, 'utf8'));
    st.releases[id] = payload;
    await writeFile(stateFile, JSON.stringify(st));
  };
  const updateState = async mutator => {
    const st = JSON.parse(await readFile(stateFile, 'utf8'));
    mutator(st);
    await writeFile(stateFile, JSON.stringify(st));
  };

  return {
    root, home, cwd, sessionFile, stateFile, handlers, tools, ctx, messages, calls, release, updateState,
    getActiveTools: () => [...activeTools],
  };
}

// ---- Guardrail A ----

test('Guardrail A: pure helpers detect managed worker task restrictions', () => {
  assert.equal(isNestedTaskDisabled({}), false);
  assert.equal(isNestedTaskDisabled({ PERCH_WORKER_ROLE: 'coder' }), true);
  assert.equal(isNestedTaskDisabled({ PERCH_WORKER_ROLE: 'coder', PERCH_ALLOW_NESTED_TASK: '0' }), true);
  assert.equal(isNestedTaskDisabled({ PERCH_WORKER_ROLE: 'coder', PERCH_ALLOW_NESTED_TASK: '1' }), false);

  assert.deepEqual(
    filterWorkerActiveTools(['read', 'edit', 'task', 'bash'], { PERCH_WORKER_ROLE: 'coder', PERCH_ALLOW_NESTED_TASK: '0' }),
    ['read', 'edit', 'bash'],
  );
  assert.deepEqual(
    filterWorkerActiveTools(['read', 'edit', 'task', 'bash'], { PERCH_WORKER_ROLE: 'coder', PERCH_ALLOW_NESTED_TASK: '1' }),
    ['read', 'edit', 'task', 'bash'],
  );
});

test('Guardrail A: managed worker strips task from active tools and blocks task via tool_call unless authorized', async t => {
  const blocked = await createGuardrailHarness(t, {
    managedWorker: true,
    workerRole: 'coder',
    allowNestedTaskEnv: '0',
  });
  assert.equal(blocked.getActiveTools().includes('task'), false, 'session_start should strip task for managed worker');
  const blockedRes = blocked.handlers.get('tool_call')({ toolName: 'task', input: { prompt: 'nested' }, toolCallId: 'tc-1' }, blocked.ctx);
  assert.deepEqual(blockedRes, { block: true, reason: NESTED_TASK_BLOCK_REASON });

  const allowed = await createGuardrailHarness(t, {
    managedWorker: true,
    workerRole: 'coder',
    allowNestedTaskEnv: '1',
  });
  assert.equal(allowed.getActiveTools().includes('task'), true, 'authorized worker keeps task tool');
  const allowedRes = allowed.handlers.get('tool_call')({ toolName: 'task', input: { prompt: 'nested' }, toolCallId: 'tc-2' }, allowed.ctx);
  assert.equal(allowedRes, undefined);
});

test('Guardrail A: perch start injects PERCH_WORKER_ROLE and PERCH_ALLOW_NESTED_TASK into OMP launches', async t => {
  const h = await createGuardrailHarness(t, { native: false });
  const perch = h.tools.get('perch');

  await perch.execute('s-1', { op: 'start', role: 'scout', name: 's1', prompt: 'check' }, undefined, undefined, h.ctx);
  await perch.execute('s-2', { op: 'start', role: 'scout', name: 's2', prompt: 'check nested', allowNestedTask: true }, undefined, undefined, h.ctx);
  await assert.rejects(
    perch.execute('s-bad', { op: 'send', id: 's1', text: 'hi', allowNestedTask: true }, undefined, undefined, h.ctx),
    /allowNestedTask is only supported for perch start/,
  );

  const startCalls = (await h.calls()).filter(c => c.args[0] === 'start');
  assert.equal(startCalls.length, 2);
  assert.equal(startCalls[0].env.PERCH_WORKER_ROLE, 'scout');
  assert.equal(startCalls[0].env.PERCH_ALLOW_NESTED_TASK, '0');
  assert.equal(startCalls[1].env.PERCH_WORKER_ROLE, 'scout');
  assert.equal(startCalls[1].env.PERCH_ALLOW_NESTED_TASK, '1');
});

test('Guardrail A: adapters/omp.mjs start injects PERCH_WORKER_ROLE and PERCH_ALLOW_NESTED_TASK into omp child env', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-omp-adapter-env-'));
  const bin = join(root, 'bin');
  const envLog = join(root, 'omp-env.jsonl');
  await mkdir(bin, { recursive: true });
  const fakeOmp = join(bin, 'omp');
  await writeFile(fakeOmp, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const args = process.argv.slice(2);
const dir = args[args.indexOf('--session-dir') + 1];
const sessionId = '11111111-1111-4111-8111-111111111111';
const sessionFile = join(dir, 'fake_' + sessionId + '.jsonl');
appendFileSync(process.env.OMP_ENV_LOG, JSON.stringify({
  PERCH_MANAGED_WORKER: process.env.PERCH_MANAGED_WORKER,
  PERCH_WORKER_ROLE: process.env.PERCH_WORKER_ROLE,
  PERCH_ALLOW_NESTED_TASK: process.env.PERCH_ALLOW_NESTED_TASK,
}) + '\\n');
process.stdout.write(JSON.stringify({ type: 'ready', supportedProtocolVersions: [2] }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (req.type === 'negotiate_protocol') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'get_state') {
    process.stdout.write(JSON.stringify({
      type: 'response', id: req.id, command: req.type, success: true,
      data: { sessionId, sessionFile, messageCount: 0, isSettled: true, isStreaming: false, isRetrying: false },
    }) + '\\n');
  }
});
`, { mode: 0o755 });
  await chmod(fakeOmp, 0o755);

  const prev = {
    HOME: process.env.HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    PATH: process.env.PATH,
    OMP_ENV_LOG: process.env.OMP_ENV_LOG,
    PERCH_WORKER_ROLE: process.env.PERCH_WORKER_ROLE,
    PERCH_ALLOW_NESTED_TASK: process.env.PERCH_ALLOW_NESTED_TASK,
  };
  process.env.HOME = root;
  process.env.XDG_STATE_HOME = join(root, 'state');
  process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  process.env.OMP_ENV_LOG = envLog;
  delete process.env.PERCH_WORKER_ROLE;
  delete process.env.PERCH_ALLOW_NESTED_TASK;

  t.after(async () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  });

  const { start, close } = await import('../adapters/omp.mjs');
  const s1 = await start({ cwd: root, role: 'coder' });
  await close(s1);
  const s2 = await start({ cwd: root, role: 'coder', allowNestedTask: true });
  await close(s2);

  const rows = (await readFile(envLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows, [
    { PERCH_MANAGED_WORKER: '1', PERCH_WORKER_ROLE: 'coder', PERCH_ALLOW_NESTED_TASK: '0' },
    { PERCH_MANAGED_WORKER: '1', PERCH_WORKER_ROLE: 'coder', PERCH_ALLOW_NESTED_TASK: '1' },
  ]);
});

// ---- Guardrail B ----

test('Guardrail B: isWriteRole and findWorktreeWriteConflict pure rules', () => {
  for (const role of ['coder', 'writer', 'specialist']) assert.equal(isWriteRole(role), true, role);
  for (const role of ['scout', 'reader', 'reviewer', 'reviewer-codex', 'investigator', 'architect']) {
    assert.equal(isWriteRole(role), false, role);
  }
  assert.equal(isWriteRole('coder', { writeCapability: false }), false);
  assert.equal(isWriteRole('scout', { writeCapability: true }), true);
  assert.equal(isWriteRole('custom', { write: true }), true);

  const tasks = [
    { id: 'omp:1', name: 'c1', role: 'coder', state: 'running', repoRoot: '/repo/a' },
    { id: 'omp:2', name: 's1', role: 'scout', state: 'running', repoRoot: '/repo/a' },
    { id: 'omp:3', name: 'c2', role: 'writer', state: 'completed', repoRoot: '/repo/b' },
  ];
  assert.equal(findWorktreeWriteConflict(tasks, '/repo/a', 'writer')?.id, 'omp:1');
  assert.equal(findWorktreeWriteConflict(tasks, '/repo/a', 'coder', 'omp:1'), null);
  assert.equal(findWorktreeWriteConflict(tasks, '/repo/a', 'scout'), null);
  assert.equal(findWorktreeWriteConflict(tasks, '/repo/b', 'coder'), null);
  assert.match(formatWorktreeWriteConflict(tasks[0], '/repo/a'), /^WORKTREE_WRITE_CONFLICT: worker c1 \(omp:1\) is currently writing in \/repo\/a\./);
});

test('Guardrail B: same git worktree write-role mutex blocks concurrent writers on start and idle send', async t => {
  const gitRoot = await mkdtemp(join(tmpdir(), 'perch-git-mutex-'));
  const mainRepo = join(gitRoot, 'main-repo');
  const subDir = join(mainRepo, 'subdir');
  const secondWorktree = join(gitRoot, 'wt-2');
  t.after(async () => { await rm(gitRoot, { recursive: true, force: true }); });

  await mkdir(subDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', mainRepo]);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test']);
  await writeFile(join(mainRepo, 'README.md'), 'hi\n');
  execFileSync('git', ['-C', mainRepo, 'add', '.']);
  execFileSync('git', ['-C', mainRepo, 'commit', '-m', 'init']);
  execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'wt2', secondWorktree, 'HEAD']);

  const h = await createGuardrailHarness(t, { cwd: mainRepo });
  const perch = h.tools.get('perch');

  // Start coder #1 in mainRepo -> running
  const c1 = await perch.execute('b-1', { op: 'start', role: 'coder', name: 'coder-1', cwd: mainRepo, prompt: 'edit A' }, undefined, undefined, h.ctx);

  // Starting writer in subdirectory of the SAME git worktree must fail with WORKTREE_WRITE_CONFLICT
  await assert.rejects(
    perch.execute('b-2', { op: 'start', role: 'writer', name: 'writer-sub', cwd: subDir, prompt: 'edit B' }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker coder-1 \(omp:.*\) is currently writing in .*allowSharedWorktree=true/,
  );

  // Read-only role in same repo is allowed
  const scout = await perch.execute('b-3', { op: 'start', role: 'scout', name: 'scout-1', cwd: subDir, prompt: 'inspect' }, undefined, undefined, h.ctx);
  assert.ok(scout.details.id);

  // Role with writeCapability: false in config is allowed
  const roCoder = await perch.execute('b-4', { op: 'start', role: 'custom_ro_coder', name: 'ro-1', cwd: mainRepo, prompt: 'read' }, undefined, undefined, h.ctx);
  assert.ok(roCoder.details.id);

  // Writer in an isolated git worktree is allowed
  const wtWriter = await perch.execute('b-5', { op: 'start', role: 'writer', name: 'wt-writer', cwd: secondWorktree, prompt: 'edit isolated' }, undefined, undefined, h.ctx);
  assert.ok(wtWriter.details.id);

  // Explicit allowSharedWorktree=true bypasses mutex and records sharedWorktreeReason in receipt
  const sharedWriter = await perch.execute('b-6', {
    op: 'start', role: 'writer', name: 'shared-writer', cwd: mainRepo,
    prompt: 'edit disjoint docs', allowSharedWorktree: true, reason: 'disjoint docs/',
  }, undefined, undefined, h.ctx);
  assert.ok(sharedWriter.details.id);
  assert.equal(sharedWriter.details.allowSharedWorktree, true);
  assert.equal(sharedWriter.details.sharedWorktreeReason, 'disjoint docs/');

  // Finish sharedWriter so it becomes idle; reactivating it via perch send while coder-1 still runs must fail unless allowSharedWorktree=true
  await h.release(sharedWriter.details.id, { status: 'completed', reply: 'done docs' });
  await until(async () => {
    const res = await perch.execute('b-list', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
    return res.details.find(r => r.id === sharedWriter.details.id)?.state === 'completed';
  });
  await assert.rejects(
    perch.execute('b-7', { op: 'send', id: 'shared-writer', text: 'edit more' }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker coder-1/,
  );
  // Once coder-1 finishes, reactivating shared-writer succeeds
  await h.release(c1.details.id, { status: 'completed', reply: 'done A' });
  await until(async () => {
    const res = await perch.execute('b-list-2', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
    return res.details.find(r => r.id === c1.details.id)?.state === 'completed';
  });
  const resumed = await perch.execute('b-8', { op: 'send', id: 'shared-writer', text: 'edit more now' }, undefined, undefined, h.ctx);
  assert.equal(resumed.details.accepted, true);
});

// ---- Guardrail C1 ----

test('Guardrail C1: non-blocking wait cooldown pure logic and perch wait integration', async t => {
  const baseTask = { id: 'omp:1', name: 'w1', state: 'running', turnSeq: 1, lastNonBlockingWaitAt: 1000, lastNonBlockingWaitTurnSeq: 1 };
  assert.match(checkNonBlockingWaitCooldown(baseTask, { watcherAttached: true, now: 5000 }) ?? '', /^ALREADY_WATCHING_NONBLOCKING: worker w1 is still running on the same turn/);
  assert.equal(checkNonBlockingWaitCooldown(baseTask, { watcherAttached: true, now: 11_000 }), null);
  assert.equal(checkNonBlockingWaitCooldown({ ...baseTask, turnSeq: 2 }, { watcherAttached: true, now: 5000 }), null);
  assert.equal(checkNonBlockingWaitCooldown(baseTask, { watcherAttached: false, now: 5000 }), null);

  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const started = await perch.execute('c1-start', { op: 'start', role: 'scout', name: 'poll-worker', prompt: 'run' }, undefined, undefined, h.ctx);

  const w1 = await perch.execute('c1-w1', { op: 'wait', id: 'poll-worker' }, undefined, undefined, h.ctx);
  assert.equal(w1.details.nonBlocking, true);
  assert.equal(w1.details.watcherAttached, true);

  await assert.rejects(
    perch.execute('c1-w2', { op: 'wait', id: 'poll-worker' }, undefined, undefined, h.ctx),
    /ALREADY_WATCHING_NONBLOCKING: worker poll-worker is still running on the same turn; end your turn now and wait for the automatic \[Perch async update\] instead of polling\./,
  );

  // After turn 1 completes and turn 2 starts, non-blocking wait is allowed again on the new turnSeq
  await h.release(started.details.id, { status: 'completed', reply: 'turn 1 ok' });
  await until(() => h.messages.some(m => m.content.includes('turn #1')));
  await perch.execute('c1-send2', { op: 'send', id: 'poll-worker', text: 'turn 2' }, undefined, undefined, h.ctx);
  const w3 = await perch.execute('c1-w3', { op: 'wait', id: 'poll-worker' }, undefined, undefined, h.ctx);
  assert.equal(w3.details.nonBlocking, true);
});

// ---- Guardrail C2 ----

test('Guardrail C2: perch send busy error, single-slot queue FIFO auto-delivery, and drop on fail/close', async t => {
  assert.match(formatBusySendError('omp:1', { name: 'w1', turnSeq: 2 }, 'OMP session is busy'), /turn #2.*steer=true.*queue=true/);

  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const w = await perch.execute('q-start', { op: 'start', role: 'scout', name: 'q-worker', prompt: 'turn 1' }, undefined, undefined, h.ctx);
  const id = w.details.id;

  // steer + queue mutually exclusive
  await assert.rejects(
    perch.execute('q-mutex', { op: 'send', id, text: 'both', steer: true, queue: true }, undefined, undefined, h.ctx),
    /mutually exclusive/,
  );

  // Default busy send still rejects and shows turnSeq + steer=true + queue=true
  await assert.rejects(
    perch.execute('q-busy', { op: 'send', id, text: 'busy msg' }, undefined, undefined, h.ctx),
    /busy.*turn #1.*steer=true.*queue=true/i,
  );

  // Explicit queue=true enqueues 1 message; a 2nd queued message is rejected with QUEUE_FULL
  const queued = await perch.execute('q-1', { op: 'send', id, text: 'queued follow-up' , queue: true }, undefined, undefined, h.ctx);
  assert.equal(queued.details.accepted, true);
  assert.equal(queued.details.queued, true);
  assert.equal(queued.details.queueLength, 1);

  await assert.rejects(
    perch.execute('q-2', { op: 'send', id, text: 'overflow', queue: true }, undefined, undefined, h.ctx),
    /QUEUE_FULL/,
  );

  // Complete turn 1 -> watcher automatically delivers queued follow-up as turn 2!
  // Note: sendCalls[0] is initial turn 1, sendCalls[1] is the rejected busy send, sendCalls[2] is the auto-delivered queued follow-up.
  // The first watcher can retry. Only a wait after the follow-up send belongs to turn 2.
  await h.release(id, { status: 'completed', reply: 'reply 1' });
  await until(async () => {
    const calls = (await h.calls()).filter(c => c.args[1] === id);
    const followUp = calls.findIndex(c => c.args[0] === 'send' && c.stdin === 'queued follow-up');
    return followUp >= 0 && calls.slice(followUp + 1).some(c => c.args[0] === 'wait');
  });
  const sendCalls = (await h.calls()).filter(c => c.args[0] === 'send' && c.args[1] === id);
  assert.equal(sendCalls.length, 3);
  assert.equal(sendCalls[2].stdin, 'queued follow-up');

  // Enqueue another message while turn 2 is running, then fail turn 2 -> queued message cleared & reported
  await perch.execute('q-3', { op: 'send', id, text: 'never sent on fail', queue: true }, undefined, undefined, h.ctx);
  await h.release(id, { status: 'failed', error: 'boom' });
  await until(() => h.messages.some(m => m.content.includes('cleared and not delivered')));
  const failNotice = h.messages.find(m => m.content.includes('cleared and not delivered'));
  assert.equal(failNotice.details.workers[0].queuedNotDelivered, 1);
  assert.equal((await h.calls()).filter(c => c.args[0] === 'send' && c.args[1] === id).length, 3);

  // Start another worker, enqueue 1 message, then close force=true -> cleared and reported on close receipt
  const w2 = await perch.execute('q-start-2', { op: 'start', role: 'scout', name: 'q-worker-2', prompt: 't1' }, undefined, undefined, h.ctx);
  await perch.execute('q-4', { op: 'send', id: w2.details.id, text: 'never sent on close', queue: true }, undefined, undefined, h.ctx);
  const closed = await perch.execute('q-close', { op: 'close', id: w2.details.id, force: true }, undefined, undefined, h.ctx);
  assert.equal(closed.details.closed, true);
  assert.equal(closed.details.queuedNotDelivered, 1);
});

// ---- Guardrail C3 ----

test('Guardrail C3: BoardStore.handoffWorker and perch close boardHandoff preserve director/worker ownership', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const board = h.tools.get('board');

  // Case 1: worker bound via auto-created board item (working) -> close with boardHandoff="director" -> board complete succeeds!
  const w1 = await perch.execute('h-1', { op: 'start', role: 'reviewer', name: 'rev-1', prompt: 'first review' }, undefined, undefined, h.ctx);
  const itemId1 = w1.details.boardItem;
  assert.ok(itemId1);
  const closed1 = await perch.execute('h-close-1', { op: 'close', id: 'rev-1', force: true, boardHandoff: 'director' }, undefined, undefined, h.ctx);
  assert.equal(closed1.details.closed, true);
  assert.equal(closed1.details.boardHandoff.item, itemId1);
  assert.equal(closed1.details.boardHandoff.assignee, 'main');
  assert.equal(closed1.details.boardHandoff.state, 'working');

  const completed1 = await board.execute('b-comp-1', { op: 'complete', item: itemId1, text: 'Director completed after review handoff' }, undefined, undefined, h.ctx);
  assert.equal(completed1.details.item.state, 'done');

  // Case 2: reviewing item -> close reviewer with boardHandoff="director" -> awaiting_review -> director can approve directly!
  const created = await board.execute('b-create', { op: 'create', title: 'Review task', criteria: 'Passes review' }, undefined, undefined, h.ctx);
  const reviewItemId = created.details.item.id;
  const execW = await perch.execute('h-exec', { op: 'start', role: 'coder', name: 'exec-1', item: reviewItemId, boardRole: 'execute', prompt: 'do work' }, undefined, undefined, h.ctx);
  const store = new BoardStore(boardPath(h.sessionFile));
  t.after(() => store.close());
  store.apply({ kind: 'worker', id: execW.details.id, attempt: 1 }, { op: 'submit', item: reviewItemId, text: 'submitted' });
  const revW = await perch.execute('h-rev', { op: 'start', role: 'reviewer', name: 'rev-2', item: reviewItemId, boardRole: 'review', prompt: 'review work' }, undefined, undefined, h.ctx);
  const closedRev = await perch.execute('h-close-rev', { op: 'close', id: revW.details.id, force: true, boardHandoff: 'director' }, undefined, undefined, h.ctx);
  assert.equal(closedRev.details.boardHandoff.state, 'awaiting_review');
  const approved = await board.execute('b-app', { op: 'approve', item: reviewItemId, text: 'Director approved' }, undefined, undefined, h.ctx);
  assert.equal(approved.details.item.state, 'done');

  // Case 3: handoff from worker A to live worker B on close
  const wA = await perch.execute('h-a', { op: 'start', role: 'scout', name: 'worker-a', prompt: 'part 1' }, undefined, undefined, h.ctx);
  const wB = await perch.execute('h-b', { op: 'start', role: 'scout', name: 'worker-b', boardAutoCreate: false, prompt: 'standby' }, undefined, undefined, h.ctx);
  const itemA = wA.details.boardItem;
  const closedA = await perch.execute('h-close-a', { op: 'close', id: 'worker-a', force: true, boardHandoff: 'worker-b' }, undefined, undefined, h.ctx);
  assert.equal(closedA.details.boardHandoff.assignee, wB.details.id);
  const snapItemA = store.snapshot().items.find(i => i.id === itemA);
  assert.equal(snapItemA.state, 'working');
  assert.equal(snapItemA.owner, wB.details.id);

  // Invalid boardHandoff target fails fast before closing
  await assert.rejects(
    perch.execute('h-bad', { op: 'close', id: 'worker-b', force: true, boardHandoff: 'nonexistent-worker' }, undefined, undefined, h.ctx),
    /Invalid boardHandoff target/,
  );
});

// ---- Guardrail D ----

test('Guardrail D: isInstalledSkillPath and tool_call block writes to ~/.agents/skills and ~/.gemini/skills', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-skill-guard-'));
  const home = join(root, 'home');
  const agentsSkills = join(home, '.agents', 'skills');
  const geminiSkills = join(home, '.gemini', 'skills');
  const sourceSkills = join(home, 'projects', 'self', 'skills', 'demo');
  const sneakyLink = join(root, 'sneaky-skills');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  await mkdir(join(agentsSkills, 'demo'), { recursive: true });
  await mkdir(join(geminiSkills, 'demo'), { recursive: true });
  await mkdir(sourceSkills, { recursive: true });
  await symlink(agentsSkills, sneakyLink);

  // Blocked paths (existing, non-existent, tilde, traversal, symlink)
  assert.equal(isInstalledSkillPath('~/.agents/skills/demo/SKILL.md', home), true);
  assert.equal(isInstalledSkillPath(join(agentsSkills, 'new-skill', 'SKILL.md'), home), true);
  assert.equal(isInstalledSkillPath('~/.gemini/skills/demo/SKILL.md', home), true);
  assert.equal(isInstalledSkillPath(join(home, '.agents', 'other', '..', 'skills', 'demo', 'SKILL.md'), home), true);
  assert.equal(isInstalledSkillPath(join(sneakyLink, 'demo', 'SKILL.md'), home), true);

  // Allowed paths (source repo, sibling prefix trap, other dirs)
  assert.equal(isInstalledSkillPath(join(sourceSkills, 'SKILL.md'), home), false);
  assert.equal(isInstalledSkillPath(join(home, '.agents', 'skills-backup', 'demo', 'SKILL.md'), home), false);
  assert.equal(isInstalledSkillPath(join(home, '.agents', 'config.json'), home), false);

  // Integration via omp-extension tool_call hook
  const h = await createGuardrailHarness(t);
  const toolCall = h.handlers.get('tool_call');
  const realHome = await realpath(h.home);

  for (const toolName of ['edit', 'write']) {
    const blockedAgents = toolCall({ toolName, input: { path: join(realHome, '.agents', 'skills', 'demo', 'SKILL.md') }, toolCallId: 'd-1' }, h.ctx);
    assert.deepEqual(blockedAgents, { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON });

    const blockedGemini = toolCall({ toolName, input: { file_path: '~/.gemini/skills/demo/SKILL.md' }, toolCallId: 'd-2' }, h.ctx);
    assert.deepEqual(blockedGemini, { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON });

    const allowedSource = toolCall({ toolName, input: { path: join(realHome, 'projects', 'self', 'skills', 'demo', 'SKILL.md') }, toolCallId: 'd-3' }, h.ctx);
    assert.equal(allowedSource, undefined);
  }

  // Read tool on installed skill path remains allowed
  const allowedRead = toolCall({ toolName: 'read', input: { path: '~/.agents/skills/demo/SKILL.md' }, toolCallId: 'd-4' }, h.ctx);
  assert.equal(allowedRead, undefined);
});

// ---- Review Regression Tests (P0-1..P0-3, P1-1..P1-5, P2-2) ----

test('P0-1: failed close with boardHandoff preserves original board ownership without partial mutation', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const w1 = await perch.execute('p01-start', { op: 'start', role: 'coder', name: 'fail-close-w', prompt: 'work' }, undefined, undefined, h.ctx);
  const itemId = w1.details.boardItem;
  assert.ok(itemId);
  await h.updateState(st => { st.failCloseIds = [w1.details.id]; });

  await assert.rejects(
    perch.execute('p01-close', { op: 'close', id: 'fail-close-w', force: true, boardHandoff: 'director' }, undefined, undefined, h.ctx),
    /Close outcome for .* is unknown/,
  );

  const store = new BoardStore(boardPath(h.sessionFile));
  t.after(() => store.close());
  const item = store.snapshot().items.find(i => i.id === itemId);
  assert.equal(item.state, 'working');
  assert.equal(item.owner, w1.details.id, 'board owner must remain unchanged when close fails');
});

test('P0-2: chained execute handoff A -> B -> C blocks both A and B from self-reviewing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-p02-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const store = new BoardStore(join(root, 'board.sqlite'));
  t.after(() => store.close());

  const created = store.apply({ kind: 'main', id: 'main' }, { op: 'create', title: 'Chain', criteria: 'Independent review' });
  const itemId = created.items[0].id;
  store.apply({ kind: 'main', id: 'main' }, { op: 'assign', item: itemId, worker: 'omp:worker-a', role: 'execute' });
  store.handoffWorker('omp:worker-a', 'omp:worker-b', 'handoff 1');
  store.handoffWorker('omp:worker-b', 'omp:worker-c', 'handoff 2');
  store.apply({ kind: 'worker', id: 'omp:worker-c', attempt: 1 }, { op: 'submit', item: itemId, text: 'submitted by C' });

  for (const prevExec of ['omp:worker-a', 'omp:worker-b', 'omp:worker-c']) {
    assert.throws(
      () => store.apply({ kind: 'main', id: 'main' }, { op: 'assign', item: itemId, worker: prevExec, role: 'review' }),
      /an executor cannot review their own item/,
      `expected ${prevExec} to be rejected as reviewer`,
    );
  }
  const assignedD = store.apply({ kind: 'main', id: 'main' }, { op: 'assign', item: itemId, worker: 'omp:worker-d', role: 'review' });
  assert.equal(assignedD.items[0].reviewer, 'omp:worker-d');
});

test('P0-3: close racing with in-flight queued follow-up delivery never resurrects closed task', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const gateFile = join(h.root, 'send-gate');
  await h.updateState(st => { st.sendGateFile = gateFile; });

  const w = await perch.execute('p03-start', { op: 'start', role: 'scout', name: 'race-q', prompt: 'turn 1' }, undefined, undefined, h.ctx);
  const id = w.details.id;
  await perch.execute('p03-q', { op: 'send', id, text: 'gated-queued turn 2', queue: true }, undefined, undefined, h.ctx);

  // Finish turn 1 so watcher launches deliverQueuedFollowUp and blocks on sendGateFile
  await h.release(id, { status: 'completed', reply: 't1 done' });
  await until(async () => (await h.calls()).some(c => c.args[0] === 'send' && c.stdin.includes('gated-queued')));

  // Close worker while queued send is still in flight; then release the gate
  const closePromise = perch.execute('p03-close', { op: 'close', id, force: true }, undefined, undefined, h.ctx);
  await sleep(40);
  await writeFile(gateFile, 'go');
  const closed = await closePromise;
  assert.equal(closed.details.closed, true);

  // Give late microtasks a chance to settle; worker must stay closed/stopped, NEVER resurrected as running!
  await sleep(60);
  const listRes = await perch.execute('p03-list', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
  const row = listRes.details.find(r => r.id === id);
  assert.equal(row?.state, 'stopped', 'closed worker must not be resurrected by late queued send receipt');
});

test('P1-1: concurrent write starts serialize via synchronous claim and resume enforces write mutex', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  await h.updateState(st => { st.startDelayMs = 120; });

  // Concurrent starts in the same worktree: exactly 1 succeeds, 1 fails with WORKTREE_WRITE_CONFLICT!
  const [r1, r2] = await Promise.allSettled([
    perch.execute('p11-a', { op: 'start', role: 'coder', name: 'c-a', prompt: 'edit 1' }, undefined, undefined, h.ctx),
    perch.execute('p11-b', { op: 'start', role: 'writer', name: 'c-b', prompt: 'edit 2' }, undefined, undefined, h.ctx),
  ]);
  const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled');
  const rejected = [r1, r2].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one concurrent write start should win the worktree claim');
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /WORKTREE_WRITE_CONFLICT/);

  await h.updateState(st => { st.startDelayMs = 0; });
  const winnerId = fulfilled[0].value.details.id;

  // Close winner -> retired; start another coder -> running; trying to resume retired winner must fail with WORKTREE_WRITE_CONFLICT
  await perch.execute('p11-close', { op: 'close', id: winnerId, force: true }, undefined, undefined, h.ctx);
  const c2 = await perch.execute('p11-c2', { op: 'start', role: 'coder', name: 'c-2', prompt: 'edit active' }, undefined, undefined, h.ctx);
  await assert.rejects(
    perch.execute('p11-resume', { op: 'resume', id: winnerId, text: 'resume edit' }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker c-2/,
  );

  // Passing allowSharedWorktree=true + reason on resume succeeds and audits sharedWorktreeReason
  const resumed = await perch.execute('p11-resume-ok', {
    op: 'resume', id: winnerId, text: 'resume disjoint', allowSharedWorktree: true, reason: 'separate dir',
  }, undefined, undefined, h.ctx);
  assert.equal(resumed.details.allowSharedWorktree, true);
  assert.equal(resumed.details.sharedWorktreeReason, 'separate dir');
  await perch.execute('p11-close-c2', { op: 'close', id: c2.details.id, force: true }, undefined, undefined, h.ctx);
});

test('P1-2: boardHandoff revokes old worker token and issues fresh independent board guide to target worker', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const wA = await perch.execute('p12-a', { op: 'start', role: 'scout', name: 'tok-a', prompt: 'start a' }, undefined, undefined, h.ctx);
  const wB = await perch.execute('p12-b', { op: 'start', role: 'scout', name: 'tok-b', boardAutoCreate: false, prompt: 'standby b' }, undefined, undefined, h.ctx);

  // Finish B so we can send a follow-up after handoff and inspect its freshly minted token
  await h.release(wB.details.id, { status: 'completed', reply: 'b ready' });
  await until(async () => {
    const res = await perch.execute('p12-list', { op: 'list', owned: true, full: true }, undefined, undefined, h.ctx);
    return res.details.find(r => r.id === wB.details.id)?.state === 'completed';
  });

  const aCalls = (await h.calls()).filter(c => c.args[0] === 'send' && c.args[1] === wA.details.id);
  const tokenAMatch = /--token\s+([a-f0-9]{48})/.exec(aCalls[0]?.stdin ?? '');
  assert.ok(tokenAMatch, 'worker A should have received a board token');

  await perch.execute('p12-close-a', { op: 'close', id: 'tok-a', force: true, boardHandoff: 'tok-b' }, undefined, undefined, h.ctx);
  await perch.execute('p12-send-b', { op: 'send', id: 'tok-b', text: 'take over item' }, undefined, undefined, h.ctx);

  const bCalls = (await h.calls()).filter(c => c.args[0] === 'send' && c.args[1] === wB.details.id);
  const tokenBMatch = /--token\s+([a-f0-9]{48})/.exec(bCalls.at(-1)?.stdin ?? '');
  assert.ok(tokenBMatch, 'worker B should receive a newly minted board token');
  assert.notEqual(tokenBMatch[1], tokenAMatch[1], 'worker B must not reuse worker A token');

  // Verify real live BoardBridge socket revokes old worker token while keeping target worker token valid
  const sendBridgeReq = (socketPath, payload) => new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', reject);
    sock.on('connect', () => sock.write(JSON.stringify(payload) + '\n'));
    sock.on('data', chunk => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        sock.destroy();
        resolve(JSON.parse(buf.slice(0, idx)));
      }
    });
  });
  const bridge = createBoardBridge(process.getuid());
  t.after(() => bridge.close());
  const socketPath = await bridge.ensure();
  const store = new BoardStore(boardPath(h.sessionFile));
  t.after(() => store.close());
  const itemId = store.apply({ kind: 'main', id: 'main' }, { op: 'create', title: 'Bridge revoke', criteria: 'Done' }).items.at(-1).id;
  store.apply({ kind: 'main', id: 'main' }, { op: 'assign', item: itemId, worker: 'omp:bridge-a', role: 'execute' });
  const tokA = bridge.mintForWorker(h.sessionFile, 'omp:bridge-a', itemId, 'execute');
  const beforeRevoke = await sendBridgeReq(socketPath, { token: tokA, op: 'snapshot' });
  assert.equal(beforeRevoke.ok, true);

  store.handoffWorker('omp:bridge-a', 'omp:bridge-b', 'handoff');
  assert.equal(bridge.revokeWorker('omp:bridge-a'), 1);
  assert.equal(bridge.revokeWorker('omp:bridge-a'), 0);
  const tokB = bridge.mintForWorker(h.sessionFile, 'omp:bridge-b', itemId, 'execute');

  const afterRevokeA = await sendBridgeReq(socketPath, { token: tokA, op: 'snapshot' });
  assert.equal(afterRevokeA.ok, false);
  assert.match(afterRevokeA.error, /invalid or expired board token/i);
  const afterRevokeB = await sendBridgeReq(socketPath, { token: tokB, op: 'snapshot' });
  assert.equal(afterRevokeB.ok, true);
});

test('P1-3: queued follow-up notifies director on turn failure even when initial turn used notify:false', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const w = await perch.execute('p13-start', { op: 'start', role: 'scout', name: 'silent-w', prompt: 't1', notify: false }, undefined, undefined, h.ctx);
  await perch.execute('p13-q', { op: 'send', id: w.details.id, text: 'queued wants notify', queue: true, notify: true }, undefined, undefined, h.ctx);

  await h.release(w.details.id, { status: 'failed', error: 'turn 1 crashed' });
  await until(() => h.messages.some(m => m.content.includes('cleared and not delivered')));
  const notice = h.messages.find(m => m.content.includes('cleared and not delivered'));
  assert.equal(notice.details.workers[0].queuedNotDelivered, 1);
});

test('P1-4: running queue=true rejects board rebind and QUEUE_FULL before mutating board', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const board = h.tools.get('board');
  const item2 = (await board.execute('p14-create', { op: 'create', title: 'Second item', criteria: 'Done' }, undefined, undefined, h.ctx)).details.item.id;
  const w = await perch.execute('p14-start', { op: 'start', role: 'scout', name: 'q-board', prompt: 't1' }, undefined, undefined, h.ctx);

  await assert.rejects(
    perch.execute('p14-rebind-q', { op: 'send', id: w.details.id, text: 'next', queue: true, item: item2, boardRole: 'execute' }, undefined, undefined, h.ctx),
    /Cannot combine queue=true with board item\/boardRole rebinding/,
  );

  const store = new BoardStore(boardPath(h.sessionFile));
  t.after(() => store.close());
  assert.equal(store.snapshot().items.find(i => i.id === item2).state, 'unassigned', 'board item2 must not be mutated on rejected queued rebind');
});

test('P1-5: extractToolTargetPaths and tool_call block edit patch text and multi-path inputs targeting installed skills', async t => {
  const patchPaths = extractToolTargetPaths('edit', {
    input: [
      '*** Begin Patch',
      '*** Update File: ~/.agents/skills/demo/SKILL.md',
      '*** Add File: /tmp/ok.txt',
      '*** Move to: ~/.gemini/skills/moved/SKILL.md',
      '*** End Patch',
    ].join('\n'),
  });
  assert.deepEqual(patchPaths, ['~/.agents/skills/demo/SKILL.md', '/tmp/ok.txt', '~/.gemini/skills/moved/SKILL.md']);

  const diffPaths = extractToolTargetPaths('edit', {
    diff: '--- a/src/ok.ts\n+++ b/.agents/skills/x/SKILL.md\n@@ -1 +1 @@\n-a\n+b\n',
  });
  assert.deepEqual(diffPaths, ['src/ok.ts', '.agents/skills/x/SKILL.md']);

  const multiPaths = extractToolTargetPaths('edit', {
    files: [{ path: '/tmp/a.txt' }, { file_path: '~/.gemini/skills/foo/SKILL.md' }],
  });
  assert.deepEqual(multiPaths, ['/tmp/a.txt', '~/.gemini/skills/foo/SKILL.md']);

  // Write tool body content mentioning diff markers must NOT false-positive
  assert.deepEqual(
    extractToolTargetPaths('write', { path: '/tmp/doc.md', content: '+++ ~/.agents/skills/demo/SKILL.md\n' }),
    ['/tmp/doc.md'],
  );

  const h = await createGuardrailHarness(t);
  const toolCall = h.handlers.get('tool_call');
  const blockedPatch = toolCall({
    toolName: 'edit',
    input: { patch: '*** Update File: ~/.agents/skills/demo/SKILL.md\n@@\n-old\n+new\n' },
    toolCallId: 'p15-1',
  }, h.ctx);
  assert.deepEqual(blockedPatch, { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON });

  const blockedMulti = toolCall({
    toolName: 'edit',
    input: { edits: [{ path: join(h.cwd, 'ok.ts') }, { path: '~/.gemini/skills/demo/SKILL.md' }] },
    toolCallId: 'p15-2',
  }, h.ctx);
  assert.deepEqual(blockedMulti, { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON });

  // Relative diff path evaluated against home cwd
  const blockedRelDiff = toolCall({
    toolName: 'edit',
    input: { diff: '--- a/.agents/skills/demo/SKILL.md\n+++ b/.agents/skills/demo/SKILL.md\n' },
    toolCallId: 'p15-3',
  }, { ...h.ctx, cwd: h.home });
  assert.deepEqual(blockedRelDiff, { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON });

  // Hashline [path#TAG] and MV move target formats
  const hashlinePaths = extractToolTargetPaths('edit', {
    input: '[~/.agents/skills/demo/SKILL.md#ABCD]\n1:AA|old\n---\n1|new\nMV /tmp/src.md -> ~/.gemini/skills/moved/SKILL.md\n',
  });
  assert.deepEqual(hashlinePaths, ['~/.agents/skills/demo/SKILL.md', '/tmp/src.md', '~/.gemini/skills/moved/SKILL.md']);

  const blockedHashline = toolCall({
    toolName: 'edit',
    input: { input: '[~/.agents/skills/demo/SKILL.md#A1B2]\n1:AA|x\n' },
    toolCallId: 'p15-4',
  }, h.ctx);
  assert.deepEqual(blockedHashline, { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON });

  const blockedMv = toolCall({
    toolName: 'edit',
    input: { input: '[src/a.md#A1B2]\nMV ~/.gemini/skills/demo/SKILL.md\n' },
    toolCallId: 'p15-5',
  }, h.ctx);
  assert.deepEqual(blockedMv, { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON });
});

// ---- Round 2 Review Regression Tests (N1, N2, P1-3 alreadyObserved) ----

test('N1: concurrent close of boardHandoff target worker B is blocked while A is closing', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const closeGate = join(h.root, 'close-gate');

  const wA = await perch.execute('n1-a', { op: 'start', role: 'scout', name: 'n1-a', prompt: 'work a' }, undefined, undefined, h.ctx);
  const wB = await perch.execute('n1-b', { op: 'start', role: 'scout', name: 'n1-b', boardAutoCreate: false, prompt: 'standby b' }, undefined, undefined, h.ctx);
  await h.updateState(st => {
    st.closeGateFile = closeGate;
    st.closeGateIds = [wA.details.id];
  });

  // Start closing A with boardHandoff=n1-b (blocked on closeGate while holding pendingHandoffTargets lock on B)
  const closeA = perch.execute('n1-close-a', { op: 'close', id: 'n1-a', force: true, boardHandoff: 'n1-b' }, undefined, undefined, h.ctx);
  await until(async () => (await h.calls()).some(c => c.args[0] === 'close' && c.args[1] === wA.details.id));

  // Concurrent attempt to close target B must be rejected immediately
  await assert.rejects(
    perch.execute('n1-close-b', { op: 'close', id: 'n1-b', force: true }, undefined, undefined, h.ctx),
    /Cannot close worker .* while it is an active boardHandoff target\./,
  );

  // Release A's close gate -> handoff commits cleanly to B
  await writeFile(closeGate, 'go');
  const resA = await closeA;
  assert.equal(resA.details.closed, true);
  assert.equal(resA.details.boardHandoff.assignee, wB.details.id);

  const store = new BoardStore(boardPath(h.sessionFile));
  t.after(() => store.close());
  assert.equal(store.snapshot().items.find(i => i.id === wA.details.boardItem).owner, wB.details.id);
});

test('N2: failed boardHandoff preflight keeps source worker watcher and queued follow-up intact', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const wA = await perch.execute('n2-a', { op: 'start', role: 'scout', name: 'n2-a', prompt: 'work a' }, undefined, undefined, h.ctx);
  const wB = await perch.execute('n2-b', { op: 'start', role: 'scout', name: 'n2-b', prompt: 'work b' }, undefined, undefined, h.ctx);
  assert.ok(wA.details.boardItem && wB.details.boardItem);

  // Enqueue a follow-up on A
  await perch.execute('n2-q', { op: 'send', id: 'n2-a', text: 'queued after rejected handoff', queue: true }, undefined, undefined, h.ctx);

  // Handoff A -> B fails preflight because B already holds its own active board item
  await assert.rejects(
    perch.execute('n2-close-bad', { op: 'close', id: 'n2-a', force: true, boardHandoff: 'n2-b' }, undefined, undefined, h.ctx),
    /already assigned to another active item/,
  );

  // Complete A's turn 1 -> A's watcher must still be alive and auto-deliver the queued follow-up!
  await h.release(wA.details.id, { status: 'completed', reply: 'turn 1 done' });
  await until(async () => (await h.calls()).some(c => c.args[0] === 'send' && c.args[1] === wA.details.id && c.stdin === 'queued after rejected handoff'));
});

test('P1-3 (alreadyObserved): watcher still delivers queuedNotDelivered notice after explicit wait observed failure first', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const watcherGate = join(h.root, 'watcher-gate');

  const w = await perch.execute('p13b-start', { op: 'start', role: 'scout', name: 'obs-w', prompt: 't1' }, undefined, undefined, h.ctx);
  const id = w.details.id;
  await perch.execute('p13b-q', { op: 'send', id, text: 'queued follow-up', queue: true, notify: true }, undefined, undefined, h.ctx);

  // Mark session failed in state for instant wait probe, while gating watcher until after explicit wait observes failure
  await h.updateState(st => {
    const s = st.sessions.find(x => x.id === id);
    if (s) {
      s.status = 'failed';
      s.terminal = { status: 'failed', error: 'turn 1 failed' };
    }
    st.releases[id] = { status: 'failed', error: 'turn 1 failed', watcherGateFile: watcherGate };
  });

  // Explicit wait observes failed first -> sets task.state='failed' and increments finishSeq (alreadyObserved=true for watcher)
  const wRes = await perch.execute('p13b-wait', { op: 'wait', id, timeout: 0 }, undefined, undefined, h.ctx);
  assert.equal(wRes.details.status, 'failed');

  // Now release watcher -> it clears pendingQueued and MUST still push queuedNotDelivered notification
  await writeFile(watcherGate, 'go');
  await until(() => h.messages.some(m => m.content.includes('cleared and not delivered')));
  const notice = h.messages.find(m => m.content.includes('cleared and not delivered'));
  assert.equal(notice.details.workers[0].queuedNotDelivered, 1);
});

test('op=close accepts optional reason audit note while start/send/resume still require allowSharedWorktree=true', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');

  // start / send without allowSharedWorktree=true still reject reason
  await assert.rejects(
    perch.execute('r-start-bad', { op: 'start', role: 'scout', prompt: 'hi', reason: 'not allowed here' }, undefined, undefined, h.ctx),
    /reason is only supported alongside allowSharedWorktree=true/,
  );

  const w1 = await perch.execute('r-start-1', { op: 'start', role: 'scout', name: 'close-reason-w', prompt: 'work' }, undefined, undefined, h.ctx);
  const itemId = w1.details.boardItem;
  assert.ok(itemId);

  // close with non-string reason still rejected
  await assert.rejects(
    perch.execute('r-close-bad', { op: 'close', id: 'close-reason-w', force: true, reason: 123 }, undefined, undefined, h.ctx),
    /reason must be a string/,
  );

  // close with harmless reason succeeds and records closeReason in receipt + board release note
  const closed = await perch.execute('r-close-ok', {
    op: 'close', id: 'close-reason-w', force: true, reason: 'task completed and merged',
  }, undefined, undefined, h.ctx);
  assert.equal(closed.details.closed, true);
  assert.equal(closed.details.closeReason, 'task completed and merged');

  const store = new BoardStore(boardPath(h.sessionFile));
  t.after(() => store.close());
  const item = store.snapshot().items.find(i => i.id === itemId);
  assert.ok(item.history.some(entry => String(entry.text ?? '').includes('task completed and merged')));
});

test('writeCwd and readOnly decouple worktree write lock from initial cwd while preserving conflict protection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-write-cwd-'));
  const mainRepo = join(root, 'ai-codex');
  const outsideDir = join(root, 'external-docs');
  const outsideSub = join(outsideDir, 'nested');
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(mainRepo, { recursive: true });
  await mkdir(outsideSub, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', mainRepo]);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test']);
  await writeFile(join(mainRepo, 'README.md'), 'init\n');
  execFileSync('git', ['-C', mainRepo, 'add', '.']);
  execFileSync('git', ['-C', mainRepo, 'commit', '-m', 'init']);

  const h = await createGuardrailHarness(t, { cwd: mainRepo });
  const perch = h.tools.get('perch');

  // Validation: writeCwd/readOnly rejected on unsupported ops and when combined
  await assert.rejects(
    perch.execute('wc-bad-op', { op: 'list', writeCwd: outsideDir }, undefined, undefined, h.ctx),
    /writeCwd is only supported for perch start, send, or resume/,
  );
  await assert.rejects(
    perch.execute('wc-both', { op: 'start', role: 'writer', cwd: mainRepo, writeCwd: outsideDir, readOnly: true, prompt: 'x' }, undefined, undefined, h.ctx),
    /readOnly=true and writeCwd cannot be combined/,
  );

  // 1. Writer starts with cwd=ai-codex but writeCwd=outsideDir -> locks outsideDir, NOT ai-codex!
  const wDoc = await perch.execute('wc-1', {
    op: 'start', role: 'writer', name: 'gpu-design-doc', cwd: mainRepo, writeCwd: outsideDir, prompt: 'write external doc',
  }, undefined, undefined, h.ctx);
  assert.equal(wDoc.details.writeCwd, outsideDir);

  // Another writer in ai-codex succeeds without conflict!
  const wCode = await perch.execute('wc-2', {
    op: 'start', role: 'coder', name: 'codex-editor', cwd: mainRepo, prompt: 'edit repo',
  }, undefined, undefined, h.ctx);
  assert.ok(wCode.details.id);

  // A third writer targeting the SAME outsideDir IS still blocked by WORKTREE_WRITE_CONFLICT!
  await assert.rejects(
    perch.execute('wc-3', {
      op: 'start', role: 'writer', name: 'dup-doc', cwd: mainRepo, writeCwd: outsideDir, prompt: 'edit same external doc',
    }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker gpu-design-doc/,
  );

  // Anti-bypass: pointing writeCwd to a nonexistent subdir inside ai-codex still resolves to ai-codex and conflicts with codex-editor!
  await assert.rejects(
    perch.execute('wc-4', {
      op: 'start', role: 'writer', name: 'bypass-attempt', cwd: outsideDir, writeCwd: join(mainRepo, 'brand-new-dir', 'deep'), prompt: 'try bypass',
    }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker codex-editor/,
  );

  // 2. Switching codex-editor via steer+readOnly=true immediately releases the ai-codex write lock!
  await perch.execute('wc-5', {
    op: 'send', id: 'codex-editor', text: 'just review read-only now', steer: true, readOnly: true,
  }, undefined, undefined, h.ctx);
  const wCode2 = await perch.execute('wc-6', {
    op: 'start', role: 'coder', name: 'codex-editor-2', cwd: mainRepo, prompt: 'now I can edit ai-codex',
  }, undefined, undefined, h.ctx);
  assert.ok(wCode2.details.id);

  // 3. Switching codex-editor-2 to writeCwd=outsideSub (still different from outsideDir non-git dir) releases ai-codex lock!
  await perch.execute('wc-7', {
    op: 'send', id: 'codex-editor-2', text: 'redirect to outsideSub', steer: true, writeCwd: outsideSub,
  }, undefined, undefined, h.ctx);
  const wCode3 = await perch.execute('wc-8', {
    op: 'start', role: 'coder', name: 'codex-editor-3', cwd: mainRepo, prompt: 'ai-codex free again',
  }, undefined, undefined, h.ctx);
  assert.ok(wCode3.details.id);
});

test('P1-2: running AGY queued send, backend queued send, and running op=resume cannot prematurely release active write lock', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-p12-lock-'));
  const mainRepo = join(root, 'repo');
  const outsideDir = join(root, 'outside');
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(mainRepo, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', mainRepo]);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test']);
  await writeFile(join(mainRepo, 'README.md'), 'init\n');
  execFileSync('git', ['-C', mainRepo, 'add', '.']);
  execFileSync('git', ['-C', mainRepo, 'commit', '-m', 'init']);

  await mkdir(join(mainRepo, '.perch'), { recursive: true });
  await writeFile(join(mainRepo, '.perch', 'config.yml'), `
roles:
  agy_writer:
    provider: agy
    writeCapability: true
`);

  const h = await createGuardrailHarness(t, { cwd: mainRepo });
  const perch = h.tools.get('perch');

  // 1. Start running managed AGY writer in mainRepo
  const agyW = await perch.execute('p12-agy-1', {
    op: 'start', role: 'agy_writer', name: 'agy-w', cwd: mainRepo, prompt: 'editing repo',
  }, undefined, undefined, h.ctx);
  assert.ok(agyW.details.id.startsWith('agy:'));

  // Attempting to downgrade/re-scope running AGY via send (with or without steer) MUST fail and keep mainRepo locked!
  await assert.rejects(
    perch.execute('p12-agy-send-ro', { op: 'send', id: 'agy-w', text: 'be read only', readOnly: true }, undefined, undefined, h.ctx),
    /Cannot change writeCwd or readOnly while managed AGY worker/,
  );
  await assert.rejects(
    perch.execute('p12-agy-steer-wc', { op: 'send', id: 'agy-w', text: 'move lock', steer: true, writeCwd: outsideDir }, undefined, undefined, h.ctx),
    /Cannot change writeCwd or readOnly while managed AGY worker/,
  );
  // mainRepo write lock MUST still be held by agy-w!
  await assert.rejects(
    perch.execute('p12-agy-conflict', { op: 'start', role: 'coder', name: 'other-1', cwd: mainRepo, prompt: 'conflict' }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker agy-w/,
  );

  // 2. Attempting to change write scope via op=resume on a running worker MUST fail and keep mainRepo locked!
  await assert.rejects(
    perch.execute('p12-resume-ro', { op: 'resume', id: 'agy-w', readOnly: true }, undefined, undefined, h.ctx),
    /Cannot change writeCwd or readOnly via perch op=resume while worker .* is still running/,
  );
  await assert.rejects(
    perch.execute('p12-resume-wc', { op: 'resume', id: 'agy-w', writeCwd: outsideDir }, undefined, undefined, h.ctx),
    /Cannot change writeCwd or readOnly via perch op=resume while worker .* is still running/,
  );
  await assert.rejects(
    perch.execute('p12-resume-still-locked', { op: 'start', role: 'coder', name: 'other-2', cwd: mainRepo, prompt: 'still locked' }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker agy-w/,
  );

  // Close agy-w to free mainRepo for backend-queued non-AGY test
  await perch.execute('p12-close-agy', { op: 'close', id: 'agy-w', force: true }, undefined, undefined, h.ctx);

  // 3. Non-AGY running writer whose backend returns { accepted: true, queued: true } MUST NOT release mainRepo lock!
  const ompW = await perch.execute('p12-omp-1', {
    op: 'start', role: 'coder', name: 'omp-q', cwd: mainRepo, prompt: 'editing repo',
  }, undefined, undefined, h.ctx);
  const state = JSON.parse(await readFile(h.stateFile, 'utf8'));
  state.queuedSendIds = [ompW.details.id];
  await writeFile(h.stateFile, JSON.stringify(state));

  await assert.rejects(
    perch.execute('p12-omp-qsend', { op: 'send', id: 'omp-q', text: 'queued follow-up', steer: true, readOnly: true }, undefined, undefined, h.ctx),
    /queued behind the active turn.*original write lock remains held/i,
  );
  await assert.rejects(
    perch.execute('p12-omp-conflict', { op: 'start', role: 'coder', name: 'other-3', cwd: mainRepo, prompt: 'still blocked' }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker omp-q/,
  );
});

for (const provider of ['claude', 'codex']) {
  test(`${provider} rejects a scoped steer before the bridge can enqueue it`, async t => {
    const h = await createGuardrailHarness(t);
    const perch = h.tools.get('perch');
    await mkdir(join(h.cwd, '.perch'), { recursive: true });
    await writeFile(join(h.cwd, '.perch', 'config.yml'), `roles:\n  scoped_writer:\n    provider: ${provider}\n    writeCapability: true\n`);
    const { details: { id } } = await perch.execute('start', {
      op: 'start', role: 'scoped_writer', name: 'active', prompt: 'edit here',
    }, undefined, undefined, h.ctx);
    assert.ok(id.startsWith(`${provider}:`));
    await h.updateState(state => { state.queuedSendIds = [id]; });
    await assert.rejects(perch.execute('redirect', {
      op: 'send', id, text: 'edit elsewhere', steer: true, writeCwd: h.home,
    }, undefined, undefined, h.ctx), /queue=true/);
    assert.equal((await h.calls()).some(call => call.args[0] === 'send' && call.stdin.includes('edit elsewhere')), false);
    await assert.rejects(perch.execute('conflict', {
      op: 'start', role: 'writer', prompt: 'edit here too',
    }, undefined, undefined, h.ctx), /WORKTREE_WRITE_CONFLICT: worker active/);
  });
}

test('ordinary OMP admission moves the lock when the local running state lags behind', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const { details: { id } } = await perch.execute('start', {
    op: 'start', role: 'writer', name: 'moving', prompt: 'edit here',
  }, undefined, undefined, h.ctx);
  await h.updateState(state => { state.sessions.find(s => s.id === id).status = 'idle'; });
  await perch.execute('redirect', { op: 'send', id, text: 'edit elsewhere', writeCwd: h.home }, undefined, undefined, h.ctx);
  await assert.rejects(perch.execute('conflict', {
    op: 'start', role: 'writer', writeCwd: h.home, prompt: 'same target',
  }, undefined, undefined, h.ctx), /WORKTREE_WRITE_CONFLICT: worker moving/);
  await perch.execute('free', { op: 'start', role: 'writer', prompt: 'original directory' }, undefined, undefined, h.ctx);
});

test('failed rebinding and rejected sends leave the previous write target intact', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const { details: { id } } = await perch.execute('start', {
    op: 'start', role: 'writer', name: 'original', writeCwd: h.home, prompt: 'edit elsewhere',
  }, undefined, undefined, h.ctx);
  await h.updateState(state => { state.sessions.find(s => s.id === id).status = 'idle'; });
  await perch.execute('wait', { op: 'wait', id, timeout: 0 }, undefined, undefined, h.ctx);
  await assert.rejects(perch.execute('rebind', {
    op: 'send', id, text: 'review', item: 'missing-item', boardRole: 'execute', readOnly: true,
  }, undefined, undefined, h.ctx), /item/i);
  await h.updateState(state => { state.sessions.find(s => s.id === id).status = 'running'; });
  await assert.rejects(perch.execute('rejected', {
    op: 'send', id, text: 'redirect', writeCwd: h.cwd,
  }, undefined, undefined, h.ctx), /busy/i);
  await perch.execute('owner', { op: 'start', name: 'other', role: 'writer', writeCwd: h.home, prompt: 'edit' }, undefined, undefined, h.ctx);
  await assert.rejects(perch.execute('retry', { op: 'send', id, text: 'continue' }, undefined, undefined, h.ctx), /WORKTREE_WRITE_CONFLICT: worker other/);
});

test('a read-only turn does not disable write protection on the next ordinary send', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const { details: { id } } = await perch.execute('start', {
    op: 'start', role: 'writer', name: 'reader', writeCwd: h.home, prompt: 'edit',
  }, undefined, undefined, h.ctx);
  await perch.execute('review', { op: 'send', id, steer: true, readOnly: true, text: 'review' }, undefined, undefined, h.ctx);
  await h.updateState(state => { state.sessions.find(s => s.id === id).status = 'idle'; });
  await perch.execute('wait', { op: 'wait', id, timeout: 0 }, undefined, undefined, h.ctx);
  await perch.execute('owner', { op: 'start', name: 'other', role: 'writer', writeCwd: h.home, prompt: 'edit' }, undefined, undefined, h.ctx);
  await assert.rejects(perch.execute('write', { op: 'send', id, text: 'edit again' }, undefined, undefined, h.ctx), /WORKTREE_WRITE_CONFLICT: worker other/);
});

test('P1-3: writeCwd expands ~/ to HOME and resolves file paths (<repo>/README.md and <repo>/README.md/sub) to repo root', async t => {
  const h = await createGuardrailHarness(t);
  const perch = h.tools.get('perch');
  const tildeRepo = join(h.home, 'tilde-repo');
  const outsideDir = join(h.root, 'outside-cwd');

  await mkdir(tildeRepo, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', tildeRepo]);
  execFileSync('git', ['-C', tildeRepo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', tildeRepo, 'config', 'user.name', 'Test']);
  await writeFile(join(tildeRepo, 'README.md'), 'hello\n');
  execFileSync('git', ['-C', tildeRepo, 'add', '.']);
  execFileSync('git', ['-C', tildeRepo, 'commit', '-m', 'init']);

  // Start writer 1 directly in tildeRepo
  const w1 = await perch.execute('p13-w1', {
    op: 'start', role: 'coder', name: 'tilde-owner', cwd: tildeRepo, prompt: 'edit tilde-repo',
  }, undefined, undefined, h.ctx);
  assert.ok(w1.details.id);

  // 1. writeCwd with ~/ MUST expand to HOME and collide with tilde-owner
  await assert.rejects(
    perch.execute('p13-tilde', {
      op: 'start', role: 'writer', name: 'tilde-dup', cwd: outsideDir, writeCwd: '~/tilde-repo', prompt: 'dup via ~/',
    }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker tilde-owner/,
  );

  // 2. writeCwd pointing at a file inside repo (<repo>/README.md) MUST resolve to repo root and collide!
  await assert.rejects(
    perch.execute('p13-file', {
      op: 'start', role: 'writer', name: 'file-bypass', cwd: outsideDir, writeCwd: join(tildeRepo, 'README.md'), prompt: 'bypass via file',
    }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker tilde-owner/,
  );

  // 3. writeCwd pointing at a child under a file (<repo>/README.md/sub) MUST resolve to repo root and collide!
  await assert.rejects(
    perch.execute('p13-file-sub', {
      op: 'start', role: 'writer', name: 'file-sub-bypass', cwd: outsideDir, writeCwd: join(tildeRepo, 'README.md', 'sub'), prompt: 'bypass via file/sub',
    }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker tilde-owner/,
  );

  // 4. Combined ~/ + file/sub path MUST also expand and resolve to repo root!
  await assert.rejects(
    perch.execute('p13-tilde-file-sub', {
      op: 'start', role: 'writer', name: 'tilde-file-sub', cwd: outsideDir, writeCwd: '~/tilde-repo/README.md/deep', prompt: 'bypass via ~/file/sub',
    }, undefined, undefined, h.ctx),
    /WORKTREE_WRITE_CONFLICT: worker tilde-owner/,
  );
});
