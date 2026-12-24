import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'perch-roles-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const bin = join(root, 'bin');
  const log = join(root, 'pane.log');
  await Promise.all([mkdir(join(home, '.config', 'perch'), { recursive: true }), mkdir(join(project, '.perch'), { recursive: true }), mkdir(bin)]);
  await writeFile(join(home, '.config', 'perch', 'config.yml'), `roles:\n  scout:\n    provider: omp\n    model: base-model:high\n    write: false\n    capabilities: Read\n  other: codex:codex-model\n`);
  await writeFile(join(project, '.perch', 'config.yml'), `roles:\n  scout:\n    provider: omp\n    model: project-model:high\n    write: false\n`);
  await writeFile(join(bin, 'omp'), '#!/bin/sh\nexit 90\n', { mode: 0o755 });
  await writeFile(join(bin, 'terminal-pane'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.PANE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log(JSON.stringify({backend: 'tern', pane: 'fixture'}));\n`, { mode: 0o755 });
  const env = { PATH: bin, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), PANE_LOG: log, LC_ALL: 'C' };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 3000 });
  const panes = async () => {
    try { return (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  return { root, home, project, bin, env, run, panes };
}

test('roles lists merged configuration and sources without launching providers', async t => {
  const f = await fixture(t);
  const result = f.run('roles', '--cwd', f.project, '--json');
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.sources, [join(f.home, '.config', 'perch', 'config.yml'), join(f.project, '.perch', 'config.yml')]);
  assert.equal(data.idleCloseSeconds, 0);
  assert.deepEqual(data.roles.map(r => [r.name, r.provider, r.model, r.write]), [
    ['scout', 'omp', 'project-model:high', false], ['other', 'codex', 'codex-model', undefined],
  ]);
  const text = f.run('roles', '--cwd', f.project, '--lang', 'zh');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /scout/);
  assert.deepEqual(await f.panes(), []);
  for (const language of ['en', 'zh']) {
    for (const topic of ['roles', 'start']) {
      const help = f.run('help', topic, '--lang', language);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, topic === 'roles' ? /write: false/ : /--role/);
    }
  }
});

test('roles JSON includes effective maxConcurrent without internal configuration', async t => {
  const f = await fixture(t);
  const query = () => {
    const result = f.run('roles', '--cwd', f.project, '--json');
    assert.equal(result.status, 0, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(Object.hasOwn(data, 'guard'), false);
    return data;
  };
  assert.equal(query().maxConcurrent, 0);
  await writeFile(join(f.project, '.perch', 'config.yml'), 'maxConcurrent: 3\nroles:\n  scout: omp\n');
  assert.equal(query().maxConcurrent, 3);
});

test('unknown roles and conflicting providers fail before launching anything', async t => {
  const f = await fixture(t);
  for (const role of ['absent', 'toString', '__proto__']) {
    const result = f.run('start', '--role', role, '--cwd', f.project, '--json');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown role/);
  }
  const conflict = f.run('start', 'agy', '--role', 'scout', '--cwd', f.project, '--json');
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /conflicts with role scout provider omp/);
  assert.deepEqual(await f.panes(), []);
});

test('role model defaults, explicit override and native prompt are passed as literal arguments', async t => {
  const f = await fixture(t);
  const prompt = 'hello $(touch should-not-exist)';
  for (const args of [
    ['start', '--role', 'scout', prompt],
    ['start', 'omp', '--role', 'scout', prompt, '--model', 'override:low'],
  ]) {
    const result = f.run(...args, '--cwd', f.project, '--native', '--pane', 'right', '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).role, 'scout');
  }
  const forwarded = f.run('start', '--role', 'scout', '--cwd', f.project, '--native', '--pane', 'right', '--', '--thinking', 'low');
  assert.equal(forwarded.status, 0, forwarded.stderr);
  const panes = await f.panes();
  assert.equal(panes.length, 3);
  assert.deepEqual(panes[0].slice(-4, -1), ['--model', 'project-model:high', '--']);
  assert.deepEqual(panes[1].slice(-4, -1), ['--model', 'override:low', '--']);
  for (const pane of panes.slice(0, 2)) {
    assert.match(pane.at(-1), /\[Role: scout/);
    assert.equal(pane.at(-1).split('[Role: scout').length - 1, 1);
    assert.ok(pane.at(-1).endsWith(prompt));
  }
  assert.deepEqual(panes[2].slice(-4), ['--model', 'project-model:high', '--thinking', 'low']);
  await assert.rejects(readFile(join(f.project, 'should-not-exist')), { code: 'ENOENT' });
});

test('native OMP role bootstrap is fresh and excluded for parent-wrapped starts', async t => {
  const f = await fixture(t);
  f.env.PERCH_NATIVE_ROLE_ID = 'inherited-id';
  f.env.PERCH_NATIVE_ROLE_NAME = 'inherited-role';
  const direct = f.run('start', '--role', 'scout', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.equal(direct.status, 0, direct.stderr);
  f.env.PERCH_PARENT_WRAPPED = '1';
  const wrapped = f.run('start', '--role', 'scout', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.equal(wrapped.status, 0, wrapped.stderr);
  const [first, second] = await f.panes();
  assert.ok(first.some(arg => /^PERCH_NATIVE_ROLE_ID=[a-f0-9]{32}$/.test(arg)));
  assert.ok(first.includes('PERCH_NATIVE_ROLE_NAME=scout'));
  assert.ok(!first.includes('PERCH_NATIVE_ROLE_ID=inherited-id'));
  assert.ok(!second.some(arg => arg.startsWith('PERCH_NATIVE_ROLE_ID=')));
  assert.ok(!second.some(arg => arg.startsWith('PERCH_NATIVE_ROLE_NAME=')));
  delete f.env.PERCH_PARENT_WRAPPED;
  const resumed = f.run('start', '--role', 'scout', '--cwd', f.project, '--native', '--pane', 'right', '--resume', '11111111-1111-4111-8111-111111111111', '--json');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.ok((await f.panes()).at(-1).includes('PERCH_NATIVE_ROLE_RESUME=1'));
});

test('native AGY role uses the same random token in its command and private receipt', async t => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.perch', 'config.yml'), 'roles:\n  worker:\n    provider: agy\n    constraints: stay scoped\n');
  await writeFile(join(f.bin, 'agy'), '#!/bin/sh\nexit 90\n', { mode: 0o755 });
  const scope = createHash('sha256').update(resolve(f.home)).digest('hex').slice(0, 16);
  const dir = join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', `agent-session-agy-native-${process.getuid()}-${scope}`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = f.run('start', '--role', 'worker', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.equal(result.status, 0, result.stderr);
  const [pane] = await f.panes();
  const token = pane.find(arg => arg.startsWith('PERCH_NATIVE_ROLE_ID='))?.split('=')[1];
  assert.match(token ?? '', /^[0-9a-f-]{36}$/);
  assert.ok(pane.includes('PERCH_NATIVE_ROLE_NAME=worker'));
  assert.ok((await readdir(dir)).includes(`pane-${token}.json`));
  const receipt = JSON.parse(await readFile(join(dir, `pane-${token}.json`), 'utf8'));
  assert.equal(receipt.role, 'worker');
  assert.equal(receipt.roleState, 'pending');
  const resume = f.run('start', '--role', 'worker', '--cwd', f.project, '--native', '--pane', 'right', '--resume', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '--json');
  assert.equal(resume.status, 0, resume.stderr);
  assert.match(resume.stderr, /role state cannot be verified/);
  const resumedPane = (await f.panes()).at(-1);
  const resumedToken = resumedPane.find(arg => arg.startsWith('PERCH_NATIVE_ROLE_ID='))?.split('=')[1];
  assert.notEqual(resumedToken, token);
  assert.equal(JSON.parse(await readFile(join(dir, `pane-${resumedToken}.json`), 'utf8')).roleState, 'unknown');
});

test('managed start with a viewer returns the original private generation', async t => {
  const f = await fixture(t);
  const preload = join(f.root, 'fake-bridge.mjs');
  const id = 'omp:11111111-1111-4111-8111-111111111111';
  const generation = 'omp:123:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  await writeFile(preload, `
    import cp from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const original = cp.spawn;
    cp.spawn = (cmd, args, opts) => {
      if (!args.some(arg => String(arg).endsWith('omp-rpc-bridge.mjs'))) return original(cmd, args, opts);
      const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null, connected: true,
        send(value, callback) { queueMicrotask(() => { callback?.(); child.emit('message', { accepted: value.accept }); }); },
        disconnect() { this.connected = false; this.emit('disconnect'); }, unref() {} });
      queueMicrotask(() => child.emit('message', { ready: true, startupToken: 'fixture-token', session: { id: ${JSON.stringify(id)}, provider: 'omp', send: true, wait: true, close: true, _runtimeId: ${JSON.stringify(generation)} } }));
      return child;
    };
    syncBuiltinESMExports();
  `);
  f.env.NODE_OPTIONS = `--import=${preload}`;
  f.env.PERCH_RETURN_IDENTITY = '1';
  const result = f.run('start', '--role', 'scout', '--cwd', f.project, '--pane', 'right', '--json');
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data._identity, { id, generation });
  assert.deepEqual(data.pane, { backend: 'tern', id: 'fixture' });
});

test('native Codex without a prompt warns without changing its launch mode', async t => {
  const f = await fixture(t);
  await writeFile(join(f.bin, 'codex'), '#!/bin/sh\nexit 90\n', { mode: 0o755 });
  const result = f.run('start', '--role', 'other', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /initial prompt or use a managed session/);
  assert.equal(JSON.parse(result.stdout).mode, 'native');
  assert.equal((await f.panes()).length, 1);
});

test('role starts retain provider argument and native validation rules', async t => {
  const f = await fixture(t);
  for (const args of [
    ['start', '--role', 'scout', 'prompt'],
    ['start', '--role', 'scout', '--native'],
    ['start', '--role', 'scout', '--native', '--pane', 'right', '--model', '-bad'],
    ['start', '--role', 'scout', '--executable', '/tmp/fake'],
    ['start', '--role', 'other', '--', '--extension', 'x'],
  ]) {
    const result = f.run(...args, '--cwd', f.project);
    assert.notEqual(result.status, 0, JSON.stringify(args));
  }
  assert.deepEqual(await f.panes(), []);
});

test('managed role selects its model and accepts an explicit model override', async t => {
  const f = await fixture(t);
  const bin = join(f.root, 'bin');
  const log = join(f.root, 'codex.log');
  await symlink(process.execPath, join(bin, 'node'));
  await symlink(fileURLToPath(new URL('../fixtures/codex.mjs', import.meta.url)), join(bin, 'codex'));
  const env = { PATH: bin, HOME: f.home, CODEX_HOME: join(f.root, 'codex-home'), CODEX_FIXTURE_LOG: log, LC_ALL: 'C' };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 10000 });
  for (const extra of [[], ['--model', 'custom-model']]) {
    const started = run('start', '--role', 'other', '--cwd', f.project, '--json', ...extra);
    assert.equal(started.status, 0, started.stderr);
    const session = JSON.parse(started.stdout);
    try {
      assert.equal(session.provider, 'codex');
      assert.equal(session.role, 'other');
    } finally {
      const closed = run('close', session.id);
      assert.equal(closed.status, 0, closed.stderr);
    }
  }
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse).filter(entry => entry.method === 'thread/start');
  assert.deepEqual(calls.map(call => call.params.model), ['codex-model', 'custom-model']);
});

test('native provider model arguments override the role default without duplicates', async t => {
  const f = await fixture(t);
  await writeFile(join(f.bin, 'codex'), '#!/bin/sh\nexit 90\n', { mode: 0o755 });
  for (const args of [['-m', 'chosen'], ['--model', 'chosen'], ['--model=chosen']]) {
    const result = f.run('start', '--role', 'other', '--cwd', f.project, '--native', '--pane', 'right', '--', ...args);
    assert.equal(result.status, 0, result.stderr);
  }
  const panes = await f.panes();
  for (let i = 0; i < panes.length; i++) {
    const command = panes[i].slice(panes[i].indexOf('--') + 1);
    assert.ok(!command.includes('codex-model'), JSON.stringify(command));
    assert.deepEqual(command.slice(-[['-m', 'chosen'], ['--model', 'chosen'], ['--model=chosen']][i].length), [['-m', 'chosen'], ['--model', 'chosen'], ['--model=chosen']][i]);
  }
});

test('provider option terminator preserves the role model for literal arguments', async t => {
  const f = await fixture(t);
  await writeFile(join(f.bin, 'codex'), '#!/bin/sh\nexit 90\n', { mode: 0o755 });
  for (const args of [['--model', 'chosen', '--', '--model'], ['--', '--model', 'literal']]) {
    const result = f.run('start', '--role', 'other', '--cwd', f.project, '--native', '--pane', 'right', '--', ...args);
    assert.equal(result.status, 0, result.stderr);
  }
  const [before, after] = await f.panes();
  assert.ok(!before.includes('codex-model'));
  assert.deepEqual(before.slice(-4), ['--model', 'chosen', '--', '--model']);
  assert.deepEqual(after.slice(-5), ['--model', 'codex-model', '--', '--model', 'literal']);
});

test('start help describes both native prompt forms and role in native JSON', async t => {
  const f = await fixture(t);
  const en = f.run('start', '--help', '--lang', 'en');
  const zh = f.run('start', '--help', '--lang', 'zh');
  assert.equal(en.status, 0, en.stderr);
  assert.equal(zh.status, 0, zh.stderr);
  assert.match(en.stdout, /(?:positional argument|--prompt)[^\n]*?(?:positional argument|--prompt)/);
  assert.match(zh.stdout, /(?:位置参数|--prompt)[^\n]*?(?:位置参数|--prompt)/);
  assert.doesNotMatch(en.stdout, /must be a single positional argument|--json returns only/);
  assert.doesNotMatch(zh.stdout, /须为单个非空位置参数|--json 仅返回/);
  assert.match(en.stdout, /role[^\n]*--role|--role[^\n]*role/);
  assert.match(zh.stdout, /--role[^\n]*role/);
});

test('explicit native prompt disambiguates provider names and rejects conflicting input', async t => {
  const f = await fixture(t);
  for (const text of ['omp', 'codex', 'hello']) {
    const result = f.run('start', '--role', 'scout', '--prompt', text, '--cwd', f.project, '--native', '--pane', 'right');
    assert.equal(result.status, 0, result.stderr);
  }
  for (const args of [
    ['start', '--role', 'scout', 'other prompt', '--prompt', 'hello', '--native', '--pane', 'right'],
    ['start', '--role', 'scout', '--prompt', 'hello'],
    ['start', '--role', 'scout', '--prompt', '', '--native', '--pane', 'right'],
  ]) assert.notEqual(f.run(...args, '--cwd', f.project).status, 0);
  for (const [index, args] of (await f.panes()).entries()) {
    assert.match(args.at(-1), /\[Role: scout/);
    assert.ok(args.at(-1).endsWith(['omp', 'codex', 'hello'][index]));
  }
});

test('role configuration and launch use the same resolved working directory', async t => {
  const f = await fixture(t);
  const other = join(f.root, 'other');
  const link = join(f.root, 'current');
  const preload = join(f.root, 'switch.mjs');
  await mkdir(other);
  await symlink(f.project, link);
  await writeFile(preload, `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst original = fs.statSync;\nlet switched = false;\nfs.statSync = function(path, ...args) { const result = original.call(this, path, ...args); if (!switched && path === process.env.SWITCH_CONFIG) { switched = true; fs.unlinkSync(process.env.SWITCH_LINK); fs.symlinkSync(process.env.SWITCH_TARGET, process.env.SWITCH_LINK); } return result; };\nsyncBuiltinESMExports();\n`);
  Object.assign(f.env, { NODE_OPTIONS: `--import=${preload}`, SWITCH_CONFIG: join(f.project, '.perch', 'config.yml'), SWITCH_LINK: link, SWITCH_TARGET: other });
  const result = f.run('start', '--role', 'scout', '--cwd', link, '--native', '--pane', 'right');
  assert.equal(result.status, 0, result.stderr);
  const [pane] = await f.panes();
  assert.equal(pane[pane.indexOf('--cwd') + 1], f.project);
  assert.equal(await realpath(link), other);
});

test('legacy FIFO config does not block roles and regular legacy links remain readable', async t => {
  const f = await fixture(t);
  const agent = join(f.home, '.omp', 'agent');
  await mkdir(agent, { recursive: true });
  const config = join(agent, 'config.yml');
  assert.equal(spawnSync('/usr/bin/mkfifo', [config]).status, 0);
  const result = f.run('roles', '--cwd', f.project, '--json');
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  await rm(config);
  const legacy = join(f.root, 'legacy.yml');
  await writeFile(legacy, 'perch:\n  roles:\n    legacy: codex:legacy-model\n');
  await symlink(legacy, config);
  const linked = f.run('roles', '--cwd', f.project, '--json');
  assert.equal(linked.status, 0, linked.stderr);
  assert.ok(JSON.parse(linked.stdout).roles.some(role => role.name === 'legacy'));
});

test('start --skill validates before launch, supports repeated and comma-separated skills, injects into native and managed starts, and reports injectedSkills in --json', async t => {
  const f = await fixture(t);
  const skillsDir = join(f.root, 'skills');
  await Promise.all([
    mkdir(join(skillsDir, 'alpha'), { recursive: true }),
    mkdir(join(skillsDir, 'beta'), { recursive: true }),
    mkdir(join(skillsDir, 'gamma'), { recursive: true }),
  ]);
  await writeFile(join(skillsDir, 'alpha', 'SKILL.md'), '# Alpha\nAlpha rule.\n');
  await writeFile(join(skillsDir, 'beta', 'SKILL.md'), '# Beta\nBeta rule.\n');
  await writeFile(join(skillsDir, 'gamma', 'SKILL.md'), '# Gamma\nGamma rule.\n');
  await writeFile(join(f.project, '.perch', 'config.yml'), [
    'roles:',
    '  scout:',
    '    provider: omp',
    '    model: project-model:high',
    '    write: false',
    '    defaultSkills: [alpha, missing-default]',
    '',
  ].join('\n'));
  f.env.PERCH_SKILLS_DIR = skillsDir;

  // 1. 非法/缺失 --skill 启动前失败，不打开任何窗格
  for (const args of [
    ['start', '--role', 'scout', '--skill', '../escape', '--cwd', f.project, '--native', '--pane', 'right', '--json'],
    ['start', '--role', 'scout', '--skill', 'absent-skill', '--cwd', f.project, '--native', '--pane', 'right', '--json'],
    ['start', '--role', 'scout', '--skill', '', '--cwd', f.project, '--native', '--pane', 'right', '--json'],
    ['start', '--role', 'scout', '--skill', 'beta,', '--cwd', f.project, '--native', '--pane', 'right', '--json'],
  ]) {
    const failed = f.run(...args);
    assert.notEqual(failed.status, 0, JSON.stringify(args));
  }
  assert.deepEqual(await f.panes(), []);

  // 2. 原生启动：支持多次 --skill 与逗号分隔，合并 defaultSkills 去重，并在 --json 中透出 injectedSkills / missingDefaultSkills
  const nativeRes = f.run(
    'start', '--role', 'scout', '--skill', 'beta,gamma', '--skill', 'alpha',
    'inspect repo', '--cwd', f.project, '--native', '--pane', 'right', '--json',
  );
  assert.equal(nativeRes.status, 0, nativeRes.stderr);
  const nativeJson = JSON.parse(nativeRes.stdout);
  assert.deepEqual(nativeJson.injectedSkills, ['alpha', 'beta', 'gamma']);
  assert.deepEqual(nativeJson.missingDefaultSkills, ['missing-default']);
  const [nativePane] = await f.panes();
  const wrappedPrompt = nativePane.at(-1);
  assert.ok(wrappedPrompt.includes('[Skill: alpha |'));
  assert.ok(wrappedPrompt.includes('[Skill: beta |'));
  assert.ok(wrappedPrompt.includes('[Skill: gamma |'));
  assert.ok(wrappedPrompt.endsWith('inspect repo'));

  // 3. 无 --role 原生启动也可通过 --skill 注入
  const plainNative = f.run('start', 'omp', '--skill', 'beta', 'plain task', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.equal(plainNative.status, 0, plainNative.stderr);
  assert.deepEqual(JSON.parse(plainNative.stdout).injectedSkills, ['beta']);
  const plainPrompt = (await f.panes()).at(-1).at(-1);
  assert.ok(plainPrompt.includes('[Skill: beta |'));
  assert.ok(plainPrompt.endsWith('plain task'));

  // 4. 托管启动：注入 PERCH_PENDING_ROLE_PREFIX 并在 --json 中透出 injectedSkills
  const prefixDump = join(f.root, 'pending-prefix.txt');
  const preload = join(f.root, 'capture-prefix.mjs');
  const id = 'omp:22222222-2222-4222-8222-222222222222';
  await writeFile(preload, `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const original = cp.spawn;
    cp.spawn = (cmd, args, opts) => {
      if (!args.some(arg => String(arg).endsWith('omp-rpc-bridge.mjs'))) return original(cmd, args, opts);
      fs.writeFileSync(${JSON.stringify(prefixDump)}, process.env.PERCH_PENDING_ROLE_PREFIX ?? '');
      const child = Object.assign(new EventEmitter(), { pid: 456, exitCode: null, signalCode: null, connected: true,
        send(value, callback) { queueMicrotask(() => { callback?.(); child.emit('message', { accepted: value.accept }); }); },
        disconnect() { this.connected = false; this.emit('disconnect'); }, unref() {} });
      queueMicrotask(() => child.emit('message', { ready: true, startupToken: 'tok', session: { id: ${JSON.stringify(id)}, provider: 'omp', send: true, wait: true, close: true, _runtimeId: 'omp:456:bbbb' } }));
      return child;
    };
    syncBuiltinESMExports();
  `);
  const managedRes = spawnSync(
    process.execPath,
    [cli, 'start', '--role', 'scout', '--skill', 'beta', '--cwd', f.project, '--json'],
    { env: { ...f.env, NODE_OPTIONS: `--import=${preload}` }, encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(managedRes.status, 0, managedRes.stderr);
  const managedJson = JSON.parse(managedRes.stdout);
  assert.equal(managedJson.id, id);
  assert.deepEqual(managedJson.injectedSkills, ['alpha', 'beta']);
  assert.deepEqual(managedJson.missingDefaultSkills, ['missing-default']);
  const capturedPrefix = await readFile(prefixDump, 'utf8');
  assert.ok(capturedPrefix.includes('[Role: scout'));
  assert.ok(capturedPrefix.includes('[Skill: alpha |'));
  assert.ok(capturedPrefix.includes('[Skill: beta |'));
});

test('CLI native start without initial prompt rejects explicit --skill and only reports injectedSkills when role bootstrap binds reliably', async t => {
  const f = await fixture(t);
  const skillsDir = join(f.root, 'skills');
  await mkdir(join(skillsDir, 'alpha'), { recursive: true });
  await mkdir(join(skillsDir, 'beta'), { recursive: true });
  await writeFile(join(skillsDir, 'alpha', 'SKILL.md'), '# Alpha\nAlpha rule.\n');
  await writeFile(join(skillsDir, 'beta', 'SKILL.md'), '# Beta\nBeta rule.\n');
  await writeFile(join(f.bin, 'codex'), '#!/bin/sh\nexit 90\n', { mode: 0o755 });
  await writeFile(join(f.project, '.perch', 'config.yml'), [
    'roles:',
    '  scout:',
    '    provider: omp',
    '    defaultSkills: [alpha]',
    '  codex-scout:',
    '    provider: codex',
    '    defaultSkills: [alpha]',
    '',
  ].join('\n'));
  f.env.PERCH_SKILLS_DIR = skillsDir;

  // 1. native 无初始 prompt + 显式 --skill 必须启动前 fail-fast，不打开任何窗格
  const rejected = f.run('start', '--role', 'scout', '--skill', 'beta', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /--skill with --native requires an initial prompt/i);
  assert.deepEqual(await f.panes(), []);

  // 2. native OMP 带 --role 无 prompt：有可靠 roleBootstrap，报告 defaultSkills
  const ompDirect = f.run('start', '--role', 'scout', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.equal(ompDirect.status, 0, ompDirect.stderr);
  assert.deepEqual(JSON.parse(ompDirect.stdout).injectedSkills, ['alpha']);

  // 3. native Codex 带 --role 无 prompt：无法安全绑定后续首条消息，绝不虚报 injectedSkills
  const codexDirect = f.run('start', '--role', 'codex-scout', '--cwd', f.project, '--native', '--pane', 'right', '--json');
  assert.equal(codexDirect.status, 0, codexDirect.stderr);
  assert.equal(JSON.parse(codexDirect.stdout).injectedSkills, undefined);
});

test('CLI start rejects --executable for non-claude with guidance and PERCH_FORCE_HEADLESS=1 forces managed mode', async t => {
  const f = await fixture(t);
  await writeFile(join(f.project, '.perch', 'config.yml'), 'roles:\n  scout:\n    provider: omp\n');

  // 1. 非 claude provider 传 --executable 给出清晰移除建议
  const badExec = f.run('start', 'omp', '--executable', '/bin/true', '--cwd', f.project, '--json');
  assert.notEqual(badExec.status, 0);
  assert.match(badExec.stderr, /--executable is only for Claude.*got provider.*omp.*remove --executable/i);
  assert.deepEqual(await f.panes(), []);

  // 2. PERCH_FORCE_HEADLESS=1 强制禁用 --native / --pane，改走 managed 模式且不开窗格
  const preload = join(f.root, 'force-headless-omp.mjs');
  const id = 'omp:33333333-3333-4333-8333-333333333333';
  await writeFile(preload, `
    import cp from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const original = cp.spawn;
    cp.spawn = (cmd, args, opts) => {
      if (!args.some(arg => String(arg).endsWith('omp-rpc-bridge.mjs'))) return original(cmd, args, opts);
      const child = Object.assign(new EventEmitter(), { pid: 789, exitCode: null, signalCode: null, connected: true,
        send(value, callback) { queueMicrotask(() => { callback?.(); child.emit('message', { accepted: value.accept }); }); },
        disconnect() { this.connected = false; this.emit('disconnect'); }, unref() {} });
      queueMicrotask(() => child.emit('message', { ready: true, startupToken: 'tok', session: { id: ${JSON.stringify(id)}, provider: 'omp', send: true, wait: true, close: true, _runtimeId: 'omp:789:cccc' } }));
      return child;
    };
    syncBuiltinESMExports();
  `);
  const forced = spawnSync(
    process.execPath,
    [cli, 'start', 'omp', '--native', '--pane', 'right', '--cwd', f.project, '--json'],
    { env: { ...f.env, PERCH_FORCE_HEADLESS: '1', NODE_OPTIONS: `--import=${preload}` }, encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(forced.status, 0, forced.stderr);
  const parsed = JSON.parse(forced.stdout);
  assert.equal(parsed.id, id);
  assert.equal(parsed.mode, 'managed');
  assert.equal(parsed.forcedHeadless, true);
  assert.equal(parsed.pane, undefined);
  assert.deepEqual(await f.panes(), []);
});
