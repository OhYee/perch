import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpRuntime, runPerchCli } from '../mcp.mjs';
import { spawnSync } from 'node:child_process';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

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

const isolatedEnv = { HOME: '/nonexistent-perch-test-home', PERCH_CONFIG_DIR: '/nonexistent-perch-test-home', PI_CODING_AGENT_DIR: '/nonexistent-perch-test-home', OMP_PROFILE: '', PI_PROFILE: '', PATH: process.env.PATH };

test('MCP validates all managed arguments before any CLI work and preserves query error contracts', async () => {
  let calls = 0;
  const rt = createMcpRuntime({ env: isolatedEnv, runCli: async () => { calls++; return { code: 0, stdout: '[]', stderr: '' }; } });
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
  const rt = createMcpRuntime({ env: isolatedEnv, runCli: async args => {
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

// 合成托管 CLI：启动回执、发送回执和可替换的等待行为，不接触真实会话。
function syntheticRuntime(onWait) {
  const invocations = [];
  let next = 0;
  const rt = createMcpRuntime({ env: isolatedEnv, runCli: async (args, { signal }) => {
    invocations.push(args.slice());
    if (args[2] === 'start') {
      const id = `codex:synthetic-${++next}`;
      return { code: 0, stdout: JSON.stringify({ id, provider: 'codex', ...(args.includes('--role=reviewer') ? { role: 'reviewer' } : {}), _identity: { id, generation: `generation-${next}` } }), stderr: '' };
    }
    if (args[2] === 'send') return { code: 0, stdout: '{"accepted":true}', stderr: '' };
    if (args[2] === 'wait') return onWait(args, signal, invocations);
    throw new Error(`unexpected CLI ${args.slice(2).join(' ')}`);
  } });
  return { rt, invocations };
}

function toolText(response) {
  return JSON.parse(response.result.content[0].text);
}

test('MCP wait_all returns every result without stopping a sibling that is still running', { timeout: 5000 }, async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let slowEntered;
  const entered = new Promise(resolve => { slowEntered = resolve; });
  const { rt, invocations } = syntheticRuntime(async (args, signal) => {
    if (args[3] === 'codex:synthetic-1') return { code: 1, stdout: '', stderr: 'first worker failed' };
    slowEntered();
    await gate;
    assert.equal(signal.aborted, false);
    return { code: 0, stdout: JSON.stringify({ id: args[3], status: 'completed' }), stderr: '' };
  });
  const a = await rt.callTool('perch_start', { provider: 'codex' });
  const b = await rt.callTool('perch_start', { provider: 'codex' });
  const controller = new AbortController();
  const pending = rt.callTool('perch_wait_all', { ids: [a.id, b.id], timeout: 5 }, controller.signal);
  await entered;
  assert.equal(controller.signal.aborted, false);
  assert.equal(invocations.some(args => args[2] === 'close'), false);
  release();
  assert.deepEqual(await pending, [
    { id: a.id, status: 'failed', error: 'first worker failed' },
    { id: b.id, status: 'completed' },
  ]);
  assert.equal(invocations.some(args => args[2] === 'close'), false);
});

test('MCP wait_all cancel keeps finished results and does not close live sessions', { timeout: 5000 }, async () => {
  let enteredCount = 0;
  let markEntered;
  const bothEntered = new Promise(resolve => { markEntered = resolve; });
  const { rt, invocations } = syntheticRuntime((args, signal) => {
    enteredCount += 1;
    if (enteredCount === 2) markEntered();
    if (args[3] === 'codex:synthetic-1') return Promise.resolve({ code: 0, stdout: JSON.stringify({ id: args[3], status: 'completed' }), stderr: '' });
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('Query cancelled'), { name: 'AbortError' })), { once: true });
    });
  });
  const a = await rt.callTool('perch_start', { provider: 'codex' });
  const b = await rt.callTool('perch_start', { provider: 'codex' });
  const pending = rt.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'perch_wait_all', arguments: { ids: [a.id, b.id], timeout: 30 } } });
  await bothEntered;
  await rt.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } });
  const response = await pending;
  assert.ok(response, 'cancelled wait_all must return each finished or interrupted result');
  const rows = toolText(response);
  assert.deepEqual(rows[0], { id: a.id, status: 'completed' });
  assert.equal(rows[1].id, b.id);
  assert.equal(rows[1].status, 'interrupted');
  assert.equal(invocations.some(args => args[2] === 'close'), false);
  assert.deepEqual(await rt.callTool('perch_send', { id: b.id, text: 'still live' }), { accepted: true });
});

test('MCP shutdown during wait_all keeps finished results and does not close live sessions', { timeout: 5000 }, async () => {
  let enteredCount = 0;
  let markEntered;
  const bothEntered = new Promise(resolve => { markEntered = resolve; });
  const { rt, invocations } = syntheticRuntime((args, signal) => {
    enteredCount += 1;
    if (enteredCount === 2) markEntered();
    if (args[3] === 'codex:synthetic-1') return Promise.resolve({ code: 0, stdout: JSON.stringify({ id: args[3], status: 'completed' }), stderr: '' });
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('Query cancelled'), { name: 'AbortError' })), { once: true });
    });
  });
  const a = await rt.callTool('perch_start', { provider: 'codex' });
  const b = await rt.callTool('perch_start', { provider: 'codex' });
  const pending = rt.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'perch_wait_all', arguments: { ids: [a.id, b.id], timeout: 30 } } });
  await bothEntered;
  rt.shutdown();
  const response = await pending;
  assert.ok(response, 'shutdown must still return each finished or interrupted wait_all result');
  const rows = toolText(response);
  assert.deepEqual(rows[0], { id: a.id, status: 'completed' });
  assert.equal(rows[1].status, 'interrupted');
  assert.equal(invocations.some(args => args[2] === 'close'), false);
});

