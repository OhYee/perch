import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const debateModule = new URL('../debate.mjs', import.meta.url).href;

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'perch-debate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, XDG_STATE_HOME: root, LANG: 'en_US.UTF-8' };
  function run(args, input) {
    return spawnSync(process.execPath, [cli, 'debate', ...args], { env, input, encoding: 'utf8' });
  }
  function json(args, input) {
    const result = run([...args, '--json'], input);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { root, env, run, json };
}

test('blind collection hides other submissions until all participants submit', async t => {
  const { env, run, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Cache design', '--participants', 'alice,bob']);
  const claims = [{ id: 'cache', claim: 'alice secret', evidence: 'alice evidence' }];
  const submitted = json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify(claims)]);
  assert.deepEqual(submitted.pending, ['bob']);
  const locked = json(['status', debate.id, '--viewer', 'bob']);
  assert.equal(locked.blindLocked, true);
  assert.doesNotMatch(JSON.stringify(locked), /alice secret|alice evidence/);
  const brief = json(['brief', debate.id]);
  assert.match(brief.markdown, /Blind lock active/);
  assert.doesNotMatch(JSON.stringify(brief), /alice secret|alice evidence/);
  const unlocked = json(['submit', debate.id, '--actor', 'bob', '--stdin'], JSON.stringify([{ id: 'cache', claim: 'bob claim', evidence: 'bob evidence' }]));
  assert.equal(unlocked.status, 'ready');
  assert.match(JSON.stringify(json(['status', debate.id])), /alice secret/);
  assert.match(json(['brief', debate.id]).markdown, /alice secret/);
  const help = spawnSync(process.execPath, [cli, 'debate', '--help'], { env, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /actor|viewer/i);
  assert.match(help.stdout, /respond|max.rounds/i);
  assert.notEqual(run(['respond', debate.id]).status, 0);
});

test('open debate exposes claims before all participants submit', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Open', '--participants', 'alice,bob', '--mode', 'open']);
  json(['submit', debate.id, '--actor', 'alice', '--claim', 'visible claim', '--evidence', 'evidence']);
  assert.match(JSON.stringify(json(['brief', debate.id])), /visible claim/);
});

test('participant names that match object properties can submit normally', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Names', '--participants', '__proto__,constructor']);
  const first = json(['submit', debate.id, '--actor', '__proto__', '--claim', 'first', '--evidence', 'proof']);
  assert.deepEqual(first.pending, ['constructor']);
  const second = json(['submit', debate.id, '--actor', 'constructor', '--claim', 'second', '--evidence', 'proof']);
  assert.equal(second.status, 'ready');
  assert.deepEqual(json(['status', debate.id]).submitted.sort(), ['__proto__', 'constructor']);
});

test('blind submission receipt does not reveal other participants dispute counts', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Blind counts', '--participants', 'alice,bob,carol']);
  const claims = [{ claim: 'first', evidence: 'proof' }, { claim: 'second', evidence: 'proof' }];
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify(claims)]);
  const receipt = json(['submit', debate.id, '--actor', 'bob', '--claim', 'bob', '--evidence', 'proof']);
  assert.equal(receipt.status, 'round0');
  assert.equal(Object.hasOwn(receipt, 'disputeCount'), false);
});

test('overlong participant names and actor names are rejected without truncation', async t => {
  const { json, run } = await fixture(t);
  const name = 'a'.repeat(64);
  const invalid = run(['open', '--topic', 'Names', '--participants', `${name}x,bob`]);
  assert.notEqual(invalid.status, 0);
  const debate = json(['open', '--topic', 'Names', '--participants', `${name},bob`]);
  const impersonation = run(['submit', debate.id, '--actor', `${name}x`, '--claim', 'claim', '--evidence', 'proof']);
  assert.notEqual(impersonation.status, 0);
  assert.deepEqual(json(['status', debate.id]).submitted, []);
});

test('replacing a submission removes withdrawn claims, evidence and titles', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Replacement', '--participants', 'alice,bob', '--mode', 'open']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'old', claim: 'withdrawn claim', evidence: 'withdrawn proof' }])]);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'new', claim: 'replacement claim', evidence: 'replacement proof' }])]);
  const brief = JSON.stringify(json(['brief', debate.id]));
  assert.doesNotMatch(brief, /withdrawn claim|withdrawn proof/);
  assert.match(brief, /replacement claim/);
});

test('claims require evidence unless the debate disables it', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Evidence', '--participants', 'alice,bob']);
  assert.notEqual(run(['submit', debate.id, '--actor', 'alice', '--claim', 'claim']).status, 0);
  const optional = json(['open', '--topic', 'No evidence', '--participants', 'alice,bob', '--no-evidence']);
  assert.equal(json(['submit', optional.id, '--actor', 'alice', '--claim', 'claim']).status, 'round0');
});

