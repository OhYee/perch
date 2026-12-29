import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canAutoReap, confirmedChildClose, createExtensionDriftDetector, findWorktreeWriteConflict, formatWorktreeWriteConflict, isForceHeadless, managedCloseArgs, matchingNativeSessions, observeCloseState, pendingNativeRole, waitForChildExit } from '../worker-safety.mjs';

const rows = [
  { id: 'omp:a', kind: 'session', send: true, cwd: '/same', pid: 11, launchId: 'first', model: 'medium' },
  { id: 'omp:b', kind: 'session', send: true, cwd: '/same', pid: 12, launchId: 'second', model: 'high' },
];
const options = { provider: 'omp', beforeIds: new Set(), hasTask: () => false, resumeId: () => undefined };

test('parallel launches bind only their own identity despite same cwd and different model', () => {
  assert.deepEqual(matchingNativeSessions(rows, { ...options, launchId: 'first' }).map(row => row.id), ['omp:a']);
  assert.deepEqual(matchingNativeSessions(rows, { ...options, launchId: 'second' }).map(row => row.id), ['omp:b']);
  assert.deepEqual(matchingNativeSessions(rows, options), []);
  assert.deepEqual(matchingNativeSessions(rows, { ...options, pid: 12 }).map(row => row.id), ['omp:b']);
  assert.equal(matchingNativeSessions([...rows, { ...rows[0], id: 'omp:c' }], { ...options, pid: 11 }).length, 2);
});

test('unknown close accepts changed state only for the trusted original generation', () => {
  const initial = { retry: false, generation: 'start-generation' };
  let state = initial;
  for (let i = 0; i < 39; i++) {
    state = observeCloseState(state, i ? 'idle' : undefined, 11, 'start-generation');
    assert.equal(state.retry, false);
  }
  assert.equal(observeCloseState(state, 'running', 11, undefined).retry, false);
  assert.equal(observeCloseState(state, 'running', 11, 'replacement').retry, false);
  assert.equal(observeCloseState(state, 'running', 12, 'replacement').retry, false);
  state = observeCloseState(state, 'running', 11, 'start-generation');
  assert.equal(state.retry, true);
  assert.equal(observeCloseState(state, 'running', 11, 'start-generation').retry, true);
  assert.equal(observeCloseState(state, 'idle', 11, 'replacement').retry, false);
});

test('automatic reaping never uses explicit retry permission', () => {
  const task = { state: 'completed', unhandled: false, finishedAt: 1 };
  assert.equal(canAutoReap(task, false, false, 2000, 1000), true);
  for (let i = 0; i < 39; i++) assert.equal(canAutoReap(task, true, false, 2000, 1000), false);
  assert.equal(canAutoReap({ ...task, state: 'running' }, false, false, 2000, 1000), false);
});

test('owned close uses its original generation and never falls back to a bare close', () => {
  const id = 'omp:worker';
  const original = { id, generation: 'old-generation' };
  const args = managedCloseArgs(id, original, true, true);
  assert.deepEqual(args, ['--perch-internal-managed', JSON.stringify(original), 'close', id, '--force', '--json']);
  assert.notEqual(JSON.parse(args[1]).generation, 'new-generation');
  assert.throws(() => managedCloseArgs(id, undefined, true, true), /generation/i);
  assert.throws(() => managedCloseArgs(id, undefined, false, true), /Managed worker generation is unavailable.*Do not repeat.*force=true/is);
  assert.throws(() => managedCloseArgs(id, { id: 'omp:other', generation: 'new-generation' }, true, true), /generation/i);
  assert.deepEqual(managedCloseArgs(id, undefined, false, false), ['close', id, '--json']);
});

test('native role recovery is scoped to the current session and never replays a consumed role', () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const data = { sessionId, launchId: 'a'.repeat(32), role: 'coder', state: 'pending' };
  const entry = { type: 'custom', customType: 'perch-native-role', data };
  assert.deepEqual(pendingNativeRole([entry], sessionId), { sessionId, launchId: data.launchId, role: 'coder' });
  assert.equal(pendingNativeRole([entry], '22222222-2222-4222-8222-222222222222'), undefined);
  assert.equal(pendingNativeRole([entry, { ...entry, data: { ...data, state: 'consumed' } }], sessionId), undefined);
  assert.deepEqual(pendingNativeRole([{ ...entry, data: { ...data, launchId: 'invalid' } }], sessionId), { sessionId, invalid: true });
});

test('close confirmation waits for exit, handles escalation, and times out safely', async () => {
  const child = () => Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const normal = child();
  let closeCalls = 0;
  const pending = waitForChildExit(normal, 100, () => { closeCalls++; });
  let settled = false;
  pending.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, 'sending TERM alone must not confirm exit');
  assert.equal(closeCalls, 1);
  normal.exitCode = 0;
  normal.emit('exit');
  assert.equal(await pending, true);

  const ignoredTerm = child();
  const signals = [];
  const escalated = waitForChildExit(ignoredTerm, 100, () => { signals.push('SIGTERM'); });
  signals.push('SIGKILL');
  ignoredTerm.signalCode = 'SIGKILL';
  ignoredTerm.emit('exit');
  assert.equal(await escalated, true);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);

  const stuck = child();
  assert.equal(await waitForChildExit(stuck, 5, () => {}), false);
  assert.equal(stuck.listenerCount('exit'), 0);
  const invalidExit = child();
  const invalid = waitForChildExit(invalidExit, 100);
  invalidExit.emit('exit');
  assert.equal(await invalid, false);
  const alreadyExited = child();
  alreadyExited.exitCode = 0;
  let finalized = false;
  assert.equal(await waitForChildExit(alreadyExited, 100, () => { finalized = true; }), true);
  assert.equal(finalized, true);
  assert.equal(await waitForChildExit(child(), 100, () => { throw new Error('signal failed'); }), false);
  const delayed = child();
  const closeResult = confirmedChildClose(delayed, () => {}, 100);
  delayed.signalCode = 'SIGTERM';
  delayed.emit('exit');
  assert.deepEqual(await closeResult, { closed: true });
  assert.deepEqual(await confirmedChildClose(child(), () => {}, 5), { error: 'Claude close outcome is unknown', deliveryUnknown: true });
});