test('MCP start injects role and worker prompts while preserving the user text', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-role-prompt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.perch'));
  await mkdir(join(root, 'no-global'));
  await mkdir(join(root, 'no-agent'));
  await writeFile(join(root, '.perch', 'config.yml'), [
    'workerPromptPrefix: "[Worker] Do not recurse."',
    'roles:',
    '  reviewer:',
    '    provider: codex',
    '    label: 评审',
    '    write: false',
    '    promptPrefix: Read the diff',
    '    constraints: 不要改文件',
    '',
  ].join('\n'));
  const env = { HOME: root, PERCH_CONFIG_DIR: join(root, 'no-global'), PI_CODING_AGENT_DIR: join(root, 'no-agent'), OMP_PROFILE: '', PI_PROFILE: '', PATH: process.env.PATH };
  const invocations = [];
  let next = 0;
  const rt = createMcpRuntime({ cwd: root, env, runCli: async args => {
    invocations.push(args.slice());
    if (args[2] === 'start') {
      const id = `codex:synthetic-${++next}`;
      return { code: 0, stdout: JSON.stringify({ id, provider: 'codex', ...(args.includes('--role=reviewer') ? { role: 'reviewer' } : {}), _identity: { id, generation: `generation-${next}` } }), stderr: '' };
    }
    if (args[2] === 'send') return { code: 0, stdout: '{"accepted":true}', stderr: '' };
    throw new Error(`unexpected CLI ${args.slice(2).join(' ')}`);
  } });
  const listed = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const startTool = listed.result.tools.find(tool => tool.name === 'perch_start');
  const closeTool = listed.result.tools.find(tool => tool.name === 'perch_close');
  assert.equal(startTool.inputSchema.properties.prompt.type, 'string');
  assert.equal(startTool.inputSchema.properties.allowNoRole.type, 'boolean');
  assert.equal(closeTool.inputSchema.properties.force.type, 'boolean');
  assert.ok(closeTool.inputSchema.properties.force.description);
  assert.match(startTool.description, /role prompt/i);
  // 角色护栏：项目/用户配置了 roles 时，未传 role 且未显式 allowNoRole: true 必须拒绝
  await assert.rejects(rt.callTool('perch_start', { provider: 'codex' }), /role is required/i);
  const user = '请只审查用户原文';
  const started = await rt.callTool('perch_start', { role: 'reviewer', prompt: user });
  assert.equal(started.role, 'reviewer');
  assert.equal(started.accepted, true);
  const send = invocations.find(args => args[2] === 'send');
  const text = send.at(-1);
  assert.equal(send.at(-2), '--');
  assert.ok(text.startsWith('[Worker] Do not recurse.'));
  assert.ok(text.includes('[Role: reviewer / 评审]\nRead the diff\n只读边界：本轮禁止修改源码、配置文件或执行提交/推送。\n角色约束：不要改文件'));
  assert.ok(text.endsWith(user));
  assert.equal(text.indexOf(user), text.lastIndexOf(user));
  const before = invocations.length;
  const plain = await rt.callTool('perch_start', { provider: 'codex', allowNoRole: true });
  assert.equal(plain.accepted, undefined);
  assert.equal(invocations.length, before + 1);
  assert.equal(invocations.at(-1)[2], 'start');
  const duplicate = '请只审查用户原文 [Worker] Do not recurse. tail';
  const again = await rt.callTool('perch_start', { provider: 'codex', allowNoRole: true, prompt: duplicate });
  assert.equal(again.accepted, true);
  const wrapped = invocations.at(-1).at(-1);
  assert.equal(wrapped.match(/\[Worker\] Do not recurse\./g).length, 1);
  assert.ok(wrapped.endsWith(duplicate));

  // 空 prompt 启动后，首次 perch_send 若被中止（前置校验拒绝）不得丢失 pendingPrefix，后续首次真实发送仍应补注一次
  const emptyRole = await rt.callTool('perch_start', { role: 'reviewer' });
  assert.equal(emptyRole.accepted, undefined);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(rt.callTool('perch_send', { id: emptyRole.id, text: 'cancelled before dispatch' }, aborted.signal), /Query cancelled/);
  await rt.callTool('perch_send', { id: emptyRole.id, text: 'first turn' });
  const firstSent = invocations.at(-1).at(-1);
  assert.ok(firstSent.startsWith('[Worker] Do not recurse.'));
  assert.ok(firstSent.includes('[Role: reviewer / 评审]'));
  assert.ok(firstSent.endsWith('first turn'));
  await rt.callTool('perch_send', { id: emptyRole.id, text: 'second turn' });
  const secondSent = invocations.at(-1).at(-1);
  assert.equal(secondSent, 'second turn');
});

test('MCP help documents managed prompt injection without changing CLI start', () => {
  for (const [lang, pattern] of [['en', /injects the role prompt around the original user text/], ['zh', /角色提示词会包在用户原文之外/]]) {
    const help = spawnSync(process.execPath, [cli, 'mcp', '--help', '--lang', lang], { encoding: 'utf8', timeout: 5000 });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, pattern);
  }
  const start = spawnSync(process.execPath, [cli, 'start', '--help', '--lang', 'en'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.stdout, /Managed sessions apply them on their first send/);
  assert.match(start.stdout, /without sending a prompt/);
});
