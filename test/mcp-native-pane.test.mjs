import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpRuntime } from '../mcp.mjs';

const ok = value => ({ code: 0, signal: null, stdout: JSON.stringify(value), stderr: '' });
const isolatedEnv = { HOME: '/nonexistent-perch-test-home', PERCH_CONFIG_DIR: '/nonexistent-perch-test-home', PI_CODING_AGENT_DIR: '/nonexistent-perch-test-home', OMP_PROFILE: '', PI_PROFILE: '', PATH: process.env.PATH };

// 合成 CLI 只回放启动回执和列表；窗格存活用注入替身，不连接真实终端。
function paneRuntime({ live = () => true, discoverTimeoutMs = 200, onStart, cwd = '/work', env = isolatedEnv } = {}) {
  const calls = [];
  const closed = [];
  const sessions = [];
  let activeStarts = 0;
  let maxActiveStarts = 0;
  const rt = createMcpRuntime({
    cwd,
    env,
    discoverTimeoutMs,
    pollIntervalMs: 5,
    isTernLive: async id => live(id),
    closePane: async pane => {
      closed.push(pane);
      return true;
    },
    runCli: async args => {
      calls.push(args.slice());
      if (args[0] === 'list') return ok(sessions.map(row => ({ ...row })));
      if (args[0] === 'start') {
        activeStarts += 1;
        maxActiveStarts = Math.max(maxActiveStarts, activeStarts);
        await new Promise(resolve => setTimeout(resolve, 20));
        activeStarts -= 1;
        const created = onStart?.(args, sessions) ?? {
          id: `omp:native-${sessions.length + 1}`,
          pane: { backend: 'tern', id: `pane-${sessions.length + 1}` },
        };
        if (!Number.isSafeInteger(created.pid) || created.pid <= 0) created.pid = 1000 + sessions.length + 1;
        sessions.push({ id: created.id, kind: 'session', send: true, cwd: '/work', pid: created.pid });
        return ok({ provider: args[1], mode: 'native', pane: created.pane, pid: created.pid });
      }
      if (args[0] === 'send') return ok({ accepted: true, ...(args.includes('--steer') ? { steered: true } : {}) });
      if (args[0] === 'input') return ok({ accepted: true });
      if (args[0] === 'close') return ok({ id: args[1], closed: true });
      if (args[0] === 'wait') return ok({ id: args[1], status: 'completed' });
      if (args[0] === 'history') return ok([{ role: 'assistant', text: 'done' }]);
      throw new Error(`unexpected CLI: ${args.join(' ')}`);
    },
  });
  return { rt, calls, closed, sessions, maxActive: () => maxActiveStarts };
}

test('managed start stays behind the internal managed boundary', async () => {
  const calls = [];
  const rt = createMcpRuntime({ env: isolatedEnv, runCli: async args => {
    calls.push(args.slice());
    const id = 'codex:managed-1';
    return ok({ id, provider: 'codex', _identity: { id, generation: 'generation-1' } });
  } });
  assert.deepEqual(await rt.callTool('perch_start', { provider: 'codex' }), { id: 'codex:managed-1', provider: 'codex' });
  assert.equal(calls[0][0], '--perch-internal-managed');
  assert.equal(calls[0].includes('--native'), false);
  assert.equal(calls[0].some(arg => /^--pane(?:=|$)/.test(arg)), false);
});

test('invalid native pane combinations and input keys do not call the CLI', async () => {
  let calls = 0;
  const rt = createMcpRuntime({ env: isolatedEnv, runCli: async () => { calls += 1; return ok({}); } });
  for (const args of [
    { provider: 'codex', native: true },
    { provider: 'codex', pane: 'right' },
    { provider: 'omp', native: true, pane: 'tern' },
    { provider: 'omp', native: true, pane: 'right', workspace: 'w', tab: 't' },
    { provider: 'omp', native: true, pane: 'tern', workspace: 'w', tab: 't', split: 'down' },
    { provider: 'omp', native: true, pane: 'right', target: '-bad' },
    { provider: 'omp', native: true, pane: 'attach' },
  ]) await assert.rejects(rt.callTool('perch_start', args));
  await assert.rejects(rt.callTool('perch_input', { id: 'omp:unowned', key: 'not-a-key' }));
  assert.equal(calls, 0);
});

