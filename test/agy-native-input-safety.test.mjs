import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const adapterUrl = new URL('../adapters/agy-native.mjs', import.meta.url).href;
const terminalUrl = new URL('../terminal-input.mjs', import.meta.url).href;

// 每个子进程都使用真实适配器与投递路径；仅替换进程观察和终端命令。
const worker = `
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNativeAdapter } from ${JSON.stringify(adapterUrl)};
import { sendTerminalInput } from ${JSON.stringify(terminalUrl)};
const { HOME: home, TARGET_PID, TARGET_UUID, ACTION, MESSAGE, STARTED } = process.env;
const pid = Number(TARGET_PID);
const cwd = join(home, 'work');
const row = { pid, ppid: 1, tty: 'pts/' + pid, argv: [join(home, 'agy')], birth: TARGET_UUID, cwd, isAgy: true };
let inRequest = false;
let inspectionMarked = false;
const api = createNativeAdapter({
  async inspectProcesses(query) {
    if (inRequest && !inspectionMarked) {
      inspectionMarked = true;
      await writeFile(STARTED + '.inspected', 'request reached process inspection');
    }
    return query === undefined || query === pid ? [row] : [];
  },
  async inspectHookSource() { return pid; },
  sendInput: sendTerminalInput,
  confirmTurnMs: 10,
});
const hook = event => api.recordNativeHook({
  conversationId: TARGET_UUID, cwd,
  transcriptPath: join(home, '.gemini', 'antigravity-cli', 'brain', TARGET_UUID, '.system_generated', 'logs', 'transcript_full.jsonl'),
  hookEventName: event, ...(event === 'Stop' ? { fullyIdle: true } : {}),
});
try {
  if (ACTION === 'init') await hook('SessionStart');
  else if (ACTION === 'recover') { await hook('PreInvocation'); await hook('Stop'); }
  else if (ACTION === 'stop') await hook('Stop');
  else {
    const [session] = await api.listNative();
    if (!session || session._agy !== 'native') throw Error('synthetic native session unavailable');
    await writeFile(STARTED, 'started');
    inRequest = true;
    if (ACTION === 'send') await api.sendNative(session, MESSAGE);
    else {
      const action = ACTION === 'key' ? { mode: 'key', text: 'Escape', enter: false } : { mode: 'text', text: MESSAGE, enter: false };
      if (api.inputNative) await api.inputNative(session, action);
      else {
        const confirm = () => api.confirmNativeTui(session, action);
        await confirm();
        await sendTerminalInput({ pid, ...action, confirm });
      }
    }
  }
  console.log(JSON.stringify({ ok: true }));
} catch (error) { console.log(JSON.stringify({ ok: false, unknown: error.deliveryUnknown === true, error: error.message })); }
`;

