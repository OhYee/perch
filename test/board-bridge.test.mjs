import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { promisify } from 'node:util';
import extension from '../omp-extension.ts';
import { BoardStore } from '../board/store.ts';
import { boardPath } from '../board/runtime.ts';

const run = promisify(execFile);
const cliPath = fileURLToPath(new URL('../cli.mjs', import.meta.url));

test('workers write their own board item through `perch board` over the private bridge', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-board-bridge-'));
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const bin = join(root, 'bin');
  const log = join(root, 'perch.jsonl');
  const state = join(root, 'state.json');
  const sessionFile = join(root, 'sessions', 'main.jsonl');
  await Promise.all([
    mkdir(join(home, '.omp', 'agent'), { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(join(root, 'sessions'), { recursive: true }),
  ]);

  const fakePerch = join(bin, 'fake-perch');
  await writeFile(fakePerch, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  appendFileSync(process.env.MOCK_LOG, JSON.stringify({ args, stdin: Buffer.concat(chunks).toString('utf8') }) + '\\n');
  const st = existsSync(process.env.MOCK_STATE) ? JSON.parse(readFileSync(process.env.MOCK_STATE, 'utf8')) : { count: 0 };
  if (args[0] === 'start') {
    st.count += 1;
    writeFileSync(process.env.MOCK_STATE, JSON.stringify(st));
    console.log(JSON.stringify({ id: 'omp:aaaaaaaa-aaaa-4aaa-8aaa-' + String(st.count).padStart(12, '0'), provider: 'omp' }));
  } else if (args[0] === 'send') {
    console.log(JSON.stringify({ accepted: true }));
  } else if (args[0] === 'list') {
    console.log('[]');
  } else {
    console.log(JSON.stringify({ id: args[1], closed: true }));
  }
});
`, { mode: 0o755 });
  await chmod(fakePerch, 0o755);

  const prev = { HOME: process.env.HOME, PERCH_BIN: process.env.PERCH_BIN, MOCK_LOG: process.env.MOCK_LOG, MOCK_STATE: process.env.MOCK_STATE };
  const handlers = new Map();
  const tools = new Map();
  const ctx = {
    mode: 'tui',
    cwd,
    agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'inactive' } }) },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'bridge-main', getSessionFile: () => sessionFile, getBranch: () => [], getEntries: () => [] },
    hasUI: true,
    ui: { notify() {}, setStatus() {} },
  };
  t.after(async () => {
    await handlers.get('session_shutdown')?.({}, ctx).catch(() => {});
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(root, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.PERCH_BIN = fakePerch;
  process.env.MOCK_LOG = log;
  process.env.MOCK_STATE = state;

  extension({
    arktype: s => s,
    on: (ev, fn) => handlers.set(ev, fn),
    registerCommand() {},
    registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'Director',
    getActiveTools: () => ['perch', 'board'],
    setActiveTools: async () => {},
    appendEntry() {},
    sendMessage() {},
    sendUserMessage: async () => {},
  });
  await handlers.get('session_start')({}, ctx);

  const board = tools.get('board');
  const perch = tools.get('perch');
  const created = await board.execute('c', { op: 'create', title: 'Fix lint', description: 'd', criteria: 'lint passes' }, undefined, undefined, ctx);
  const item = created.details.item.id;

  const startWorker = async (name, boardRole) => {
    const started = await perch.execute(`s-${name}`, { op: 'start', provider: 'omp', native: false, name, item, boardRole, prompt: `work on ${name}`, notify: false }, undefined, undefined, ctx);
    const logged = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
      .filter(c => c.args[0] === 'send' && c.args[1] === started.details.id).at(-1);
    const socket = /--socket (\S+)/.exec(logged.stdin)?.[1];
    const token = /--token ([0-9a-f]{48})/.exec(logged.stdin)?.[1];
    assert.ok(socket && token, `worker prompt must carry board access: ${logged.stdin.slice(0, 400)}`);
    assert.match(logged.stdin, /\[Session Board access\]/);
    return { id: started.details.id, socket: socket.replace(/^'|'$/g, ''), token };
  };
  const board_ = (w, ...args) => run(process.execPath, [cliPath, 'board', ...args, '--socket', w.socket, '--token', w.token]);
  const store = new BoardStore(boardPath(sessionFile));
  t.after(() => store.close());
  const itemState = () => store.snapshot().items.find(i => i.id === item);

  // Executor: snapshot, progress(handoff), submit
  const executor = await startWorker('exec', 'execute');
  const snap = await board_(executor, 'snapshot');
  assert.match(snap.stdout, /\[Session Board Context\]/);
  assert.match(snap.stdout, /lint passes/);
  await board_(executor, 'progress', '--text', 'ruled out cache', '--handoff');
  assert.ok(itemState().history.some(h => h.kind === 'progress_handoff' && h.text.includes('ruled out cache')));
  await board_(executor, 'submit', '--text', 'lint is green');
  assert.equal(itemState().state, 'awaiting_review');

  // Guard rails: manager ops, wrong token, and executor cannot approve their own item
  await assert.rejects(board_(executor, 'create', '--text', 'x'), /not available to workers/);
  await assert.rejects(run(process.execPath, [cliPath, 'board', 'snapshot', '--socket', executor.socket, '--token', 'f'.repeat(48)]), /invalid or expired board token/);

  // Independent reviewer approves
  const reviewer = await startWorker('review', 'review');
  await board_(reviewer, 'approve', '--text', 'verified');
  assert.equal(itemState().state, 'done');
  await assert.rejects(board_(executor, 'progress', '--text', 'late'), /cannot update a closed item|no current board binding|not currently assigned/);
});

test('hot-reused worker rebinds to a new board item and autoResumed worker receives a refreshed board token', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-board-reuse-'));
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const bin = join(root, 'bin');
  const log = join(root, 'perch.jsonl');
  const state = join(root, 'state.json');
  const sessionFile = join(root, 'sessions', 'main.jsonl');
  await Promise.all([
    mkdir(join(home, '.omp', 'agent'), { recursive: true }),
    mkdir(join(home, '.config', 'perch'), { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(join(root, 'sessions'), { recursive: true }),
  ]);

  const fakePerch = join(bin, 'fake-perch');
  await writeFile(fakePerch, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
  appendFileSync(process.env.MOCK_LOG, JSON.stringify({ args, stdin: Buffer.concat(chunks).toString('utf8') }) + '\\n');
  const st = existsSync(process.env.MOCK_STATE) ? JSON.parse(readFileSync(process.env.MOCK_STATE, 'utf8')) : { count: 0, live: [] };
  if (args[0] === 'start') {
    st.count += 1;
    const id = 'omp:bbbbbbbb-bbbb-4bbb-8bbb-' + String(st.count).padStart(12, '0');
    st.live.push(id);
    writeFileSync(process.env.MOCK_STATE, JSON.stringify(st));
    console.log(JSON.stringify({ id, provider: 'omp' }));
  } else if (args[0] === 'resume') {
    if (!st.live.includes(args[1])) st.live.push(args[1]);
    writeFileSync(process.env.MOCK_STATE, JSON.stringify(st));
    console.log(JSON.stringify({ id: args[1], provider: 'omp' }));
  } else if (args[0] === 'send') {
    if (!st.live.includes(args[1])) {
      console.log(JSON.stringify({ accepted: false }));
      console.error(JSON.stringify({ error: 'Session is closed: ' + args[1] }));
      process.exit(1);
    }
    console.log(JSON.stringify({ accepted: true }));
  } else if (args[0] === 'list') {
    console.log(JSON.stringify(st.live.map(id => ({ id, provider: 'omp', kind: 'session', status: 'idle', send: true, history: true, wait: true, close: true }))));
  } else if (args[0] === 'close') {
    st.live = st.live.filter(id => id !== args[1]);
    writeFileSync(process.env.MOCK_STATE, JSON.stringify(st));
    console.log(JSON.stringify({ id: args[1], closed: true }));
  } else {
    console.log(JSON.stringify({ id: args[1], status: 'completed' }));
  }
});
`, { mode: 0o755 });
  await chmod(fakePerch, 0o755);

  const prev = {
    HOME: process.env.HOME,
    PERCH_CONFIG_DIR: process.env.PERCH_CONFIG_DIR,
    PERCH_BIN: process.env.PERCH_BIN,
    MOCK_LOG: process.env.MOCK_LOG,
    MOCK_STATE: process.env.MOCK_STATE,
  };
  const handlers = new Map();
  const tools = new Map();
  const ctx = {
    mode: 'tui',
    cwd,
    agent: { kind: 'main', id: 'main' },
    sessionModes: { getState: () => ({ vibe: { status: 'inactive' } }) },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'reuse-main', getSessionFile: () => sessionFile, getBranch: () => [], getEntries: () => [] },
    hasUI: true,
    ui: { notify() {}, setStatus() {} },
  };
  t.after(async () => {
    await handlers.get('session_shutdown')?.({}, ctx).catch(() => {});
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rm(root, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.PERCH_CONFIG_DIR = join(home, '.config', 'perch');
  process.env.PERCH_BIN = fakePerch;
  process.env.MOCK_LOG = log;
  process.env.MOCK_STATE = state;

  extension({
    arktype: s => s,
    on: (ev, fn) => handlers.set(ev, fn),
    registerCommand() {},
    registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'Director',
    getActiveTools: () => ['perch', 'board'],
    setActiveTools: async () => {},
    appendEntry() {},
    sendMessage() {},
    sendUserMessage: async () => {},
  });
  await handlers.get('session_start')({}, ctx);

  const board = tools.get('board');
  const perch = tools.get('perch');
  const item1 = (await board.execute('c1', { op: 'create', title: 'Task 1', description: 'd1', criteria: 'c1' }, undefined, undefined, ctx)).details.item.id;
  const item2 = (await board.execute('c2', { op: 'create', title: 'Task 2', description: 'd2', criteria: 'c2' }, undefined, undefined, ctx)).details.item.id;

  const extractAccess = async workerId => {
    const logged = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
      .filter(c => c.args[0] === 'send' && c.args[1] === workerId).at(-1);
    const socket = /--socket (\S+)/.exec(logged?.stdin ?? '')?.[1]?.replace(/^'|'$/g, '');
    const token = /--token ([0-9a-f]{48})/.exec(logged?.stdin ?? '')?.[1];
    return { socket, token, stdin: logged?.stdin ?? '' };
  };
  const boardCmd = (access, ...args) => run(process.execPath, [cliPath, 'board', ...args, '--socket', access.socket, '--token', access.token]);

  // 1. 启动 worker 绑定 item1，提交并由独立 reviewer 审批关闭
  const started = await perch.execute('s1', { op: 'start', provider: 'omp', native: false, name: 'coder', item: item1, boardRole: 'execute', prompt: 'do task 1', notify: false }, undefined, undefined, ctx);
  const w1 = await extractAccess(started.details.id);
  await boardCmd(w1, 'submit', '--text', 'done task 1');
  const rev = await perch.execute('r1', { op: 'start', provider: 'omp', native: false, name: 'rev', item: item1, boardRole: 'review', prompt: 'review 1', notify: false }, undefined, undefined, ctx);
  const revAccess = await extractAccess(rev.details.id);
  await boardCmd(revAccess, 'approve', '--text', 'approved 1');

  // 2. 热复用同一 worker 绑定到 item2（通过 perch op=send 传 item + boardRole），worker 可直接更新 item2
  await perch.execute('s2', { op: 'send', id: 'coder', item: item2, boardRole: 'execute', text: 'now do task 2', notify: false }, undefined, undefined, ctx);
  const w2 = await extractAccess(started.details.id);
  assert.ok(w2.socket && w2.token, 'hot-reused worker send must include refreshed board access');
  assert.match(w2.stdin, new RegExp(item2));
  await boardCmd(w2, 'progress', '--text', 'working on task 2', '--handoff');

  // 3. 关闭 worker 后再发消息触发 autoResumed：即使旧 token 失效/重连，也能获得自动续期的新 token 并成功写 board
  await perch.execute('close-w', { op: 'close', id: 'coder' }, undefined, undefined, ctx);
  const resumed = await perch.execute('s3', { op: 'send', id: 'coder', text: 'continue task 2', notify: false }, undefined, undefined, ctx);
  assert.equal(resumed.details.autoResumed, true);
  assert.equal(resumed.details.boardItem, item2);
  const w3 = await extractAccess(started.details.id);
  assert.ok(w3.socket && w3.token, 'autoResumed worker must receive refreshed board access');
  assert.notEqual(w3.token, w2.token, 'autoResumed must mint a fresh board token');
  await boardCmd(w3, 'submit', '--text', 'done task 2 after autoResume');

  const store = new BoardStore(boardPath(sessionFile));
  t.after(() => store.close());
  assert.equal(store.snapshot().items.find(i => i.id === item2)?.state, 'awaiting_review');
});
