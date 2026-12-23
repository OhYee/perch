import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createNativeAdapter, macArgv, nativeReceiptDirectory, parseAgyTranscript, recordPaneLaunch } from '../adapters/agy-native.mjs';

const firstPid = 61401;
const secondPid = 61402;
const clue = pid => `agy:pid-${pid}`;
const uuids = ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'];
const transcriptPath = (home, uuid, app = 'antigravity', file = 'transcript.jsonl') =>
  join(home, '.gemini', app, 'brain', uuid, '.system_generated', 'logs', file);
const report = (f, uuid, title, extra = {}) => ({
  product: 'antigravity', version: '1.5.16', cwd: f.cwd,
  session_id: uuid, conversation_id: uuid, transcript_path: transcriptPath(f.home, uuid),
  conversation_title: title, agent_state: 'idle', pending_input_count: 0, tool_confirmation_pending: false,
  ...extra,
});
const hookPayload = (f, uuid, event, extra = {}) => ({
  conversationId: uuid,
  cwd: f.cwd,
  transcriptPath: transcriptPath(f.home, uuid, 'antigravity-cli', 'transcript_full.jsonl'),
  hookEventName: event,
  ...extra,
});

async function fixture(t, adapterOptions = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'perch-agy-native-')));
  const cwd = join(home, 'same work');
  const old = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  let receipts;
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (receipts) await rm(receipts, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(cwd);
  Object.assign(process.env, { HOME: home, XDG_STATE_HOME: join(home, 'state') });
  receipts = nativeReceiptDirectory();
  const executable = join(home, 'agy');
  const proc = (pid, extra = {}) => ({
    pid, ppid: 1, tty: `pts/${pid - firstPid + 7}`, argv: [executable], birth: `fixture-boot:${pid}`, cwd, isAgy: true, ...extra,
  });
  const rows = new Map();
  const queries = [];
  const beforeInspection = new Map();
  let source;
  let hookSource;
  const sent = [];
  let sendHandler;
  const api = createNativeAdapter({
    // 这里替换 OS 观察，不复制生产绑定或 transcript 校验的逻辑。
    async inspectProcesses(pid) {
      queries.push(pid);
      const before = beforeInspection.get(pid);
      if (before) {
        beforeInspection.delete(pid);
        await before();
      }
      return pid === undefined ? [...rows.values()] : [...rows.values()].filter(p => p.pid === pid);
    },
    async inspectStatusSource() { return source; },
    async inspectHookSource() { return hookSource; },
    async sendInput(request) {
      await request.confirm?.();
      sent.push({ pid: request.pid, mode: request.mode, text: request.text, enter: request.enter, lang: request.lang });
      if (sendHandler) return await sendHandler(request);
    },
    confirmTurnMs: 40,
    readTernAgents: async () => [],
    ...adapterOptions,
  });
  return {
    api, proc, rows, home, cwd, executable, queries, receipts, sent,
    onSendInput(fn) { sendHandler = fn; },
    beforeNextInspection(pid, fn) { beforeInspection.set(pid, fn); },
    async publish(pid, payload) {
      source = pid;
      try { return await api.recordNativeStatus(payload); }
      finally { source = undefined; }
    },
    async publishHook(pid, payload) {
      hookSource = pid;
      try { return await api.recordNativeHook(payload); }
      finally { hookSource = undefined; }
    },
  };
}

function assertClue(row, pid, cwd) {
  assert.equal(row.id, clue(pid));
  assert.equal(row.pid, pid);
  assert.equal(row.cwd, cwd);
  assert.equal(row.kind, 'process');
  assert.equal(row.title, null);
  assert.equal(row.status, 'unknown');
  assert.equal(row.send, false);
  assert.equal(row.history, false);
  assert.equal(row.wait, false);
  assert.equal(row.close, false);
}

