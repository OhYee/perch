import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpRuntime, runPerchCli } from '../mcp.mjs';

// 只创建合成提供方与临时配置；整份测试只在隔离 CI 用户中运行。
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mcp-managed-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  const fake = fileURLToPath(new URL('../fixtures/mcp-codex.mjs', import.meta.url));
  await chmod(fake, 0o755);
  await symlink(fake, join(bin, 'codex'));
  const env = { HOME: root, CODEX_HOME: join(root, 'codex'), PATH: bin, MCP_FIXTURE_THREAD: randomUUID() };
  const rt = createMcpRuntime({ env, cwd: root });
  const cli = args => runPerchCli(args, { env, cwd: root, timeoutMs: 20000 });
  const id = `codex:${env.MCP_FIXTURE_THREAD}`;
  t.after(async () => {
    rt.shutdown();
    await cli(['close', id, '--json']);
    await rm(root, { recursive: true, force: true });
  });
  return { rt, cli, id, root };
}

test('MCP managed Codex completes start/send/wait/wait_all/history/close without changing public CLI JSON', async t => {
  const { rt, id } = await fixture(t);
  assert.deepEqual(await rt.callTool('perch_start', { provider: 'codex' }), { id, provider: 'codex' });
  assert.deepEqual(await rt.callTool('perch_send', { id, text: 'synthetic hello' }), { accepted: true });
  assert.deepEqual(await rt.callTool('perch_wait', { id, timeout: 5 }), { id, status: 'completed' });
  assert.deepEqual(await rt.callTool('perch_wait_all', { ids: [id], timeout: 0 }), [{ id, status: 'completed' }]);
  assert.deepEqual(await rt.callTool('perch_history', { id, limit: 1 }), [{ role: 'assistant', text: 'answer: synthetic hello' }]);
  assert.deepEqual(await rt.callTool('perch_send', { id, text: 'reject' }), { accepted: false });
  await rt.callTool('perch_send', { id, text: 'hold' });
  assert.deepEqual(await rt.callTool('perch_wait', { id, timeout: 0 }), { id, status: 'timeout' });
  assert.deepEqual(await rt.callTool('perch_close', { id }), { id, closed: true });
  await assert.rejects(rt.callTool('perch_send', { id, text: 'after close' }), /closed|owned/i);
});

test('MCP retains A identity when an external CLI replaces it with same-ID B', async t => {
  const { rt, cli, id } = await fixture(t);
  await rt.callTool('perch_start', { provider: 'codex' });
  assert.equal((await cli(['close', id, '--json'])).code, 0);
  const replacement = await cli(['start', 'codex', '--json']);
  assert.equal(replacement.code, 0, replacement.stderr);
  assert.deepEqual(JSON.parse(replacement.stdout), { id, provider: 'codex' });
  for (const [tool, args] of [
    ['perch_send', { id, text: 'must not reach B' }],
    ['perch_wait', { id, timeout: 0 }],
    ['perch_history', { id }],
    ['perch_close', { id }],
  ]) {
    const response = await rt.handleMessage({ jsonrpc: '2.0', id: tool, method: 'tools/call', params: { name: tool, arguments: args } });
    assert.equal(response.result.isError, true, tool);
    if (tool === 'perch_send') assert.equal(JSON.parse(response.result.content[0].text).accepted, false);
    else assert.match(response.result.content[0].text, /identity|generation/i);
  }
  const all = await rt.callTool('perch_wait_all', { ids: [id], timeout: 0 });
  assert.equal(all[0].status, 'failed');
  assert.match(all[0].error, /identity|generation/i);
  const history = await cli(['history', id, '--all', '--json']);
  assert.equal(history.code, 0, history.stderr);
  assert.deepEqual(JSON.parse(history.stdout), []);
  assert.deepEqual(JSON.parse((await cli(['send', id, 'B remains alive', '--json'])).stdout), { accepted: true });
});

test('MCP preserves uncertain send and never automatically resends', async t => {
  const { rt, id } = await fixture(t);
  await rt.callTool('perch_start', { provider: 'codex' });
  assert.deepEqual(await rt.callTool('perch_send', { id, text: 'unknown' }), { accepted: null });
});

