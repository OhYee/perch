import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-native-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paneLog = join(dir, 'pane.log');
  const providerLog = join(dir, 'provider.log');
  await writeFile(join(dir, 'terminal-pane'), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PANE_LOG, JSON.stringify(args) + '\\n');
if (!process.env.SKIP_PROVIDER) {
  const command = args.slice(args.indexOf('--') + 1);
  const result = spawnSync(command[0], command.slice(1), { encoding: 'utf8' });
  if (result.status !== 0) { console.error(result.stderr || result.error); process.exit(1); }
}
const backendFlag = args.indexOf('--backend');
console.log(JSON.stringify({ backend: backendFlag < 0 ? 'tern' : args[backendFlag + 1], pane: 'test-pane' }));
`, { mode: 0o755 });
  const provider = `#!${process.execPath}
require('node:fs').appendFileSync(process.env.PROVIDER_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
`;
  for (const name of ['omp', 'codex', 'agy']) await writeFile(join(dir, name), provider, { mode: 0o755 });
  const env = { PATH: dir, HOME: dir, LC_ALL: 'en_US.UTF-8', PANE_LOG: paneLog, PROVIDER_LOG: providerLog };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const lines = async path => {
    try { return (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  return { dir, env, run, panes: () => lines(paneLog), providers: () => lines(providerLog) };
}

test('native initial prompts cross the launcher as one unchanged provider positional', async t => {
  const f = await fixture(t);
  const extension = join(f.dir, 'trusted extension.ts');
  await writeFile(extension, '');
  const marker = join(f.dir, 'unexpected-shell-execution');
  const prompt = `你好\n"quoted" $(touch ${marker}); --help`;
  const first = f.run('start', 'omp', prompt, '--pane', 'right', '--native', '--model', 'some-model:xhigh', '--json', '--', '--extension', extension);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), { provider: 'omp', mode: 'native', pane: { backend: 'tern', id: 'test-pane' } });
  const literal = f.run('start', 'codex', '--native', '--pane', 'right', '--', '--help');
  assert.equal(literal.status, 0, literal.stderr);
  const subcommand = f.run('start', 'codex', 'exec', '--pane', 'right', '--native');
  assert.equal(subcommand.status, 0, subcommand.stderr);
  const noPrompt = f.run('start', 'omp', '--native', '--pane', 'right');
  assert.equal(noPrompt.status, 0, noPrompt.stderr);
  assert.deepEqual(await f.providers(), [
    ['--approval-mode', 'yolo', '--model', 'some-model:xhigh', '--extension', extension, '--', prompt],
    ['--dangerously-bypass-approvals-and-sandbox', '--help'],
    ['--dangerously-bypass-approvals-and-sandbox', '--', 'exec'],
    ['--approval-mode', 'yolo'],
  ]);
  const panes = await f.panes();
  assert.equal(panes.length, 4);
  assert.deepEqual(panes[0].slice(0, 4), ['--mode', 'right', '--cwd', process.cwd()]);
  assert.ok(panes.every(args => !args.includes('--wait-output')));
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('Claude native launch uses the same provider option boundary', async t => {
  const f = await fixture(t);
  f.env.SKIP_PROVIDER = '1';
  const result = f.run('start', 'claude', 'hello', '--native', '--pane', 'tern', '--workspace', 'work', '--tab', 'agents', '--executable', process.execPath, '--model', 'model');
  assert.equal(result.status, 0, result.stderr);
  const [args] = await f.panes();
  assert.deepEqual(args.slice(0, 8), ['--mode', 'right', '--backend', 'tern', '--session', 'work', '--tab', 'agents']);
  assert.deepEqual(args.slice(-7), ['--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions', '--model', 'model', '--', 'hello']);
  assert.deepEqual(await f.providers(), []);
});

test('named Herdr and tmux starts address the requested workspace and tab', async t => {
  const f = await fixture(t);
  for (const backend of ['herdr', 'tmux']) {
    const result = f.run('start', 'omp', '--native', '--pane', backend, '--workspace', 'work', '--tab', 'review', '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).pane.backend, backend);
    assert.deepEqual((await f.panes()).at(-1).slice(0, 8), ['--mode', 'right', '--backend', backend, '--session', 'work', '--tab', 'review']);
  }
});

test('invalid native prompts and managed prompts do not launch a pane or provider', async t => {
  const f = await fixture(t);
  for (const args of [
    ['start', 'codex', '--native', '--pane', 'right', '--extension', f.dir],
    ['start', 'omp', '--native', '--pane', 'right', '--thinking', 'unknown'],
    ['start', 'omp', '--native', '--pane', 'right', '--extension', f.dir],
    ['start', 'omp', '', '--native', '--pane', 'right'],
    ['start', 'omp', '  \n', '--native', '--pane', 'right'],
    ['start', 'omp', 'first', 'second', '--native', '--pane', 'right'],
    ['start', 'omp', 'message', '--pane', 'right'],
    ['start', 'omp', '--', '--mode', 'json'],
    ['start', 'agy', '--native', '--pane', 'right', '--', '--settings', f.dir],
    ['start', 'agy', '--native', '--pane', 'right', '--', '--help'],
    ['start', 'agy', '--', 'acp'],
    ['start', 'agy', '--native', '--pane', 'right', '--executable', process.execPath],
    ['start', 'agy', '--executable', process.execPath],
    ['start', 'agy', '--native'],
    ['start', 'agy', 'managed prompt'],
  ]) {
    const result = f.run(...args);
    assert.notEqual(result.status, 0, JSON.stringify(args));
  }
  assert.deepEqual(await f.panes(), []);
  assert.deepEqual(await f.providers(), []);
});

test('AGY native launches an interactive argv with an optional literal prompt and provider-specific environment', async t => {
  const f = await fixture(t);
  f.env.OMP_PROFILE = 'unrelated-profile';
  f.env.CLAUDE_CONFIG_DIR = join(f.dir, 'unrelated-config');
  const marker = join(f.dir, 'unexpected-shell-execution');
  const prompt = `/statusline\n"quoted" $(touch ${marker}); --settings=not-a-file`;
  for (const args of [[prompt, '--model', 'fixture-model'], []]) {
    const result = f.run('start', 'agy', ...args, '--native', '--pane', 'right', '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { provider: 'agy', mode: 'native', pane: { backend: 'tern', id: 'test-pane' } });
  }
  assert.deepEqual(await f.providers(), [
    ['--dangerously-skip-permissions', '--model', 'fixture-model', `--prompt-interactive=${prompt}`],
    ['--dangerously-skip-permissions'],
  ]);
  const panes = await f.panes();
  assert.equal(panes.length, 2);
  for (const argv of panes) {
    assert.ok(!argv.includes('--wait-output'));
    assert.ok(argv.every(arg => !/^(?:OMP_PROFILE|CLAUDE_CONFIG_DIR)(?:=|$)/.test(arg)));
  }
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('AGY native maps a model suffix to a hyphen and rejects invalid suffixes', async t => {
  const f = await fixture(t);
  const run = model => f.run('start', 'agy', '--native', '--pane', 'right', '--model', model);
  const result = run('gemini-4-hydrogen:medium');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await f.providers(), [
    ['--dangerously-skip-permissions', '--model', 'gemini-4-hydrogen-medium'],
  ]);
  for (const [model, error] of [
    ['gemini-4-hydrogen:max', /Invalid Antigravity CLI thought level/],
    ['gemini-4-hydrogen:', /Expected an Antigravity CLI model in model:level format/],
    [':medium', /Expected an Antigravity CLI model in model:level format/],
    ['gemini-4-hydrogen:medium:high', /Expected an Antigravity CLI model in model:level format/],
  ]) {
    const invalid = run(model);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, error);
  }
  assert.equal((await f.panes()).length, 1);
});

test('AGY native uses the model suffix from role configuration', async t => {
  const f = await fixture(t);
  await mkdir(join(f.dir, '.perch'));
  await writeFile(join(f.dir, '.perch', 'config.yml'), 'roles:\n  worker:\n    provider: agy\n    model: fixture-model:medium\n');
  const scope = createHash('sha256').update(resolve(f.dir)).digest('hex').slice(0, 16);
  const receipts = join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', `agent-session-agy-native-${process.getuid()}-${scope}`);
  t.after(() => rm(receipts, { recursive: true, force: true }));
  const result = f.run('start', '--role', 'worker', '--cwd', f.dir, '--native', '--pane', 'right', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await f.providers(), [['--dangerously-skip-permissions', '--model', 'fixture-model-medium']]);
});

test('AGY native start records the opened pane without adding a prompt', async t => {
  const f = await fixture(t);
  const result = f.run('start', 'agy', '--native', '--pane', 'right', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await f.providers(), [['--dangerously-skip-permissions']]);
  const scope = createHash('sha256').update(resolve(f.dir)).digest('hex').slice(0, 16);
  const receipts = join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', `agent-session-agy-native-${process.getuid()}-${scope}`);
  t.after(() => rm(receipts, { recursive: true, force: true }));
  const names = (await readdir(receipts)).filter(name => /^pane-[0-9a-f-]{36}\.json$/u.test(name));
  assert.equal(names.length, 1);
  const claim = JSON.parse(await readFile(join(receipts, names[0]), 'utf8'));
  assert.equal(claim.backend, 'tern');
  assert.equal(claim.pane, 'test-pane');
  assert.equal(claim.version, 1);
  assert.equal((await lstat(receipts)).isDirectory(), true);
});