test('native AGY role waits for its own SessionStart and wraps one long message', async t => {
  const f = await fixture(t, { paneForegroundPid: async () => firstPid });
  const token = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const keys = ['PERCH_NATIVE_ROLE_ID', 'PERCH_NATIVE_ROLE_NAME', 'PERCH_CONFIG_DIR', 'PI_CODING_AGENT_DIR'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  delete process.env.PERCH_NATIVE_ROLE_ID; delete process.env.PERCH_NATIVE_ROLE_NAME;
  Object.assign(process.env, { PERCH_CONFIG_DIR: join(f.home, 'no-config'), PI_CODING_AGENT_DIR: join(f.home, 'no-agent') });
  await mkdir(join(f.cwd, '.perch'));
  await writeFile(join(f.cwd, '.perch', 'config.yml'), 'roles:\n  coder:\n    provider: agy\n    constraints: role-scope\n');
  f.rows.set(firstPid, f.proc(firstPid));
  assert.equal(await recordPaneLaunch({ backend: 'tern', id: 'test-pane' }, { id: token, role: 'coder' }), token);
  let [row] = await f.api.listNative();
  await assert.rejects(f.api.sendNative(row, 'must wait for hook'), /role|handshake/i);
  await assert.rejects(f.api.inputNative(row, { mode: 'key', text: 'enter' }), /role|handshake|input.*unavailable/i);
  assert.equal(f.sent.length, 0);
  process.env.PERCH_NATIVE_ROLE_ID = token;
  process.env.PERCH_NATIVE_ROLE_NAME = 'coder';
  await f.publishHook(firstPid, hookPayload(f, uuids[0], 'SessionStart'));
  [row] = await f.api.listNative();
  await assert.rejects(f.api.inputNative(row, { mode: 'key', text: 'enter' }), /first message requires send/i);
  await assert.rejects(f.api.inputNative(row, { mode: 'text', text: 'draft', enter: false }), /first message requires send/i);
  f.onSendInput(async () => f.publishHook(firstPid, hookPayload(f, uuids[0], 'PreInvocation')));
  const alias = await f.api.lookupNative(row.id.replace(token, uuids[0]));
  assert.ok(alias);
  await f.api.sendNative(alias, 'x'.repeat(5000));
  const staged = /instructions in (.+)$/.exec(f.sent[0].text)?.[1];
  assert.ok(staged);
  const text = await readFile(staged, 'utf8');
  assert.equal(text.split('role-scope').length - 1, 1);
  assert.ok(text.endsWith('x'.repeat(5000)));
  await f.publishHook(firstPid, hookPayload(f, uuids[0], 'Stop', { fullyIdle: true }));
  await f.api.sendNative(row, 'follow-up');
  assert.equal(f.sent[1].text, 'follow-up');
});

// 使用临时 HOME、合成进程和假输入，建立一次可验证的原生岗位握手。
async function roleFixture(t, { hookToken, hookFirst = false, resume = false, sendInput } = {}) {
  const f = await fixture(t, { paneForegroundPid: async () => firstPid, ...(sendInput ? { sendInput } : {}) });
  const token = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const previous = Object.fromEntries(['PERCH_NATIVE_ROLE_ID', 'PERCH_NATIVE_ROLE_NAME', 'PERCH_CONFIG_DIR', 'PI_CODING_AGENT_DIR'].map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, { PERCH_CONFIG_DIR: join(f.home, 'no-config'), PI_CODING_AGENT_DIR: join(f.home, 'no-agent') });
  await mkdir(join(f.cwd, '.perch'));
  await writeFile(join(f.cwd, '.perch', 'config.yml'), 'roles:\n  coder:\n    provider: agy\n    constraints: role-scope\n');
  f.rows.set(firstPid, f.proc(firstPid));
  Object.assign(process.env, { PERCH_NATIVE_ROLE_ID: hookToken ?? token, PERCH_NATIVE_ROLE_NAME: 'coder' });
  if (hookFirst) await f.publishHook(firstPid, hookPayload(f, uuids[0], 'SessionStart'));
  await recordPaneLaunch({ backend: 'tern', id: 'role-pane' }, { id: token, role: 'coder', resume });
  if (!hookFirst) await f.publishHook(firstPid, hookPayload(f, uuids[0], 'SessionStart'));
  const [row] = await f.api.listNative();
  return { f, row, token };
}

test('native AGY role protects submit keys while preserving non-submit keys', async t => {
  await t.test('pending role', async t => {
    const { f, row } = await roleFixture(t);
    for (const text of ['enter', 'ctrl+enter', 'Ctrl+Enter']) {
      await assert.rejects(f.api.inputNative(row, { mode: 'key', text }), /first message requires send/i);
    }
    assert.equal(f.sent.length, 0);
    for (const text of ['escape', 'tab', 'backspace', 'up', 'down', 'left', 'right', 'ctrl+q']) {
      await f.api.inputNative(row, { mode: 'key', text });
    }
    assert.deepEqual(f.sent.map(entry => entry.text), ['escape', 'tab', 'backspace', 'up', 'down', 'left', 'right', 'ctrl+q']);
  });
  await t.test('consumed role', async t => {
    const { f, row } = await roleFixture(t);
    f.onSendInput(async () => f.publishHook(firstPid, hookPayload(f, uuids[0], 'PreInvocation')));
    await f.api.sendNative(row, 'first');
    await f.publishHook(firstPid, hookPayload(f, uuids[0], 'Stop', { fullyIdle: true }));
    f.onSendInput(undefined);
    await f.api.inputNative(row, { mode: 'key', text: 'ctrl+enter' });
    assert.equal(f.sent.at(-1).text, 'ctrl+enter');
    await assert.rejects(f.api.inputNative(row, { mode: 'key', text: 'escape' }), /unconfirmed/i);
  });
  await t.test('no role', async t => {
    const f = await fixture(t);
    f.rows.set(firstPid, f.proc(firstPid));
    await f.publishHook(firstPid, hookPayload(f, uuids[0], 'SessionStart'));
    const [row] = await f.api.listNative();
    await f.api.inputNative(row, { mode: 'key', text: 'ctrl+enter' });
    assert.equal(f.sent.at(-1).text, 'ctrl+enter');
    await assert.rejects(f.api.inputNative(row, { mode: 'key', text: 'escape' }), /unconfirmed/i);
  });
});

test('native AGY requires matching launch token and accepts a hook arriving before the pane receipt', async t => {
  await t.test('mismatched token', async t => {
    const { f, row } = await roleFixture(t, { hookToken: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
    await assert.rejects(f.api.sendNative(row, 'do not deliver'), /role|handshake/i);
    assert.equal(f.sent.length, 0);
  });
  await t.test('unverified resumed role', async t => {
    const { f, row } = await roleFixture(t, { resume: true });
    await assert.rejects(f.api.sendNative(row, 'do not guess'), /role|handshake/i);
    assert.equal(f.sent.length, 0);
  });
  await t.test('early hook', async t => {
    const { f, row } = await roleFixture(t, { hookFirst: true });
    f.onSendInput(async () => f.publishHook(firstPid, hookPayload(f, uuids[0], 'PreInvocation')));
    await f.api.sendNative(row, 'deliver once');
    assert.equal(f.sent.length, 1);
  });
});

test('native AGY role rejects a different conversation or process generation', async t => {
  await t.test('conversation switch', async t => {
    const { f, row } = await roleFixture(t);
    await sleep(5);
    await f.publishHook(firstPid, hookPayload(f, uuids[1], 'SessionStart'));
    await assert.rejects(f.api.sendNative(row, 'wrong conversation'), /role|handshake/i);
    assert.equal(f.sent.length, 0);
  });
  await t.test('generation change', async t => {
    const { f, row } = await roleFixture(t);
    f.rows.set(firstPid, f.proc(firstPid, { birth: 'replacement-generation' }));
    await assert.rejects(f.api.sendNative(row, 'wrong process'), /identity/i);
    assert.equal(f.sent.length, 0);
  });
});

test('native AGY role restores only known rejection and blocks unknown replay', async t => {
  await t.test('known rejection restores the role', async t => {
    const { f, row } = await roleFixture(t);
    f.onSendInput(async () => { throw Object.assign(new Error('rejected'), { deliveryUnknown: false }); });
    await assert.rejects(f.api.sendNative(row, 'first'), /rejected/);
    f.onSendInput(async () => f.publishHook(firstPid, hookPayload(f, uuids[0], 'PreInvocation')));
    await f.api.sendNative(row, 'retry');
    const staged = /instructions in (.+)$/.exec(f.sent[1].text)?.[1];
    const delivered = staged ? await readFile(staged, 'utf8') : f.sent[1].text;
    assert.equal(delivered.split('role-scope').length - 1, 1);
  });
  await t.test('unknown delivery blocks another send', async t => {
    const { f, row } = await roleFixture(t);
    f.onSendInput(async () => { throw Object.assign(new Error('unknown'), { deliveryUnknown: true }); });
    await assert.rejects(f.api.sendNative(row, 'first'), /unknown/);
    await assert.rejects(f.api.sendNative(row, 'retry'), /unconfirmed/i);
    assert.equal(f.sent.length, 1);
  });
});

test('native AGY role serializes simultaneous first sends', async t => {
  const { f, row } = await roleFixture(t);
  let entered, release;
  const inside = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.onSendInput(async () => { entered(); await gate; await f.publishHook(firstPid, hookPayload(f, uuids[0], 'PreInvocation')); });
  const first = f.api.sendNative(row, 'first');
  await inside;
  try { await assert.rejects(f.api.sendNative(row, 'second'), /busy/i); }
  finally { release(); }
  await first;
  assert.equal(f.sent.length, 1);
});

test('native AGY role rejects a conversation switch immediately before terminal write', async t => {
  let f, originalId;
  const written = [];
  const sendInput = async request => {
    await sleep(5);
    await f.publishHook(firstPid, hookPayload(f, uuids[1], 'SessionStart'));
    const replacement = await f.api.lookupNative(originalId);
    assert.ok(replacement);
    assert.equal(replacement.id, originalId);
    assert.equal(replacement._turnSeq, 0);
    assert.equal(replacement._transcriptPath, transcriptPath(f.home, uuids[1], 'antigravity-cli', 'transcript_full.jsonl'));
    try { await request.confirm(); }
    catch (error) { error.deliveryUnknown = false; throw error; }
    written.push(request.text);
  };
  const setup = await roleFixture(t, { sendInput });
  f = setup.f;
  originalId = setup.row.id;
  assert.equal(setup.row._turnSeq ?? 0, 0);
  await assert.rejects(f.api.sendNative(setup.row, 'do not deliver to replacement'), /identity|role|handshake/i);
  assert.deepEqual(written, []);
  const claim = JSON.parse(await readFile(join(f.receipts, `pane-${setup.token}.json`), 'utf8'));
  assert.equal(claim.roleState, 'pending', 'confirmed pre-write rejection restores pending role');
});

test('native AGY role refuses launch fallback when hook evidence disappears before write', async t => {
  let f;
  const written = [];
  const sendInput = async request => {
    await unlink(join(f.receipts, `pid-${firstPid}.json`));
    try { await request.confirm(); }
    catch (error) { error.deliveryUnknown = false; throw error; }
    written.push(request.text);
  };
  const setup = await roleFixture(t, { sendInput });
  f = setup.f;
  await assert.rejects(f.api.sendNative(setup.row, 'do not deliver without hook'), /identity|role|handshake/i);
  assert.deepEqual(written, []);
  const claim = JSON.parse(await readFile(join(f.receipts, `pane-${setup.token}.json`), 'utf8'));
  assert.equal(claim.roleState, 'pending');
});

test('native AGY role marks partial delivery unknown when conversation changes before Enter', async t => {
  let f;
  const written = [];
  const sendInput = async request => {
    await request.confirm();
    written.push('text');
    await sleep(5);
    await f.publishHook(firstPid, hookPayload(f, uuids[1], 'SessionStart'));
    try { await request.confirm(); }
    catch (error) { error.deliveryUnknown = true; throw error; }
    written.push('enter');
  };
  const setup = await roleFixture(t, { sendInput });
  f = setup.f;
  await assert.rejects(f.api.sendNative(setup.row, 'partially delivered'), error => error.deliveryUnknown === true);
  assert.deepEqual(written, ['text']);
  const claim = JSON.parse(await readFile(join(f.receipts, `pane-${setup.token}.json`), 'utf8'));
  assert.equal(claim.roleState, 'consumed');
  await assert.rejects(f.api.sendNative(setup.row, 'do not repeat'), /unconfirmed/i);
});

test('AGY keeps same-directory interactive TUI clues separate and ignores noninteractive or false identities', async t => {
  const f = await fixture(t);
  const initial = 'fixture-initial-prompt-not-a-title';
  f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, `--prompt-interactive=${initial}`] }));
  f.rows.set(secondPid, f.proc(secondPid));
  const excluded = [
    { argv: [f.executable, 'acp'] },
    { argv: [f.executable, 'worker'] },
    { argv: [f.executable, '-p', 'query'] },
    { argv: [f.executable, '--print=query'] },
    { argv: [f.executable, '--prompt', 'query'] },
    { argv: [f.executable, '--remote-control'] },
    { argv: [f.executable, '--version'] },
    { argv: [f.executable, '--help'] },
    { argv: [f.executable, '--model'] },
    { isAgy: false, argv: [f.executable, '--model', 'fixture'] },
    { tty: '?' },
    { birth: '' },
  ];
  excluded.forEach((extra, i) => f.rows.set(secondPid + 10 + i, f.proc(secondPid + 10 + i, extra)));
  const rows = await f.api.listNative();
  assert.deepEqual(rows.map(row => row.pid), [firstPid, secondPid]);
  for (const row of rows) assertClue(row, row.pid, f.cwd);
  assert.ok(!JSON.stringify(rows).includes(initial));
});

