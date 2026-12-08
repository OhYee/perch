import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { startupChildAvailable } from '../adapters/processes.mjs';

function kernelState(pid) {
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=', '-o', 'stat='], {
    encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 1000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, 'ps must finish normally');
  assert.equal(result.stderr, '', 'ps must not report an error');
  if (result.status === 1 && result.stdout.trim() === '') return null;
  assert.equal(result.status, 0, 'ps must either find the child or report no matching process');
  const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(result.stdout);
  assert.ok(match, `unexpected ps output: ${JSON.stringify(result.stdout)}`);
  assert.equal(Number(match[1]), process.pid, 'the sampled PID must still be our child');
  return match[2];
}

function assertExitUnobserved(child) {
  assert.equal(child.exitCode, null, 'Node must not have observed an exit code');
  assert.equal(child.signalCode, null, 'Node must not have observed a terminating signal');
}

test('startupChildAvailable checks macOS kernel state before Node observes exit', {
  skip: process.platform !== 'darwin', timeout: 15000,
}, async () => {
  const child = spawn('/bin/sleep', ['60'], { stdio: 'ignore', env: {} });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => {});
  let killed = false;
  try {
    assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0, 'synthetic child must start');
    const liveState = kernelState(child.pid);
    assert.ok(liveState && !liveState.startsWith('Z'), 'synthetic child must be alive in the kernel');
    assertExitUnobserved(child);
    assert.equal(startupChildAvailable(child), true, 'a live startup child must be available');

    assert.equal(process.kill(child.pid, 'SIGKILL'), true, 'the synthetic child must receive SIGKILL');
    assert.equal(child.killed, false, 'the signal must not change the ChildProcess killed flag');
    killed = true;
    const deadline = Date.now() + 5000;
    let state;
    do {
      state = kernelState(child.pid);
      // spawnSync 可能推进状态；必须证明 Node 尚未观察到退出。
      assertExitUnobserved(child);
      if (state === null || state.startsWith('Z')) break;
    } while (Date.now() < deadline);
    assert.ok(state === null || state.startsWith('Z'), `child did not exit in time; last state: ${state}`);
    assertExitUnobserved(child);
    assert.equal(startupChildAvailable(child), false, 'an exited or zombie startup child must be unavailable');
  } finally {
    if (!killed && child.pid) child.kill('SIGKILL');
    let timer;
    try {
      await Promise.race([
        closed,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out waiting for child cleanup')), 3000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
});