// 终端命令只写隔离目录中的日志，文本写入后可跨进程阻塞，绝不连接真实终端。
const fakeTerminal = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const target = Number(process.env.TARGET_PID);
if (name === 'ps') {
  const pid = Number(args[args.indexOf('-p') + 1]);
  console.log(pid + ' ' + target + ' ' + target + ' test0');
} else if (name === 'tmux' || name === 'herdr') process.exit(1);
else if (name === 'tern' && args[0] === 'ls') {
  console.log(JSON.stringify({ sessions: [{ tabs: [{ blocks: [{ id: 10, live: true, program: 'fake' }] }] }] }));
} else if (name === 'tern' && args[0] === 'process') {
  let count = 0;
  try { count = Number(fs.readFileSync(process.env.COUNT, 'utf8')); } catch {}
  fs.writeFileSync(process.env.COUNT, String(++count));
  const changed = fs.existsSync(process.env.CHANGED) || (process.env.CHANGE_AT && count >= Number(process.env.CHANGE_AT));
  console.log(JSON.stringify({ pane: 10, foreground: { pid: changed ? target + 1 : target } }));
} else if (name === 'tern' && args[0] === 'send') {
  fs.appendFileSync(process.env.LOG, JSON.stringify(args.slice(2)) + '\\n');
  if (args[2] === 'text' && args[3] === process.env.GATED_TEXT) {
    fs.writeFileSync(process.env.ARRIVED, 'text written');
    const deadline = Date.now() + 10000;
    const timer = setInterval(() => {
      if (fs.existsSync(process.env.RELEASE) || Date.now() >= deadline) {
        clearInterval(timer);
        if (Date.now() >= deadline) process.exitCode = 1;
      }
    }, 15);
  }
} else process.exit(1);
`;

// 以显式超时等待跨进程标记，失败时保留清晰原因。
async function waitForFile(path, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { await readFile(path); return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(20);
  }
  throw Error(`Timed out waiting for ${path}`);
}

// 为每个测试创建独立 HOME、命令、身份和收据目录，并只清理自己启动的进程。
async function fixture(t, options = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'perch-input-safety-')));
  const pid = randomInt(300000, 900000);
  const uuid = randomUUID();
  const receipts = join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', `agent-session-agy-native-${process.getuid()}-${createHash('sha256').update(home).digest('hex').slice(0, 16)}`);
  const paths = Object.fromEntries(['log', 'count', 'changed', 'arrived', 'release'].map(name => [name, join(home, name)]));
  const children = new Set();
  t.after(async () => {
    await writeFile(paths.release, 'release').catch(() => {});
    for (const child of children) child.kill('SIGKILL');
    await Promise.all([...children].map(child => child.done));
    await rm(receipts, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(join(home, 'work'));
  for (const name of ['ps', 'tern', 'tmux', 'herdr']) await writeFile(join(home, name), fakeTerminal, { mode: 0o755 });
  const env = { HOME: home, XDG_STATE_HOME: join(home, 'state'), PATH: home, TARGET_PID: String(pid), TARGET_UUID: uuid,
    LOG: paths.log, COUNT: paths.count, CHANGED: paths.changed, ARRIVED: paths.arrived, RELEASE: paths.release,
    GATED_TEXT: options.gatedText ?? '', CHANGE_AT: options.changeAt ? String(options.changeAt) : '' };
  const run = (action, message = '') => {
    const started = join(home, `started-${randomUUID()}`);
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker], {
      env: { ...env, ACTION: action, MESSAGE: message, STARTED: started }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    children.add(child);
    child.done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error(`Worker ${action} timed out`)); }, 12000);
      child.once('error', error => { clearTimeout(timer); children.delete(child); reject(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timer); children.delete(child);
        if (signal) return resolve({ signal });
        if (code !== 0) return reject(Error(`Worker ${action} exited ${code}: ${stderr}`));
        try { resolve(JSON.parse(stdout.trim())); } catch { reject(Error(`Invalid worker result: ${stdout} ${stderr}`)); }
      });
    });
    return { child, started, done: child.done };
  };
  const commands = async () => {
    try { return (await readFile(paths.log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  assert.deepEqual(await run('init').done, { ok: true });
  return { paths, run, commands };
}

for (const action of ['send', 'input', 'key']) {
  test(`same TTY serializes send against concurrent ${action}`, { timeout: 20000 }, async t => {
    const f = await fixture(t, { gatedText: 'first message' });
    const first = f.run('send', 'first message');
    await waitForFile(f.paths.arrived);
    const second = f.run(action, 'second message');
    await waitForFile(second.started);
    // 有锁的实现可能在检查进程前就等待；无锁实现应能到达检查或直接返回。
    await Promise.race([
      waitForFile(second.started + '.inspected', 700).catch(error => {
        if (!error.message.startsWith('Timed out waiting for ')) throw error;
      }),
      second.done,
    ]);
    await delay(400);
    assert.deepEqual(await f.commands(), [['text', 'first message']]);
    await writeFile(f.paths.release, 'release');
    assert.deepEqual(await first.done, { ok: true });
    const result = await second.done;
    const events = await f.commands();
    assert.deepEqual(events.slice(0, 2), [['text', 'first message'], ['keys', 'Enter']]);
    if (result.ok) {
      assert.deepEqual(events.slice(2), action === 'send' ? [['text', 'second message'], ['keys', 'Enter']] : action === 'input' ? [['text', 'second message']] : [['keys', 'Escape']]);
    } else assert.deepEqual(events.slice(2), []);
  });
}

test('a killed sender leaves the editor reserved until a trusted turn confirms recovery', { timeout: 25000 }, async t => {
  const f = await fixture(t, { gatedText: 'orphaned message' });
  const first = f.run('send', 'orphaned message');
  await waitForFile(f.paths.arrived);
  first.child.kill('SIGKILL');
  assert.equal((await first.done).signal, 'SIGKILL');
  await writeFile(f.paths.release, 'release');
  const send = await f.run('send', 'must not be appended').done;
  const input = await f.run('input', 'also must not be appended').done;
  assert.equal(send.ok, false);
  assert.equal(input.ok, false);
  assert.deepEqual(await f.commands(), [['text', 'orphaned message']]);
  assert.deepEqual(await f.run('recover').done, { ok: true });
  assert.deepEqual(await f.run('send', 'after confirmed turn').done, { ok: true });
  assert.deepEqual(await f.commands(), [['text', 'orphaned message'], ['text', 'after confirmed turn'], ['keys', 'Enter']]);
});

test('a foreground change before the first write refuses delivery without uncertainty', { timeout: 15000 }, async t => {
  const f = await fixture(t, { changeAt: 2 });
  const result = await f.run('send', 'never written').done;
  assert.equal(result.ok, false);
  assert.equal(result.unknown, false);
  assert.deepEqual(await f.commands(), []);
});

test('a foreground change after text refuses Enter and reports deliveryUnknown', { timeout: 15000 }, async t => {
  const f = await fixture(t, { gatedText: 'partial message' });
  const send = f.run('send', 'partial message');
  await waitForFile(f.paths.arrived);
  await writeFile(f.paths.changed, 'changed');
  await writeFile(f.paths.release, 'release');
  const result = await send.done;
  assert.equal(result.ok, false);
  assert.equal(result.unknown, true);
  assert.deepEqual(await f.commands(), [['text', 'partial message']]);
});

test('terminal acknowledgement and Stop alone cannot release a submitted reservation', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.run('send', 'unconfirmed turn').done, { ok: true });
  assert.deepEqual(await f.run('stop').done, { ok: true });
  for (const action of ['send', 'input', 'key']) {
    const result = await f.run(action, 'must remain blocked').done;
    assert.equal(result.ok, false);
    assert.equal(result.unknown, true);
  }
  assert.deepEqual(await f.commands(), [['text', 'unconfirmed turn'], ['keys', 'Enter']]);
  assert.deepEqual(await f.run('recover').done, { ok: true });
  assert.deepEqual(await f.run('input', 'editable again').done, { ok: true });
  assert.deepEqual(await f.run('input', ' next edit').done, { ok: true });
  assert.deepEqual((await f.commands()).slice(2), [['text', 'editable again'], ['text', ' next edit']]);
});

test('a known pre-write refusal releases its reservation for a later verified attempt', { timeout: 15000 }, async t => {
  const f = await fixture(t, { changeAt: 2 });
  const refused = await f.run('send', 'not delivered').done;
  assert.equal(refused.ok, false);
  assert.equal(refused.unknown, false);
  assert.deepEqual(await f.commands(), []);
  await writeFile(f.paths.count, '-100');
  assert.deepEqual(await f.run('send', 'verified retry').done, { ok: true });
  assert.deepEqual(await f.commands(), [['text', 'verified retry'], ['keys', 'Enter']]);
});

test('a killed input process also leaves a reservation that blocks send', { timeout: 15000 }, async t => {
  const f = await fixture(t, { gatedText: 'unfinished edit' });
  const input = f.run('input', 'unfinished edit');
  await waitForFile(f.paths.arrived);
  const concurrent = await f.run('send', 'concurrent send').done;
  assert.equal(concurrent.ok, false);
  input.child.kill('SIGKILL');
  assert.equal((await input.done).signal, 'SIGKILL');
  await writeFile(f.paths.release, 'release');
  const later = await f.run('send', 'later send').done;
  assert.equal(later.ok, false);
  assert.equal(later.unknown, true);
  assert.deepEqual(await f.commands(), [['text', 'unfinished edit']]);
});