test('AGY macOS flattened argv rejects ambiguous prompt or path values for both discovery and callbacks', async t => {
  const f = await fixture(t);
  const executable = join(f.home, 'AGY install', 'agy');
  const names = [executable, 'agy'];
  const ambiguous = [
    `${executable} -i Summarize this repo`,
    `${executable} --settings /synthetic/with spaces/settings.json`,
    `${executable} --prompt-interactive=summary --print`,
  ];
  f.rows.set(firstPid, f.proc(firstPid, { argv: macArgv(`${executable} --prompt-interactive=Summary`, names) }));
  for (const [i, args] of ambiguous.entries()) {
    const pid = secondPid + i;
    f.rows.set(pid, f.proc(pid, { argv: macArgv(args, names) }));
    await assert.rejects(f.publish(pid, report(f, uuids[0], 'Ambiguous')), /callback refused/i);
  }
  const rows = await f.api.listNative();
  assert.equal(rows.length, 1);
  assertClue(rows[0], firstPid, f.cwd);
  await assert.rejects(lstat(f.receipts), { code: 'ENOENT' });
  assert.equal(await f.publish(firstPid, report(f, uuids[0], 'Unambiguous')), 'Perch: AGY conversation observed');
});

test('AGY macOS equals-form values keep internal spaces and the hook accepts that TUI', async t => {
  const f = await fixture(t);
  const executable = join(f.home, 'AGY install', 'agy');
  const names = [executable, 'agy'];
  const prompt = '请总结 这个 仓库';
  const argv = macArgv(`${executable} --dangerously-skip-permissions --prompt-interactive=${prompt}`, names);
  assert.deepEqual(argv, [executable, '--dangerously-skip-permissions', `--prompt-interactive=${prompt}`]);
  f.rows.set(firstPid, f.proc(firstPid, { argv }));
  const started = await f.publishHook(firstPid, hookPayload(f, uuids[0], 'SessionStart', { lastUserInput: prompt }));
  assert.equal(started.conversation, uuids[0]);
  const [row] = await f.api.listNative();
  assert.equal(row.kind, 'session');
  assert.equal(row.send, true);
  assert.equal(row.pid, firstPid);
});

test('AGY macOS argv does not swallow an unknown short flag into --log-file', async t => {
  const f = await fixture(t);
  const executable = join(f.home, 'AGY install', 'agy');
  const names = [executable, 'agy'];
  const prompt = '请只回复 一个 字';
  assert.deepEqual(macArgv(`${executable} --prompt-interactive=${prompt}`, names), [executable, `--prompt-interactive=${prompt}`]);
  assert.deepEqual(macArgv(`${executable} --log-file=x -p query`, names), [executable, '--log-file=x', '-p', 'query']);
  f.rows.set(firstPid, f.proc(firstPid, { argv: macArgv(`${executable} --prompt-interactive=${prompt}`, names) }));
  f.rows.set(secondPid, f.proc(secondPid, { argv: macArgv(`${executable} --log-file=x -p query`, names) }));
  const rows = await f.api.listNative();
  assert.deepEqual(rows.map(row => row.pid), [firstPid]);
});

test('AGY macOS argv does not swallow a spaced path into --log-file', async t => {
  const f = await fixture(t);
  const executable = join(f.home, 'AGY install', 'agy');
  const names = [executable, 'agy'];
  assert.deepEqual(
    macArgv(`${executable} --log-file=x /with spaces/settings.json`, names),
    [executable, '--log-file=x', '/with', 'spaces/settings.json'],
  );
  f.rows.set(firstPid, f.proc(firstPid, { argv: macArgv(`${executable} --log-file=x /with spaces/settings.json`, names) }));
  assert.deepEqual(await f.api.listNative(), []);
});



test('AGY registers only the pane process perch opened and send reaches it without a prompt', async t => {
  const f = await fixture(t, {
    async paneForegroundPid(pane) {
      return pane?.backend === 'tern' && pane.id === 'block-7' ? firstPid : undefined;
    },
  });
  f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, '--dangerously-skip-permissions'] }));
  f.rows.set(secondPid, f.proc(secondPid, { argv: [f.executable, '--dangerously-skip-permissions'] }));
  const acpPid = secondPid + 1;
  f.rows.set(acpPid, f.proc(acpPid, { tty: '?', argv: [f.executable, 'acp'] }));
  const token = uuids[2];
  await mkdir(f.receipts, { recursive: true, mode: 0o700 });
  await chmod(f.receipts, 0o700);
  const claimPath = join(f.receipts, `pane-${token}.json`);
  await writeFile(claimPath, JSON.stringify({ version: 1, token, backend: 'tern', pane: 'block-7', createdAt: Date.now() }), { mode: 0o600 });
  await chmod(claimPath, 0o600);
  const rows = await f.api.listNative();
  const launched = rows.find(row => row.pid === firstPid);
  const other = rows.find(row => row.pid === secondPid);
  assert.equal(launched.kind, 'session');
  assert.equal(launched.send, true);
  assert.equal(launched._nativeSource, 'launch');
  assert.equal(other.kind, 'process');
  assert.equal(other.send, false);
  assert.equal(rows.some(row => row.pid === acpPid && row.send === true), false);
  await f.api.sendNative(launched, '你好 世界');
  assert.deepEqual(f.sent.at(-1), { pid: firstPid, mode: 'text', text: '你好 世界', enter: true, lang: 'en' });
});

test('AGY waits for the hook to take over the launched session', async t => {
  const f = await fixture(t, { async paneForegroundPid() { return firstPid; } });
  f.rows.set(firstPid, f.proc(firstPid));
  await mkdir(f.receipts, { recursive: true, mode: 0o700 });
  const token = uuids[2];
  await writeFile(join(f.receipts, `pane-${token}.json`), JSON.stringify({
    version: 1, token, backend: 'tern', pane: 'block-7', createdAt: Date.now(),
  }), { mode: 0o600 });
  const [launched] = await f.api.listNative();
  assert.equal(launched._nativeSource, 'launch');
  const notReady = await f.api.waitNative(launched, 0);
  assert.equal(notReady.status, 'timeout');
  assert.match(notReady.error, /monitoring is not ready/i);
  assert.equal(notReady.reason, 'monitor_not_ready');
  const waiting = f.api.waitNative(launched, 2000);
  await sleep(50);
  await f.publishHook(firstPid, hookPayload(f, uuids[0], 'Stop'));
  assert.deepEqual(await waiting, { status: 'completed' });
  f.rows.delete(firstPid);
  assert.deepEqual(await f.api.waitNative(launched, 0), { status: 'interrupted', error: 'Antigravity CLI stopped unexpectedly' });
});


test('AGY targeted clue lookup does not infer a conversation from a PID and drops exited processes', async t => {
  const f = await fixture(t);
  f.rows.set(firstPid, f.proc(firstPid));
  f.rows.set(secondPid, f.proc(secondPid));
  assertClue(await f.api.lookupNative(clue(firstPid)), firstPid, f.cwd);
  assert.ok(f.queries.length > 0 && f.queries.every(pid => pid === firstPid));
  f.rows.delete(firstPid);
  assert.equal(await f.api.lookupNative(clue(firstPid)), undefined);
  assertClue(await f.api.lookupNative(clue(secondPid)), secondPid, f.cwd);
  f.rows.set(firstPid, f.proc(firstPid, { tty: 'pts/19', birth: 'fixture-reused-pid' }));
  assertClue(await f.api.lookupNative(clue(firstPid)), firstPid, f.cwd);
  assert.equal(await f.api.lookupNative('agy:native-invalid'), undefined);
});

test('AGY ignores archived transcripts and cannot bind a live TUI from a self-reported status line', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  const transcript = transcriptPath(f.home, uuid);
  const hidden = 'fixture-archived-transcript-not-a-live-message';
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(transcript, `${JSON.stringify({ role: 'assistant', text: hidden })}\n`);
  assert.deepEqual(await f.api.listNative(), []);
  const before = (await readdir(f.home, { recursive: true })).sort();

  f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, '--conversation', uuid] }));
  f.rows.set(secondPid, f.proc(secondPid));
  const forged = report(f, uuid, hidden, { pid: firstPid });
  await assert.rejects(async () => f.api.recordNativeStatus(forged), error => {
    assert.match(error.message, /callback refused/i);
    assert.ok(!error.message.includes(hidden) && !error.message.includes(transcript));
    return true;
  });
  for (const row of await f.api.listNative()) assertClue(row, row.pid, f.cwd);
  assert.deepEqual((await readdir(f.home, { recursive: true })).sort(), before);
  await assert.rejects(lstat(f.receipts), { code: 'ENOENT' });
  assert.equal(await f.api.lookupNative(`agy:native-fixture-${uuid}`), undefined);
  const row = await f.api.lookupNative(clue(firstPid));
  await assert.rejects(async () => f.api.historyNative(row, 20), /transcript|history/i);
  for (const action of [
    { mode: 'text', text: 'fixture text', enter: false },
    { mode: 'text', text: 'fixture text', enter: true },
    { mode: 'key', text: 'Enter', enter: false },
    { mode: 'key', text: 'Escape', enter: false },
  ]) await assert.rejects(async () => f.api.confirmNativeTui(row, action), /cannot|unavailable|could not/i);
  f.rows.delete(firstPid);
  assert.equal(await f.api.lookupNative(clue(firstPid)), undefined);
  assertClue(await f.api.lookupNative(clue(secondPid)), secondPid, f.cwd);
});

