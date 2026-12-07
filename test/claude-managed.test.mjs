import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { bridgeDir, start, list, lookupBridge, send, waitIdle, close, request, history } from '../adapters/claude.mjs';

// The executable is a local native fixture, never the installed Claude CLI.
const source = String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
static char close_result[512];
static void close_with_result(int signal_number) { (void)signal_number; write(STDOUT_FILENO, close_result, strlen(close_result)); _exit(0); }
int main(int argc, char **argv) {
  const char *id = NULL;
  const char *perm = NULL;
  int managed_flag = 0, skip_perms = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--session-id") && i + 1 < argc) id = argv[++i];
    else if (!strcmp(argv[i], "--permission-mode") && i + 1 < argc) perm = argv[++i];
    else if (!strcmp(argv[i], "--disable-slash-commands")) managed_flag = 1;
    else if (!strcmp(argv[i], "--dangerously-skip-permissions")) skip_perms = 1;
  }
  if (!id || !perm) return 1;
  if (managed_flag && (strcmp(perm, "bypassPermissions") != 0 || !skip_perms)) return 2;
  if (!managed_flag && strcmp(perm, "dontAsk") != 0) return 3;
  setvbuf(stdout, NULL, _IONBF, 0);
  if (getenv("CLAUDE_FIXTURE_EXIT_IMMEDIATE")) { if (fork() == 0) { usleep(2000000); _exit(0); } usleep(100000); return 1; }
  char *line = NULL; size_t size = 0;
  while (getline(&line, &size, stdin) != -1) {
    char *uuid = strstr(line, "\"uuid\":\"");
    if (!uuid) continue;
    uuid += strlen("\"uuid\":\"");
    char *end = strchr(uuid, '"'); if (!end) continue; *end = 0;
    const char *attempts = getenv("CLAUDE_FIXTURE_ATTEMPTS");
    if (attempts) { FILE *log = fopen(attempts, "a"); if (!log) return 4; fprintf(log, "%s\n", end + 1); fclose(log); }
    if (strstr(end + 1, "stall-before-ack")) usleep(2000000);
    if (strstr(end + 1, "reject-before-ack")) { printf("{\"type\":\"result\",\"subtype\":\"error_during_execution\",\"is_error\":true,\"session_id\":\"%s\",\"user_message_uuid\":\"%s\"}\n", id, uuid); continue; }
    if (strstr(end + 1, "unknown-before-ack")) { printf("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"%s\",\"user_message_uuid\":\"%s\"}\n", id, uuid); continue; }
    if (strstr(end + 1, "exit-before-ack")) { free(line); return 1; }
    if (strstr(end + 1, "ignore-term")) signal(SIGTERM, SIG_IGN);
    if (strstr(end + 1, "exit-final")) { printf("{\"type\":\"system\",\"subtype\":\"hold-final-output\"}\n"); usleep(100000); }
    if (strstr(end + 1, "signal-success")) {
      snprintf(close_result, sizeof(close_result), "{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"%s\",\"user_message_uuid\":\"%s\"}\n", id, uuid);
      signal(SIGTERM, close_with_result);
    }
    printf("{\"type\":\"user\",\"isReplay\":true,\"session_id\":\"%s\",\"uuid\":\"%s\"}\n", id, uuid);
    printf("{\"type\":\"user\",\"isReplay\":true,\"session_id\":\"%s\",\"uuid\":\"%s\"}\n", id, uuid);
    if (strstr(end + 1, "exit-final")) { printf("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"%s\",\"user_message_uuid\":\"%s\"}\n", id, uuid); free(line); return 0; }
    if (strstr(end + 1, "ignore-term")) { usleep(1500000); free(line); return 0; }
    if (strstr(end + 1, "signal-success")) usleep(2000000);
    if (strstr(end + 1, "held-pipe")) { if (fork() == 0) { usleep(2000000); _exit(0); } free(line); return 1; }
    if (strstr(end + 1, "background-result")) {
      usleep(150000);
      printf("{\"type\":\"result\",\"subtype\":\"error_during_execution\",\"is_error\":true,\"session_id\":\"%s\",\"origin\":{\"kind\":\"task-notification\"},\"user_message_uuid\":\"00000000-0000-0000-0000-000000000000\"}\n", id);
      usleep(250000);
    }
    if (strstr(end + 1, "background-ambiguous")) { usleep(150000); printf("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"%s\",\"origin\":{\"kind\":\"task-notification\"}}\n", id); continue; }
    if (strstr(end + 1, "ambiguous-result")) { usleep(150000); printf("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"%s\"}\n", id); usleep(250000); }
    if (strstr(end + 1, "slow")) usleep(250000);
    if (strstr(end + 1, "queue-cap")) usleep(1000000);
    if (strstr(end + 1, "die")) { free(line); return 1; }
    printf("{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"00000000-0000-0000-0000-000000000000\",\"result\":\"wrong session\"}\n");
    printf("{\"type\":\"assistant\",\"uuid\":\"%s\",\"session_id\":\"%s\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"intermediate\"}]}}\n", uuid, id);
    printf("{\"type\":\"assistant\",\"uuid\":\"%s\",\"session_id\":\"%s\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"intermediate\"}]}}\n", uuid, id);
    if (strstr(end + 1, "fail")) printf("{\"type\":\"result\",\"subtype\":\"error_during_execution\",\"is_error\":true,\"session_id\":\"%s\",\"user_message_uuid\":\"%s\"}\n", id, uuid);
    else if (strstr(end + 1, "old-result")) printf("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"session_id\":\"%s\"}\n", id);
    else if (strstr(end + 1, "merged-origin")) printf("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"session_id\":\"%s\",\"origin\":{\"kind\":\"task-notification\"},\"user_message_uuids\":[\"%s\"]}\n", id, uuid);
    else printf("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"session_id\":\"%s\",\"user_message_uuids\":[\"%s\"]}\n", id, uuid);
  }
  free(line); return 0;
}
`;

test('managed native fixture tracks only matching terminal results and retains legacy bridge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-claude-fixture-'));
  const originalPath = process.env.PATH;
  const originalConfig = process.env.CLAUDE_CONFIG_DIR;
  const originalHome = process.env.HOME;
  const originalLocale = process.env.LC_ALL;
  let session;
  let legacy;
  try {
    const code = join(dir, 'fixture.c');
    const binary = join(dir, 'claude');
    await writeFile(code, source);
    await promisify(execFile)('/usr/bin/cc', [code, '-o', binary]);
    process.env.PATH = join(dir, 'empty-path');
    process.env.HOME = dir;
    process.env.CLAUDE_CONFIG_DIR = dir;
    process.env.LC_ALL = 'en_US.UTF-8';
    await assert.rejects(start({ cwd: dir }), /absolute path.*trusted native/i);
    const script = join(dir, 'not-native');
    await writeFile(script, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    await assert.rejects(start({ cwd: dir, executable: script }), /native binary/i);
    session = await start({ cwd: dir, executable: binary });
    assert.equal(session.wait, true);
    assert.equal((await list()).find(s => s.id === session.id)?.close, true);
    assert.equal(await lookupBridge('claude:../../other'), null);
    assert.equal(await lookupBridge('claude:00000000-0000-4000-8000-000000000000'), null);
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    assert.equal(await send(session, 'slow'), undefined);
    assert.deepEqual(await waitIdle(session, 0), { status: 'timeout' });
    assert.deepEqual(await waitIdle(session, 20), { status: 'timeout' });
    await assert.rejects(send(session, 'must not be delivered'), /busy/i);
    const waitingIndefinitely = waitIdle(session, null);
    assert.deepEqual(await waitIdle(session, 70000), { status: 'completed' });
    assert.deepEqual(await waitingIndefinitely, { status: 'completed' });
    assert.deepEqual(await waitIdle(session, 0), { status: 'completed' });
    const registry = join(dir, 'broken-registry');
    await mkdir(registry);
    await writeFile(join(registry, 'claude'), '#!/bin/sh\nexit 2\n', { mode: 0o700 });
    process.env.PATH = registry;
    await assert.rejects(list(), /registry unavailable/i);
    const discovered = await lookupBridge(session.id);
    assert.equal(discovered?.pid, session.pid);
    assert.equal(discovered?.wait, true);
    assert.deepEqual(await history(discovered, Infinity), [{ role: 'user', text: 'slow' }, { role: 'assistant', text: 'intermediate' }]);
    assert.equal(await send(discovered, 'fail'), undefined);
    assert.equal((await waitIdle(session, 2000)).status, 'failed');
    assert.equal((await waitIdle(session, 0)).status, 'failed');
    await assert.rejects(waitIdle(session, -1), /Invalid wait timeout/);
    process.env.PATH = join(dir, 'empty-path');

    legacy = spawn(process.execPath, [fileURLToPath(new URL('../adapters/claude-bridge.mjs', import.meta.url)), binary], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
    const legacyId = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Legacy bridge startup timed out')), 5000);
      legacy.once('error', reject);
      legacy.once('exit', () => reject(new Error('Legacy bridge exited')));
      legacy.stderr.on('data', chunk => {
        output += chunk;
        const match = /claude:([0-9a-f-]{36})/i.exec(output);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    const old = (await list()).find(s => s.id === `claude:${legacyId}`);
    assert.ok(old);
    assert.equal(old.wait, false);
    assert.equal(old.close, false);
    await assert.rejects(waitIdle(old, 0), /does not support waiting/);
    await assert.rejects(request(legacyId, { op: 'waitIdle', timeoutMs: 0 }), /Invalid request/);
    assert.equal(await send(old, 'legacy prompt'), undefined);
    await assert.rejects(close(old), /does not support closing/);

    assert.equal(await send(session, 'slow'), undefined);
    const waiting = waitIdle(session, 2000);
    await new Promise(resolve => setTimeout(resolve, 20));
    await close(session);
    assert.equal((await waiting).status, 'interrupted');
    session = await start({ cwd: dir, executable: binary });
    assert.equal(await send(session, 'die'), undefined);
    assert.equal((await waitIdle(session, 2000)).status, 'failed');
    await close(session);
    await assert.rejects(request(legacyId, { op: 'close' }), /Invalid request/);
  } finally {
    if (session) await close(session).catch(() => {});
    if (legacy && legacy.exitCode === null) {
      legacy.kill('SIGTERM');
      await new Promise(resolve => legacy.once('exit', resolve));
    }
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = originalConfig;
    if (originalLocale === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = originalLocale;
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed Claude queues follow-ups in order and reports abandoned or uncertain delivery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-claude-queue-'));
  const binary = join(dir, 'claude');
  let session;
  try {
    const code = join(dir, 'fixture.c');
    await writeFile(code, source);
    await promisify(execFile)('/usr/bin/cc', [code, '-o', binary]);
    session = await start({ cwd: dir, executable: binary });
    const info = await request(session.id.slice(7), { op: 'info' });
    assert.equal(info.protocolVersion, 2);
    assert.equal(info.steerQueue, true);
    assert.equal(await send(session, 'slow'), undefined);
    assert.deepEqual(await send(session, 'first', { steer: true }), { queued: true });
    assert.deepEqual(await send(session, 'second', { steer: true }), { queued: true });
    await assert.rejects(send(session, 'without steer'), /busy/i);
    assert.equal((await waitIdle(session, 2000)).status, 'completed');
    const readUsers = async () => (await request(session.id.slice(7), { op: 'history', limit: null })).messages.filter(m => m.role === 'user').map(m => m.text);
    assert.deepEqual(await readUsers(), ['slow', 'first', 'second']);
    assert.equal(await send(session, 'idle', { steer: true }), undefined);
    assert.equal((await waitIdle(session, 2000)).status, 'completed');
    assert.equal(await send(session, 'slow-fail'), undefined);
    assert.deepEqual(await send(session, 'after-turn-error', { steer: true }), { queued: true });
    const failed = await waitIdle(session, 2000);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /queued/i);
    assert.ok(!(await readUsers()).includes('after-turn-error'));
    assert.equal(await send(session, 'slow'), undefined);
    assert.deepEqual(await send(session, 'fail', { steer: true }), { queued: true });
    assert.deepEqual(await send(session, 'after-queued-error', { steer: true }), { queued: true });
    const queuedFailure = await waitIdle(session, 2000);
    assert.equal(queuedFailure.status, 'failed');
    assert.match(queuedFailure.error, /queued/i);
    assert.ok(!(await readUsers()).includes('after-queued-error'));
    assert.equal(await send(session, 'queue-cap-fail'), undefined);
    for (let i = 0; i < 32; i++) assert.deepEqual(await send(session, `bounded-${i}`, { steer: true }), { queued: true });
    await assert.rejects(send(session, 'overflow', { steer: true }), /busy/i);
    const fullQueueFailure = await waitIdle(session, 3000);
    assert.equal(fullQueueFailure.status, 'failed');
    assert.match(fullQueueFailure.error, /32 queued/i);
    assert.ok(!(await readUsers()).some(text => text.startsWith('bounded-')));
    assert.equal(await send(session, 'slow'), undefined);
    assert.deepEqual(await send(session, 'after-close', { steer: true }), { queued: true });
    const interrupted = waitIdle(session, 2000);
    await new Promise(resolve => setTimeout(resolve, 20));
    await close(session);
    const closed = await interrupted;
    assert.equal(closed.status, 'interrupted');
    assert.match(closed.error, /queued/i);
    session = null;
    for (const text of ['reject-before-ack', 'unknown-before-ack', 'exit-before-ack']) {
      session = await start({ cwd: dir, executable: binary });
      const users = async () => (await request(session.id.slice(7), { op: 'history', limit: null })).messages.filter(m => m.role === 'user').map(m => m.text);
      assert.equal(await send(session, 'slow'), undefined);
      assert.deepEqual(await send(session, text, { steer: true }), { queued: true });
      assert.deepEqual(await send(session, 'after-failure', { steer: true }), { queued: true });
      const result = await waitIdle(session, 2000);
      assert.equal(result.status, 'failed', text);
      assert.equal(result.deliveryUnknown, true);
      assert.match(result.error, /unknown|acknowledg|exited/i);
      assert.match(result.error, /queued/i);
      assert.ok(!(await users()).includes('after-failure'));
      await close(session).catch(() => {});
      session = null;
    }
    session = await start({ cwd: dir, executable: binary });
    assert.equal(await send(session, 'slow'), undefined);
    assert.deepEqual(await send(session, 'die', { steer: true }), { queued: true });
    const exitedDuringTurn = await waitIdle(session, 2000);
    assert.equal(exitedDuringTurn.status, 'failed');
    assert.match(exitedDuringTurn.error, /queued.*unknown/i);
    assert.deepEqual(await waitIdle(session, 0), exitedDuringTurn);
  } finally {
    if (session) await close(session).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('queued Claude admission timeout reports unknown and does not retry or dispatch the rest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-claude-timeout-'));
  const binary = join(dir, 'claude');
  const attempts = join(dir, 'attempts');
  const timerLog = join(dir, 'timer');
  const preload = join(dir, 'shorten-timer.mjs');
  const oldOptions = process.env.NODE_OPTIONS;
  const oldAttempts = process.env.CLAUDE_FIXTURE_ATTEMPTS;
  const oldTimerLog = process.env.CLAUDE_FIXTURE_TIMER_LOG;
  let session;
  try {
    const code = join(dir, 'fixture.c');
    await writeFile(code, source);
    await promisify(execFile)('/usr/bin/cc', [code, '-o', binary]);
    await writeFile(preload, `import { appendFileSync } from 'node:fs';
