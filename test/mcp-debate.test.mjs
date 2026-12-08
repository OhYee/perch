import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const ok = value => ({ code: 0, signal: null, stdout: JSON.stringify(value), stderr: '' });
const call = (id, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'perch_debate', arguments: args } });
const text = result => JSON.parse(result.result.content[0].text);
const toolNames = ['perch_roles', 'perch_list', 'perch_history', 'perch_start', 'perch_send', 'perch_input', 'perch_wait', 'perch_wait_all', 'perch_close', 'perch_debate'];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'perch-mcp-debate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, env: { HOME: root, PATH: process.env.PATH } };
}

function runtime(t, runCli) {
  return fixture(t).then(async ({ root, env }) => {
    const { createMcpRuntime } = await import('../mcp.mjs');
    return { root, env, rt: createMcpRuntime({ cwd: root, env, runCli }) };
  });
}

test('debate MCP publishes perch_debate without inventing prompt or model', async t => {
  const { rt } = await runtime(t, () => { throw new Error('schema lookup must not call the CLI'); });
  const listed = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(listed.result.tools.map(tool => tool.name), toolNames);
  const tool = listed.result.tools.at(-1);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.required, ['op']);
  assert.deepEqual(tool.inputSchema.properties.op.enum, ['open', 'submit', 'respond', 'status', 'brief']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['actor', 'dispute', 'id', 'maxRounds', 'mode', 'noEvidence', 'op', 'participants', 'stdin', 'topic', 'viewer']);
  assert.equal(Object.hasOwn(tool.inputSchema.properties, 'prompt'), false);
  assert.equal(Object.hasOwn(tool.inputSchema.properties, 'model'), false);
  for (const lang of ['en', 'zh']) {
    const help = spawnSync(process.execPath, [cli, 'mcp', '--help', '--lang', lang], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /perch_debate/);
  }
});

test('debate MCP passes supported flags and returns structured JSON', async t => {
  const calls = [];
  const { root, rt } = await runtime(t, async (args, options) => {
    calls.push({ args, input: options.input, cwd: options.cwd, timeoutMs: options.timeoutMs, hasSignal: Boolean(options.signal) });
    if (args[1] === 'open') return ok({ id: 'deb-abc', status: 'round0' });
    if (args[1] === 'submit') return ok({ id: 'deb-abc', status: 'round0', pending: ['bob'] });
    if (args[1] === 'respond') return ok({ id: 'deb-abc', dispute: { id: 'D1', status: 'open' } });
    if (args[1] === 'status') return ok({ id: 'deb-abc', blindLocked: true });
    if (args[1] === 'brief') return ok({ id: 'deb-abc', markdown: '# brief' });
    throw new Error(`unexpected ${args.join(' ')}`);
  });
  assert.equal(text(await rt.handleMessage(call(1, { op: 'open', topic: ' Cache design ', participants: 'alice, bob' }))).id, 'deb-abc');
  assert.equal(text(await rt.handleMessage(call(2, {
    op: 'open', topic: 'Cache design', participants: 'alice,bob', mode: 'open', maxRounds: 2, noEvidence: true,
  }))).status, 'round0');
  const claim = '[{"id":"cache","claim":"SENTINEL_CLAIM","evidence":"bench"}]';
  assert.deepEqual(text(await rt.handleMessage(call(3, { op: 'submit', id: 'deb-abc', actor: 'alice', stdin: claim }))).pending, ['bob']);
  assert.equal(text(await rt.handleMessage(call(4, { op: 'submit', id: 'deb-abc', actor: 'alice', stdin: `${claim}\n` }))).status, 'round0');
  assert.equal(text(await rt.handleMessage(call(5, {
    op: 'respond', id: 'deb-abc', actor: 'bob', dispute: 'D1', stdin: { stance: 'REFUTE', evidence: 'SENTINEL_EVIDENCE' },
  }))).dispute.id, 'D1');
  assert.equal(text(await rt.handleMessage(call(6, { op: 'status', id: 'deb-abc', viewer: 'alice' }))).blindLocked, true);
  assert.equal(text(await rt.handleMessage(call(7, { op: 'brief', id: 'deb-abc' }))).markdown, '# brief');
  assert.deepEqual(calls, [
    { args: ['debate', 'open', '--json', '--topic=Cache design', '--participants=alice,bob'], input: undefined, cwd: root, timeoutMs: 15000, hasSignal: true },
    { args: ['debate', 'open', '--json', '--topic=Cache design', '--participants=alice,bob', '--mode=open', '--max-rounds=2', '--no-evidence'], input: undefined, cwd: root, timeoutMs: 15000, hasSignal: true },
    { args: ['debate', 'submit', 'deb-abc', '--json', '--actor=alice', '--stdin'], input: `${claim}\n`, cwd: root, timeoutMs: 15000, hasSignal: true },
    { args: ['debate', 'submit', 'deb-abc', '--json', '--actor=alice', '--stdin'], input: `${claim}\n`, cwd: root, timeoutMs: 15000, hasSignal: true },
    { args: ['debate', 'respond', 'deb-abc', '--json', '--actor=bob', '--dispute=D1', '--stdin'], input: '{"stance":"REFUTE","evidence":"SENTINEL_EVIDENCE"}\n', cwd: root, timeoutMs: 15000, hasSignal: true },
    { args: ['debate', 'status', 'deb-abc', '--json', '--viewer=alice'], input: undefined, cwd: root, timeoutMs: 15000, hasSignal: true },
    { args: ['debate', 'brief', 'deb-abc', '--json'], input: undefined, cwd: root, timeoutMs: 15000, hasSignal: true },
  ]);
  assert.equal(calls.some(entry => entry.args.join('\0').includes('SENTINEL_CLAIM') || entry.args.join('\0').includes('SENTINEL_EVIDENCE')), false);
});

