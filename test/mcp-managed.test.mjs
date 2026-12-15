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

test('MCP perch_start exposes skills schema, fails fast before CLI work, injects skills with prompt or once on first send', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillsDir = join(root, 'skills');
  await Promise.all([
    mkdir(join(root, '.perch'), { recursive: true }),
    mkdir(join(root, 'no-global'), { recursive: true }),
    mkdir(join(root, 'no-agent'), { recursive: true }),
    mkdir(join(skillsDir, 'alpha'), { recursive: true }),
    mkdir(join(skillsDir, 'beta'), { recursive: true }),
  ]);
  await writeFile(join(skillsDir, 'alpha', 'SKILL.md'), '# Alpha Skill\nCheck A.\n\n---\n\n**team-context metadata**\n- scope: shared\n');
  await writeFile(join(skillsDir, 'beta', 'SKILL.md'), '# Beta Skill\nCheck B.\n');
  await writeFile(join(root, '.perch', 'config.yml'), [
    'roles:',
    '  reviewer:',
    '    provider: codex',
    '    write: false',
    '    defaultSkills: [alpha, missing-default]',
    '',
  ].join('\n'));
  const env = {
    HOME: root,
    PERCH_CONFIG_DIR: join(root, 'no-global'),
    PI_CODING_AGENT_DIR: join(root, 'no-agent'),
    PERCH_SKILLS_DIR: skillsDir,
    OMP_PROFILE: '',
    PI_PROFILE: '',
    PATH: process.env.PATH,
  };
  const invocations = [];
  let next = 0;
  let rejectNextSend = false;
  const rt = createMcpRuntime({
    cwd: root,
    env,
    runCli: async args => {
      invocations.push(args.slice());
      if (args[2] === 'start') {
        const id = `codex:skills-${++next}`;
        return { code: 0, stdout: JSON.stringify({ id, provider: 'codex', ...(args.includes('--role=reviewer') ? { role: 'reviewer' } : {}), _identity: { id, generation: `gen-${next}` } }), stderr: '' };
      }
      if (args[2] === 'send') {
        if (rejectNextSend) {
          rejectNextSend = false;
          return { code: 1, stdout: '{"accepted":false}', stderr: 'busy' };
        }
        return { code: 0, stdout: '{"accepted":true}', stderr: '' };
      }
      throw new Error(`unexpected CLI ${args.slice(2).join(' ')}`);
    },
  });

  // 1. tools/list 暴露 skills 数组 schema
  const listed = await rt.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const startTool = listed.result.tools.find(tool => tool.name === 'perch_start');
  assert.deepEqual(startTool.inputSchema.properties.skills.type, 'array');
  assert.deepEqual(startTool.inputSchema.properties.skills.items, { type: 'string' });

  // 2. 非法/缺失显式 skills 启动前直接失败，不调用 CLI
  await assert.rejects(rt.callTool('perch_start', { role: 'reviewer', skills: ['../bad'] }), /Invalid skill name/);
  await assert.rejects(rt.callTool('perch_start', { role: 'reviewer', skills: ['absent-explicit'] }), /absent-explicit/);
  assert.equal(invocations.length, 0);

  // 3. 带 prompt 启动：合并去重 defaultSkills + skills 并透出 injectedSkills / missingDefaultSkills
  const withPrompt = await rt.callTool('perch_start', { role: 'reviewer', skills: ['beta', 'alpha'], prompt: 'review diff' });
  assert.equal(withPrompt.accepted, true);
  assert.deepEqual(withPrompt.injectedSkills, ['alpha', 'beta']);
  assert.deepEqual(withPrompt.missingDefaultSkills, ['missing-default']);
  const sentWithPrompt = invocations.find(args => args[2] === 'send').at(-1);
  assert.ok(sentWithPrompt.includes('[Skill: alpha |'));
  assert.ok(sentWithPrompt.includes('[Skill: beta |'));
  assert.doesNotMatch(sentWithPrompt, /team-context metadata/);
  assert.ok(sentWithPrompt.endsWith('review diff'));

  // 4. 不带 prompt 启动：首次 send 拒收时保留 pendingPrefix，重试成功时注入一次，后续 send 不重复注入
  const emptyStart = await rt.callTool('perch_start', { role: 'reviewer', skills: ['beta'] });
  assert.equal(emptyStart.accepted, undefined);
  assert.deepEqual(emptyStart.injectedSkills, ['alpha', 'beta']);
  assert.deepEqual(emptyStart.missingDefaultSkills, ['missing-default']);

  rejectNextSend = true;
  const rejected = await rt.callTool('perch_send', { id: emptyStart.id, text: 'first turn' });
  assert.deepEqual(rejected, { accepted: false });

  const firstOk = await rt.callTool('perch_send', { id: emptyStart.id, text: 'first turn' });
  assert.equal(firstOk.accepted, true);
  assert.deepEqual(firstOk.injectedSkills, ['alpha', 'beta']);
  assert.deepEqual(firstOk.missingDefaultSkills, ['missing-default']);
  const sentFirst = invocations.at(-1).at(-1);
  assert.ok(sentFirst.includes('[Skill: alpha |'));
  assert.ok(sentFirst.includes('[Skill: beta |'));
  assert.ok(sentFirst.endsWith('first turn'));

  const secondOk = await rt.callTool('perch_send', { id: emptyStart.id, text: 'second turn' });
  assert.deepEqual(secondOk, { accepted: true });
  assert.equal(invocations.at(-1).at(-1), 'second turn');

  // 5. 托管带 prompt 启动但首次投递被拒（accepted: false）时，不附带 injectedSkills（与 perch_send 口径一致）
  rejectNextSend = true;
  const rejectedStart = await rt.callTool('perch_start', { role: 'reviewer', skills: ['beta'], prompt: 'rejected prompt' });
  assert.equal(rejectedStart.accepted, false);
  assert.equal(rejectedStart.injectedSkills, undefined);
});