test('input key cannot be combined with text on an owned native pane', async () => {
  const { rt, calls } = paneRuntime();
  const started = await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' });
  const before = calls.length;
  await assert.rejects(rt.callTool('perch_input', { id: started.id, key: 'enter', text: 'x' }), /cannot be combined/);
  assert.equal(calls.length, before);
});


test('native launches stay serialized and later right panes stack downward', async () => {
  let next = 0;
  const { rt, calls, maxActive } = paneRuntime({
    onStart: () => {
      next += 1;
      return { id: `omp:native-${next}`, pane: { backend: 'tern', id: `pane-${next}` } };
    },
  });
  await Promise.all([
    rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' }),
    rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' }),
  ]);
  const starts = calls.filter(args => args[0] === 'start');
  assert.equal(starts.length, 2);
  assert.equal(maxActive(), 1);
  assert.equal(starts[0].includes('--target'), false);
  assert.equal(starts[0].includes('--perch-internal-managed'), false);
  assert.equal(starts[1][starts[1].indexOf('--split') + 1], 'down');
  assert.equal(starts[1][starts[1].indexOf('--target') + 1], 'pane-1');
});

test('a dead right pane is skipped and an explicit target is not replaced', async () => {
  let next = 0;
  const { rt, calls } = paneRuntime({
    live: async id => id !== 'pane-1',
    onStart: args => {
      next += 1;
      return { id: `omp:native-${next}`, pane: { backend: 'tern', id: args.includes('user-pane') ? 'pane-explicit' : `pane-${next}` } };
    },
  });
  await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' });
  await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' });
  await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right', split: 'right', target: 'user-pane' });
  const starts = calls.filter(args => args[0] === 'start');
  assert.equal(starts[1].includes('--target'), false);
  assert.equal(starts[2][starts[2].indexOf('--split') + 1], 'right');
  assert.equal(starts[2][starts[2].indexOf('--target') + 1], 'user-pane');
});

test('AGY prompt discovery timeout leaves the pane and an empty pane is closed', async () => {
  const calls = [];
  const closed = [];
  const rt = createMcpRuntime({
    cwd: '/work',
    env: isolatedEnv,
    discoverTimeoutMs: 20,
    pollIntervalMs: 5,
    isTernLive: async () => false,
    closePane: async pane => {
      closed.push(pane);
      return true;
    },
    runCli: async args => {
      calls.push(args.slice());
      if (args[0] === 'list') return ok([]);
      if (args[0] === 'start') return ok({ provider: args[1], mode: 'native', pane: { backend: 'tern', id: `${args[1]}-pane` } });
      throw new Error(`unexpected CLI: ${args.join(' ')}`);
    },
  });
  await assert.rejects(
    rt.callTool('perch_start', { provider: 'agy', native: true, pane: 'right', prompt: 'read this' }),
    /left open/,
  );
  const agyStart = calls.find(args => args[0] === 'start' && args[1] === 'agy');
  assert.ok(agyStart.some(arg => arg.startsWith('--prompt=') && arg.includes('read this')));
  assert.equal(agyStart.some(arg => arg.includes('agent-session-agy-prompts')), false);
  assert.equal(calls.some(args => args[0] === '--perch-internal-managed' || args[0] === 'send'), false);
  assert.deepEqual(closed, []);
  await assert.rejects(
    rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' }),
    /Orphan pane closed/,
  );
  assert.equal(calls.filter(args => args[0] === 'start' && args[1] === 'omp').some(args => args.some(arg => arg.startsWith('--prompt='))), false);
  assert.deepEqual(closed, [{ backend: 'tern', id: 'omp-pane' }]);
});