const worker = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.readFileSync;
if (process.env.HOLD === '1') {
  fs.readFileSync = function(path, ...args) {
    const value = original.call(this, path, ...args);
    if (String(path).endsWith('/' + process.env.DEBATE_ID + '.json')) {
      fs.writeFileSync(process.env.READY, 'ready');
      const until = Date.now() + 5000;
      while (!fs.existsSync(process.env.RELEASE)) {
        if (Date.now() > until) throw new Error('barrier timed out');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    return value;
  };
  syncBuiltinESMExports();
}
const debate = await import(process.env.DEBATE_MODULE);
if (process.env.HOLD !== '1') fs.writeFileSync(process.env.READY, 'ready');
const result = debate.submitClaims(process.env.DEBATE_ID, JSON.parse(process.env.ARGS), process.env);
process.stdout.write(JSON.stringify(result));
`;

async function waitForFile(path) {
  const { access } = await import('node:fs/promises');
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try { await access(path); return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test('concurrent processes preserve successful submissions', async t => {
  const { root, env, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Concurrency', '--participants', 'alice,bob']);
  const release = join(root, 'release');
  const readyA = join(root, 'ready-a');
  const readyB = join(root, 'ready-b');
  const run = (actor, hold, ready) => {
    const args = { actor, claims: [{ id: 'shared', claim: `${actor} claim`, evidence: `${actor} evidence` }] };
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker], {
      env: { ...env, DEBATE_MODULE: debateModule, DEBATE_ID: debate.id, ARGS: JSON.stringify(args), HOLD: hold ? '1' : '0', READY: ready, RELEASE: release },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
    });
  };
  const first = run('alice', true, readyA);
  await waitForFile(readyA);
  const second = run('bob', false, readyB);
  await waitForFile(readyB);
  await new Promise(resolve => setTimeout(resolve, 250));
  await writeFile(release, 'release');
  await Promise.all([first, second]);
  const brief = json(['brief', debate.id]);
  assert.equal(brief.status, 'ready');
  assert.deepEqual(brief.open[0].positions.map(p => p.actor).sort(), ['alice', 'bob']);
});

test('debate lock releases when a writer is killed', async t => {
  const { root, env, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Crash recovery', '--participants', 'alice,bob']);
  const ready = join(root, 'crash-ready');
  const base = { ...env, DEBATE_MODULE: debateModule, DEBATE_ID: debate.id, ARGS: JSON.stringify({ actor: 'alice', claims: [{ claim: 'claim', evidence: 'evidence' }] }), READY: ready, RELEASE: join(root, 'never-release') };
  const first = spawn(process.execPath, ['--input-type=module', '-e', worker], { env: { ...base, HOLD: '1' }, stdio: 'ignore' });
  const closed = new Promise(resolve => first.once('close', resolve));
  t.after(() => first.kill('SIGKILL'));
  await waitForFile(ready);
  first.kill('SIGKILL');
  await closed;
  const second = spawnSync(process.execPath, ['--input-type=module', '-e', worker], { env: { ...base, HOLD: '0' }, encoding: 'utf8', timeout: 1500 });
  assert.equal(second.status, 0, second.stderr || second.error?.message);
});

test('debate refuses unsafe lock files', async t => {
  const { root, json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Lock safety', '--participants', 'alice,bob']);
  const lock = join(root, 'agent-session', 'debates', `${debate.id}.json.lock`);
  const args = ['submit', debate.id, '--actor', 'alice', '--claim', 'claim', '--evidence', 'evidence'];
  const target = join(root, 'target');
  await writeFile(target, 'unchanged');
  await rm(lock);
  await symlink(target, lock);
  assert.match(run(args).stderr, /Invalid debate lock/);
  assert.equal(await readFile(target, 'utf8'), 'unchanged');
  await rm(lock);
  await writeFile(lock, '', { mode: 0o600 });
  await chmod(lock, 0o644);
  assert.match(run(args).stderr, /Invalid debate lock/);
});

test('refuses to write when securing the debate directory fails', async t => {
  const { root, env, run } = await fixture(t);
  const preload = join(root, 'deny-chmod.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const original = fs.chmodSync;
fs.chmodSync = function(path, ...args) { if (String(path).endsWith('/debates')) { const e = new Error('denied'); e.code = 'EACCES'; throw e; } return original.call(this, path, ...args); };
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const opened = run(['open', '--topic', 'Directory', '--participants', 'alice,bob', '--json']);
  assert.notEqual(opened.status, 0);
  assert.deepEqual(await readdir(join(root, 'agent-session', 'debates')), []);
});

test('debate state directories are private and cannot be symbolic links', async t => {
  const { root, json, run } = await fixture(t);
  json(['open', '--topic', 'Directory', '--participants', 'alice,bob']);
  const parent = join(root, 'agent-session');
  const dir = join(parent, 'debates');
  assert.equal((await lstat(parent)).mode & 0o7777, 0o700);
  assert.equal((await lstat(dir)).mode & 0o7777, 0o700);
  await rm(dir, { recursive: true });
  await symlink(root, dir);
  assert.notEqual(run(['open', '--topic', 'Directory', '--participants', 'alice,bob']).status, 0);
});

test('refuses a debate directory owned by another user', async t => {
  const { root, env, run } = await fixture(t);
  const preload = join(root, 'other-owner.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const original = fs.lstatSync;
fs.lstatSync = function(path, ...args) { const info = original.call(this, path, ...args); if (!String(path).endsWith('/debates')) return info; const fake = Object.create(info); Object.defineProperty(fake, 'uid', { value: process.getuid() + 1 }); return fake; };
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const opened = run(['open', '--topic', 'Directory', '--participants', 'alice,bob']);
  assert.notEqual(opened.status, 0);
  assert.match(opened.stderr, /state directory is unavailable/);
  assert.deepEqual(await readdir(join(root, 'agent-session', 'debates')), []);
});

test('security regression: writable XDG ancestors cannot redirect state', async t => {
  const { root, env, run } = await fixture(t);
  const mutable = join(root, 'mutable');
  await mkdir(mutable);
  await chmod(mutable, 0o777);
  env.XDG_STATE_HOME = join(mutable, 'state');
  const result = run(['open', '--topic', 'Private', '--participants', 'alice,bob']);
  assert.notEqual(result.status, 0, 'a different UID could replace the state ancestor');
  assert.deepEqual(await readdir(mutable), []);
});

test('security regression: inherited macOS ACLs fail closed', async t => {
  const { root, env, run } = await fixture(t);
  const preload = join(root, 'acl.cjs');
  await writeFile(preload, `Object.defineProperty(process, 'platform', { value: 'darwin' });
const cp = require('node:child_process');
cp.execFileSync = function(path, args) {
  if (path !== '/bin/ls') throw new Error('unexpected executable');
  return String(args.at(-1)).endsWith('/agent-session') ? 'drwx------+ 1 owner group 0 directory\\n 0: everyone allow read,search\\n' : 'drwx------ 1 owner group 0 directory\\n';
};
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const result = run(['open', '--topic', 'Private', '--participants', 'alice,bob']);
  assert.notEqual(result.status, 0, 'an inherited ACL must not permit blind state to be written');
});

test('security regression: status and brief do not create or chmod state directories', async t => {
  const { root, env, json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Read only', '--participants', 'alice,bob']);
  const preload = join(root, 'readonly.cjs');
  await writeFile(preload, `const fs = require('node:fs');
fs.mkdirSync = fs.chmodSync = () => { throw new Error('read-only filesystem'); };
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  for (const op of ['status', 'brief']) {
    const result = run([op, debate.id, '--json']);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('security regression: restrictive umask still produces usable private files', async t => {
  const { env } = await fixture(t);
  const script = `const d = await import(process.env.DEBATE_MODULE); process.umask(0o777);
const state = d.openDebate({ topic: 'umask', participants: ['alice', 'bob'] });
d.submitClaims(state.id, { actor: 'alice', claims: [{ claim: 'yes', evidence: 'proof' }] });
console.log(d.getDebateStatus(state.id).status);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...env, DEBATE_MODULE: debateModule }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'round0');
});