test('MCP handles NUL-corrupted defaultSkills without losing role constraints and uses --stdin for large wrapped prompts', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-skills-edge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillsDir = join(root, 'skills');
  await Promise.all([
    mkdir(join(root, '.perch'), { recursive: true }),
    mkdir(join(root, 'no-global'), { recursive: true }),
    mkdir(join(root, 'no-agent'), { recursive: true }),
    mkdir(join(skillsDir, 'nul-default'), { recursive: true }),
    mkdir(join(skillsDir, 'big-1'), { recursive: true }),
    mkdir(join(skillsDir, 'big-2'), { recursive: true }),
  ]);
  await writeFile(join(skillsDir, 'nul-default', 'SKILL.md'), '# Corrupt\nbad\0byte\n');
  await writeFile(join(skillsDir, 'big-1', 'SKILL.md'), `# Big 1\n${'A'.repeat(20000)}\n`);
  await writeFile(join(skillsDir, 'big-2', 'SKILL.md'), `# Big 2\n${'B'.repeat(20000)}\n`);
  await writeFile(join(root, '.perch', 'config.yml'), [
    'roles:',
    '  safe-reviewer:',
    '    provider: codex',
    '    write: false',
    '    constraints: 不要改文件',
    '    defaultSkills: [nul-default]',
    '',
  ].join('\n'));
  const env = {
    HOME: root,
    PERCH_CONFIG_DIR: join(root, 'no-global'),
    PI_CODING_AGENT_DIR: join(root, 'no-agent'),
    PERCH_SKILLS_DIR: skillsDir,
    OMP_PROFILE: '',
    PI_PROFILE: '',
    PATH: process.env.PATH,
  };
  const calls = [];
  let next = 0;
  const rt = createMcpRuntime({
    cwd: root,
    env,
    runCli: async (args, opts) => {
      calls.push({ args: args.slice(), input: opts?.input });
      if (args[2] === 'start') {
        const id = `codex:edge-${++next}`;
        return { code: 0, stdout: JSON.stringify({ id, provider: 'codex', role: 'safe-reviewer', _identity: { id, generation: `gen-${next}` } }), stderr: '' };
      }
      if (args[2] === 'send') return { code: 0, stdout: '{"accepted":true}', stderr: '' };
      throw new Error(`unexpected CLI ${args.slice(2).join(' ')}`);
    },
  });

  // 1. 含 NUL 的 defaultSkill 记入 missingDefaultSkills，首次 perch_send 仍完整保留角色只读与约束
  const nulStart = await rt.callTool('perch_start', { role: 'safe-reviewer' });
  assert.deepEqual(nulStart.missingDefaultSkills, ['nul-default']);
  assert.equal(nulStart.injectedSkills, undefined);
  await rt.callTool('perch_send', { id: nulStart.id, text: 'check constraints' });
  const nulSent = calls.at(-1).args.at(-1);
  assert.ok(nulSent.includes('只读边界'));
  assert.ok(nulSent.includes('角色约束：不要改文件'));
  assert.ok(nulSent.endsWith('check constraints'));
  assert.equal(nulSent.includes('\0'), false);

  // 2. 大 prompt + 大 skills 包装后超过 64 KiB 时，自动改走 --stdin + input 避免 Linux E2BIG
  const bigPrompt = 'P'.repeat(50000);
  const bigStart = await rt.callTool('perch_start', {
    role: 'safe-reviewer',
    skills: ['big-1', 'big-2'],
    prompt: bigPrompt,
  });
  assert.equal(bigStart.accepted, true);
  assert.deepEqual(bigStart.injectedSkills, ['big-1', 'big-2']);
  const bigSend = calls.at(-1);
  assert.ok(bigSend.args.includes('--stdin'), 'large wrapped start prompt must be sent via --stdin');
  assert.ok(typeof bigSend.input === 'string' && Buffer.byteLength(bigSend.input, 'utf8') > 65536);
  assert.ok(bigSend.input.includes('[Skill: big-1 |'));
  assert.ok(bigSend.input.includes('[Skill: big-2 |'));
  assert.ok(bigSend.input.endsWith(bigPrompt));
});