// 状态行没有闲置心跳；测试仅在对应查询期间注入新的合成报告。
async function duringReports(f, query, reports) {
  const result = query();
  const publishing = (async () => {
    await sleep(25);
    for (const [pid, payload] of reports) await f.publish(pid, payload);
  })();
  return (await Promise.all([result, publishing]))[0];
}

function assertBound(row, pid, uuid, title) {
  assert.match(row.id, /^agy:native-/);
  assert.ok(row.id.endsWith(`-${uuid}`));
  assert.equal(row.pid, pid);
  assert.equal(row.kind, 'session');
  assert.equal(row.title, title);
  assert.equal(row.status, 'idle');
  assert.deepEqual([row.send, row.history, row.wait, row.close], [false, false, false, false]);
}

function advanceReportClock(t) {
  // 用单调推进的测试时间控制报告和查询时序，不依赖 sleep 或文件 mtime 粒度。
  let now = Date.now() - 60_000;
  t.mock.method(Date, 'now', () => now);
  return () => { now += 10; };
}

test('AGY counts a report written during the first process inspection as fresh', async t => {
  const f = await fixture(t);
  const advance = advanceReportClock(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid));
  await f.publish(firstPid, report(f, uuid, 'Before query'));

  f.beforeNextInspection(undefined, async () => {
    advance();
    await f.publish(firstPid, report(f, uuid, 'During list inspection'));
  });
  const [listed] = await f.api.listNative();
  assertBound(listed, firstPid, uuid, 'During list inspection');

  f.beforeNextInspection(firstPid, async () => {
    advance();
    await f.publish(firstPid, report(f, uuid, 'During targeted inspection'));
  });
  const found = await f.api.lookupNative(listed.id);
  assertBound(found, firstPid, uuid, 'During targeted inspection');
  assert.equal(found.id, listed.id);

  // 下一次查询的开始时间等于上一份报告；旧报告不能重新授权绑定。
  assert.equal(await f.api.lookupNative(listed.id), undefined);
});

test('AGY targeted lookup accepts a later report only for the same conversation and live generation', async t => {
  const f = await fixture(t);
  const advance = advanceReportClock(t);
  const [uuid, switched] = uuids;
  f.rows.set(firstPid, f.proc(firstPid));
  f.rows.set(secondPid, f.proc(secondPid));
  await f.publish(firstPid, report(f, uuid, 'Seed target'));
  await f.publish(secondPid, report(f, uuid, 'Other claimant'));
  const { generation } = JSON.parse(await readFile(join(f.receipts, `pid-${firstPid}.json`), 'utf8'));
  const id = `agy:native-${firstPid}.${generation}-${uuid}`;

  const publish = async (conversation, title) => {
    advance();
    await f.publish(firstPid, report(f, conversation, title));
  };
  const lookupWithRefresh = payload => {
    f.beforeNextInspection(firstPid, async () => {
      await publish(uuid, 'During the initial inspection');
      f.beforeNextInspection(firstPid, () => publish(uuid, 'During revalidation'));
    });
    // 精确复核残留的重复声明时，另一个状态行回调恰好更新目标收据。
    f.beforeNextInspection(secondPid, payload);
    return f.api.lookupNative(id);
  };
  assert.equal(await lookupWithRefresh(() => publish(uuid, 'During live duplicate check')), undefined);
  f.rows.delete(secondPid);
  const latest = await lookupWithRefresh(() => publish(uuid, 'During duplicate check'));
  assertBound(latest, firstPid, uuid, 'During duplicate check');
  assert.equal(latest.id, id);
  assert.equal(await lookupWithRefresh(() => publish(switched, 'Switched during duplicate check')), undefined);
  assert.equal(await lookupWithRefresh(async () => {
    f.rows.set(firstPid, f.proc(firstPid, { birth: 'reused during duplicate check' }));
    await publish(uuid, 'Same conversation, different process generation');
  }), undefined);
});

test('AGY fresh verified reports bind same-cwd twins independently but do not grant history or input', async t => {
  const f = await fixture(t);
  f.rows.set(firstPid, f.proc(firstPid));
  f.rows.set(secondPid, f.proc(secondPid));
  const [first, second] = uuids;
  const privateField = 'fixture-quota-and-identity-must-not-persist';
  const reports = [
    [firstPid, report(f, first, 'First conversation', { user_email: privateField, quota: { token: privateField } })],
    [secondPid, report(f, second, 'Second conversation')],
  ];
  for (const [pid, payload] of reports) {
    const rendered = await f.publish(pid, payload);
    assert.equal(typeof rendered, 'string');
    assert.ok(!rendered.includes('\n') && !rendered.includes(privateField));
  }
  const listed = await duringReports(f, () => f.api.listNative(), reports);
  assert.equal(listed.length, 2);
  const registry = await lstat(f.receipts);
  assert.equal(registry.isDirectory(), true);
  assert.equal(registry.mode & 0o777, 0o700);
  assert.equal(registry.uid, process.getuid());
  for (const pid of [firstPid, secondPid]) {
    const path = join(f.receipts, `pid-${pid}.json`);
    const file = await lstat(path);
    assert.equal(file.isFile(), true);
    assert.equal(file.mode & 0o777, 0o600);
    assert.equal(file.uid, process.getuid());
    assert.ok(!(await readFile(path, 'utf8')).includes(privateField));
  }
  const a = listed.find(row => row.pid === firstPid);
  const b = listed.find(row => row.pid === secondPid);
  assertBound(a, firstPid, first, 'First conversation');
  assertBound(b, secondPid, second, 'Second conversation');
  assert.notEqual(a.id, b.id);
  assert.ok(!JSON.stringify(listed).includes(privateField));
  const target = await duringReports(f, () => f.api.lookupNative(a.id), reports);
  assert.equal(target.id, a.id);
  await assert.rejects(async () => f.api.historyNative(target, 20), /transcript|history/i);
  for (const action of [
    { mode: 'text', text: 'text', enter: false },
    { mode: 'text', text: 'text', enter: true },
    { mode: 'key', text: 'Enter', enter: false },
    { mode: 'key', text: 'Escape', enter: false },
  ]) {
    await assert.rejects(async () => f.api.confirmNativeTui(target, action), /status line|editor|unavailable/i);
  }
  const stale = await f.api.listNative();
  assert.deepEqual(stale.map(row => row.id).sort(), [clue(firstPid), clue(secondPid)]);
  assert.equal(await f.api.lookupNative(a.id), undefined);
});

test('AGY old conversation and process-generation handles never survive a switch, duplicate claim, or PID reuse', async t => {
  const f = await fixture(t);
  const [first, second, switched] = uuids;
  f.rows.set(firstPid, f.proc(firstPid));
  f.rows.set(secondPid, f.proc(secondPid));
  const firstStatus = report(f, first, 'Before switch');
  const secondStatus = report(f, second, 'Other terminal');
  const switchedStatus = report(f, switched, 'After switch');
  await f.publish(firstPid, firstStatus);
  await f.publish(secondPid, secondStatus);
  const findFirst = async () => (await f.api.listNative()).find(row => row.pid === firstPid);
  const before = await duringReports(f, findFirst, [[firstPid, firstStatus], [secondPid, secondStatus]]);
  assertBound(before, firstPid, first, 'Before switch');

  await f.publish(firstPid, switchedStatus);
  const after = await duringReports(f, findFirst, [[firstPid, switchedStatus], [secondPid, secondStatus]]);
  assertBound(after, firstPid, switched, 'After switch');
  assert.notEqual(after.id, before.id);
  assert.equal(await duringReports(f, () => f.api.lookupNative(before.id), [[firstPid, switchedStatus]]), undefined);

  const duplicate = [[firstPid, switchedStatus], [secondPid, switchedStatus]];
  await f.publish(secondPid, switchedStatus);
  const conflicting = await duringReports(f, () => f.api.listNative(), duplicate);
  assert.deepEqual(conflicting.map(row => row.id).sort(), [clue(firstPid), clue(secondPid)]);
  assert.equal(await duringReports(f, () => f.api.lookupNative(after.id), duplicate), undefined);

  f.rows.delete(secondPid);
  f.rows.set(firstPid, f.proc(firstPid, { birth: 'different-process-generation', tty: 'pts/43' }));
  assert.equal(await f.api.lookupNative(after.id), undefined);
  assertClue(await f.api.lookupNative(clue(firstPid)), firstPid, f.cwd);
  await f.publish(firstPid, switchedStatus);
  const reused = await duringReports(f, findFirst, [[firstPid, switchedStatus]]);
  assertBound(reused, firstPid, switched, 'After switch');
  assert.notEqual(reused.id, after.id);
  assert.equal(await duringReports(f, () => f.api.lookupNative(after.id), [[firstPid, switchedStatus]]), undefined);
  assert.equal(await f.api.lookupNative(clue(secondPid)), undefined);
});