test('security regression: rename failure does not close a reused descriptor', async t => {
  const { root, env, run } = await fixture(t);
  const preload = join(root, 'rename-failure.cjs');
  await writeFile(preload, `const fs = require('node:fs'); let sentinel;
fs.renameSync = function() { sentinel = fs.openSync('/dev/null', 'r'); throw new Error('injected rename failure'); };
process.on('exit', () => { if (sentinel !== undefined) { try { fs.fstatSync(sentinel); } catch { process.stderr.write('sentinel fd closed\\n'); } } });
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const result = run(['open', '--topic', 'Rename', '--participants', 'alice,bob']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /injected rename failure/);
  assert.doesNotMatch(result.stderr, /sentinel fd closed/);
});

test('security regression: sparse participants are rejected', async t => {
  const { env } = await fixture(t);
  const { openDebate } = await import(debateModule);
  assert.throws(() => openDebate({ topic: 'Sparse', participants: [, 'alice', 'bob'] }, env), /participant/);
});

test('security regression: sparse claims cannot produce an unreadable ready debate', async t => {
  const { env } = await fixture(t);
  const { openDebate, submitClaims, getDebateStatus } = await import(debateModule);
  const debate = openDebate({ topic: 'Sparse', participants: ['alice', 'bob'] }, env);
  assert.throws(() => submitClaims(debate.id, { actor: 'alice', claims: [, { claim: 'yes', evidence: 'proof' }] }, env), /claims\[0\]/);
  assert.deepEqual(getDebateStatus(debate.id, {}, env).submitted, []);
});

test('security regression: brief renders user content as safe literal text', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'topic\u001b[2J\n# forged', '--participants', 'alice,bob', '--mode', 'open']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'key](/bad)', claim: '**fake**\n# injected\u009b31m', evidence: '<img src=x>' }])]);
  const brief = json(['brief', debate.id]).markdown;
  assert.doesNotMatch(brief, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  assert.doesNotMatch(brief, /\n# (?:forged|injected)/);
  assert.doesNotMatch(brief, /<img src=x>/);
  assert.doesNotMatch(brief, /\*\*fake\*\*/);
});

test('security regression: submit rejects conflicting sources', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Sources', '--participants', 'alice,bob']);
  const claims = JSON.stringify([{ claim: 'json', evidence: 'proof' }]);
  for (const args of [
    ['--claim', 'first', '--claims', claims],
    ['--claim', 'first', '--stdin'],
    ['--claims', claims, '--stdin'],
  ]) {
    const result = run(['submit', debate.id, '--actor', 'alice', ...args], claims);
    assert.notEqual(result.status, 0, `accepted conflicting sources: ${args.join(' ')}`);
  }
  assert.deepEqual(json(['status', debate.id]).submitted, []);
});

test('security regression: malformed stdin JSON never appears in errors', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Parse', '--participants', 'alice,bob']);
  const secret = 'PRIVATE-SYNTHETIC-PARSE-CONTENT';
  const result = run(['submit', debate.id, '--actor', 'alice', '--stdin'], secret);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /PRIVATE-SY/);
  assert.match(result.stderr, /Invalid.*JSON/i);
});

test('security regression: CLI accepts a maximal Chinese claims batch and bounds oversized JSON', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Payload', '--participants', 'alice,bob']);
  const claims = Array.from({ length: 30 }, (_, i) => ({ id: String(i), claim: '中'.repeat(2000), evidence: '文'.repeat(2000), assumptions: '字'.repeat(1000) }));
  const input = JSON.stringify(claims);
  assert.ok(Buffer.byteLength(input) > 256 * 1024);
  const result = run(['submit', debate.id, '--actor', 'alice', '--stdin'], input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'round0');
  const oversized = run(['submit', debate.id, '--actor', 'bob', '--stdin'], ' '.repeat(1024 * 1024 + 1));
  assert.notEqual(oversized.status, 0);
  assert.match(oversized.stderr, /exceeds/i);
});

test('security regression: first lock initialization cannot release another thread SQLite lock', async t => {
  const { root, env, json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Lock race', '--participants', 'alice,bob']);
  const preload = join(root, 'lock-race.cjs');
  await writeFile(preload, `const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const { spawnSync } = require('node:child_process');
const open = fs.openSync, close = fs.closeSync; let target, lockFd, injected = false;
fs.openSync = function(path, ...args) {
  const fd = open.call(this, path, ...args);
  if (String(path).endsWith('.json.lock')) { target = String(path); lockFd = fd; }
  return fd;
};
fs.closeSync = function(fd) {
  if (!injected && fd === lockFd) {
    injected = true;
    const shared = new Int32Array(new SharedArrayBuffer(4));
    const source = "const { workerData } = require('node:worker_threads'); const { DatabaseSync } = require('node:sqlite'); const s = new Int32Array(workerData.shared); const db = new DatabaseSync(workerData.path); db.exec('BEGIN IMMEDIATE'); Atomics.store(s, 0, 1); Atomics.notify(s, 0); Atomics.wait(s, 0, 1, 5000); db.close();";
    const worker = new Worker(source, { eval: true, workerData: { shared: shared.buffer, path: target }, env: { ...process.env, NODE_OPTIONS: '' } });
    if (Atomics.wait(shared, 0, 0, 3000) === 'timed-out') throw new Error('worker lock timeout');
    close.call(this, fd);
    const probe = spawnSync(process.execPath, ['-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec('PRAGMA busy_timeout = 100'); db.exec('BEGIN IMMEDIATE'); db.close();", target], { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 2000 });
    if (probe.status === 0) process.stderr.write('SQLITE LOCK RELEASED\\n');
    Atomics.store(shared, 0, 2); Atomics.notify(shared, 0); worker.unref();
    return;
  }
  return close.call(this, fd);
};
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const result = run(['submit', debate.id, '--actor', 'alice', '--claim', 'one', '--evidence', 'proof']);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /SQLITE LOCK RELEASED/);
});

test('security regression: API rejects oversized raw claim input', async t => {
  const { env } = await fixture(t);
  const { openDebate, submitClaims } = await import(debateModule);
  const debate = openDebate({ topic: 'Payload', participants: ['alice', 'bob'] }, env);
  assert.throws(() => submitClaims(debate.id, { actor: 'alice', claims: [{ claim: 'x'.repeat(1024 * 1024 + 1), evidence: 'proof' }] }, env), /exceeds/i);
});

test('security regression: a deny-only macOS ancestor ACL does not block private storage', async t => {
  const { root, env, run } = await fixture(t);
  const preload = join(root, 'deny-acl.cjs');
  await writeFile(preload, `Object.defineProperty(process, 'platform', { value: 'darwin' });
const cp = require('node:child_process');
cp.execFileSync = function(path, args) {
  if (path !== '/bin/ls') throw new Error('unexpected executable');
  return String(args.at(-1)) === process.env.XDG_STATE_HOME ? 'drwx------+ 1 owner group 0 directory\\n 0: group:everyone deny delete\\n' : 'drwx------ 1 owner group 0 directory\\n';
};
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const result = run(['open', '--topic', 'Private', '--participants', 'alice,bob']);
  assert.equal(result.status, 0, result.stderr);
});

test('security regression: API and stdin use the same serialized JSON size limit', async t => {
  const { env } = await fixture(t);
  const { openDebate, submitClaims } = await import(debateModule);
  const debate = openDebate({ topic: 'Payload boundary', participants: ['alice', 'bob'] }, env);
  const limit = 1024 * 1024;
  const claims = [{ claim: '', evidence: 'proof' }];
  claims[0].claim = 'x'.repeat(limit + 1 - Buffer.byteLength(JSON.stringify(claims)));
  assert.equal(Buffer.byteLength(JSON.stringify(claims)), limit + 1);
  assert.throws(() => submitClaims(debate.id, { actor: 'alice', claims }, env), /exceeds/i);
  const extra = [{ claim: 'valid', evidence: 'proof', extra: 'x'.repeat(limit) }];
  assert.throws(() => submitClaims(debate.id, { actor: 'alice', claims: extra }, env), /exceeds/i);
});

test('security regression: unknown status does not create directories and retains its error', async t => {
  const { root, run } = await fixture(t);
  const result = run(['status', 'deb-unknown']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown debate: deb-unknown/);
  assert.deepEqual(await readdir(root), []);
});

test('security regression: close failure does not close a reused descriptor', async t => {
  const { root, env, run } = await fixture(t);
  const preload = join(root, 'close-failure.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const open = fs.openSync, close = fs.closeSync; let target, sentinel;
fs.openSync = function(path, ...args) { const fd = open.call(this, path, ...args); if (String(path).endsWith('.tmp')) target = fd; return fd; };
fs.closeSync = function(fd) { if (fd === target && sentinel === undefined) { close.call(this, fd); sentinel = open.call(this, '/dev/null', 'r'); throw new Error('injected close failure'); } return close.call(this, fd); };
process.on('exit', () => { if (sentinel !== undefined) { try { fs.fstatSync(sentinel); } catch { process.stderr.write('sentinel fd closed\\n'); } } });
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const result = run(['open', '--topic', 'Close', '--participants', 'alice,bob']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /injected close failure/);
  assert.doesNotMatch(result.stderr, /sentinel fd closed/);
});

test('security regression: concurrent opens initialize private locks before publishing records', async t => {
  const { root, env, json } = await fixture(t);
  const preload = join(root, 'pause-before-close.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const open = fs.openSync;
fs.openSync = function(path, ...args) { const fd = open.call(this, path, ...args); if (String(path).endsWith('.json.lock')) { fs.writeFileSync(process.env.READY, String(path)); const until = Date.now() + 5000; while (!fs.existsSync(process.env.RELEASE)) { if (Date.now() > until) throw Error('barrier timed out'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } } return fd; };
require('node:module').syncBuiltinESMExports();`);
  const release = join(root, 'release-initializers');
  const ready = ['first', 'second'].map(name => join(root, `ready-${name}`));
  const children = ready.map(marker => spawn(process.execPath, [cli, 'debate', 'open', '--topic', 'Initializers', '--participants', 'alice,bob', '--json'], {
    env: { ...env, NODE_OPTIONS: `--require=${preload}`, READY: marker, RELEASE: release }, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  t.after(() => children.forEach(child => child.kill('SIGKILL')));
  const results = children.map(child => new Promise(resolve => {
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  }));
  await Promise.all(ready.map(waitForFile));
  assert.deepEqual((await readdir(join(root, 'agent-session', 'debates'))).filter(name => name.endsWith('.json')), []);
  await writeFile(release, 'release');
  const ids = [];
  for (const result of await Promise.all(results)) { assert.equal(result.status, 0, result.stderr); ids.push(JSON.parse(result.stdout).id); }
  assert.notEqual(ids[0], ids[1]);
  for (const id of ids) {
    json(['submit', id, '--actor', 'alice', '--claim', 'alice', '--evidence', 'proof']);
    assert.equal(json(['submit', id, '--actor', 'bob', '--claim', 'bob', '--evidence', 'proof']).status, 'ready');
  }
});

test('security regression: concurrent submit cannot use or remove an unpublished lock', async t => {
  const { root, env, run, json } = await fixture(t);
  const preload = join(root, 'pause-after-close.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const open = fs.openSync, close = fs.closeSync; let lockFd, lockPath;
fs.openSync = function(path, ...args) { const fd = open.call(this, path, ...args); if (String(path).endsWith('.json.lock')) { lockFd = fd; lockPath = String(path); } return fd; };
fs.closeSync = function(fd) { if (fd === lockFd) { fs.writeFileSync(process.env.READY, lockPath); const until = Date.now() + 5000; while (!fs.existsSync(process.env.RELEASE)) { if (Date.now() > until) throw Error('barrier timed out'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } } return close.call(this, fd); };
require('node:module').syncBuiltinESMExports();`);
  const ready = join(root, 'lock-closed'), release = join(root, 'release-open');
  const child = spawn(process.execPath, [cli, 'debate', 'open', '--topic', 'Publication', '--participants', 'alice,bob', '--json'], {
    env: { ...env, NODE_OPTIONS: `--require=${preload}`, READY: ready, RELEASE: release }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  const completed = new Promise(resolve => { let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; }); child.on('close', status => resolve({ status, stdout, stderr })); });
  await Promise.race([waitForFile(ready), completed.then(({ status, stderr }) => { throw new Error(`open exited before barrier (${status}): ${stderr}`); })]);
  const lockPath = await readFile(ready, 'utf8');
  const id = lockPath.split('/').at(-1).replace(/\.json\.lock$/, '');
  const premature = run(['submit', id, '--actor', 'alice', '--claim', 'yes', '--evidence', 'proof']);
  assert.notEqual(premature.status, 0);
  assert.match(premature.stderr, /Unknown debate/);
  assert.ok((await lstat(lockPath)).isFile());
  await writeFile(release, 'release');
  const opened = await completed;
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(JSON.parse(opened.stdout).id, id);
  assert.equal(json(['submit', id, '--actor', 'alice', '--claim', 'yes', '--evidence', 'proof']).status, 'round0');
});

test('security regression: a crash before closing a new lock leaves no published debate', async t => {
  const { root, env, json } = await fixture(t);
  const preload = join(root, 'crash-before-close.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const open = fs.openSync;
fs.openSync = function(path, ...args) { const fd = open.call(this, path, ...args); if (String(path).endsWith('.json.lock')) { fs.writeFileSync(process.env.READY, String(path)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); } return fd; };
require('node:module').syncBuiltinESMExports();`);
  const ready = join(root, 'opened-before-crash');
  const child = spawn(process.execPath, [cli, 'debate', 'open', '--topic', 'Crash', '--participants', 'alice,bob'], {
    env: { ...env, NODE_OPTIONS: `--require=${preload}`, READY: ready }, stdio: 'ignore',
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(() => child.kill('SIGKILL'));
  await waitForFile(ready);
  child.kill('SIGKILL');
  await closed;
  const lock = await readFile(ready, 'utf8');
  assert.ok((await lstat(lock)).isFile());
  await assert.rejects(lstat(lock.slice(0, -'.lock'.length)), { code: 'ENOENT' });
  const next = json(['open', '--topic', 'After crash', '--participants', 'alice,bob']);
  assert.equal(json(['submit', next.id, '--actor', 'bob', '--claim', 'second', '--evidence', 'proof']).status, 'round0');
});

test('security regression: lock creation race rejects a symlink without touching its target', async t => {
  const { root, env, run } = await fixture(t);
  const target = join(root, 'target');
  await writeFile(target, 'unchanged');
  const preload = join(root, 'lock-race.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const open = fs.openSync;
fs.openSync = function(path, ...args) { if (String(path).endsWith('.json.lock')) fs.symlinkSync(process.env.TARGET, path); return open.call(this, path, ...args); };
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  env.TARGET = target;
  const result = run(['open', '--topic', 'Lock race', '--participants', 'alice,bob']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid debate lock/);
  assert.equal(await readFile(target, 'utf8'), 'unchanged');
  assert.deepEqual((await readdir(join(root, 'agent-session', 'debates'))).filter(name => name.endsWith('.json')), []);
});

test('security regression: failed lock permissions remove the new file and publish no state', async t => {
  const { root, env, run } = await fixture(t);
  const preload = join(root, 'lock-failure.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const open = fs.openSync, chmod = fs.fchmodSync; let lockFd;
fs.openSync = function(path, ...args) { const fd = open.call(this, path, ...args); if (String(path).endsWith('.json.lock')) lockFd = fd; return fd; };
fs.fchmodSync = function(fd, ...args) { if (fd === lockFd) throw Object.assign(Error('injected lock failure'), { code: 'EIO' }); return chmod.call(this, fd, ...args); };
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  const result = run(['open', '--topic', 'Lock failure', '--participants', 'alice,bob']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /injected lock failure/);
  assert.deepEqual(await readdir(join(root, 'agent-session', 'debates')), []);
});

test('final review: opening publishes a private initialized lock before returning the ID', async t => {
  const { root, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Published', '--participants', 'alice,bob']);
  const lock = await lstat(join(root, 'agent-session', 'debates', `${debate.id}.json.lock`));
  assert.ok(lock.isFile());
  assert.equal(lock.nlink, 1);
  assert.equal(lock.mode & 0o7777, 0o600);
});

test('final review: a symlinked temporary root does not break synthetic fixtures', async t => {
  const { root, env } = await fixture(t);
  const link = join(root, 'tmp-link');
  await symlink(root, link);
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', '--test-name-pattern=blind collection hides', fileURLToPath(import.meta.url)], {
    env: { ...env, TMPDIR: link }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('final review: the displayed stdin example is executable in both help languages', async t => {
  const { env, run } = await fixture(t);
  for (const lang of ['en', 'zh']) {
    const help = run(['--help', '--lang', lang]);
    assert.equal(help.status, 0, help.stderr);
    const example = help.stdout.split('\n').find(line => line.includes('debate submit') && line.includes('--stdin') && !line.includes('(--claim'));
    assert.ok(example, help.stdout);
    const result = spawnSync('/bin/sh', ['-c', `perch() { cat; }; id=deb-example; ${example.replace('<id>', '"$id"')}`], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [{ claim: 'Use cache', evidence: 'benchmark.txt' }]);
  }
});

test('final review: a crash after lock initialization cannot expose a broken debate record', async t => {
  const { root, env, run, json } = await fixture(t);
  const marker = join(root, 'closed-lock');
  const preload = join(root, 'crash-after-lock.cjs');
  await writeFile(preload, `const fs = require('node:fs'); const open = fs.openSync, close = fs.closeSync; let lockFd, lockPath;
fs.openSync = function(path, ...args) { const fd = open.call(this, path, ...args); if (String(path).endsWith('.json.lock')) { lockFd = fd; lockPath = String(path); } return fd; };
fs.closeSync = function(fd) { const result = close.call(this, fd); if (fd === lockFd) { fs.writeFileSync(process.env.MARKER, lockPath); process.kill(process.pid, 'SIGKILL'); } return result; };
require('node:module').syncBuiltinESMExports();`);
  env.NODE_OPTIONS = `--require=${preload}`;
  env.MARKER = marker;
  const crashed = run(['open', '--topic', 'Crash', '--participants', 'alice,bob']);
  assert.equal(crashed.signal, 'SIGKILL');
  const lock = await readFile(marker, 'utf8');
  await assert.rejects(lstat(lock.slice(0, -'.lock'.length)), { code: 'ENOENT' });
  delete env.NODE_OPTIONS;
  const next = json(['open', '--topic', 'After crash', '--participants', 'alice,bob']);
  assert.equal(json(['submit', next.id, '--actor', 'alice', '--claim', 'yes', '--evidence', 'proof']).status, 'round0');
});

test('responses: participants can refute and the status and brief show the response safely', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Replies', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'cache', claim: `${actor} claim`, evidence: 'proof' }])]);
  const receipt = json(['respond', debate.id, '--actor', 'alice', '--dispute', 'cache', '--stdin'], JSON.stringify({ stance: 'REFUTE', evidence: 'test output', summary: 'reply\n# forged\u001b[2J <img src=x>' }));
  assert.equal(receipt.dispute.status, 'open');
  const status = json(['status', debate.id]);
  assert.equal(status.disputes[0].id, 'D1');
  assert.equal(status.disputes[0].responses[0].actor, 'alice');
  assert.equal(status.disputes[0].responses[0].stance, 'REFUTE');
  const brief = json(['brief', debate.id]);
  assert.match(brief.markdown, /reply/);
  assert.doesNotMatch(brief.markdown, /\n# forged|\u001b|<img src=x>/);
});

test('responses: blind lock, participant membership and response evidence are enforced', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Boundaries', '--participants', 'alice,bob']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'shared', claim: 'private claim', evidence: 'proof' }])]);
  let result = run(['respond', debate.id, '--actor', 'alice', '--dispute', 'shared', '--stance', 'REFUTE', '--evidence', 'proof']);
  assert.match(result.stderr, /blind lock/i);
  assert.doesNotMatch(result.stderr, /private claim/);
  json(['submit', debate.id, '--actor', 'bob', '--claims', JSON.stringify([{ id: 'shared', claim: 'other', evidence: 'proof' }])]);
  for (const args of [
    ['--actor', 'mallory', '--dispute', 'shared', '--stance', 'REFUTE', '--evidence', 'proof'],
    ['--actor', 'alice', '--dispute', 'missing', '--stance', 'REFUTE', '--evidence', 'proof'],
    ['--actor', 'alice', '--dispute', 'shared', '--stance', 'INVALID'],
    ['--actor', 'alice', '--dispute', 'shared', '--stance', 'REFUTE'],
    ['--actor', 'alice', '--dispute', 'shared', '--stance', 'TRADEOFF'],
  ]) assert.notEqual(run(['respond', debate.id, ...args]).status, 0);
  assert.deepEqual(json(['status', debate.id]).disputes[0].responses, []);
});

test('responses: acceptance and bounded rounds expose final outcomes', async t => {
  const { json, run } = await fixture(t);
  for (const value of ['0', '11', '1.5', 'bad']) assert.notEqual(run(['open', '--topic', 'Rounds', '--participants', 'alice,bob', '--max-rounds', value]).status, 0);
  const debate = json(['open', '--topic', 'Rounds', '--participants', 'alice,bob', '--max-rounds', '1']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'shared', claim: actor, evidence: 'proof' }])]);
  json(['respond', debate.id, '--actor', 'alice', '--dispute', 'shared', '--stance', 'REFUTE', '--evidence', 'first']);
  const result = json(['respond', debate.id, '--actor', 'bob', '--dispute', 'shared', '--stance', 'REFUTE', '--evidence', 'second']);
  assert.equal(result.dispute.status, 'tradeoff');
  assert.equal(result.dispute.circuitBroken, true);
  assert.equal(result.status, 'ready_for_human');
  assert.match(json(['brief', debate.id]).markdown, /first|second/);
  assert.notEqual(run(['respond', debate.id, '--actor', 'alice', '--dispute', 'shared', '--stance', 'ACCEPT', '--evidence', 'proof']).status, 0);
  const accepted = json(['open', '--topic', 'Accept', '--participants', 'alice,bob', '--no-evidence']);
  for (const actor of ['alice', 'bob']) json(['submit', accepted.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'a', claim: actor }])]);
  assert.equal(json(['respond', accepted.id, '--actor', 'bob', '--dispute', 'a', '--stance', 'accept']).dispute.status, 'accepted');
  assert.equal(json(['brief', accepted.id]).accepted.length, 1);
});

test('responses: old collection records remain readable and can be answered', async t => {
  const { root, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Legacy', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'old', claim: actor, evidence: 'proof' }])]);
  const path = join(root, 'agent-session', 'debates', `${debate.id}.json`);
  const state = JSON.parse(await readFile(path, 'utf8'));
  for (const key of ['maxRounds', 'round', 'disputeIds', 'nextDisputeId', 'replies']) delete state[key];
  await writeFile(path, JSON.stringify(state));
  const before = json(['status', debate.id]);
  assert.equal(before.disputes[0].id, 'D1');
  assert.equal(json(['respond', debate.id, '--actor', 'alice', '--dispute', 'D1', '--stance', 'TRADEOFF', '--summary', 'requires a decision']).status, 'ready_for_human');
  assert.match(json(['brief', debate.id]).markdown, /requires a decision/);
});

test('responses: dispute IDs stay stable when an earlier participant submits later', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Stable IDs', '--mode', 'open', '--participants', 'alice,bob']);
  json(['submit', debate.id, '--actor', 'bob', '--claims', JSON.stringify([{ id: 'bob-topic', claim: 'bob', evidence: 'proof' }])]);
  const before = json(['status', debate.id]).disputes[0];
  json(['respond', debate.id, '--actor', 'bob', '--dispute', before.id, '--stance', 'REFUTE', '--evidence', 'counter']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'alice-topic', claim: 'alice', evidence: 'proof' }])]);
  const after = json(['status', debate.id]).disputes.find(item => item.topicKey === 'bob-topic');
  assert.equal(after.id, before.id);
  assert.equal(after.responses[0].evidence, 'counter');
});

test('responses: stdin is bounded, malformed JSON is redacted and sources conflict', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Input', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'shared', claim: actor, evidence: 'proof' }])]);
  const args = ['respond', debate.id, '--actor', 'alice', '--dispute', 'shared', '--stdin'];
  const malformed = run(args, 'PRIVATE-SYNTHETIC-RESPONSE');
  assert.notEqual(malformed.status, 0);
  assert.doesNotMatch(malformed.stderr, /PRIVATE-SY/);
  assert.match(malformed.stderr, /Invalid.*JSON/i);
  assert.match(run(args, ' '.repeat(1024 * 1024 + 1)).stderr, /exceeds/i);
  assert.notEqual(run([...args, '--stance', 'REFUTE'], JSON.stringify({ stance: 'REFUTE', evidence: 'proof' })).status, 0);
});

