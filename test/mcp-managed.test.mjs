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