test('AGY rejects malformed verified reports instead of binding their conversation or transcript paths', async t => {
  const f = await fixture(t);
  f.rows.set(firstPid, f.proc(firstPid));
  const [first, other] = uuids;
  const location = join(f.receipts, `pid-${firstPid}.json`);
  for (const fields of [
    { conversation_id: '' }, { session_id: other }, { cwd: dirname(f.cwd) },
    { transcript_path: transcriptPath(f.home, other) }, { transcript_path: join(f.home, 'untrusted.jsonl') },
    { version: 'unknown' }, { product: 'other' },
  ]) {
    await f.publish(firstPid, report(f, first, 'Initially verified'));
    const previous = await readFile(location, 'utf8');
    await f.publish(firstPid, report(f, first, 'Must not bind', fields)).catch(error => {
      assert.doesNotMatch(error.message, /Must not bind|untrusted\.jsonl/);
    });
    const invalidated = await readFile(location, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    assert.notEqual(invalidated, previous);
    assert.ok(!String(invalidated).includes('Must not bind'));
    const [row] = await f.api.listNative();
    assertClue(row, firstPid, f.cwd);
  }
});

test('AGY does not follow a substituted receipt symlink when refreshing a native report', async t => {
  const f = await fixture(t);
  f.rows.set(firstPid, f.proc(firstPid));
  const payload = report(f, uuids[0], 'Existing binding');
  await f.publish(firstPid, payload);
  const path = join(f.receipts, `pid-${firstPid}.json`);
  const target = join(f.home, 'external-receipt');
  const before = await readFile(path, 'utf8');
  await writeFile(target, before, { mode: 0o600 });
  await unlink(path);
  await symlink(target, path);
  await assert.rejects(f.publish(firstPid, { ...payload, conversation_title: 'No overwrite' }), /storage|register|receipt/i);
  assert.equal(await readFile(target, 'utf8'), before);
  assert.equal((await lstat(path)).isSymbolicLink(), true);
  const [row] = await f.api.listNative();
  assertClue(row, firstPid, f.cwd);
});

test('parseAgyTranscript extracts explicit user requests and visible assistant responses only', () => {
  const raw = [
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: '<USER_REQUEST>\nHello AGY\nSecond line\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', thinking: 'internal thought', tool_calls: [{ name: 'run_command' }] }),
    JSON.stringify({ type: 'GENERIC', content: 'tool stdout should be skipped' }),
    JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'system log should be skipped' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Done! Here is the answer.' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Plain follow-up' }),
    'not valid json',
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Second reply' }),
  ].join('\n');
  assert.deepEqual(parseAgyTranscript(raw, Infinity), [
    { role: 'user', text: 'Hello AGY\nSecond line' },
    { role: 'assistant', text: 'Done! Here is the answer.' },
    { role: 'user', text: 'Plain follow-up' },
    { role: 'assistant', text: 'Second reply' },
  ]);
  assert.deepEqual(parseAgyTranscript(raw, 2), [
    { role: 'user', text: 'Plain follow-up' },
    { role: 'assistant', text: 'Second reply' },
  ]);
});

test('AGY hook plugin binds idle native TUI sessions including --dangerously-skip-permissions, reads transcript history, and waits', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, '--dangerously-skip-permissions', '--model', 'gemini-4-neon'] }));

  // Forged hook without verified parent process must be refused
  await assert.rejects(() => f.api.recordNativeHook(hookPayload(f, uuid, 'SessionStart')), /hook callback refused/i);

  // SessionStart binds the session persistently across idle periods
  const started = await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  assert.deepEqual(started, { conversation: uuid, status: 'idle' });

  const [listed] = await f.api.listNative();
  assert.equal(listed.kind, 'session');
  assert.equal(listed.pid, firstPid);
  assert.equal(listed.status, 'idle');
  assert.equal(listed.history, true);
  assert.equal(listed.historyMode, 'persisted');
  assert.equal(listed.wait, true);
  assert.equal(listed.send, true);
  assert.equal(listed.sendReason, undefined);
  assert.ok(listed.id.endsWith(`-${uuid}`));

  // Before transcript exists on disk, history returns []
  assert.deepEqual(await f.api.historyNative(listed, 20), []);

  // Write transcript_full.jsonl and verify history reads visible messages
  const path = transcriptPath(f.home, uuid, 'antigravity-cli', 'transcript_full.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nCheck repo\n</USER_REQUEST>' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Repo looks good.' }),
  ].join('\n') + '\n', { mode: 0o600 });
  assert.deepEqual(await f.api.historyNative(listed, 10), [
    { role: 'user', text: 'Check repo' },
    { role: 'assistant', text: 'Repo looks good.' },
  ]);

  // SessionStart with lastUserInput immediately marks running (prevents premature wait completion)
  const withPrompt = await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart', { lastUserInput: 'Initial task' }));
  assert.deepEqual(withPrompt, { conversation: uuid, status: 'running' });
  assert.deepEqual(await f.api.waitNative(listed, 0), { status: 'timeout' });

  // PreInvocation marks running and increments turnSeq; waitNative times out on 0ms, then completes on Stop
  await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { invocationNum: 1 }));
  const running = await f.api.lookupNative(listed.id);
  assert.equal(running.status, 'running');
  assert.equal(running._turnSeq, 1);
  assert.deepEqual(await f.api.waitNative(running, 0), { status: 'timeout' });

  const waiting = f.api.waitNative(running, 3000);
  await sleep(30);
  await f.publishHook(firstPid, hookPayload(f, uuid, 'Stop', { fullyIdle: false }));
  await sleep(30);
  await f.publishHook(firstPid, hookPayload(f, uuid, 'Stop', { fullyIdle: true }));
  assert.deepEqual(await waiting, { status: 'completed' });

  // Process exit causes waitNative to return interrupted
  await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { invocationNum: 2 }));
  const runningAgain = await f.api.lookupNative(listed.id);
  const interrupted = f.api.waitNative(runningAgain, 3000);
  await sleep(30);
  f.rows.delete(firstPid);
  const result = await interrupted;
  assert.equal(result.status, 'interrupted');
});

test('AGY hook rejects untrusted transcript paths and mismatched cwd', async t => {
  const f = await fixture(t);
  const [first, other] = uuids;
  f.rows.set(firstPid, f.proc(firstPid));
  for (const extra of [
    { transcriptPath: transcriptPath(f.home, other, 'antigravity-cli') },
    { transcriptPath: join(f.home, 'untrusted.jsonl') },
    { cwd: dirname(f.cwd) },
    { hookEventName: 'UnknownEvent' },
  ]) {
    await f.publishHook(firstPid, hookPayload(f, first, 'SessionStart'));
    const invalid = await f.publishHook(firstPid, hookPayload(f, first, 'PreInvocation', extra));
    assert.deepEqual(invalid, { conversation: null, status: 'unknown' });
    const [row] = await f.api.listNative();
    assertClue(row, firstPid, f.cwd);
  }
});

test('AGY hook-backed native sessions support confirmNativeTui and sendNative for short and multiline prompts', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  const [session] = await f.api.listNative();

  // Idle hook session confirms safely for text + enter
  const confirmed = await f.api.confirmNativeTui(session, { mode: 'text', text: 'hello', enter: true });
  assert.equal(confirmed.id, session.id);

  // Short single-line send injects directly and detects PreInvocation
  f.onSendInput(async () => {
    await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { invocationNum: 1 }));
  });
  await f.api.sendNative(session, 'Summarize git status', { lang: 'zh' });
  assert.deepEqual(f.sent.at(-1), { pid: firstPid, mode: 'text', text: 'Summarize git status', enter: true, lang: 'zh' });

  // While running, enter and sendNative are rejected before terminal delivery
  await assert.rejects(() => f.api.confirmNativeTui(session, { mode: 'text', text: 'x', enter: true }), /busy or blocked/i);
  await assert.rejects(() => f.api.sendNative(session, 'Another prompt'), /busy/i);
  // Key without enter (e.g. Escape) is still allowed during running
  await f.api.confirmNativeTui(session, { mode: 'key', text: 'Escape', enter: false });

  // After Stop(fullyIdle: true), multiline prompt stages a private 0600 file and sends single-line reference
  await f.publishHook(firstPid, hookPayload(f, uuid, 'Stop', { fullyIdle: true }));
  f.onSendInput(null);
  const multiline = 'Line 1\nLine 2\nCheck all tests';
  await f.api.sendNative(session, multiline);
  const last = f.sent.at(-1);
  assert.equal(last.enter, true);
  const match = /^Read and follow the complete instructions in (.+)$/.exec(last.text);
  assert.ok(match, `expected staged file instruction, got: ${last.text}`);
  const stagedPath = match[1];
  const stagedStat = await lstat(stagedPath);
  assert.equal(stagedStat.isFile(), true);
  assert.equal(stagedStat.mode & 0o777, 0o600);
  assert.equal(await readFile(stagedPath, 'utf8'), multiline);

  // Partial terminal failure propagates deliveryUnknown
  f.onSendInput(async () => {
    const err = new Error('partial write');
    err.deliveryUnknown = true;
    throw err;
  });
  await assert.rejects(() => f.api.sendNative(session, 'Check again'), err => err.deliveryUnknown === true);
});