test('responses: concurrent processes preserve both successful replies', async t => {
  const { root, env, json } = await fixture(t);
  assert.equal(typeof (await import(debateModule)).respondDispute, 'function');
  const debate = json(['open', '--topic', 'Concurrency', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'shared', claim: actor, evidence: 'proof' }])]);
  const release = join(root, 'release-replies'), readyA = join(root, 'ready-reply-a'), readyB = join(root, 'ready-reply-b');
  const source = worker.replace('debate.submitClaims', 'debate.respondDispute');
  const start = (actor, hold, ready) => {
    const args = { actor, disputeId: 'shared', stance: 'REFUTE', evidence: `${actor} reply` };
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { env: { ...env, DEBATE_MODULE: debateModule, DEBATE_ID: debate.id, ARGS: JSON.stringify(args), HOLD: hold ? '1' : '0', READY: ready, RELEASE: release }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill('SIGKILL'));
    return new Promise((resolve, reject) => { let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; }); child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(stderr))); });
  };
  const first = start('alice', true, readyA);
  await waitForFile(readyA);
  const second = start('bob', false, readyB);
  await waitForFile(readyB);
  await writeFile(release, 'release');
  await Promise.all([first, second]);
  assert.deepEqual(json(['status', debate.id]).disputes[0].responses.map(item => item.actor).sort(), ['alice', 'bob']);
});

