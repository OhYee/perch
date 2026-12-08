import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
for (const provider of ['omp', 'claude']) {
  test(`${provider} releases an idle client when unconfirmed startup disconnects`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'perch-unclaimed-socket-'));
    const bin = join(home, 'bin');
    await mkdir(bin);
    let executable;
    if (provider === 'omp') {
      await writeFile(join(bin, 'omp'), `#!${process.execPath}\n` + String.raw`
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const id = randomUUID(); const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
const send = message => console.log(JSON.stringify(message));
send({ type: 'ready', supportedProtocolVersions: [1, 2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  const data = req.type === 'negotiate_protocol' ? { protocolVersion: 2 } : { sessionId: id, sessionFile: join(dir, 'session.jsonl'), messageCount: 0, isSettled: true };
  send({ type: 'response', id: req.id, command: req.type, success: true, data });
});
`, { mode: 0o700 });
    } else {
      const code = join(home, 'claude.c');
      executable = join(home, 'claude');
      await writeFile(code, '#include <unistd.h>\nint main(void) { char c; while (read(0, &c, 1) > 0) {} return 0; }\n');
      execFileSync('/usr/bin/cc', [code, '-o', executable], { env: { ...process.env, PATH: '/usr/bin:/bin' } });
    }
    const module = join(root, 'adapters', provider === 'omp' ? 'omp-rpc-bridge.mjs' : 'claude-bridge.mjs');
    const args = provider === 'omp' ? [] : [executable, '--managed'];
    const bridge = spawn(process.execPath, [module, ...args], { cwd: home, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, HOME: home, PATH: bin, XDG_STATE_HOME: join(home, 'state'), PERCH_LAUNCH_ACK: '1' } });
    let socket;
    try {
      const exited = new Promise(resolve => bridge.once('exit', () => resolve(true)));
      const proposal = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Bridge startup timed out')), 6000);
        bridge.once('error', reject);
        bridge.once('message', message => { clearTimeout(timer); message.ready ? resolve(message.session) : reject(new Error(message.error)); });
      });
      const path = provider === 'omp' ? proposal._path : `/tmp/agent-session-claude-${process.getuid()}/${proposal.id.slice(7)}.sock`;
      socket = createConnection(path);
      await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
      bridge.disconnect();
      assert.equal(await Promise.race([exited, sleep(3000).then(() => false)]), true, 'unconfirmed bridge must exit despite an idle client');
    } finally {
      socket?.destroy();
      if (bridge.pid) { try { process.kill(-bridge.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      await rm(home, { recursive: true, force: true });
    }
  });
}