test('debate MCP rejects missing, invalid, and sentinel input before calling the CLI', async t => {
  const calls = [];
  const { rt } = await runtime(t, async () => { calls.push('called'); return ok({}); });
  const samples = [
    [{}, /op must be/],
    [{ op: 'launch' }, /op must be/],
    [{ op: 'open', topic: 'Cache', participants: 'alice,bob', prompt: 'hidden' }, /Unsupported/],
    [{ op: 'open', topic: 'Cache', participants: 'alice,bob', model: 'hidden' }, /Unsupported/],
    [{ op: 'open', participants: 'alice,bob' }, /topic/],
    [{ op: 'open', topic: 'Cache', participants: 'alice' }, /2 to 6/],
    [{ op: 'open', topic: 'Cache', participants: 'alice,bob', maxRounds: 0 }, /maxRounds/],
    [{ op: 'open', topic: 'Cache', participants: 'alice,bob', mode: 'public' }, /mode/],
    [{ op: 'open', topic: 'Cache', participants: 'alice,bob', noEvidence: 'yes' }, /noEvidence/],
    [{ op: 'open', topic: 'Cache', participants: 'alice,bob', stdin: 'SENTINEL' }, /does not accept stdin/],
    [{ op: 'submit', id: 'deb-abc', actor: 'alice' }, /stdin is required/],
    [{ op: 'submit', id: 'deb-abc', actor: 'alice', stdin: '' }, /stdin is required/],
    [{ op: 'submit', id: 'deb-abc', actor: 'alice', stdin: ' \n' }, /stdin/],
    [{ op: 'submit', id: 'deb-abc', actor: 'alice', stdin: 'SENTINEL' }, /Invalid debate claims JSON/],
    [{ op: 'submit', id: 'deb-abc', actor: 'alice', stdin: '"SENTINEL"' }, /claims must be/],
    [{ op: 'submit', id: 'deb-abc', actor: 'alice', stdin: { stance: 'ACCEPT' } }, /claims must be/],
    [{ op: 'respond', id: 'deb-abc', actor: 'alice', dispute: 'D1' }, /stdin is required/],
    [{ op: 'respond', id: 'deb-abc', actor: 'alice', dispute: 'D1', stdin: '[]' }, /only stance, evidence and summary/],
    [{ op: 'respond', id: 'deb-abc', actor: 'alice', dispute: 'D1', stdin: { stance: 'ACCEPT', evidence: 'e', injected: 'SENTINEL' } }, /only stance, evidence and summary/],
    [{ op: 'status', id: '--help' }, /id must be/],
    [{ op: 'status', id: 'deb-abc', viewer: 'bob', stdin: 'SENTINEL' }, /does not accept stdin/],
    [{ op: 'brief', id: 'deb-abc', actor: 'alice' }, /Unsupported argument/],
    [{ op: 'submit', id: 'deb-abc', actor: 'ali\0ce', stdin: '[]' }, /actor/],
  ];
  for (const [args, pattern] of samples) {
    const response = await rt.handleMessage(call(1, args));
    assert.equal(response.result.isError, true, JSON.stringify({ args, response }));
    assert.match(response.result.content[0].text, pattern, JSON.stringify(args));
  }
  assert.deepEqual(calls, []);
});

test('debate MCP surfaces CLI failures and refuses non-object output', async t => {
  const { rt } = await runtime(t, async args => args[1] === 'brief'
    ? { code: 0, signal: null, stdout: 'SENTINEL_TEXT', stderr: '' }
    : { code: 1, signal: null, stdout: '', stderr: 'actor is not a participant\n' });
  const failed = await rt.handleMessage(call(1, { op: 'status', id: 'deb-abc' }));
  assert.equal(failed.result.isError, true);
  assert.match(failed.result.content[0].text, /actor is not a participant/);
  const invalid = await rt.handleMessage(call(2, { op: 'brief', id: 'deb-abc' }));
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0].text, /Invalid Perch response/);
  assert.doesNotMatch(invalid.result.content[0].text, /SENTINEL_TEXT/);
});

test('runPerchCli writes string input and still ignores stdin by default', async t => {
  const { root, env } = await fixture(t);
  const { runPerchCli } = await import('../mcp.mjs');
  const read = 'let d=""; process.stdin.on("data", c => { d += c; }); process.stdin.on("end", () => process.stdout.write(d));';
  const piped = await runPerchCli([], { env, cwd: root, timeoutMs: 4000, input: 'SENTINEL_STDIN', invocation: [process.execPath, '-e', read] });
  assert.equal(piped.code, 0, piped.stderr);
  assert.equal(piped.stdout, 'SENTINEL_STDIN');
  const ignored = await runPerchCli([], { env, cwd: root, timeoutMs: 4000, invocation: [process.execPath, '-e', read] });
  assert.equal(ignored.code, 0, ignored.stderr);
  assert.equal(ignored.stdout, '');
  const marker = join(root, 'started');
  await assert.rejects(runPerchCli([], {
    env, cwd: root, timeoutMs: 2000, input: { secret: 'SENTINEL' },
    invocation: [process.execPath, '-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`],
  }), /input must be a string/);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  const early = await runPerchCli([], {
    env, cwd: root, timeoutMs: 4000, input: 'x'.repeat(64 * 1024),
    invocation: [process.execPath, '-e', 'process.exit(3)'],
  });
  assert.equal(early.code, 3);
});