test('responses: generated dispute IDs take precedence over matching topic keys', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'IDs', '--participants', 'alice,bob']);
  const claims = [{ id: 'first', claim: 'first', evidence: 'proof' }, { id: 'D1', claim: 'second', evidence: 'proof' }];
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify(claims)]);
  json(['respond', debate.id, '--actor', 'alice', '--dispute', 'D1', '--stance', 'ACCEPT', '--evidence', 'proof']);
  const disputes = json(['status', debate.id]).disputes;
  assert.equal(disputes.find(item => item.topicKey === 'first').status, 'accepted');
  assert.equal(disputes.find(item => item.topicKey === 'D1').status, 'open');
});

test('responses: replacing a position cannot discard its recorded responses', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Replacement', '--mode', 'open', '--participants', 'alice,bob']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'x', claim: 'original', evidence: 'proof' }])]);
  json(['respond', debate.id, '--actor', 'bob', '--dispute', 'x', '--stance', 'REFUTE', '--evidence', 'counter']);
  assert.notEqual(run(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'y', claim: 'replacement', evidence: 'proof' }])]).status, 0);
  const dispute = json(['status', debate.id]).disputes[0];
  assert.equal(dispute.positions[0].claim, 'original');
  assert.equal(dispute.responses[0].evidence, 'counter');
});