if (process.argv[1]?.endsWith('/adapters/claude-bridge.mjs')) {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay === 65000) { appendFileSync(process.env.CLAUDE_FIXTURE_TIMER_LOG, String(delay) + '\\n'); delay = 200; }
    return original(callback, delay, ...args);
  };
}`);
    process.env.NODE_OPTIONS = `${oldOptions || ''} --import=${preload}`.trim();
    process.env.CLAUDE_FIXTURE_ATTEMPTS = attempts;
    process.env.CLAUDE_FIXTURE_TIMER_LOG = timerLog;
    session = await start({ cwd: dir, executable: binary });
    assert.equal(await send(session, 'slow'), undefined);
    assert.deepEqual(await send(session, 'stall-before-ack', { steer: true }), { queued: true });
    assert.deepEqual(await send(session, 'never-dispatched', { steer: true }), { queued: true });
    const result = await waitIdle(session, 3000);
    assert.equal(result.status, 'failed');
    assert.equal(result.deliveryUnknown, true);
    assert.match(result.error, /delivery status is unknown/i);
    assert.match(result.error, /1 queued message\(s\) not executed/i);
    assert.equal(await readFile(timerLog, 'utf8'), '65000\n');
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(await waitIdle(session, 0), result);
    const lines = (await readFile(attempts, 'utf8')).split('\n').filter(Boolean);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /slow/);
    assert.match(lines[1], /stall-before-ack/);
    assert.ok(!lines.some(line => line.includes('never-dispatched')));
    assert.equal((await request(session.id.slice(7), { op: 'info' })).running, false);
    await close(session).catch(() => {});
    session = null;
    await writeFile(attempts, '');
    await writeFile(timerLog, '');
    session = await start({ cwd: dir, executable: binary });
    const initial = send(session, 'stall-before-ack').catch(error => error);
    for (let i = 0; i < 100 && !(await readFile(attempts, 'utf8')).includes('stall-before-ack'); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(await send(session, 'waiting-only', { steer: true }), { queued: true });
    const initialResult = await waitIdle(session, 3000);
    assert.equal(initialResult.status, 'failed');
    assert.equal(initialResult.deliveryUnknown, true);
    assert.match(initialResult.error, /active.*delivery status is unknown/i);
    assert.match(initialResult.error, /1 queued message\(s\) not executed/i);
    assert.equal((await initial).deliveryUnknown, true);
    assert.equal((await readFile(attempts, 'utf8')).split('\n').filter(Boolean).length, 1);
    assert.equal(await readFile(timerLog, 'utf8'), '65000\n');
  } finally {
    if (session) await close(session).catch(() => {});
    if (oldOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldOptions;
    if (oldAttempts === undefined) delete process.env.CLAUDE_FIXTURE_ATTEMPTS; else process.env.CLAUDE_FIXTURE_ATTEMPTS = oldAttempts;
    if (oldTimerLog === undefined) delete process.env.CLAUDE_FIXTURE_TIMER_LOG; else process.env.CLAUDE_FIXTURE_TIMER_LOG = oldTimerLog;
    await rm(dir, { recursive: true, force: true });
  }
});

test('unmanaged Claude refuses steer before attempting delivery', async () => {
  const session = { id: `claude:${randomUUID()}`, pid: 123, _bridge: true, send: true };
  await assert.rejects(send(session, 'must not deliver', { steer: true }), /steer.*managed/i);
});

test('older managed Claude bridge keeps ordinary send and history but refuses steer', async () => {
  const id = randomUUID();
  const calls = [];
  const server = createServer(socket => {
    socket.setEncoding('utf8');
    let data = '';
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const req = JSON.parse(data.slice(0, data.indexOf('\n')));
      calls.push(req.op);
      const response = req.op === 'info' ? { id, pid: 123, managed: true, protocolVersion: 2 }
        : req.op === 'history' ? { messages: [{ role: 'user', text: 'earlier' }] }
          : { accepted: true };
      socket.end(JSON.stringify(response) + '\n');
    });
  });
  await mkdir(bridgeDir, { recursive: true, mode: 0o700 });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(join(bridgeDir, `${id}.sock`), resolve); });
  try {
    const session = { id: `claude:${id}`, pid: 123, _bridge: true, _managed: true, send: true };
    assert.equal(await send(session, 'ordinary'), undefined);
    assert.deepEqual((await request(id, { op: 'history', limit: null })).messages, [{ role: 'user', text: 'earlier' }]);
    await assert.rejects(send(session, 'must not deliver', { steer: true }), /restart/i);
    assert.deepEqual(calls, ['send', 'history', 'info']);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('legacy Claude bridge rejects direct steer requests before delivery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-claude-legacy-'));
  let child;
  try {
    const code = join(dir, 'fixture.c');
    const binary = join(dir, 'claude');
    await writeFile(code, source);
    await promisify(execFile)('/usr/bin/cc', [code, '-o', binary]);
    child = spawn(process.execPath, [fileURLToPath(new URL('../adapters/claude-bridge.mjs', import.meta.url)), binary], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
    const id = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Legacy bridge startup timed out')), 5000);
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Legacy bridge exited')));
      child.stderr.on('data', chunk => {
        output += chunk;
        const match = /claude:([0-9a-f-]{36})/i.exec(output);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    const info = await request(id, { op: 'info' });
    assert.equal(info.protocolVersion, 2);
    assert.equal(info.steerQueue, undefined);
    assert.deepEqual(await request(id, { op: 'send', text: 'ordinary' }), { accepted: true });
    await assert.rejects(request(id, { op: 'send', text: 'must not deliver', steer: true }), /steer.*managed/i);
    const messages = (await request(id, { op: 'history', limit: null })).messages;
    assert.ok(!messages.some(message => message.text === 'must not deliver'));
  } finally {
    if (child && child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude attributes results and settles interrupted turns without dropping queue state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-claude-states-'));
  const binary = join(dir, 'claude');
  const attempts = join(dir, 'attempts');
  const oldAttempts = process.env.CLAUDE_FIXTURE_ATTEMPTS;
  try {
    const code = join(dir, 'fixture.c');
    await writeFile(code, source);
    await promisify(execFile)('/usr/bin/cc', [code, '-o', binary]);
    process.env.CLAUDE_FIXTURE_ATTEMPTS = attempts;
    await t.test('unrelated results do not finish the active turn', async () => {
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'background-result');
        assert.deepEqual(await send(session, 'following', { steer: true }), { queued: true });
        assert.equal((await waitIdle(session, 2000)).status, 'completed');
        const users = (await request(session.id.slice(7), { op: 'history', limit: null })).messages.filter(m => m.role === 'user').map(m => m.text);
        assert.deepEqual(users, ['background-result', 'following']);
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('matching UUID wins when a background turn includes the prompt', async () => {
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'merged-origin-slow');
        assert.deepEqual(await send(session, 'following', { steer: true }), { queued: true });
        assert.equal((await waitIdle(session, 2000)).status, 'completed');
        const users = (await request(session.id.slice(7), { op: 'history', limit: null })).messages.filter(m => m.role === 'user').map(m => m.text);
        assert.deepEqual(users, ['merged-origin-slow', 'following']);
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('success buffered during close cannot complete or discard a queued turn', async () => {
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'signal-success');
        assert.deepEqual(await send(session, 'never-dispatched', { steer: true }), { queued: true });
        const waiting = waitIdle(session, 2000);
        await new Promise(resolve => setTimeout(resolve, 20));
        await close(session);
        const result = await waiting;
        assert.equal(result.status, 'interrupted');
        assert.match(result.error, /1 queued message\(s\) not executed/i);
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('old uncorrelated result is compatible for a single turn', async () => {
      const session = await start({ cwd: dir, executable: binary });
      try { await send(session, 'old-result'); assert.equal((await waitIdle(session, 2000)).status, 'completed'); }
      finally { await close(session).catch(() => {}); }
    });
    await t.test('old background-origin result completes an unqueued turn', async () => {
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'background-ambiguous');
        assert.equal((await waitIdle(session, 800)).status, 'completed');
        assert.equal(await send(session, 'background-ambiguous', { steer: true }), undefined);
        assert.equal((await waitIdle(session, 800)).status, 'completed');
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('exit before the first turn does not report success', async () => {
      const oldExit = process.env.CLAUDE_FIXTURE_EXIT_IMMEDIATE;
      process.env.CLAUDE_FIXTURE_EXIT_IMMEDIATE = '1';
      let session;
      try {
        session = await start({ cwd: dir, executable: binary });
        let result;
        for (let i = 0; i < 100; i++) {
          const info = await request(session.id.slice(7), { op: 'info' });
          result = await waitIdle(session, 0);
          if (!info.running) assert.notEqual(result.status, 'completed');
          if (result.status === 'failed') break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal((await request(session.id.slice(7), { op: 'info' })).running, false);
        assert.equal(result.status, 'failed');
        assert.match(result.error, /exited/i);
      } finally {
        if (session) await close(session).catch(() => {});
        if (oldExit === undefined) delete process.env.CLAUDE_FIXTURE_EXIT_IMMEDIATE; else process.env.CLAUDE_FIXTURE_EXIT_IMMEDIATE = oldExit;
      }
    });
    for (const prompt of ['ambiguous-result', 'old-result-slow', 'background-ambiguous']) {
      await t.test(`unattributed ${prompt} fails without dispatching queued messages`, async () => {
        const session = await start({ cwd: dir, executable: binary });
        try {
          await send(session, prompt);
          assert.deepEqual(await send(session, 'never-dispatched', { steer: true }), { queued: true });
          const result = await waitIdle(session, 2000);
          assert.equal(result.status, 'failed');
          assert.equal(result.deliveryUnknown, undefined);
          assert.match(result.error, /unknown/i);
          assert.match(result.error, /1 queued message\(s\) not executed/i);
          const users = (await request(session.id.slice(7), { op: 'history', limit: null })).messages.filter(m => m.role === 'user').map(m => m.text);
          assert.deepEqual(users, [prompt]);
        } finally { await close(session).catch(() => {}); }
      });
    }
    await t.test('child exit settles despite descendant holding stdout open', async () => {
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'slow');
        assert.deepEqual(await send(session, 'held-pipe', { steer: true }), { queued: true });
        assert.deepEqual(await send(session, 'never-dispatched', { steer: true }), { queued: true });
        const result = await waitIdle(session, 1200);
        assert.equal(result.status, 'failed');
        assert.equal(result.deliveryUnknown, undefined);
        assert.match(result.error, /outcome is unknown/i);
        assert.match(result.error, /1 queued message\(s\) not executed/i);
        assert.equal((await request(session.id.slice(7), { op: 'info' })).running, false);
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('closing an attempted queued delivery reports unknown and remaining count', async () => {
      await writeFile(attempts, '');
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'slow');
        assert.deepEqual(await send(session, 'stall-before-ack', { steer: true }), { queued: true });
        assert.deepEqual(await send(session, 'never-dispatched', { steer: true }), { queued: true });
        for (let i = 0; i < 100 && !(await readFile(attempts, 'utf8')).includes('stall-before-ack'); i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.match(await readFile(attempts, 'utf8'), /stall-before-ack/);
        const waiting = waitIdle(session, 2000);
        await new Promise(resolve => setTimeout(resolve, 20));
        await close(session);
        const result = await waiting;
        assert.equal(result.status, 'interrupted');
        assert.equal(result.deliveryUnknown, true);
        assert.match(result.error, /delivery status is unknown/i);
        assert.match(result.error, /1 queued message\(s\) not executed/i);
      } finally { await close(session).catch(() => {}); }
    });
  } finally {
    if (oldAttempts === undefined) delete process.env.CLAUDE_FIXTURE_ATTEMPTS; else process.env.CLAUDE_FIXTURE_ATTEMPTS = oldAttempts;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Claude drains exited child output and rejects input during shutdown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-claude-drain-'));
  const binary = join(dir, 'claude');
  const preload = join(dir, 'preload.mjs');
  const trace = join(dir, 'trace');
  const oldOptions = process.env.NODE_OPTIONS;
  const oldShortTimer = process.env.CLAUDE_FIXTURE_SHORT_TIMER;
  const oldTrace = process.env.CLAUDE_FIXTURE_DRAIN_TRACE;
  try {
    const code = join(dir, 'fixture.c');
    await writeFile(code, source);
    await promisify(execFile)('/usr/bin/cc', [code, '-o', binary]);
    await writeFile(preload, `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';
