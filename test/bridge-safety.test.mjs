import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as codex from '../adapters/codex.mjs';
import * as claude from '../adapters/claude.mjs';
import { launchBridge } from '../adapters/launch.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const bridge = name => join(root, 'adapters', `${name}-bridge.mjs`);
const savedEnv = { ...process.env };
let home, bin, work, binary, codexLog, ompLog, agyLog;
const cProvider = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  const char *id = NULL;
  for (int i = 1; i + 1 < argc; i++) if (!strcmp(argv[i], "--session-id")) id = argv[i + 1];
  if (!id) return 2;
  setvbuf(stdout, NULL, _IONBF, 0);
  char *line = NULL; size_t capacity = 0;
  while (getline(&line, &capacity, stdin) > 0) {
    char *uuid = strstr(line, "\"uuid\":\""); if (!uuid) continue;
    uuid += strlen("\"uuid\":\""); char *end = strchr(uuid, '"'); if (!end) continue; *end = 0;
    const char *log = getenv("FAKE_CLAUDE_LOG");
    if (log) { FILE *out = fopen(log, "a"); if (out) { fprintf(out, "%s\n", end + 1); fclose(out); } }
    printf("{\"type\":\"user\",\"isReplay\":true,\"session_id\":\"%s\",\"uuid\":\"%s\"}\n", id, uuid);
    printf("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"%s\",\"user_message_uuid\":\"%s\"}\n", id, uuid);
  }
  free(line); return 0;
}`;

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'perch-bridge-safety-'));
  bin = join(home, 'bin'); work = join(home, 'work');
  await mkdir(bin); await mkdir(work);
  codexLog = join(home, 'codex.log'); ompLog = join(home, 'omp.log'); agyLog = join(home, 'agy.log');
  binary = join(home, 'claude-native');
  await writeFile(join(home, 'provider.c'), cProvider);
  execFileSync('/usr/bin/cc', [join(home, 'provider.c'), '-o', binary]);
  await writeFile(join(bin, 'package.json'), '{"type":"module"}');
  await writeFile(join(bin, 'codex'), `#!${process.execPath}\n` + String.raw`
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const id = process.env.FAKE_CODEX_ID;
const log = value => appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(value) + '\n');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
log({ pid: process.pid, ppid: process.ppid, event: 'spawn' });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line); if (!req.id) return;
  log({ pid: process.pid, method: req.method });
  if (process.env.FAKE_CODEX_STALL === req.method) return;
  if (req.method === 'initialize') send({ id: req.id, result: {} });
  else if (req.method === 'thread/start') send({ id: req.id, result: { thread: { id, cwd: process.cwd(), turns: [] } } });
  else if (req.method === 'turn/start') {
    send({ id: req.id, result: { turn: { id: 'turn', status: 'inProgress', items: [] } } });
    send({ method: 'turn/completed', params: { threadId: id, turn: { id: 'turn', status: 'completed', items: [] } } });
  }
});
`, { mode: 0o700 });
  await writeFile(join(bin, 'omp'), `#!${process.execPath}\n` + String.raw`
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
writeFileSync(process.env.FAKE_OMP_LOG, JSON.stringify({ pid: process.pid, ppid: process.ppid }));
const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
const id = randomUUID();
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
if (!process.env.FAKE_OMP_STALL) send({ type: 'ready', supportedProtocolVersions: [1, 2] });
createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  const data = req.type === 'negotiate_protocol' ? { protocolVersion: 2 }
    : req.type === 'get_state' ? { sessionId: id, sessionFile: join(dir, 'session.jsonl'), messageCount: 0, isSettled: true } : {};
  send({ type: 'response', id: req.id, command: req.type, success: true, data });
});
`, { mode: 0o700 });
  const agy = (await readFile(join(root, 'fixtures/agy.mjs'), 'utf8')).replace('#!/usr/bin/env node', `#!${process.execPath}`);
  await writeFile(join(bin, 'agy'), agy, { mode: 0o700 });
  Object.assign(process.env, { HOME: home, PATH: bin, XDG_STATE_HOME: join(home, 'state'), CODEX_HOME: join(home, 'codex-home'),
    CLAUDE_CONFIG_DIR: join(home, 'claude-config'), LC_ALL: 'C', FAKE_CODEX_LOG: codexLog, FAKE_CODEX_ID: randomUUID(),
    FAKE_OMP_LOG: ompLog, FAKE_CLAUDE_LOG: join(home, 'claude.log'), AGY_FIXTURE_LOG: agyLog,
    AGY_FIXTURE_RELEASE: join(home, 'release'), AGY_FIXTURE_STORE: join(home, 'agy-store') });
});
after(async () => {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(savedEnv, key)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  if (home) await rm(home, { recursive: true, force: true });
});

async function lines(path) {
  try { return (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(JSON.parse); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
async function until(check, label, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await sleep(25); }
  throw new Error(`Timed out waiting for ${label}`);
}
async function alive(pid) {
  if (!pid) return false;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}
async function stopped(pids) {
  await until(async () => (await Promise.all(pids.map(alive))).every(value => !value), `processes ${pids.join(',')} to exit`);
}
function killGroup(pid) { if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } } }
async function codexBridgePid(pid) {
  return (await until(async () => (await lines(codexLog)).find(row => row.event === 'spawn' && row.pid === pid), 'Codex provider marker')).ppid;
}
async function withCodex(fn) {
  process.env.FAKE_CODEX_ID = randomUUID();
  const session = await codex.start({ cwd: work });
  const owner = await codexBridgePid(session.pid);
  try { await fn(session); }
  finally { await codex.close(session).catch(() => {}); killGroup(owner); }
}
async function withClaude(fn) {
  const session = await claude.start({ cwd: work, executable: binary });
  const info = await claude.request(session.id.slice(7), { op: 'info' });
  try { await fn(session); }
  finally { await claude.close(session).catch(() => {}); killGroup(info.bridgePid); }
}

