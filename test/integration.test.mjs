import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNodeExecutable } from '../portable-runtime.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'agent-session-integration-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = join(home, 'custom-agent');
  const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, LC_ALL: 'en_US.UTF-8' };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  return { home, agentDir, env, run, path: join(agentDir, 'extensions', 'agent-session.ts') };
}

test('OMP install uses the active agent directory and repeat install is idempotent', async t => {
  const { home, agentDir, run, path } = await fixture(t);
  const first = run('integration', 'install', 'omp', '--json', '--lang', 'zh');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { provider: 'omp', status: 'installed', path });
  assert.equal((await lstat(path)).isFile(), true);
  const content = await readFile(path, 'utf8');
  const second = run('integration', 'install', 'omp', '--json', '--lang', 'en');
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), { provider: 'omp', status: 'already_installed', path });
  assert.equal(await readFile(path, 'utf8'), content);
  assert.deepEqual(await readdir(home), [agentDir.slice(home.length + 1)]);
});

test('OMP install defaults to HOME when PI_CODING_AGENT_DIR is unset', async t => {
  const { home, env } = await fixture(t);
  delete env.PI_CODING_AGENT_DIR;
  const result = spawnSync(process.execPath, [cli, 'integration', 'install', 'omp', '--json'], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    provider: 'omp', status: 'installed', path: join(home, '.omp', 'agent', 'extensions', 'agent-session.ts'),
  });
});


test('OMP profile selection takes precedence over the default agent directory', async t => {
  const { home, env, run, agentDir } = await fixture(t);
  env.PI_CONFIG_DIR = '.isolated-omp';
  env.PI_PROFILE = 'fallback';
  env.OMP_PROFILE = 'work';
  const result = run('integration', 'install', 'omp', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    provider: 'omp', status: 'installed',
    path: join(home, '.isolated-omp', 'profiles', 'work', 'agent', 'extensions', 'agent-session.ts'),
  });
  await assert.rejects(lstat(agentDir), { code: 'ENOENT' });

  delete env.OMP_PROFILE;
  const fallback = run('integration', 'install', 'omp', '--json');
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.deepEqual(JSON.parse(fallback.stdout), {
    provider: 'omp', status: 'installed',
    path: join(home, '.isolated-omp', 'profiles', 'fallback', 'agent', 'extensions', 'agent-session.ts'),
  });

  env.OMP_PROFILE = 'default';
  const defaultProfile = run('integration', 'install', 'omp', '--json');
  assert.equal(defaultProfile.status, 0, defaultProfile.stderr);
  assert.deepEqual(JSON.parse(defaultProfile.stdout), {
    provider: 'omp', status: 'installed', path: join(agentDir, 'extensions', 'agent-session.ts'),
  });
});
test('OMP install refuses to overwrite a foreign extension file', async t => {
  const { path, run } = await fixture(t);
  await mkdir(join(path, '..'), { recursive: true });
  const content = 'foreign extension\n';
  await writeFile(path, content);
  const result = run('integration', 'install', 'omp', '--json');
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr);
  assert.equal((await lstat(path)).isFile(), true);
  assert.equal(await readFile(path, 'utf8'), content);
});

test('OMP install refuses existing symlinks without changing them or their targets', async t => {
  for (const broken of [false, true]) {
    const { home, path, run } = await fixture(t);
    await mkdir(join(path, '..'), { recursive: true });
    const target = join(home, broken ? 'missing-target' : 'foreign-target');
    if (!broken) await writeFile(target, 'target content\n');
    await symlink(target, path);
    const result = run('integration', 'install', 'omp', '--json');
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr);
    assert.equal((await lstat(path)).isSymbolicLink(), true);
    assert.equal(await readlink(path), target);
    if (broken) await assert.rejects(lstat(target), { code: 'ENOENT' });
    else assert.equal(await readFile(target, 'utf8'), 'target content\n');
  }
});

test('install rejects an unknown provider without creating the agent directory', async t => {
  const { agentDir, run } = await fixture(t);
  const result = run('integration', 'install', 'unknown-provider', '--json');
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr);
  await assert.rejects(lstat(agentDir), { code: 'ENOENT' });
});

test('AGY install writes plugin.json and hooks.json and repeat install is idempotent', async t => {
  const { home, run } = await fixture(t);
  const dir = join(home, '.gemini', 'config', 'plugins', 'perch');
  const first = run('integration', 'install', 'agy', '--json', '--lang', 'zh');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { provider: 'agy', status: 'installed', path: dir });
  const plugin = JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8'));
  assert.deepEqual(plugin, { name: 'perch' });
  const hooks = JSON.parse(await readFile(join(dir, 'hooks.json'), 'utf8'));
  for (const event of ['SessionStart', 'PreInvocation', 'Stop']) {
    assert.equal(Array.isArray(hooks['perch-native'][event]), true);
    assert.match(hooks['perch-native'][event][0].command, /integration agy-hook$/);
  }
  const second = run('integration', 'install', 'agy', '--json', '--lang', 'en');
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), { provider: 'agy', status: 'already_installed', path: dir });
});