test('unowned native commands are rejected and a closed pane id cannot be rebound', async () => {
  const { rt, calls, closed, sessions } = paneRuntime({
    onStart: args => ({
      id: 'omp:native-owned',
      pane: { backend: 'tern', id: args.includes('pane-new') ? 'pane-new' : 'pane-owned' },
    }),
  });
  const started = await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' });
  assert.equal(started.mode, 'native');
  assert.deepEqual(started.pane, { backend: 'tern', id: 'pane-owned' });
  const before = calls.length;
  assert.deepEqual(await rt.callTool('perch_history', { id: started.id }), [{ role: 'assistant', text: 'done' }]);
  await assert.rejects(rt.callTool('perch_send', { id: 'omp:stranger', text: 'no' }), /not owned/);
  await assert.rejects(rt.callTool('perch_input', { id: 'omp:stranger', text: 'no' }), /not owned/);
  await assert.rejects(rt.callTool('perch_close', { id: 'omp:stranger' }), /not owned/);
  await assert.rejects(rt.callTool('perch_wait', { id: 'omp:stranger', timeout: 0 }), /not owned/);
  await assert.rejects(rt.callTool('perch_wait_all', { ids: [started.id, 'omp:stranger'], timeout: 0 }), /not owned/);
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1)[0], 'history');
  assert.deepEqual(await rt.callTool('perch_close', { id: started.id }), { id: started.id, closed: true });
  assert.deepEqual(closed.at(-1), started.pane);
  await assert.rejects(rt.callTool('perch_send', { id: started.id, text: 'again' }), /not owned/);
  await assert.rejects(rt.callTool('perch_input', { id: started.id, text: 'again' }), /not owned/);
  await assert.rejects(rt.callTool('perch_history', { id: started.id }), /not owned/);
  sessions.length = 0;
  await assert.rejects(
    rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right', target: 'pane-new' }),
    /refusing rebind/,
  );
  assert.deepEqual(closed.at(-1), { backend: 'tern', id: 'pane-new' });
});

test('a closed managed id cannot fall back to public history', async () => {
  const calls = [];
  const rt = createMcpRuntime({ env: isolatedEnv, runCli: async args => {
    calls.push(args.slice());
    if (args[2] === 'start') {
      const id = 'codex:managed-1';
      return ok({ id, provider: 'codex', _identity: { id, generation: 'generation-1' } });
    }
    if (args[2] === 'close') return ok({ id: args[3], closed: true });
    if (args[0] === 'history') return ok([{ role: 'assistant', text: 'leaked' }]);
    throw new Error(args.join(' '));
  } });
  const started = await rt.callTool('perch_start', { provider: 'codex' });
  assert.deepEqual(await rt.callTool('perch_close', { id: started.id }), { id: started.id, closed: true });
  await assert.rejects(rt.callTool('perch_history', { id: started.id }), /not owned/);
  assert.equal(calls.some(args => args[0] === 'history'), false);
});


test('native AGY steer is rejected without a follow-up queue and input reaches the owned pane', async () => {
  let agy = true;
  const { rt, calls } = paneRuntime({
    onStart: args => {
      const provider = args[1];
      const id = agy ? 'agy:native-1.aaaaaaaaaaaaaaaa-11111111-1111-1111-1111-111111111111' : 'omp:native-owned';
      agy = false;
      return { id, pane: { backend: provider === 'agy' ? 'tern' : 'tmux', id: `${provider}-pane` } };
    },
  });
  const started = await rt.callTool('perch_start', { provider: 'agy', native: true, pane: 'right', prompt: 'task' });
  const agyStart = calls.filter(args => args[0] === 'start');
  assert.equal(agyStart.length, 1);
  assert.ok(agyStart[0].some(arg => arg.startsWith('--prompt=') && arg.includes('task')));
  assert.equal(calls.some(args => args[0] === 'send'), false);
  const before = calls.length;
  await assert.rejects(
    rt.callTool('perch_send', { id: started.id, text: 'redirect', steer: true }),
    /--steer is supported only for OMP, Codex, Claude and managed AGY/,
  );
  assert.equal(calls.length, before);
  assert.equal(JSON.stringify(calls).includes('nativeFollowUps'), false);
  const omp = await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'tmux', workspace: 'ws', tab: 'main' });
  assert.deepEqual(await rt.callTool('perch_send', { id: omp.id, text: 'redirect', steer: true }), { accepted: true, steered: true });
  assert.ok(calls.at(-1).includes('--steer'));
  assert.deepEqual(await rt.callTool('perch_input', { id: started.id, text: 'hello', enter: true }), { accepted: true });
  assert.equal(calls.at(-1).at(-1), 'hello');
  assert.ok(calls.at(-1).includes('--enter'));
  assert.deepEqual(await rt.callTool('perch_input', { id: started.id, key: 'ctrl+enter' }), { accepted: true });
  assert.ok(calls.at(-1).includes('--key'));
  assert.ok(calls.at(-1).includes('ctrl+enter'));
});