for (const provider of ['codex', 'claude']) {
  for (const action of ['send', 'wait', 'close']) {
    test(`${provider} rejects a stale generation before ${action}`, async () => {
      const api = provider === 'codex' ? codex : claude;
      const run = provider === 'codex' ? withCodex : withClaude;
      await run(async session => {
        assert.equal((await api.waitIdle(session, 0)).status, 'completed');
        const stale = { ...session, _generation: randomUUID() };
        const operation = action === 'send' ? () => api.send(stale, 'forbidden stale message')
          : action === 'wait' ? () => api.waitIdle(stale, 0) : () => api.close(stale);
        await assert.rejects(operation, /generation|identity|session/i);
        assert.equal((await api.waitIdle(session, 0)).status, 'completed');
        if (provider === 'codex') assert.equal((await lines(codexLog)).filter(row => row.pid === session.pid && row.method === 'turn/start').length, 0);
      });
    });
  }
  test(`${provider} reports an instance generation and accepts the current generation`, async () => {
    const api = provider === 'codex' ? codex : claude;
    const run = provider === 'codex' ? withCodex : withClaude;
    await run(async session => {
      assert.match(session._generation ?? '', /^[0-9a-f-]{36}$/i);
      await api.send(session, 'current generation');
      assert.equal((await api.waitIdle(session, 3000)).status, 'completed');
    });
  });
}

test('Codex socket collision leaves the original session accessible', async () => {
  await withCodex(async first => {
    await assert.rejects(codex.start({ cwd: work }));
    assert.equal((await codex.waitIdle(first, 0)).status, 'completed');
  });
});

function direct(name, args = [], extra = {}) {
  return spawn(process.execPath, [bridge(name), ...args], { cwd: work, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, PERCH_LAUNCH_ACK: '1', ...extra } });
}
function proposal(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for startup proposal')), 6000);
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Bridge exited before proposal: ${code}`)));
    child.once('message', message => { clearTimeout(timer); message?.ready ? resolve(message.session) : reject(new Error(message?.error || 'Startup failed')); });
  });
}
for (const name of ['codex', 'omp-rpc']) {
  test(`${name} cleans its unready bridge and provider when startup IPC disconnects`, async () => {
    const extra = name === 'codex' ? { FAKE_CODEX_STALL: 'initialize', FAKE_CODEX_ID: randomUUID() } : { FAKE_OMP_STALL: '1' };
    const child = direct(name, [], extra);
    let provider;
    try {
      if (name === 'codex') provider = (await until(async () => (await lines(codexLog)).find(row => row.ppid === child.pid), 'stalled Codex provider')).pid;
      else provider = (await until(async () => { try { const value = JSON.parse(await readFile(ompLog, 'utf8')); return value.ppid === child.pid && value; } catch { return null; } }, 'stalled OMP provider')).pid;
      child.disconnect();
      await stopped([child.pid, provider]);
    } finally { killGroup(child.pid); }
  });
}
for (const name of ['codex', 'omp-rpc', 'claude', 'agy-acp']) {
  test(`${name} cleans the proposed bridge when startup IPC closes before acknowledgment`, async () => {
    const args = name === 'claude' ? [binary, '--managed'] : name === 'agy-acp' ? ['new', `agy:${randomUUID()}`] : [];
    const child = direct(name, args, name === 'codex' ? { FAKE_CODEX_ID: randomUUID() } : {});
    try {
      const session = await proposal(child);
      child.disconnect();
      await stopped([child.pid, session.pid]);
    } finally { killGroup(child.pid); }
  });
}
test('Claude does not remain blocked on a FIFO during startup', async () => {
  const fifo = join(home, 'claude-fifo');
  execFileSync('/usr/bin/mkfifo', [fifo]);
  const child = direct('claude', [fifo, '--managed']);
  try {
    await sleep(200);
    if (child.connected) child.disconnect();
    await stopped([child.pid]);
  } finally { killGroup(child.pid); }
});

test('launchBridge accepts a legacy one-message bridge', async () => {
  const old = join(home, 'old-bridge.mjs');
  await writeFile(old, "process.send({ ready: true, session: { id: 'legacy', send: true, wait: true } }); process.on('disconnect', () => process.exit(0));\n");
  const session = await launchBridge(pathToFileURL(old), { cwd: work });
  assert.equal(session.id, 'legacy');
});

test('Claude discovery recognizes a bridge run by the same renamed native executable', async t => {
  const renamed = join(home, 'perch-synthetic');
  await copyFile(process.execPath, renamed);
  const script = join(home, 'discover.mjs');
  const claudeModule = pathToFileURL(join(root, 'adapters/claude.mjs')).href;
  await writeFile(script, `import { start, lookupBridge, close } from ${JSON.stringify(claudeModule)};\n` +
    `const row = await start({ cwd: ${JSON.stringify(work)}, executable: ${JSON.stringify(binary)} });\n` +
    `try { console.log(JSON.stringify({ row, found: await lookupBridge(row.id) })); } finally { await close(row); }\n`);
  const output = execFileSync(renamed, [script], { cwd: work, env: process.env, encoding: 'utf8', timeout: 10000 });
  const result = JSON.parse(output.trim());
  if (process.platform === 'linux') {
    try { await readFile(`/proc/${result.row.pid}/stat`); }
    catch (error) { if (error.code === 'ENOENT') t.diagnostic('The provider exited before the identity assertion'); else throw error; }
  }
  assert.equal(result.found?.id, result.row.id);
});