test('responses: a new position reopens an earlier open-mode acceptance', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Late position', '--mode', 'open', '--participants', 'alice,bob']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'shared', claim: 'first', evidence: 'proof' }])]);
  json(['respond', debate.id, '--actor', 'alice', '--dispute', 'shared', '--stance', 'ACCEPT', '--evidence', 'proof']);
  json(['submit', debate.id, '--actor', 'bob', '--claims', JSON.stringify([{ id: 'shared', claim: 'different', evidence: 'proof' }])]);
  const status = json(['status', debate.id]);
  assert.equal(status.status, 'ready');
  assert.equal(status.disputes[0].status, 'open');
  assert.equal(status.disputes[0].responses[0].stance, 'ACCEPT');
  assert.deepEqual(status.disputes[0].positions.map(position => position.actor), ['alice', 'bob']);
});

test('responses: exceeding an individual round cap records a human tradeoff', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Cap', '--participants', 'alice,bob', '--max-rounds', '1']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'x', claim: actor, evidence: 'proof' }])]);
  const args = ['respond', debate.id, '--actor', 'alice', '--dispute', 'x', '--stance', 'REFUTE', '--evidence', 'counter'];
  json(args);
  const over = run(args);
  assert.notEqual(over.status, 0);
  assert.match(over.stderr, /maxRounds/);
  const status = json(['status', debate.id]);
  assert.equal(status.status, 'ready_for_human');
  assert.equal(status.disputes[0].status, 'tradeoff');
  assert.equal(status.disputes[0].circuitBroken, true);
  assert.equal(status.disputes[0].responses.length, 1);
});

