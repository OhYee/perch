import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, lstat, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
async function until(check, label) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(20); }
  throw new Error(`Timed out waiting for ${label}`);
}
async function alive(pid) {
  try { const raw = await readFile(`/proc/${pid}/stat`, 'utf8'); return !['Z', 'X'].includes(raw.slice(raw.lastIndexOf(')') + 2, raw.lastIndexOf(')') + 3)); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function exists(path) { try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
for (const scenario of ['failure-before-proposal', 'provider-exits-after-proposal']) {
  test(`OMP CLI preserves ${scenario} failure and cleans only its owned resources`, { timeout: 10000 }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'perch-omp-cli-failure-'));
    const bin = join(home, 'bin');
    const proposalPath = join(home, 'proposal.json');
    const providerPath = join(home, 'provider.json');
    const preload = join(home, 'preload.mjs');
    await mkdir(bin);
    await writeFile(join(bin, 'omp'), `#!${process.execPath}\n` + String.raw`
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const helper = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: ['ignore', 'inherit', 'ignore'] });
writeFileSync(process.env.PROVIDER_MARKER, JSON.stringify({ provider: process.pid, helper: helper.pid, bridge: process.ppid }));
if (process.env.FAILURE_SCENARIO === 'failure-before-proposal') { console.log('invalid'); setInterval(() => {}, 1000); }
else {
  const id = randomUUID(), dir = process.argv[process.argv.indexOf('--session-dir') + 1];
  const send = message => console.log(JSON.stringify(message));
  send({ type: 'ready', supportedProtocolVersions: [1, 2] });
  createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line);
    const data = req.type === 'negotiate_protocol' ? { protocolVersion: 2 } : { sessionId: id, sessionFile: join(dir, 'session.jsonl'), messageCount: 0, isSettled: true };
    send({ type: 'response', id: req.id, command: req.type, success: true, data });
  });
}
`, { mode: 0o700 });
    await writeFile(preload, String.raw`
import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.argv[1]?.endsWith('/cli.mjs')) {
  const spawn = childProcess.spawn;
  childProcess.spawn = function(...args) {
    const child = spawn.apply(this, args);
    if (Array.isArray(args[1]) && args[1].some(arg => typeof arg === 'string' && arg.endsWith('/omp-rpc-bridge.mjs'))) {
      const send = child.send.bind(child);
      child.send = function(message, ...rest) {
        if (message?.accept) { setTimeout(() => send(message, ...rest), 250); return true; }
        return send(message, ...rest);
      };
    }
    return child;
  };
  syncBuiltinESMExports();
}
if (process.argv[1]?.endsWith('/adapters/omp-rpc-bridge.mjs')) {
  const send = process.send.bind(process);
  process.send = function(message, callback) {
    if (process.env.FAILURE_SCENARIO === 'failure-before-proposal' && message?.ready === false && process.connected) process.disconnect();
    if (process.env.FAILURE_SCENARIO === 'provider-exits-after-proposal' && message?.ready === true) {
      writeFileSync(process.env.PROPOSAL_MARKER, JSON.stringify({ bridge: process.pid, provider: message.session.pid, socket: message.session._path }));
      setTimeout(() => { try { process.kill(message.session.pid, 'SIGKILL'); } catch {} }, 10);
    }
    return send(message, callback);
  };
}
`);
    const child = spawn(process.execPath, [cli, 'start', 'omp', '--cwd', home, '--json'], {
      cwd: home, env: { ...process.env, HOME: home, PATH: bin, XDG_STATE_HOME: join(home, 'state'), LC_ALL: 'C', NODE_NO_WARNINGS: '1',
        NODE_OPTIONS: `--import=${preload}`, FAILURE_SCENARIO: scenario, PROPOSAL_MARKER: proposalPath, PROVIDER_MARKER: providerPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', marker;
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    try {
      const result = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
      assert.deepEqual(result, { code: 1, signal: null });
      assert.equal(stdout.trim(), '');
      assert.equal(stderr.trim(), scenario === 'failure-before-proposal' ? 'Agent disconnected before startup completed' : 'Agent startup could not be confirmed');
      marker = JSON.parse(await until(async () => { try { return await readFile(providerPath, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }, 'provider marker'));
      const proposal = scenario === 'provider-exits-after-proposal' ? JSON.parse(await readFile(proposalPath, 'utf8')) : null;
      await until(async () => !await alive(marker.bridge) && !await alive(marker.provider) && !await alive(marker.helper) && (!proposal || !await exists(proposal.socket)), 'owned process group and socket cleanup');
    } finally {
      if (marker?.bridge) { try { process.kill(-marker.bridge, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      await rm(home, { recursive: true, force: true });
    }
  });
}