test('AGY ACP hook identifies a non-TTY session without granting terminal input', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));

  await assert.rejects(() => f.api.recordNativeHook(hookPayload(f, uuid, 'SessionStart')), /hook callback refused/i);
  assert.deepEqual(await f.api.listNative(), []);
  assert.deepEqual(await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart')), { conversation: uuid, status: 'idle' });
  const [session] = await f.api.listNative();
  assert.equal(session.kind, 'session');
  assert.equal(session.pid, firstPid);
  assert.ok(session.id.endsWith(`-${uuid}`));
  assert.equal(session.history, false);
  assert.equal(session.wait, false);
  assert.equal(session.send, false);
  assert.equal(session.close, false);
  await assert.rejects(() => f.api.historyNative(session), /unavailable/i);
  await assert.rejects(() => f.api.historyNative({ ...session, _nativeSource: 'hook' }), /unavailable/i);
  assert.equal(session.status, 'unknown');
  await assert.rejects(() => f.api.waitNative(session, 0), /unavailable/i);
  await assert.rejects(() => f.api.confirmNativeTui(session, { mode: 'text', text: 'hello', enter: true }), /unavailable|cannot/i);
  await assert.rejects(() => f.api.sendNative(session, 'hello'), /unavailable|report.only|cannot/i);
  assert.deepEqual(f.sent, []);
});

test('AGY ACP titles use matching metadata only when hook title is absent', async t => {
  const f = await fixture(t);
  const [first, second, third] = uuids;
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));
  const cache = join(f.home, '.gemini', 'antigravity-cli', 'cache');
  await mkdir(cache, { recursive: true });
  const metadata = join(cache, 'conversation_metadata.json');
  const save = conversations => writeFile(metadata, JSON.stringify({ conversations }));
  await save({
    [first]: { summary: { ID: first, Title: 'First title', Preview: 'not a title' } },
    [second]: { summary: { ID: third, Title: 'Wrong conversation' } },
    [third]: { summary: { ID: third, Title: 'Third title' } },
  });
  await f.publishHook(firstPid, hookPayload(f, first, 'SessionStart'));
  await f.publishHook(firstPid, hookPayload(f, second, 'SessionStart'));
  await f.publishHook(firstPid, hookPayload(f, third, 'SessionStart', { conversationTitle: 'Hook title' }));
  const sessions = await f.api.listNative();
  const byUuid = uuid => sessions.find(row => row.id.endsWith(`-${uuid}`));
  assert.equal(byUuid(first).title, 'First title');
  assert.equal(byUuid(second).title, null);
  assert.equal(byUuid(third).title, 'Hook title');
  assert.equal((await f.api.lookupNative(byUuid(first).id)).title, 'First title');
  await save({ [second]: { summary: { ID: second, Title: 'Other title' } } });
  assert.equal((await f.api.lookupNative(byUuid(first).id)).title, null);
  const tuiId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  await save({ [tuiId]: { summary: { ID: tuiId, Title: 'ACP metadata title' } } });
  f.rows.set(secondPid, f.proc(secondPid));
  await f.publishHook(secondPid, hookPayload(f, tuiId, 'SessionStart'));
  const tui = (await f.api.listNative()).find(row => row.pid === secondPid);
  assert.equal(tui.title, null);
  await unlink(metadata);
  assert.equal((await f.api.lookupNative(byUuid(first).id)).title, null);
});

test('AGY ACP ignores untrusted or invalid title metadata', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  const cache = join(f.home, '.gemini', 'antigravity-cli', 'cache');
  await mkdir(cache, { recursive: true });
  const metadata = join(cache, 'conversation_metadata.json');
  const valid = JSON.stringify({ conversations: { [uuid]: { summary: { ID: uuid, Title: 'Synthetic title' } } } });
  const title = async () => (await f.api.listNative())[0].title;
  await writeFile(metadata, valid);
  assert.equal(await title(), 'Synthetic title');
  for (const content of ['{', JSON.stringify({ conversations: { [uuid]: { summary: { ID: uuid, Title: 'bad\u001btitle' } } } }), 'x'.repeat(8 * 1024 * 1024 + 1)]) {
    await writeFile(metadata, content);
    assert.equal(await title(), null);
  }
  await writeFile(metadata, valid);
  await chmod(metadata, 0o666);
  assert.equal(await title(), null);
  await chmod(metadata, 0o600);
  await link(metadata, join(f.home, 'hard-link.json'));
  assert.equal(await title(), null);
  await unlink(join(f.home, 'hard-link.json'));
  await chmod(cache, 0o777);
  assert.equal(await title(), null);
  await chmod(cache, 0o700);
  await unlink(metadata);
  const target = join(f.home, 'target.json');
  await writeFile(target, valid);
  await symlink(target, metadata);
  assert.equal(await title(), null);
  await unlink(metadata);
  await rm(cache, { recursive: true });
  const other = join(f.home, 'other-cache');
  await mkdir(other);
  await writeFile(join(other, 'conversation_metadata.json'), valid);
  await symlink(other, cache);
  assert.equal(await title(), null);
});

test('AGY ACP duplicate claims remain unbound when receipt mtime trails observation by milliseconds', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, 'acp'] }));
  f.rows.set(secondPid, f.proc(secondPid));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  const acp = (await f.api.listNative()).find(row => row.pid === firstPid);
  await f.publishHook(secondPid, hookPayload(f, uuid, 'SessionStart'));
  const path = join(f.receipts, `pid-${secondPid}.json`);
  const receipt = JSON.parse(await readFile(path, 'utf8'));
  const time = new Date(receipt.observedAt - 2);
  await utimes(path, time, time);
  assert.equal(await f.api.lookupNative(acp.id), undefined);
  const oldTime = new Date(receipt.observedAt - 1000);
  await utimes(path, oldTime, oldTime);
  assert.equal((await f.api.lookupNative(acp.id))?.id, acp.id);
  await writeFile(path, JSON.stringify({ ...receipt, observedAt: Date.now() + 60_000 }));
  assert.equal((await f.api.lookupNative(acp.id))?.id, acp.id);
});

test('AGY ACP rechecks claims after metadata lookup', async t => {
  for (const operation of ['lookup', 'list']) await t.test(operation, async t => {
    let f;
    let armed = false;
    let invoked = false;
    const uuid = uuids[0];
    f = await fixture(t, { async readAcpMetadataTitles() {
      if (armed) {
        invoked = true;
        await f.publishHook(secondPid, hookPayload(f, uuid, 'SessionStart'));
      }
      return new Map();
    } });
    f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, 'acp'] }));
    f.rows.set(secondPid, f.proc(secondPid));
    await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
    const acp = (await f.api.listNative()).find(row => row.pid === firstPid);
    armed = true;
    const result = operation === 'lookup' ? await f.api.lookupNative(acp.id) : await f.api.listNative();
    assert.equal(invoked, true);
    if (operation === 'lookup') assert.equal(result, undefined);
    else assert.ok(!result.some(row => row.id === acp.id));
  });
});

test('AGY ACP drops exited or replaced owner during metadata lookup', async t => {
  for (const operation of ['lookup', 'list']) for (const change of ['exit', 'replace']) await t.test(`${operation} ${change}`, async t => {
    let f;
    let armed = false;
    let invoked = false;
    const uuid = uuids[0];
    f = await fixture(t, { async readAcpMetadataTitles() {
      if (armed) {
        invoked = true;
        if (change === 'exit') f.rows.delete(firstPid);
        else f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, 'acp'], birth: 'replacement-generation' }));
      }
      return new Map();
    } });
    f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, 'acp'] }));
    await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
    const acp = (await f.api.listNative()).find(row => row.pid === firstPid);
    armed = true;
    const result = operation === 'lookup' ? await f.api.lookupNative(acp.id) : await f.api.listNative();
    assert.equal(invoked, true);
    if (operation === 'lookup') assert.equal(result, undefined);
    else assert.ok(!result.some(row => row.id === acp.id));
  });
});