test('native discovery binds the launched process and does not claim another connection', async () => {
  const calls = [];
  const rt = createMcpRuntime({
    cwd: '/work',
    env: isolatedEnv,
    discoverTimeoutMs: 40,
    pollIntervalMs: 5,
    isTernLive: async () => false,
    closePane: async () => true,
    runCli: async args => {
      calls.push(args.slice());
      if (args[0] === 'list') {
        const seen = calls.filter(item => item[0] === 'list').length;
        if (seen === 1) return ok([]);
        return ok([
          { id: 'omp:foreign', kind: 'session', send: true, cwd: '/work', pid: 99 },
          { id: 'omp:ours', kind: 'session', send: true, cwd: '/elsewhere', pid: 11 },
        ]);
      }
      if (args[0] === 'start') return ok({ provider: 'omp', mode: 'native', pane: { backend: 'tern', id: 'pane-ours' }, pid: 11 });
      if (args[0] === 'input' || args[0] === 'close') return ok({ accepted: true, id: args[1], closed: true });
      throw new Error(args.join(' '));
    },
  });
  const started = await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' });
  assert.equal(started.id, 'omp:ours');
  await assert.rejects(rt.callTool('perch_input', { id: 'omp:foreign', text: 'no' }), /not owned/);
  await assert.rejects(rt.callTool('perch_close', { id: 'omp:foreign' }), /not owned/);
  assert.equal(calls.some(args => args[0] === 'input' || (args[0] === 'close' && args[1] === 'omp:foreign')), false);
});

