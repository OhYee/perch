import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import extension from '../omp-extension.ts';

const managedId = 'omp:11111111-1111-4111-8111-111111111111';
const nativeAgyId = 'agy:native-999.0123456789abcdef-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const fakePerch = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const callsFile = process.env.STEER_TEST_CALLS;
const marker = process.env.STEER_TEST_NATIVE;
const config = JSON.parse(readFileSync(process.env.STEER_TEST_CONFIG, 'utf8'));
const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  const previous = existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse) : [];
  appendFileSync(callsFile, JSON.stringify({ args, stdin: Buffer.concat(chunks).toString('utf8') }) + '\\n');
  const op = args[0];
  if (op === 'send') {
    const index = previous.filter(call => call.args[0] === 'send').length;
    const response = config.sends?.[index] ?? { stdout: '{"accepted":true}', code: 0 };
    if (response.stdout) process.stdout.write(response.stdout + '\\n');
    if (response.stderr) process.stderr.write(response.stderr + '\\n');
    process.exitCode = response.code;
  } else if (op === 'wait') {
    console.log(JSON.stringify({ id: args[1], status: config.waitStatus ?? 'completed' }));
    process.exitCode = config.waitStatus === 'timeout' ? 2 : 0;
  } else if (op === 'resume') {
    console.log(JSON.stringify({ id: args[1], provider: args[1].split(':')[0] }));
  } else if (op === 'start' && args.includes('--native')) {
    writeFileSync(marker, 'started');
    console.log(JSON.stringify({ provider: args[1], mode: 'native', pane: { backend: 'tern', id: '17' } }));
  } else if (op === 'start') {
    console.log(JSON.stringify({ id: ${JSON.stringify(managedId)}, provider: args[1] }));
  } else if (op === 'list') {
    console.log(JSON.stringify(existsSync(marker) ? [{ id: ${JSON.stringify(nativeAgyId)}, provider: 'agy', kind: 'session', send: true, cwd: process.env.STEER_TEST_CWD, pid: 999 }] : []));
  } else if (op === 'close') {
    console.log(JSON.stringify({ id: args[1], closed: true }));
  } else {
    console.error('unexpected command');
    process.exitCode = 1;
  }
});
`;

async function harness(t, config = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'perch-steer-test-'));
  const bin = join(dir, 'fake-perch');
  const callsPath = join(dir, 'calls.jsonl');
  const configPath = join(dir, 'responses.json');
  await writeFile(bin, fakePerch, { mode: 0o700 });
  await writeFile(join(dir, 'tern'), `#!${process.execPath}