test('close receipt follows synthetic child exit and times out when TERM is ignored', { timeout: 3000 }, async t => {
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await waitForChildExit(child, 500);
    }
  });
  const start = async handler => {
    const child = spawn(process.execPath, ['-e', `process.on('SIGTERM', ${handler}); process.stdout.write('ready'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(child);
    await once(child.stdout, 'data');
    return child;
  };
  const delayed = await start('() => setTimeout(() => process.exit(0), 25)');
  const pending = confirmedChildClose(delayed, () => delayed.kill('SIGTERM'), 500);
  let settled = false; pending.then(() => { settled = true; });
  await Promise.resolve(); assert.equal(settled, false);
  assert.deepEqual(await pending, { closed: true });
  assert.equal(delayed.exitCode, 0);
  const ignored = await start('() => {}');
  const killed = confirmedChildClose(ignored, () => { ignored.kill('SIGTERM'); setTimeout(() => ignored.kill('SIGKILL'), 25); }, 500);
  assert.deepEqual(await killed, { closed: true });
  assert.equal(ignored.signalCode, 'SIGKILL');
  const stuck = await start('() => {}');
  assert.deepEqual(await confirmedChildClose(stuck, () => stuck.kill('SIGTERM'), 10), { error: 'Claude close outcome is unknown', deliveryUnknown: true });
});

test('isForceHeadless recognizes 1 and true case-insensitively and ignores other values', () => {
  assert.equal(isForceHeadless({ PERCH_FORCE_HEADLESS: '1' }), true);
  assert.equal(isForceHeadless({ PERCH_FORCE_HEADLESS: 'true' }), true);
  assert.equal(isForceHeadless({ PERCH_FORCE_HEADLESS: ' TRUE ' }), true);
  assert.equal(isForceHeadless({ PERCH_FORCE_HEADLESS: '0' }), false);
  assert.equal(isForceHeadless({ PERCH_FORCE_HEADLESS: 'false' }), false);
  assert.equal(isForceHeadless({}), false);
});

test('createExtensionDriftDetector throttles stat checks and emits [STALE_EXTENSION] on version or content drift', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'perch-drift-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkgPath = join(dir, 'package.json');
  await writeFile(pkgPath, JSON.stringify({ name: 'perch', version: '0.5.7' }));

  let clock = 100_000;
  const detector = createExtensionDriftDetector({ packageJsonPath: pkgPath, intervalMs: 60_000, now: () => clock });
  assert.equal(detector.loadedVersion, '0.5.7');
  assert.equal(detector.check(), undefined);

  // Update package.json on disk with new version and bumped mtime
  await writeFile(pkgPath, JSON.stringify({ name: 'perch', version: '0.5.8' }));
  await utimes(pkgPath, new Date(clock / 1000 + 5), new Date(clock / 1000 + 5));

  // Within throttle window (<60s): returns cached undefined without re-statting
  clock += 30_000;
  assert.equal(detector.check(), undefined);

  // After throttle window (>=60s): detects drift and emits single-line [STALE_EXTENSION] warning
  clock += 30_001;
  assert.equal(
    detector.check(),
    '[STALE_EXTENSION] Loaded perch extension v0.5.7 differs from installed v0.5.8; start a new session or reload to pick up fixes.',
  );

  // Within next throttle window: keeps returning cached notice
  clock += 10_000;
  assert.match(detector.check() ?? '', /\[STALE_EXTENSION\] Loaded perch extension v0\.5\.7 differs from installed v0\.5\.8/);

  // Revert back to original content & advance past throttle -> clears notice
  await writeFile(pkgPath, JSON.stringify({ name: 'perch', version: '0.5.7' }));
  await utimes(pkgPath, new Date(clock / 1000 + 20), new Date(clock / 1000 + 20));
  clock += 60_001;
  assert.equal(detector.check(), undefined);

  // Same version string but different content hash -> still flags drift
  await writeFile(pkgPath, JSON.stringify({ name: 'perch', version: '0.5.7', description: 'hotfixed' }));
  await utimes(pkgPath, new Date(clock / 1000 + 40), new Date(clock / 1000 + 40));
  clock += 60_001;
  assert.match(detector.check() ?? '', /^\[STALE_EXTENSION\] Loaded perch extension v0\.5\.7 differs from installed package\.json;/);
});

test('findWorktreeWriteConflict respects decoupled writeRoot and null lock release', () => {
  const tasks = [
    { id: 'omp:1', name: 'doc-w', role: 'writer', state: 'running', repoRoot: '/repo/ai-codex', writeRoot: '/tmp/outside-docs' },
    { id: 'omp:2', name: 'ro-w', role: 'coder', state: 'running', repoRoot: '/repo/ai-codex', writeRoot: null },
  ];
  assert.equal(findWorktreeWriteConflict(tasks, '/repo/ai-codex', 'coder'), null);
  assert.equal(findWorktreeWriteConflict(tasks, '/tmp/outside-docs', 'writer')?.id, 'omp:1');
  assert.match(formatWorktreeWriteConflict(tasks[0], '/tmp/outside-docs'), /writeCwd=/);
});
