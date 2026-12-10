import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertDiscoveredNativeSession, parseSmokeArgs, runSmokeAgyNative } from '../scripts/smoke-agy-native.mjs';

const scriptPath = fileURLToPath(new URL('../scripts/smoke-agy-native.mjs', import.meta.url));

test('parseSmokeArgs validates mode, pane, timeout and rejects unknown flags', () => {
  assert.equal(parseSmokeArgs(['--dry-run']).dryRun, true);
  assert.equal(parseSmokeArgs(['--live', '--pane', 'tmux', '--workspace', 'w', '--tab', 't', '--timeout', '15']).timeoutSeconds, 15);
  assert.equal(parseSmokeArgs(['--help']).help, true);
  assert.throws(() => parseSmokeArgs([]), /--dry-run|--live/i);
  assert.throws(() => parseSmokeArgs(['--dry-run', '--live']), /cannot be combined/i);
  assert.throws(() => parseSmokeArgs(['--dry-run', '--pane', 'invalid']), /pane/i);
  assert.throws(() => parseSmokeArgs(['--dry-run', '--timeout', '0']), /timeout/i);
  assert.throws(() => parseSmokeArgs(['--dry-run', '--unknown']), /unknown/i);
});

test('assertDiscoveredNativeSession validates native AGY session contract and extracts inner UUID', () => {
  const innerId = '11111111-2222-4333-8444-555555555555';
  const session = {
    id: `agy:native-4321.0123456789abcdef-${innerId}`,
    provider: 'agy',
    kind: 'session',
    status: 'running',
    send: true,
    pid: 4321,
  };
  const checked = assertDiscoveredNativeSession(session);
  assert.equal(checked.innerSessionId, innerId);
  assert.equal(checked.status, 'running');

  assert.throws(() => assertDiscoveredNativeSession({ ...session, kind: 'process' }), /kind/i);
  assert.throws(() => assertDiscoveredNativeSession({ ...session, send: false }), /send/i);
  assert.throws(() => assertDiscoveredNativeSession({ ...session, id: 'agy:pid-4321' }), /native session ID/i);
});

test('runSmokeAgyNative closes opened pane even when session discovery times out', async () => {
  const closed = [];
  const startInvocations = [];
  await assert.rejects(
    runSmokeAgyNative(
      { dryRun: false, live: true, pane: 'right', cwd: '/tmp', timeoutSeconds: 1, prompt: '-leading-dash-prompt', pollIntervalMs: 5, discoverTimeoutMs: 25 },
      {
        runPerch: async args => {
          if (args[0] === 'list') return { code: 0, stdout: '[]', stderr: '' };
          if (args[0] === 'start') {
            startInvocations.push(args.slice());
            return { code: 0, stdout: JSON.stringify({ provider: 'agy', mode: 'native', pane: { backend: 'tern', id: 'pane-99' } }), stderr: '' };
          }
          throw new Error(`unexpected args: ${args.join(' ')}`);
        },
        closePane: async pane => { closed.push(pane); return true; },
      },
    ),
    /did not discover/i,
  );
  assert.equal(startInvocations.length, 1);
  assert.ok(startInvocations[0].includes('--prompt=-leading-dash-prompt'), `expected --prompt= form, got: ${startInvocations[0].join(' ')}`);
  assert.deepEqual(closed, [{ backend: 'tern', id: 'pane-99' }]);
});

test('smoke-agy-native CLI runs offline in --dry-run mode and requires opt-in flags', () => {
  const dryRun = spawnSync(process.execPath, [scriptPath, '--dry-run', '--json'], { encoding: 'utf8' });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const parsed = JSON.parse(dryRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.match(parsed.sessionId, /^agy:native-\d+\.[0-9a-f]{16}-[0-9a-f-]{36}$/i);
  assert.match(parsed.innerSessionId, /^[0-9a-f-]{36}$/i);
  assert.equal(parsed.paneClosed, true);

  const help = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /--live/);

  const noFlags = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8' });
  assert.notEqual(noFlags.status, 0);
});