test('MCP does not rebind an owned ID after another start returns a replacement', async t => {
  const { rt, cli, id } = await fixture(t);
  await rt.callTool('perch_start', { provider: 'codex' });
  assert.equal((await cli(['close', id, '--json'])).code, 0);
  await assert.rejects(rt.callTool('perch_start', { provider: 'codex' }), /already owned; replacement closed/);
  const next = await cli(['start', 'codex', '--json']);
  assert.equal(next.code, 0, next.stderr);
  await assert.rejects(rt.callTool('perch_history', { id }), /generation changed/);
  assert.equal((await cli(['wait', id, '--timeout', '0', '--json'])).code, 0);
});

test('MCP validates all managed arguments before any CLI work and preserves query error contracts', async () => {
  let calls = 0;
  const rt = createMcpRuntime({ runCli: async () => { calls++; return { code: 0, stdout: '[]', stderr: '' }; } });
  for (const [name, args] of [
    ['perch_start', {}], ['perch_start', { provider: 'unknown' }],
    ['perch_start', { provider: 'codex', cwd: '\0' }],
    ['perch_start', { provider: 'codex', native: true }],
    ['perch_send', { id: 'codex:unowned', text: 'no' }],
    ['perch_wait', { id: 'codex:unowned', timeout: 0 }],
    ['perch_close', { id: 'codex:unowned' }],
    ['perch_wait_all', { ids: [] }], ['perch_wait_all', { ids: ['x', 'x'] }],
    ['perch_wait_all', { ids: ['x'], timeout: -1 }],
  ]) await assert.rejects(rt.callTool(name, args));
  assert.equal(calls, 0);
  const lists = createMcpRuntime({ runCli: async () => ({ code: 0, stdout: JSON.stringify([{ id: 'codex:external', status: 'failed' }]), stderr: '' }) });
  const response = await lists.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'perch_list', arguments: {} } });
  assert.equal(response.result.isError, false);
});

test('MCP wait_all retains mixed results and send forwards literal option-like text only once', async () => {
  const invocations = [];
  let next = 0;
  const rt = createMcpRuntime({ runCli: async args => {
    invocations.push(args);
    const identity = JSON.parse(args[1]);
    if (args[2] === 'start') {
      const id = `codex:synthetic-${++next}`;
      return { code: 0, stdout: JSON.stringify({ id, provider: 'codex', _identity: { id, generation: `generation-${next}` } }), stderr: '' };
    }
    assert.equal(identity.id, args[3]);
    if (args[2] === 'send') return { code: 1, stdout: '{"accepted":null}', stderr: 'synthetic transport uncertainty' };
    const failed = identity.generation === 'generation-2';
    return { code: failed ? 1 : 2, stdout: failed ? '' : JSON.stringify({ id: identity.id, status: 'timeout' }), stderr: failed ? 'Managed session generation changed' : '' };
  } });
  const a = await rt.callTool('perch_start', { provider: 'codex' });
  const b = await rt.callTool('perch_start', { provider: 'codex' });
  assert.deepEqual(await rt.callTool('perch_wait_all', { ids: [a.id, b.id], timeout: 0 }), [
    { id: a.id, status: 'timeout' }, { id: b.id, status: 'failed', error: 'Managed session generation changed' },
  ]);
  assert.deepEqual(await rt.callTool('perch_send', { id: a.id, text: '--native\n$(false)' }), { accepted: null });
  assert.equal(invocations.filter(args => args[2] === 'send').length, 1);
  assert.deepEqual(invocations.at(-1).slice(2), ['send', a.id, '--json', '--', '--native\n$(false)']);
  const before = invocations.length;
  for (const args of [{ id: a.id, text: '' }, { id: a.id, text: 'x', steer: 'true' }, { id: a.id, text: 'x'.repeat(65537) }]) {
    await assert.rejects(rt.callTool('perch_send', args));
  }
  await assert.rejects(rt.callTool('perch_wait', { id: a.id, timeout: 0.5 }));
  assert.equal(invocations.length, before);
});