test('a foreign session is not claimed when the launched process never appears', async () => {
  let lists = 0;
  const rt = createMcpRuntime({
    cwd: '/work',
    env: isolatedEnv,
    discoverTimeoutMs: 25,
    pollIntervalMs: 5,
    isTernLive: async () => false,
    closePane: async () => true,
    runCli: async args => {
      if (args[0] === 'list') {
        lists += 1;
        if (lists === 1) return ok([]);
        return ok([{ id: 'omp:foreign', kind: 'session', send: true, cwd: '/work', pid: 99 }]);
      }
      if (args[0] === 'start') return ok({ provider: 'omp', mode: 'native', pane: { backend: 'tern', id: 'pane-ours' }, pid: 11 });
      if (args[0] === 'input') return ok({ accepted: true });
      throw new Error(args.join(' '));
    },
  });
  await assert.rejects(rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' }), /did not register|Orphan pane/);
  await assert.rejects(rt.callTool('perch_input', { id: 'omp:foreign', text: 'x' }), /not owned/);
});

test('cancellation before the pane receipt is accepted still closes that pane', async () => {
  const closed = [];
  const rt = createMcpRuntime({
    env: isolatedEnv,
    closePane: async pane => {
      closed.push(pane);
      return true;
    },
    runCli: async args => {
      if (args[0] === 'start') return {
        code: 0,
        signal: 'SIGTERM',
        stdout: JSON.stringify({ provider: 'omp', mode: 'native', pane: { backend: 'tern', id: 'pane-cut' }, pid: 11 }),
        stderr: '',
      };
      throw new Error(args.join(' '));
    },
  });
  await assert.rejects(rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' }));
  assert.deepEqual(closed, [{ backend: 'tern', id: 'pane-cut' }]);
});

test('a failed pane close is not reported as closed and an AGY prompt timeout stays closable', async () => {
  const closed = [];
  const rt = createMcpRuntime({
    cwd: '/work',
    env: isolatedEnv,
    discoverTimeoutMs: 20,
    pollIntervalMs: 5,
    isTernLive: async () => false,
    closePane: async pane => {
      closed.push(pane);
      return pane.id !== 'stuck';
    },
    runCli: async args => {
      if (args[0] === 'list') return ok([]);
      if (args[0] === 'start') {
        const provider = args[1];
        return ok({ provider, mode: 'native', pane: { backend: 'tern', id: provider === 'omp' ? 'stuck' : 'agy-kept' }, pid: 11 });
      }
      throw new Error(args.join(' '));
    },
  });
  await assert.rejects(rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' }), error => {
    assert.match(error.message, /could not be closed/);
    assert.doesNotMatch(error.message, /Orphan pane closed/);
    return true;
  });
  await assert.rejects(rt.callTool('perch_start', { provider: 'agy', native: true, pane: 'right', prompt: 'task' }), /left open/);
  assert.equal(closed.some(pane => pane.id === 'agy-kept'), false);
  assert.deepEqual(await rt.callTool('perch_close', { id: 'native-pane:tern:agy-kept' }), { id: 'native-pane:tern:agy-kept', closed: true });
  assert.deepEqual(closed.at(-1), { backend: 'tern', id: 'agy-kept' });
});

test('discovery keeps polling when the startup receipt has no process id', async () => {
  let lookups = 0;
  const rt = createMcpRuntime({
    cwd: '/work',
    env: isolatedEnv,
    discoverTimeoutMs: 80,
    pollIntervalMs: 5,
    isTernLive: async () => false,
    closePane: async () => true,
    paneProcess: async () => {
      lookups += 1;
      return lookups < 3 ? undefined : { pid: 11 };
    },
    runCli: async args => {
      if (args[0] === 'list') return ok([{ id: 'omp:late', kind: 'session', send: true, pid: 11 }]);
      if (args[0] === 'start') return ok({ provider: 'omp', mode: 'native', pane: { backend: 'tern', id: 'pane-late' } });
      throw new Error(args.join(' '));
    },
  });
  const started = await rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' });
  assert.equal(started.id, 'omp:late');
  assert.ok(lookups >= 3);
});

test('codex and claude native panes are rejected before a pane is opened', async () => {
  const calls = [];
  const rt = createMcpRuntime({ env: isolatedEnv, runCli: async args => { calls.push(args.slice()); return ok({}); } });
  for (const provider of ['codex', 'claude']) {
    await assert.rejects(rt.callTool('perch_start', { provider, native: true, pane: 'right' }), /only omp and agy/);
  }
  assert.equal(calls.length, 0);
});

test('prototype role names are rejected before native launch', async () => {
  const calls = [];
  const rt = createMcpRuntime({ cwd: '/work', env: isolatedEnv, runCli: async args => { calls.push(args.slice()); return ok({}); } });
  await assert.rejects(rt.callTool('perch_start', { role: 'toString', native: true, pane: 'right' }), /Unknown role/);
  await assert.rejects(rt.callTool('perch_start', { role: '__proto__', native: true, pane: 'right' }), /Unknown role/);
  assert.equal(calls.length, 0);
});

test('perch_close refuses to close a running native pane unless force is true', async () => {
  const { rt, closed, sessions } = paneRuntime({
    onStart: () => ({
      id: 'agy:native-1001.0123456789abcdef-11111111-1111-4111-8111-111111111111',
      pane: { backend: 'tern', id: 'pane-running-agy' },
    }),
  });
  const started = await rt.callTool('perch_start', { provider: 'agy', native: true, pane: 'right' });
  sessions[0].status = 'running';
  await assert.rejects(
    rt.callTool('perch_close', { id: started.id }),
    /running.*force/i,
  );
  assert.equal(closed.length, 0, 'running native pane must not be closed without force');
  assert.deepEqual(await rt.callTool('perch_close', { id: started.id, force: true }), { id: started.id, closed: true });
  assert.deepEqual(closed.at(-1), { backend: 'tern', id: 'pane-running-agy' });
});

test('native perch_start enforces configured role guardrail and injects workerPromptPrefix once on first perch_send when started without prompt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-native-role-prefix-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.perch'));
  await writeFile(join(root, '.perch', 'config.yml'), [
    'workerPromptPrefix: "[Worker] Stay scoped."',
    'roles:',
    '  coder:',
    '    provider: omp',
    '    promptPrefix: Edit carefully',
    '',
  ].join('\n'));
  const env = { HOME: root, PERCH_CONFIG_DIR: join(root, 'no-global'), PI_CODING_AGENT_DIR: join(root, 'no-agent'), OMP_PROFILE: '', PI_PROFILE: '', PATH: process.env.PATH };
  const { rt, calls } = paneRuntime({ cwd: root, env });

  await assert.rejects(
    rt.callTool('perch_start', { provider: 'omp', native: true, pane: 'right' }),
    /role is required/i,
  );
  const started = await rt.callTool('perch_start', { role: 'coder', native: true, pane: 'right' });
  await rt.callTool('perch_send', { id: started.id, text: 'turn 1' });
  const firstSend = calls.filter(args => args[0] === 'send').at(-1);
  assert.ok(firstSend.at(-1).startsWith('[Worker] Stay scoped.'));
  assert.ok(firstSend.at(-1).includes('[Role: coder]\nEdit carefully'));
  assert.ok(firstSend.at(-1).endsWith('turn 1'));

  await rt.callTool('perch_send', { id: started.id, text: 'turn 2' });
  const secondSend = calls.filter(args => args[0] === 'send').at(-1);
  assert.equal(secondSend.at(-1), 'turn 2');

  await rt.callTool('perch_start', { role: 'coder', native: true, pane: 'right', prompt: 'initial task' });
  const inlineStart = calls.filter(args => args[0] === 'start').at(-1);
  assert.ok(inlineStart.includes('--role'));
  assert.ok(inlineStart.includes('--prompt=initial task'), 'CLI owns the one-time role wrapping');
});