test('AGY ACP with a TTY never becomes a terminal session and duplicate claims stay unbound', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { argv: [f.executable, 'acp', '--dangerously-skip-permissions'] }));
  f.rows.set(secondPid, f.proc(secondPid));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  const acp = (await f.api.listNative()).find(row => row.pid === firstPid);
  assert.equal(acp.send, false);
  await assert.rejects(() => f.api.confirmNativeTui(acp, { mode: 'key', text: 'Escape', enter: false }), /unavailable|cannot/i);
  await f.publishHook(secondPid, hookPayload(f, uuid, 'SessionStart'));
  assert.equal(await f.api.lookupNative(acp.id), undefined);
  const rows = await f.api.listNative();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pid, secondPid);
  assert.equal(rows[0].kind, 'session');
  assert.equal(rows[0].send, true);
  assert.deepEqual(f.sent, []);
});

test('AGY retains separate ACP sessions and their statuses within one live server', async t => {
  const f = await fixture(t);
  const [first, second] = uuids;
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));
  await f.publishHook(firstPid, hookPayload(f, first, 'SessionStart'));
  await f.publishHook(firstPid, hookPayload(f, second, 'SessionStart', { cwd: f.home }));
  await f.publishHook(firstPid, hookPayload(f, first, 'PreInvocation'));
  const sessions = (await f.api.listNative()).filter(row => row.kind === 'session');
  assert.equal(sessions.length, 2);
  const a = sessions.find(row => row.id.endsWith(`-${first}`));
  const b = sessions.find(row => row.id.endsWith(`-${second}`));
  assert.equal(a.cwd, f.cwd);
  assert.equal(b.cwd, f.home);
  assert.equal(a.status, 'unknown');
  assert.equal(b.status, 'unknown');
  assert.equal(a.wait, false);
  assert.equal(b.wait, false);
  await f.publishHook(firstPid, hookPayload(f, second, 'PreInvocation'));
  await f.publishHook(firstPid, hookPayload(f, first, 'Stop', { fullyIdle: true }));
  assert.equal((await f.api.lookupNative(a.id)).status, 'unknown');
  assert.equal((await f.api.lookupNative(b.id)).status, 'unknown');
  f.rows.delete(firstPid);
  assert.equal(await f.api.lookupNative(a.id), undefined);
  assert.equal(await f.api.lookupNative(b.id), undefined);
});

test('AGY ACP rejects false identities and invalidates handles on PID reuse', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'], isAgy: false }));
  await assert.rejects(() => f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart')), /hook callback refused/i);
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  const [session] = await f.api.listNative();
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'], birth: 'reused-pid' }));
  assert.equal(await f.api.lookupNative(session.id), undefined);
  assert.deepEqual(await f.api.listNative(), []);
});

test('AGY ACP revocation rejects an older delayed callback and permits a newer report', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));
  let entered, release;
  const inspecting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.beforeNextInspection(firstPid, async () => { entered(); await gate; });
  const old = f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  await inspecting;
  await sleep(5);
  await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { transcriptPath: join(f.home, 'untrusted') }));
  release();
  await old;
  assert.deepEqual(await f.api.listNative(), []);
  await sleep(5);
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  assert.equal((await f.api.listNative())[0].kind, 'session');
});

test('AGY ACP oversized reports revoke the claim and do not prevent later updates', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  await sleep(5);
  const rejected = await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { cwd: `/${'x'.repeat(5000)}` }));
  assert.deepEqual(rejected, { conversation: null, status: 'unknown' });
  assert.deepEqual(await f.api.listNative(), []);
  await sleep(5);
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  assert.equal((await f.api.listNative())[0].kind, 'session');
});

test('AGY ACP duplicate observations stay unbound until a claimant exits', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  for (const pid of [firstPid, secondPid]) {
    f.rows.set(pid, f.proc(pid, { tty: '?', argv: [f.executable, 'acp'] }));
    await f.publishHook(pid, hookPayload(f, uuid, 'SessionStart'));
  }
  assert.deepEqual(await f.api.listNative(), []);
  f.rows.delete(secondPid);
  assert.equal((await f.api.listNative())[0].pid, firstPid);
});

test('AGY does not expose an ACP claim when a TUI claim arrives during inspection', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid, { tty: '?', argv: [f.executable, 'acp'] }));
  f.rows.set(secondPid, f.proc(secondPid));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart'));
  f.beforeNextInspection(firstPid, () => f.publishHook(secondPid, hookPayload(f, uuid, 'SessionStart')));
  const rows = await f.api.listNative();
  assert.ok(rows.every(row => row._nativeSource !== 'acp'));
  const next = await f.api.listNative();
  assert.equal(next.find(row => row.pid === secondPid)?.send, true);
});