const [op, pane] = process.argv.slice(2);
if (pane !== '17') process.exit(1);
if (op === 'process') console.log(JSON.stringify({ pane, foreground: { pid: 999 } }));
else if (op !== 'close') process.exit(1);
`, { mode: 0o700 });
  await writeFile(configPath, JSON.stringify(config));
  const variables = {
    HOME: dir,
    PATH: `${dir}:${process.env.PATH}`,
    PERCH_BIN: bin,
    PERCH_HEARTBEAT_MS: '0',
    PERCH_NATIVE_DISCOVER_MS: '100',
    STEER_TEST_CALLS: callsPath,
    STEER_TEST_CONFIG: configPath,
    STEER_TEST_NATIVE: join(dir, 'native'),
    STEER_TEST_CWD: dir,
  };
  const previous = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  Object.assign(process.env, variables);
  const tools = new Map();
  const handlers = new Map();
  const ctx = {
    mode: 'rpc', cwd: dir, agent: { kind: 'main', id: 'main' },
    isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'test-main', getBranch: () => [] },
    hasUI: false, ui: { notify() {} },
  };
  extension({
    arktype: schema => schema,
    on: (event, handler) => handlers.set(event, handler),
    registerCommand() {}, registerTool: tool => tools.set(tool.name, tool),
    getSessionName: () => 'test director',
    getActiveTools: () => [], setActiveTools: async () => {},
    sendMessage() {}, sendUserMessage: async () => {},
  });
  t.after(async () => {
    await handlers.get('session_shutdown')?.({}, ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  return {
    tool: tools.get('perch'),
    execute: params => tools.get('perch').execute('test', params, undefined, undefined, ctx),
    calls: async () => (await readFile(callsPath, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse),
  };
}

test('perch exposes steer and forwards it only when true, preserving send receipts', async t => {
  const receipts = [
    { accepted: true, steered: true },
    { accepted: true, queued: true },
    { accepted: true },
    { accepted: true },
    { accepted: true },
  ];
  const h = await harness(t, { sends: receipts.map(receipt => ({ stdout: JSON.stringify(receipt), code: 0 })) });
  assert.equal(h.tool.parameters['steer?'], 'boolean | null');
  const options = [{ steer: true }, { steer: true }, { steer: false }, {}, { steer: null }];
  for (let i = 0; i < options.length; i++) {
    const result = await h.execute({ op: 'send', id: managedId, text: `message ${i}`, notify: false, ...options[i] });
    for (const [key, value] of Object.entries(receipts[i])) assert.equal(result.details[key], value);
  }
  const calls = await h.calls();
  assert.deepEqual(calls.map(call => call.args.includes('--steer')), [true, true, false, false, false]);
  assert.deepEqual(calls.map(call => call.stdin), options.map((_, i) => `message ${i}`));
});

test('non-send operations reject any supplied steer before invoking the CLI', async t => {
  const h = await harness(t);
  for (const op of ['list', 'start', 'wait', 'history', 'resume', 'close']) {
    for (const steer of [true, false]) {
      await assert.rejects(h.execute({ op, provider: 'omp', id: managedId, steer, notify: false }), /steer.*send|send.*steer/i);
    }
  }
  assert.deepEqual(await h.calls(), []);
});

test('invalid send steer is rejected before invoking the CLI', async t => {
  const h = await harness(t);
  await assert.rejects(h.execute({ op: 'send', id: managedId, text: 'message', steer: 'true', notify: false }), /steer.*boolean/i);
  assert.deepEqual(await h.calls(), []);
});

test('unknown delivery cannot revive a closed session, even when the error names a closed session', async t => {
  const h = await harness(t, { sends: [{ stdout: '{"accepted":null}', stderr: 'Session is closed', code: 1 }] });
  const result = await h.execute({ op: 'send', id: managedId, text: 'do not resend', steer: true, notify: false });
  assert.equal(result.details.accepted, null);
  assert.match(result.details.warning, /unknown|do not resend/i);
  const calls = await h.calls();
  assert.deepEqual(calls.map(call => call.args[0]), ['send', 'wait']);
  assert.ok(calls[0].args.includes('--steer'));
});

test('unknown delivery with running probe retains the null receipt without resending', async t => {
  const h = await harness(t, { sends: [{ stdout: '{"accepted":null}', stderr: 'No session found', code: 1 }], waitStatus: 'timeout' });
  const result = await h.execute({ op: 'send', id: managedId, text: 'do not resend', steer: true, notify: false });
  assert.equal(result.details.accepted, null);
  assert.equal(result.details.running, true);
  assert.deepEqual((await h.calls()).map(call => call.args[0]), ['send', 'wait']);
});

test('malformed and contradictory receipts never revive or resend for closed-session errors', async t => {
  const malformed = [
    { stdout: '', code: 1 },
    { stdout: '{', code: 1 },
    { stdout: '{}', code: 1 },
    { stdout: '[{"accepted":false}]', code: 1 },
    { stdout: '{"accepted":"false"}', code: 1 },
    { stdout: '{"accepted":false,"steered":"yes"}', code: 1 },
    { stdout: '{"accepted":true}', code: 1 },
    { stdout: '{"accepted":false}', code: 0 },
    { stdout: '{"accepted":null}', code: 0 },
  ];
  const h = await harness(t, { sends: malformed.map(response => ({ ...response, stderr: 'Session no longer listed' })) });
  for (const response of malformed) {
    await assert.rejects(h.execute({ op: 'send', id: managedId, text: 'only once', steer: true, notify: false }), undefined, response.stdout);
  }
  const calls = await h.calls();
  assert.equal(calls.length, malformed.length);
  assert.ok(calls.every(call => call.args[0] === 'send'));
});

test('explicit non-delivery of a closed managed session still resumes once and forwards steer', async t => {
  const h = await harness(t, { sends: [
    { stdout: '{"accepted":false}', stderr: 'Session is closed', code: 1 },
    { stdout: '{"accepted":true,"steered":true}', code: 0 },
  ] });
  const result = await h.execute({ op: 'send', id: managedId, text: 'continue', steer: true, notify: false });
  assert.equal(result.details.autoResumed, true);
  assert.equal(result.details.accepted, true);
  assert.equal(result.details.steered, true);
  const calls = await h.calls();
  assert.deepEqual(calls.map(call => call.args[0]), ['send', 'resume', 'send']);
  assert.ok(calls[0].args.includes('--steer'));
  assert.ok(calls[2].args.includes('--steer'));
});

test('explicit non-delivery for unrelated errors does not resume', async t => {
  const h = await harness(t, { sends: [{ stdout: '{"accepted":false}', stderr: 'permission denied', code: 1 }] });
  await assert.rejects(h.execute({ op: 'send', id: managedId, text: 'continue', notify: false }), /permission denied/);
  assert.deepEqual((await h.calls()).map(call => call.args[0]), ['send']);
});

test('native AGY steer rejection from the CLI is propagated without recovery', async t => {
  const h = await harness(t, { sends: [{ stdout: '{"accepted":false}', stderr: '--steer is supported only for OMP, Codex, Claude and managed AGY', code: 1 }] });
  await assert.rejects(h.execute({ op: 'send', id: nativeAgyId, text: 'do not deliver', steer: true, notify: false }), /managed AGY/);
  const calls = await h.calls();
  assert.deepEqual(calls.map(call => call.args[0]), ['send']);
  assert.ok(calls[0].args.includes('--steer'));
});

test('retired native AGY does not relaunch with a steer prompt', async t => {
  const h = await harness(t);
  const started = await h.execute({ op: 'start', provider: 'agy', native: true, prompt: 'initial', name: 'native', notify: false });
  assert.equal(started.details.id, nativeAgyId);
  await h.execute({ op: 'close', id: 'native' });
  const before = await h.calls();
  await assert.rejects(h.execute({ op: 'send', id: 'native', text: 'do not relaunch', steer: true, notify: false }), /steer.*managed AGY/i);
  assert.deepEqual(await h.calls(), before);
});