test('native perch_start validates skills before pane launch, forwards --skill with inline prompt, and consumes pending skills once on first send', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-native-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillsDir = join(root, 'skills');
  await Promise.all([
    mkdir(join(root, '.perch'), { recursive: true }),
    mkdir(join(skillsDir, 'alpha'), { recursive: true }),
    mkdir(join(skillsDir, 'beta'), { recursive: true }),
  ]);
  await writeFile(join(skillsDir, 'alpha', 'SKILL.md'), '# Alpha\nDo A.\n');
  await writeFile(join(skillsDir, 'beta', 'SKILL.md'), '# Beta\nDo B.\n');
  await writeFile(join(root, '.perch', 'config.yml'), [
    'roles:',
    '  coder:',
    '    provider: omp',
    '    defaultSkills: [alpha, absent-default]',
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
  const { rt, calls } = paneRuntime({ cwd: root, env });

  await assert.rejects(rt.callTool('perch_start', { role: 'coder', native: true, pane: 'right', skills: ['missing-skill'] }), /missing-skill/);
  assert.equal(calls.length, 0);

  const startedEmpty = await rt.callTool('perch_start', { role: 'coder', native: true, pane: 'right', skills: ['beta'] });
  assert.deepEqual(startedEmpty.injectedSkills, ['alpha', 'beta']);
  assert.deepEqual(startedEmpty.missingDefaultSkills, ['absent-default']);
  const turn1 = await rt.callTool('perch_send', { id: startedEmpty.id, text: 'native turn 1' });
  assert.deepEqual(turn1.injectedSkills, ['alpha', 'beta']);
  assert.deepEqual(turn1.missingDefaultSkills, ['absent-default']);
  const sent1 = calls.filter(args => args[0] === 'send').at(-1).at(-1);
  assert.ok(sent1.includes('[Skill: alpha |'));
  assert.ok(sent1.includes('[Skill: beta |'));
  assert.ok(sent1.endsWith('native turn 1'));

  const turn2 = await rt.callTool('perch_send', { id: startedEmpty.id, text: 'native turn 2' });
  assert.deepEqual(turn2, { accepted: true });
  assert.equal(calls.filter(args => args[0] === 'send').at(-1).at(-1), 'native turn 2');

  const startedInline = await rt.callTool('perch_start', { role: 'coder', native: true, pane: 'right', skills: ['beta'], prompt: 'inline task' });
  assert.deepEqual(startedInline.injectedSkills, ['alpha', 'beta']);
  assert.deepEqual(startedInline.missingDefaultSkills, ['absent-default']);
  const inlineStart = calls.filter(args => args[0] === 'start').at(-1);
  assert.ok(inlineStart.includes('--skill'));
  assert.ok(inlineStart.includes('beta'));
  assert.ok(inlineStart.includes('--prompt=inline task'));
});