test('responses: invalid API fields are rejected without serializing caller objects', async t => {
  const { env, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Types', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'x', claim: actor, evidence: 'proof' }])]);
  const { respondDispute } = await import(debateModule);
  const args = { actor: 'alice', disputeId: 'x', stance: 'REFUTE', evidence: { toJSON() { throw new Error('caller object serialized'); } } };
  assert.throws(() => respondDispute(debate.id, args, env), /evidence must be a string/);
  assert.throws(() => respondDispute(debate.id, { ...args, evidence: 'x'.repeat(1024 * 1024 + 1) }, env), /exceeds/i);
  assert.deepEqual(json(['status', debate.id]).disputes[0].responses, []);
});

test('responses: brief reports round limits and categorized outcomes without leaking blind counts', async t => {
  const { json } = await fixture(t);
  const debate = json(['open', '--topic', 'Brief outcomes', '--participants', 'alice,bob', '--max-rounds', '1']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'x', claim: 'first', evidence: 'proof' }])]);
  const locked = json(['brief', debate.id]);
  assert.deepEqual(locked.counts, { accepted: null, tradeoffs: null, open: null });
  assert.doesNotMatch(JSON.stringify(locked), /first/);
  json(['submit', debate.id, '--actor', 'bob', '--claims', JSON.stringify([{ id: 'x', claim: 'second', evidence: 'proof' }])]);
  json(['respond', debate.id, '--actor', 'bob', '--dispute', 'x', '--stance', 'TRADEOFF', '--summary', 'human choice']);
  const brief = json(['brief', debate.id]);
  assert.equal(brief.round, 1);
  assert.equal(brief.maxRounds, 1);
  assert.deepEqual(brief.counts, { accepted: 0, tradeoffs: 1, open: 0 });
  assert.match(brief.markdown, /Needs Human Decision[\s\S]*human choice/);
});

test('responses: replacing unanswered positions does not grow or reuse obsolete dispute IDs', async t => {
  const { root, json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Replacement IDs', '--mode', 'open', '--participants', 'alice,bob']);
  const ids = [];
  for (let index = 0; index < 4; index++) {
    json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: `topic-${index}`, claim: `claim-${index}`, evidence: 'proof' }])]);
    ids.push(json(['status', debate.id]).disputes[0].id);
  }
  assert.equal(new Set(ids).size, 4);
  const path = join(root, 'agent-session', 'debates', `${debate.id}.json`);
  const state = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(Object.keys(state.disputeIds).length, 1);
  assert.notEqual(run(['respond', debate.id, '--actor', 'bob', '--dispute', ids[0], '--stance', 'REFUTE', '--evidence', 'proof']).status, 0);
  assert.equal(json(['respond', debate.id, '--actor', 'bob', '--dispute', ids[3], '--stance', 'REFUTE', '--evidence', 'proof']).dispute.id, ids[3]);
});

test('responses: replacing an unkeyed position invalidates its old dispute ID', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Unkeyed IDs', '--mode', 'open', '--participants', 'alice,bob']);
  json(['submit', debate.id, '--actor', 'alice', '--claim', 'original', '--evidence', 'proof']);
  const oldId = json(['status', debate.id]).disputes[0].id;
  json(['submit', debate.id, '--actor', 'alice', '--claim', 'replacement', '--evidence', 'proof']);
  const current = json(['status', debate.id]).disputes[0];
  assert.notEqual(current.id, oldId);
  assert.notEqual(run(['respond', debate.id, '--actor', 'bob', '--dispute', oldId, '--stance', 'REFUTE', '--evidence', 'proof']).status, 0);
  assert.equal(json(['respond', debate.id, '--actor', 'bob', '--dispute', current.id, '--stance', 'REFUTE', '--evidence', 'proof']).dispute.id, current.id);
});

test('review: withdrawn dispute IDs do not fall back to another topic key', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Reserved IDs', '--mode', 'open', '--participants', 'alice,bob']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'old', claim: 'old', evidence: 'proof' }])]);
  const oldId = json(['status', debate.id]).disputes[0].id;
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: oldId, claim: 'new topic', evidence: 'proof' }])]);
  const current = json(['status', debate.id]).disputes[0];
  assert.notEqual(current.id, oldId);
  const result = run(['respond', debate.id, '--actor', 'bob', '--dispute', oldId, '--stance', 'REFUTE', '--evidence', 'proof']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown dispute/);
  assert.deepEqual(json(['status', debate.id]).disputes[0].responses, []);
  assert.equal(json(['respond', debate.id, '--actor', 'bob', '--dispute', current.id, '--stance', 'REFUTE', '--evidence', 'proof']).dispute.id, current.id);
});