test('AGY verifies a real non-TTY ACP hook ancestor before exposing the session', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t);
  const bin = join(f.home, 'bin');
  const realBin = join(f.home, '.local', 'bin');
  await mkdir(bin);
  await mkdir(realBin, { recursive: true });
  await copyFile(process.execPath, join(realBin, 'agy'));
  const alias = join(f.home, 'other-identity');
  await symlink(join(realBin, 'agy'), alias);
  await writeFile(join(bin, 'agy'), `#!/bin/sh\nexec '${alias}' "$@"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  t.after(() => { process.env.PATH = oldPath; });
  const payload = hookPayload(f, uuids[0], 'SessionStart');
  const cli = new URL('../cli.mjs', import.meta.url).pathname;
  await writeFile(join(f.cwd, 'acp'), `
    const { spawn } = require('node:child_process');
    const hook = spawn(process.execPath, [${JSON.stringify(cli)}, 'integration', 'agy-hook'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    hook.stdout.on('data', chunk => out += chunk);
    hook.stderr.on('data', chunk => err += chunk);
    hook.on('close', code => console.log(JSON.stringify({ code, out, err })));
    hook.stdin.end(${JSON.stringify(JSON.stringify(payload))});
    setInterval(() => {}, 1000);
  `);
  const child = spawn(join(bin, 'agy'), ['acp'], { cwd: f.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const callback = await new Promise((resolve, reject) => {
    let output = '', error = '';
    const timer = setTimeout(() => reject(new Error(`fixture hook timed out: ${error}`)), 5000);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(output.split('\n')[0])); }
    });
    child.stderr.on('data', chunk => error += chunk);
    child.on('error', reject);
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`fixture exited ${code}: ${error}`)); });
  });
  assert.equal(callback.code, 0, callback.err);
  const api = createNativeAdapter();
  const sessions = await api.listNative();
  const session = sessions.find(row => row.pid === child.pid);
  assert.equal(session?.kind, 'session');
  assert.ok(session.id.endsWith(`-${uuids[0]}`));
  assert.equal(session.send, false);
  assert.equal(session.history, false);
  await assert.rejects(() => api.confirmNativeTui(session, { mode: 'key', text: 'Escape', enter: false }), /unavailable|cannot/i);
});

test('AGY waitNative does not emit false interrupted during concurrent hook writes while process is still running', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'SessionStart', { lastUserInput: 'Audit diff' }));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { invocationNum: 1 }));
  const [running] = await f.api.listNative();
  assert.equal(running?.status, 'running');

  // 在 waitNative 轮询期间，由 inspectProcesses 注入与另一会话并发写入收据的窗口，
  // 触发 lookupNative 的 stableClaims 抖动（返回 undefined），但目标进程和 running 收据仍存活。
  let injectedRace = 0;
  const secondRow = f.proc(secondPid, { tty: '/dev/ttys002', birth: '2026-04-06T00:01:00Z' });
  f.rows.set(secondPid, secondRow);
  const acpPid = secondPid + 1;
  const acpRow = f.proc(acpPid, { tty: '?', argv: [f.executable, 'acp'], birth: '2026-04-06T00:02:00Z' });
  f.rows.set(acpPid, acpRow);
  await f.publishHook(acpPid, hookPayload(f, uuids[1], 'SessionStart'));
  const racingApi = createNativeAdapter({
    inspectProcesses: async pid => {
      const rows = pid === undefined ? [...f.rows.values()] : f.rows.has(pid) ? [f.rows.get(pid)] : [];
      if (pid === acpPid && injectedRace < 2) {
        injectedRace += 1;
        // 在 acpReports 枚举期间并发写入 TUI 收据，使本次 lookupNative 的 stableClaims 返回 tui=false。
        await f.publishHook(secondPid, hookPayload(f, uuids[2], 'PreInvocation', { invocationNum: injectedRace }));
      }
      return rows;
    },
    inspectStatusSource: async () => undefined,
    inspectHookSource: async () => f.rows.get(firstPid),
    readAcpMetadataTitles: async () => new Map(),
  });

  const waiting = racingApi.waitNative(running, 3000);
  await sleep(220);
  await f.publishHook(firstPid, hookPayload(f, uuid, 'Stop', { fullyIdle: true }));
  const result = await waiting;
  assert.ok(injectedRace >= 1, 'must exercise concurrent receipt race during waitNative');
  assert.deepEqual(result, { status: 'completed' });
});

test('AGY waitNative recognizes launch-token native sessions during concurrent hook races and clears blocked statusline state', async t => {
  const f = await fixture(t);
  const uuid = uuids[0];
  f.rows.set(firstPid, f.proc(firstPid));
  const launchToken = await recordPaneLaunch({ backend: 'tern', id: 'pane-launch-wait' });
  assert.ok(launchToken);

  const launchApi = createNativeAdapter({
    inspectProcesses: async pid => pid === undefined ? [...f.rows.values()] : f.rows.has(pid) ? [f.rows.get(pid)] : [],
    inspectStatusSource: async () => f.rows.get(firstPid),
    inspectHookSource: async () => f.rows.get(firstPid),
    readAcpMetadataTitles: async () => new Map(),
    paneForegroundPid: async () => firstPid,
  });

  // 1. 先让 launch 绑定到 firstPid，再触发 hook 进入 running；此时外部 ID 携带的是 launchToken 而非 uuid。
  const [launched] = await launchApi.listNative();
  assert.ok(launched?.id.endsWith(`-${launchToken}`));
  await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { invocationNum: 1 }));
  const [running] = await launchApi.listNative();
  assert.equal(running?.status, 'running');
  assert.equal(running?._launchToken, launchToken);

  // 2. 连续 6 次在 lookupNative 期间注入并发收据抖动；使用 launchToken 的会话绝不能因 conversation !== launchToken 被误判 interrupted。
  let injectedRace = 0;
  f.rows.set(secondPid, f.proc(secondPid, { tty: '/dev/ttys002', birth: '2026-04-06T00:01:00Z' }));
  const acpPid = secondPid + 1;
  f.rows.set(acpPid, f.proc(acpPid, { tty: '?', argv: [f.executable, 'acp'], birth: '2026-04-06T00:02:00Z' }));
  await f.publishHook(acpPid, hookPayload(f, uuids[1], 'SessionStart'));
  const racingApi = createNativeAdapter({
    inspectProcesses: async pid => {
      const rows = pid === undefined ? [...f.rows.values()] : f.rows.has(pid) ? [f.rows.get(pid)] : [];
      if (pid === acpPid && injectedRace < 6) {
        injectedRace += 1;
        await f.publishHook(secondPid, hookPayload(f, uuids[2], 'PreInvocation', { invocationNum: injectedRace }));
      }
      return rows;
    },
    inspectStatusSource: async () => f.rows.get(firstPid),
    inspectHookSource: async () => f.rows.get(firstPid),
    readAcpMetadataTitles: async () => new Map(),
    paneForegroundPid: async () => firstPid,
  });

  const waiting = racingApi.waitNative(running, 4000);
  await sleep(1100);
  await f.publishHook(firstPid, hookPayload(f, uuid, 'Stop', { fullyIdle: true }));
  const result = await waiting;
  assert.ok(injectedRace >= 6, 'must survive more than 5 concurrent receipt races on a launch-token session');
  assert.deepEqual(result, { status: 'completed' });

  // 3. statusline 先上报 blocked，再上报 idle 时必须解除 blocked 锁存，避免 waitNative 永久停留在 needs_input。
  await f.publishHook(firstPid, hookPayload(f, uuid, 'PreInvocation', { invocationNum: 2 }));
  await launchApi.recordNativeStatus(report(f, uuid, 'blocked-title', { agent_state: 'tool_use', tool_confirmation_pending: true }));
  assert.equal((await launchApi.lookupNative(running.id))?.status, 'blocked');
  await launchApi.recordNativeStatus(report(f, uuid, 'idle-title', { agent_state: 'idle', tool_confirmation_pending: false }));
  assert.equal((await launchApi.lookupNative(running.id))?.status, 'idle');
});

test('AGY external ACP hosted by Tern supports history, wait, input, and send via PID ancestor chain', async t => {
  const uuid = uuids[0];
  const shellPid = 52532;
  const ternAcpPid = 52796;
  const agyAcpPid = 52799;
  const parents = new Map([
    [agyAcpPid, ternAcpPid],
    [ternAcpPid, shellPid],
    [shellPid, 1],
  ]);
  const ternAgent = {
    pane: 154910880432169,
    pid: shellPid,
    title: 'Tern ACP Chat',
    cwd: null,
    state: 'idle',
    busy: false,
    at_prompt: true,
    alive: true,
    window: '',
    delivery_error: null,
  };
  const ternSent = [];
  let transcriptCalls = 0;
  let waitResult = { status: 'completed' };
  const f = await fixture(t, {
    readParentPid: async pid => parents.get(pid) ?? 0,
    readTernAgents: async () => [ternAgent],
    readTernTranscript: async (paneId, windowKey, limit) => {
      transcriptCalls += 1;
      assert.equal(paneId, String(ternAgent.pane));
      assert.equal(windowKey, '');
      return [
        { role: 'user', text: 'first question' },
        { role: 'assistant', text: '' },
        { role: 'assistant', text: 'first reply' },
        { role: 'user', text: 'second question' },
        { role: 'assistant', text: 'second reply' },
      ].slice(-limit);
    },
    waitTernAgent: async (paneId, windowKey, timeoutSeconds) => {
      assert.equal(paneId, String(ternAgent.pane));
      assert.equal(windowKey, '');
      assert.ok(timeoutSeconds > 0);
      return waitResult;
    },
    sendTernInput: async request => {
      await request.confirm?.();
      ternSent.push({
        paneId: request.paneId,
        windowKey: request.windowKey,
        mode: request.mode,
        text: request.text,
        enter: request.enter,
      });
    },
  });
  ternAgent.cwd = f.cwd;
  f.rows.set(agyAcpPid, f.proc(agyAcpPid, { ppid: ternAcpPid, tty: '?', argv: [f.executable, 'acp'] }));
  await f.publishHook(agyAcpPid, hookPayload(f, uuid, 'SessionStart'));

  const [session] = await f.api.listNative();
  assert.equal(session.kind, 'session');
  assert.equal(session._nativeSource, 'acp');
  assert.equal(session.title, 'Tern ACP Chat');
  assert.equal(session.status, 'idle');
  assert.equal(session.history, true);
  assert.equal(session.wait, true);
  assert.equal(session.send, true);
  assert.equal(session.close, false);

  const history = await f.api.historyNative(session, 2);
  assert.equal(transcriptCalls, 1);
  assert.deepEqual(history, [
    { role: 'user', text: 'second question' },
    { role: 'assistant', text: 'second reply' },
  ]);

  assert.deepEqual(await f.api.waitNative(session, 5000), { status: 'completed' });
  waitResult = { status: 'timeout' };
  assert.deepEqual(await f.api.waitNative(session, 1000), { status: 'timeout' });

  await f.api.sendNative(session, 'hello from perch');
  assert.deepEqual(ternSent, [{
    paneId: String(ternAgent.pane),
    windowKey: '',
    mode: 'text',
    text: 'hello from perch',
    enter: true,
  }]);

  await f.api.inputNative(session, { mode: 'key', text: 'Escape', enter: false });
  assert.equal(ternSent.at(-1).mode, 'key');
  assert.equal(ternSent.at(-1).text, 'Escape');

  ternAgent.state = 'working';
  ternAgent.busy = true;
  assert.equal((await f.api.lookupNative(session.id)).status, 'running');
  await assert.rejects(() => f.api.sendNative(session, 'should fail'), /busy/i);
  await assert.rejects(() => f.api.inputNative(session, { mode: 'text', text: 'x', enter: true }), /busy/i);
  assert.equal(ternSent.length, 2);
});

test('AGY external ACP hosted by Tern stays read-only when conversation or pane binding is ambiguous', async t => {
  const [first, second] = uuids;
  const shellPid = 52532;
  const ternAcpPid = 52796;
  const agyAcpPid = 52799;
  const parents = new Map([
    [agyAcpPid, ternAcpPid],
    [ternAcpPid, shellPid],
    [shellPid, 1],
  ]);
  const f = await fixture(t, {
    readParentPid: async pid => parents.get(pid) ?? 0,
    readTernAgents: async () => [{
      pane: 154910880432169,
      pid: shellPid,
      title: 'Tern ACP Chat',
      state: 'idle',
      busy: false,
      at_prompt: true,
      alive: true,
      window: '',
      delivery_error: null,
    }],
  });
  f.rows.set(agyAcpPid, f.proc(agyAcpPid, { ppid: ternAcpPid, tty: '?', argv: [f.executable, 'acp'] }));
  await f.publishHook(agyAcpPid, hookPayload(f, first, 'SessionStart'));
  await f.publishHook(agyAcpPid, hookPayload(f, second, 'SessionStart'));

  const sessions = await f.api.listNative();
  assert.equal(sessions.length, 2);
  for (const session of sessions) {
    assert.equal(session.status, 'unknown');
    assert.equal(session.history, false);
    assert.equal(session.wait, false);
    assert.equal(session.send, false);
    const lookedUp = await f.api.lookupNative(session.id);
    assert.equal(lookedUp.status, 'unknown');
    assert.equal(lookedUp.history, false);
    assert.equal(lookedUp.wait, false);
    assert.equal(lookedUp.send, false);
  }
});
