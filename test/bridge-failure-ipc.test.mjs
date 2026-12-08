import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cases = [
  { name: 'Codex startup', bridge: 'codex-bridge.mjs', provider: 'codex', error: 'Could not start the private Codex app-server' },
  { name: 'Claude argument validation', bridge: 'claude-bridge.mjs', args: ['relative'], error: 'Pass the absolute path to the trusted native Claude executable, not a wrapper.' },
  { name: 'Claude endpoint failure', bridge: 'claude-bridge.mjs', provider: 'claude', error: 'Claude bridge could not start' },
  { name: 'AGY startup', bridge: 'agy-acp-bridge.mjs', provider: 'agy', error: 'Unsupported Antigravity CLI ACP protocol version' },
  { name: 'OMP startup', bridge: 'omp-rpc-bridge.mjs', provider: 'omp', error: 'Invalid OMP RPC protocol' },
];

async function alive(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

for (const scenario of cases) {
  test(`${scenario.name} preserves failure cleanup when IPC closes during send`, { skip: process.platform !== 'linux', timeout: 10000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'perch-failure-ipc-'));
    const bin = join(home, 'bin');
    const marker = join(home, 'failure.json');
    const providerPid = join(home, 'provider.pid');
    const hash = path => createHash('sha256').update(path).digest('hex').slice(0, 12);
    const agySockets = join('/tmp', `agent-session-agy-${process.getuid()}-${hash(home)}`);
    const codexSockets = join('/tmp', `agent-session-codex-${process.getuid()}-${hash(join(home, '.codex'))}`);
    let child;
    try {
      await mkdir(bin);
      const preload = join(home, 'preload.mjs');
      await writeFile(preload, `
        import net from 'node:net';
        import { existsSync, writeFileSync } from 'node:fs';
        const send = process.send.bind(process);
        process.send = function (message, ...args) {
          if (message?.ready === false) {
            writeFileSync(process.env.FAILURE_MARKER, JSON.stringify(message));
            process.disconnect();
          }
          return send(message, ...args);
        };
        if (process.env.FAIL_LISTEN === '1') {
          net.Server.prototype.listen = function () {
            const server = this;
            const fail = () => existsSync(process.env.PROVIDER_PID)
              ? server.emit('error', new Error('synthetic listen failure'))
              : setTimeout(fail, 10);
            setImmediate(fail);
            return server;
          };
        }
      `);
      if (scenario.provider && scenario.provider !== 'claude') {
        await writeFile(join(bin, scenario.provider), `#!${process.execPath}\n` + `
          const fs = require('node:fs');
          const readline = require('node:readline');
          fs.writeFileSync(process.env.PROVIDER_PID, String(process.pid));
          if (process.env.PROVIDER === 'omp') process.stdout.write('invalid-json\\n');
          readline.createInterface({ input: process.stdin }).on('line', line => {
            const request = JSON.parse(line);
            if (process.env.PROVIDER === 'codex') process.stdout.write(JSON.stringify({ id: request.id, error: { message: 'synthetic failure' } }) + '\\n');
            else if (process.env.PROVIDER === 'agy') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: 0 } }) + '\\n');
          });
        `, { mode: 0o700 });
      }
      let args = scenario.args ?? [];
      if (scenario.provider === 'claude') {
        const source = join(home, 'provider.c');
        const executable = join(bin, 'claude-native');
        await writeFile(source, '#include <stdio.h>\n#include <stdlib.h>\n#include <unistd.h>\nint main(void) { FILE *f = fopen(getenv("PROVIDER_PID"), "w"); if (!f) return 2; fprintf(f, "%d", getpid()); fclose(f); for (;;) pause(); }\n');
        execFileSync('cc', [source, '-o', executable]);
        args = [executable, '--managed'];
      }
      const id = `agy:${randomUUID()}`;
      if (scenario.provider === 'agy') args = ['new', id];
      child = spawn(process.execPath, ['--import', preload, join(root, 'adapters', scenario.bridge), ...args], {
        cwd: home, detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, XDG_STATE_HOME: join(home, 'state'), LANG: 'en_US.UTF-8',
          FAILURE_MARKER: marker, PROVIDER_PID: providerPid, PROVIDER: scenario.provider ?? '', FAIL_LISTEN: scenario.provider === 'claude' ? '1' : '0' },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', data => { stderr += data; });
      const timeout = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 8000);
      const result = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(timeout);
      assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), { ready: false, error: scenario.error });
      assert.deepEqual(result, scenario.provider === 'omp' ? { code: null, signal: 'SIGKILL' } : { code: 1, signal: null });
      if (scenario.provider) {
        const pid = Number(await readFile(providerPid, 'utf8'));
        for (let i = 0; i < 100 && await alive(pid); i++) await delay(20);
        assert.equal(await alive(pid), false, 'provider must be stopped during failure cleanup');
      }
      if (scenario.provider === 'agy') {
        assert.deepEqual(await readdir(join(home, 'state', 'agent-session', 'agy')), [], 'AGY ownership and session files must be removed');
        assert.deepEqual(await readdir(agySockets), [], 'AGY socket must be removed');
      }
      if (scenario.provider === 'claude') assert.match(stderr, /Claude bridge could not start\./);
      assert.doesNotMatch(stderr, /ERR_IPC_CHANNEL_CLOSED|Unhandled 'error' event/, 'IPC race must not cause an unhandled error');
    } finally {
      if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      await rm(agySockets, { recursive: true, force: true });
      await rm(codexSockets, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });
}