test('review: exhausted tradeoff stays closed when a late position arrives', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Late exhaustion', '--mode', 'open', '--participants', 'alice,bob', '--max-rounds', '1']);
  json(['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'shared', claim: 'first', evidence: 'proof' }])]);
  for (const actor of ['alice', 'bob']) json(['respond', debate.id, '--actor', actor, '--dispute', 'shared', '--stance', 'REFUTE', '--evidence', 'proof']);
  json(['submit', debate.id, '--actor', 'bob', '--claims', JSON.stringify([{ id: 'shared', claim: 'late', evidence: 'proof' }])]);
  const status = json(['status', debate.id]);
  assert.equal(status.status, 'ready_for_human');
  assert.equal(status.disputes[0].status, 'tradeoff');
  assert.equal(status.disputes[0].circuitBroken, true);
  assert.equal(status.disputes[0].responses.length, 2);
  assert.notEqual(run(['respond', debate.id, '--actor', 'alice', '--dispute', 'shared', '--stance', 'ACCEPT', '--evidence', 'proof']).status, 0);
});

test('review: an answered position stays unchanged while other positions can be retried or revised', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Selective changes', '--mode', 'open', '--participants', 'alice,bob']);
  const original = [{ id: 'answered', claim: 'keep', evidence: 'proof' }, { id: 'other', claim: 'change me', evidence: 'proof' }];
  const submit = claims => ['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify(claims)];
  json(submit(original));
  json(['respond', debate.id, '--actor', 'bob', '--dispute', 'answered', '--stance', 'REFUTE', '--evidence', 'counter']);
  assert.equal(json(submit(original)).status, 'round0');
  const revised = [original[0], { ...original[1], claim: 'changed' }];
  assert.equal(json(submit(revised)).status, 'round0');
  assert.notEqual(run(submit([revised[1]])).status, 0);
  assert.notEqual(run(submit([{ ...revised[0], evidence: 'different' }, revised[1]])).status, 0);
  const disputes = json(['status', debate.id]).disputes;
  assert.equal(disputes.find(item => item.topicKey === 'answered').responses[0].evidence, 'counter');
  assert.equal(disputes.find(item => item.topicKey === 'other').positions[0].claim, 'changed');
});

test('review: inserting unkeyed positions preserves duplicate IDs and answered duplicates', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Stable duplicates', '--mode', 'open', '--participants', 'alice,bob']);
  const dup = { claim: 'same', evidence: 'proof' }, tail = { claim: 'tail', evidence: 'proof' }, inserted = { claim: 'inserted', evidence: 'proof' };
  const submit = claims => ['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify(claims)];
  json(submit([dup, dup, tail]));
  const before = json(['status', debate.id]).disputes;
  const duplicateIds = before.filter(item => item.title === 'same').map(item => item.id);
  assert.equal(new Set(duplicateIds).size, 2);
  const tailId = before.find(item => item.title === 'tail').id;
  json(['respond', debate.id, '--actor', 'bob', '--dispute', duplicateIds[1], '--stance', 'REFUTE', '--evidence', 'counter']);
  json(submit([inserted, dup, dup, tail]));
  let disputes = json(['status', debate.id]).disputes;
  assert.deepEqual(disputes.filter(item => item.title === 'same').map(item => item.id), duplicateIds);
  assert.equal(disputes.find(item => item.title === 'tail').id, tailId);
  json(submit([inserted, dup, tail]));
  disputes = json(['status', debate.id]).disputes;
  assert.equal(disputes.find(item => item.title === 'same').id, duplicateIds[1]);
  assert.equal(disputes.find(item => item.title === 'same').responses[0].evidence, 'counter');
  assert.notEqual(run(submit([inserted, tail])).status, 0);
});

test('review: response API reads validated fields only once', async t => {
  const { env, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Getter', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'x', claim: actor, evidence: 'proof' }])]);
  const { respondDispute } = await import(debateModule);
  let reads = 0;
  const options = { actor: 'alice', disputeId: 'x', stance: 'REFUTE', get evidence() { return ++reads === 1 ? 'validated proof' : '\u001b\u009b'; } };
  respondDispute(debate.id, options, env);
  assert.equal(reads, 1);
  assert.equal(json(['status', debate.id]).disputes[0].responses[0].evidence, 'validated proof');
});

test('review: required response evidence and summary contain visible text', async t => {
  const { env, json } = await fixture(t);
  const debate = json(['open', '--topic', 'Visible evidence', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', debate.id, '--actor', actor, '--claims', JSON.stringify([{ id: 'x', claim: actor, evidence: 'proof' }])]);
  const { respondDispute } = await import(debateModule);
  assert.throws(() => respondDispute(debate.id, { actor: 'alice', disputeId: 'x', stance: 'REFUTE', evidence: '\u001b\u009b' }, env), /requires evidence/);
  assert.throws(() => respondDispute(debate.id, { actor: 'alice', disputeId: 'x', stance: 'TRADEOFF', summary: '\u001b\u009b' }, env), /summary/);
  assert.deepEqual(json(['status', debate.id]).disputes[0].responses, []);
});

test('review: identical open-mode retries remain harmless after closure while blind locking remains strict', async t => {
  const { json, run } = await fixture(t);
  const claims = JSON.stringify([{ id: 'x', claim: 'same', evidence: 'proof' }]);
  const open = json(['open', '--topic', 'Retry closed', '--mode', 'open', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', open.id, '--actor', actor, '--claims', claims]);
  json(['respond', open.id, '--actor', 'bob', '--dispute', 'x', '--stance', 'ACCEPT', '--evidence', 'proof']);
  assert.equal(json(['submit', open.id, '--actor', 'alice', '--claims', claims]).status, 'ready_for_human');
  assert.notEqual(run(['submit', open.id, '--actor', 'alice', '--claims', JSON.stringify([{ id: 'x', claim: 'changed', evidence: 'proof' }])]).status, 0);
  const blind = json(['open', '--topic', 'Blind retry', '--participants', 'alice,bob']);
  for (const actor of ['alice', 'bob']) json(['submit', blind.id, '--actor', actor, '--claims', claims]);
  assert.notEqual(run(['submit', blind.id, '--actor', 'alice', '--claims', claims]).status, 0);
});

test('review: adding a position to an answered topic preserves and reopens it', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Same topic additions', '--mode', 'open', '--participants', 'alice,bob']);
  const original = { id: 'x', claim: 'original', evidence: 'proof' };
  const added = { id: 'x', claim: 'additional', evidence: 'other proof' };
  const submit = claims => ['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify(claims)];
  json(submit([original]));
  json(['respond', debate.id, '--actor', 'bob', '--dispute', 'x', '--stance', 'ACCEPT', '--evidence', 'agreement']);
  assert.equal(json(['status', debate.id]).disputes[0].status, 'accepted');
  assert.equal(json(submit([original, added])).status, 'round0');
  const dispute = json(['status', debate.id]).disputes[0];
  assert.equal(dispute.status, 'open');
  assert.deepEqual(dispute.positions.map(position => position.claim), ['original', 'additional']);
  assert.equal(dispute.responses[0].evidence, 'agreement');
  assert.notEqual(run(submit([added])).status, 0);
  assert.deepEqual(json(['status', debate.id]).disputes[0].positions.map(position => position.claim), ['original', 'additional']);
});

test('review: duplicate answered positions require their full occurrence count', async t => {
  const { json, run } = await fixture(t);
  const debate = json(['open', '--topic', 'Same topic duplicates', '--mode', 'open', '--participants', 'alice,bob']);
  const original = { id: 'x', claim: 'duplicate', evidence: 'proof' };
  const other = { id: 'x', claim: 'other', evidence: 'proof' };
  const submit = claims => ['submit', debate.id, '--actor', 'alice', '--claims', JSON.stringify(claims)];
  json(submit([original, original]));
  json(['respond', debate.id, '--actor', 'bob', '--dispute', 'x', '--stance', 'REFUTE', '--evidence', 'counter']);
  assert.notEqual(run(submit([original, other])).status, 0);
  assert.deepEqual(json(['status', debate.id]).disputes[0].positions.map(position => position.claim), ['duplicate', 'duplicate']);
  json(submit([original, other, original]));
  const dispute = json(['status', debate.id]).disputes[0];
  assert.deepEqual(dispute.positions.map(position => position.claim), ['duplicate', 'other', 'duplicate']);
  assert.equal(dispute.responses[0].evidence, 'counter');
});