if (process.argv[1]?.endsWith('/adapters/claude-bridge.mjs')) {
  if (process.env.CLAUDE_FIXTURE_SHORT_TIMER === '1') {
    const original = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay === 65000) { appendFileSync(process.env.CLAUDE_FIXTURE_DRAIN_TRACE, 'timer\\n'); delay = 200; }
      return original(callback, delay, ...args);
    };
  }
  const spawn = childProcess.spawn;
  childProcess.spawn = (...args) => {
    const child = spawn(...args);
    const stdout = child.stdout;
    const emit = stdout.emit;
    let holding = false, released = false;
    const delayed = [];
    stdout.emit = function (name, ...values) {
      if (name === 'data' && String(values[0]).includes('hold-final-output')) { holding = true; appendFileSync(process.env.CLAUDE_FIXTURE_DRAIN_TRACE, 'hold\\n'); }
      if (holding && !released && ['data', 'end', 'close'].includes(name)) { delayed.push([name, ...values]); return true; }
      return emit.call(this, name, ...values);
    };
    child.on('exit', () => {
      if (holding) {
        appendFileSync(process.env.CLAUDE_FIXTURE_DRAIN_TRACE, 'exit\\n');
        setTimeout(() => {
          appendFileSync(process.env.CLAUDE_FIXTURE_DRAIN_TRACE, 'release\\n');
          released = true;
          for (const [name, ...values] of delayed) emit.call(stdout, name, ...values);
        }, 250);
      }
    });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (data, callback) => {
      if (String(data).includes('write-error')) { queueMicrotask(() => callback(new Error('synthetic write failure'))); return true; }
      return write(data, callback);
    };
    return child;
  };
  syncBuiltinESMExports();
}`);
    process.env.NODE_OPTIONS = `${oldOptions || ''} --import=${preload}`.trim();
    process.env.CLAUDE_FIXTURE_DRAIN_TRACE = trace;
    await t.test('final replay and result drain after exit without new input', async () => {
      await writeFile(trace, '');
      const session = await start({ cwd: dir, executable: binary });
      try {
        const delivery = send(session, 'exit-final').catch(error => error);
        for (let i = 0; i < 100 && !(await readFile(trace, 'utf8')).includes('exit\n'); i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.match(await readFile(trace, 'utf8'), /^hold\nexit\n/);
        assert.equal((await request(session.id.slice(7), { op: 'info' })).running, false);
        await assert.rejects(request(session.id.slice(7), { op: 'send', text: 'too-late' }), /not running/i);
        assert.equal(await delivery, undefined);
        assert.equal((await waitIdle(session, 2000)).status, 'completed');
        assert.match(await readFile(trace, 'utf8'), /^hold\nexit\nrelease\n$/);
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('queued terminal result after exit never dispatches the remaining queue', async () => {
      await writeFile(trace, '');
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'slow');
        assert.deepEqual(await send(session, 'exit-final', { steer: true }), { queued: true });
        assert.deepEqual(await send(session, 'never-dispatched', { steer: true }), { queued: true });
        const result = await waitIdle(session, 2000);
        assert.equal(result.status, 'failed');
        assert.match(result.error, /1 queued message\(s\) not executed/i);
        assert.match(await readFile(trace, 'utf8'), /^hold\nexit\nrelease\n$/);
        const users = (await request(session.id.slice(7), { op: 'history', limit: null })).messages.filter(m => m.role === 'user').map(m => m.text);
        assert.deepEqual(users, ['slow', 'exit-final']);
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('stdin write error reports unknown delivery and queued remainder', async () => {
      const session = await start({ cwd: dir, executable: binary });
      try {
        await send(session, 'slow');
        assert.deepEqual(await send(session, 'write-error', { steer: true }), { queued: true });
        assert.deepEqual(await send(session, 'never-dispatched', { steer: true }), { queued: true });
        const result = await waitIdle(session, 2000);
        assert.equal(result.status, 'failed');
        assert.equal(result.deliveryUnknown, true);
        assert.match(result.error, /delivery status is unknown/i);
        assert.match(result.error, /1 queued message\(s\) not executed/i);
      } finally { await close(session).catch(() => {}); }
    });
    await t.test('SIGTERM gates an already-connected sender and interrupts wait', async () => {
      const session = await start({ cwd: dir, executable: binary });
      let socket;
      try {
        await send(session, 'ignore-term');
        const info = await request(session.id.slice(7), { op: 'info' });
        const waiting = waitIdle(session, 700);
        socket = createConnection(join(bridgeDir, `${session.id.slice(7)}.sock`));
        await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
        socket.write('{"op":"send","text":"late","steer":');
        await new Promise(resolve => setTimeout(resolve, 30));
        process.kill(info.bridgePid, 'SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 60));
        const response = new Promise((resolve, reject) => { let text = ''; socket.on('data', chunk => { text += chunk; if (text.includes('\n')) resolve(JSON.parse(text.slice(0, text.indexOf('\n')))); }); socket.once('error', reject); });
        socket.write('true}\n');
        const value = await response;
        assert.notEqual(value.accepted, true);
        assert.match(value.error, /not running|closing/i);
        assert.equal((await waiting).status, 'interrupted');
      } finally { socket?.destroy(); await close(session).catch(() => {}); }
    });
    await t.test('SIGTERM preserves interrupted after an armed admission deadline', async () => {
      await writeFile(trace, '');
      process.env.CLAUDE_FIXTURE_SHORT_TIMER = '1';
      const session = await start({ cwd: dir, executable: binary });
      let socket;
      try {
        const sending = send(session, 'stall-before-ack').catch(error => error);
        for (let i = 0; i < 100 && (await request(session.id.slice(7), { op: 'info' })).status !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.deepEqual(await send(session, 'waiting-only', { steer: true }), { queued: true });
        assert.match(await readFile(trace, 'utf8'), /timer/);
        const info = await request(session.id.slice(7), { op: 'info' });
        const waiting = waitIdle(session, 1000);
        socket = createConnection(join(bridgeDir, `${session.id.slice(7)}.sock`));
        await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
        socket.write('{"op":"waitIdle","timeoutMs":');
        await new Promise(resolve => setTimeout(resolve, 20));
        process.kill(info.bridgePid, 'SIGTERM');
        const interrupted = await waiting;
        assert.equal(interrupted.status, 'interrupted');
        assert.equal(interrupted.deliveryUnknown, true);
        assert.match(interrupted.error, /1 queued message\(s\) not executed/i);
        assert.equal((await sending).deliveryUnknown, true);
        await new Promise(resolve => setTimeout(resolve, 350));
        const response = new Promise((resolve, reject) => { let text = ''; socket.on('data', chunk => { text += chunk; if (text.includes('\n')) resolve(JSON.parse(text.slice(0, text.indexOf('\n')))); }); socket.once('error', reject); });
        socket.write('0}\n');
        assert.deepEqual(await response, interrupted);
      } finally { socket?.destroy(); await close(session).catch(() => {}); delete process.env.CLAUDE_FIXTURE_SHORT_TIMER; }
    });
  } finally {
    if (oldOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldOptions;
    if (oldTrace === undefined) delete process.env.CLAUDE_FIXTURE_DRAIN_TRACE; else process.env.CLAUDE_FIXTURE_DRAIN_TRACE = oldTrace;
    if (oldShortTimer === undefined) delete process.env.CLAUDE_FIXTURE_SHORT_TIMER; else process.env.CLAUDE_FIXTURE_SHORT_TIMER = oldShortTimer;
    await rm(dir, { recursive: true, force: true });
  }
});