test('AGY install refuses to overwrite foreign plugin files or symlinks', async t => {
  const { home, run } = await fixture(t);
  const dir = join(home, '.gemini', 'config', 'plugins', 'perch');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'hooks.json'), '{"foreign":true}\n');
  const foreign = run('integration', 'install', 'agy', '--json');
  assert.notEqual(foreign.status, 0);
  assert.ok(foreign.stderr);
  assert.equal(await readFile(join(dir, 'hooks.json'), 'utf8'), '{"foreign":true}\n');
  await assert.rejects(lstat(join(dir, 'plugin.json')), { code: 'ENOENT' });

  const symHome = await mkdtemp(join(tmpdir(), 'agent-session-agy-sym-'));
  t.after(() => rm(symHome, { recursive: true, force: true }));
  const symDir = join(symHome, '.gemini', 'config', 'plugins', 'perch');
  await mkdir(join(symDir, '..'), { recursive: true });
  const target = join(symHome, 'target');
  await mkdir(target);
  await symlink(target, symDir);
  const symResult = spawnSync(process.execPath, [cli, 'integration', 'install', 'agy', '--json'], {
    env: { PATH: process.env.PATH, HOME: symHome, LC_ALL: 'en_US.UTF-8' },
    encoding: 'utf8',
  });
  assert.notEqual(symResult.status, 0);
  assert.equal((await lstat(symDir)).isSymbolicLink(), true);
});

test('AGY install writes valid mcp_config.json and a neutral two-step SKILL.md', async t => {
  const { home, run } = await fixture(t);
  const dir = join(home, '.gemini', 'config', 'plugins', 'perch');
  const first = run('integration', 'install', 'agy', '--json');
  assert.equal(first.status, 0, first.stderr);
  const mcpPath = join(dir, 'mcp_config.json');
  let mcpRaw;
  try {
    mcpRaw = await readFile(mcpPath, 'utf8');
  } catch (error) {
    assert.fail(`mcp_config.json was not written: ${error.code}`);
  }
  const mcpCfg = JSON.parse(mcpRaw);
  assert.equal(mcpCfg.mcpServers.perch.command, resolveNodeExecutable(process.execPath));
  assert.deepEqual(mcpCfg.mcpServers.perch.args, [cli, 'mcp', '--stdio']);
  const skillPath = join(dir, 'skills', 'perch', 'SKILL.md');
  const skill = await readFile(skillPath, 'utf8');
  const source = await readFile(fileURLToPath(new URL('../skills/perch/SKILL.md', import.meta.url)), 'utf8');
  assert.equal(skill, source);
  assert.match(skill, /perch_start, then call perch_send/);
  for (const tool of ['perch_wait', 'perch_wait_all', 'perch_close', 'perch_debate', 'perch://system', 'maxConcurrent', '--cwd']) {
    assert.match(skill, new RegExp(tool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  for (const banned of ['perch_mode', 'allowCommandPatterns', 'guard']) {
    assert.equal(skill.includes(banned), false, banned);
  }
  assert.doesNotMatch(skill, /\bprompt\b/);
  assert.doesNotMatch(skill, /wait\s*:/);
  assert.doesNotMatch(skill, /auto-resume/);
  const again = run('integration', 'install', 'agy', '--json');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { provider: 'agy', status: 'already_installed', path: dir });
  assert.equal(await readFile(mcpPath, 'utf8'), mcpRaw);
});

test('AGY install skips an existing mcp_config.json instead of overwriting it', async t => {
  const { home, run } = await fixture(t);
  const dir = join(home, '.gemini', 'config', 'plugins', 'perch');
  await mkdir(dir, { recursive: true });
  const mcpPath = join(dir, 'mcp_config.json');
  const custom = '{"mcpServers":{"other":{"command":"keep"}}}\n';
  await writeFile(mcpPath, custom);
  const result = run('integration', 'install', 'agy', '--json', '--lang', 'zh');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(mcpPath, 'utf8'), custom);
  const body = JSON.parse(result.stdout);
  assert.equal(body.status, 'installed');
  assert.equal(body.path, dir);
  assert.ok(body.skipped?.some(path => path === mcpPath), result.stdout);
  assert.match(result.stderr, /mcp_config\.json/);
  assert.equal(JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8')).name, 'perch');
  assert.match(await readFile(join(dir, 'skills', 'perch', 'SKILL.md'), 'utf8'), /perch_start, then call perch_send/);

  const repeat = run('integration', 'install', 'agy', '--json');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(await readFile(mcpPath, 'utf8'), custom);
  const repeated = JSON.parse(repeat.stdout);
  assert.equal(repeated.status, 'already_installed');
  assert.ok(repeated.skipped?.some(path => path === mcpPath), repeat.stdout);

  const symHome = await mkdtemp(join(tmpdir(), 'agent-session-agy-mcp-'));
  t.after(() => rm(symHome, { recursive: true, force: true }));
  const symDir = join(symHome, '.gemini', 'config', 'plugins', 'perch');
  await mkdir(symDir, { recursive: true });
  const target = join(symHome, 'user-mcp.json');
  await writeFile(target, custom);
  const link = join(symDir, 'mcp_config.json');
  await symlink(target, link);
  const linked = spawnSync(process.execPath, [cli, 'integration', 'install', 'agy', '--json'], {
    env: { PATH: process.env.PATH, HOME: symHome, LC_ALL: 'en_US.UTF-8' },
    encoding: 'utf8',
  });
  assert.equal(linked.status, 0, linked.stderr);
  assert.equal((await lstat(link)).isSymbolicLink(), true);
  assert.equal(await readlink(link), target);
  assert.equal(await readFile(target, 'utf8'), custom);
  assert.ok(JSON.parse(linked.stdout).skipped?.some(path => path === link), linked.stdout);
});
