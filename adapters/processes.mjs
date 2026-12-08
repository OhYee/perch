import { execFile, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

// 仅采样当前桥的身份；调用者仍须确保启动尚未被接管并已关闭监听。
export function privateStartupGroup() {
  // PID 1 取负值会广播信号，不能用作进程组目标。
  if (!Number.isSafeInteger(process.pid) || process.pid <= 1) return false;
  try {
    const pid = String(process.pid);
    if (process.platform === 'linux') {
      const raw = readFileSync('/proc/self/stat', 'utf8');
      const end = raw.lastIndexOf(')');
      if (end < 0 || raw[end + 1] !== ' ' || raw.slice(0, raw.indexOf(' ')) !== pid) return false;
      const fields = raw.slice(end + 2).split(' ', 4);
      return fields[2] === pid && fields[3] === pid;
    }
    if (process.platform === 'darwin') {
      const probe = spawnSync('/bin/ps', ['-p', pid, '-o', 'pid=,pgid=,stat='], {
        encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL',
      });
      if (probe.error || probe.status !== 0 || typeof probe.stdout !== 'string') return false;
      const match = /^\s*(\d+)\s+(\d+)\s+([A-Za-z+<>]+)\s*$/.exec(probe.stdout);
      return match !== null && match[1] === pid && match[2] === pid && match[3].includes('s');
    }
  } catch { return false; }
  return false;
}

// Linux 上未回收的僵尸仍能通过 signal 0；确认父进程及内核状态后再接管。
export function startupChildAvailable(child) {
  if (!Number.isSafeInteger(child?.pid) || child.pid <= 0 || child.exitCode !== null || child.signalCode !== null) return false;
  if (process.platform === 'darwin') {
    if (child.pid === process.pid) return false;
    try {
      const probe = spawnSync('/bin/ps', ['-p', String(child.pid), '-o', 'pid=,ppid=,stat='], {
        encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL',
      });
      if (probe.error || probe.status !== 0 || !Number.isSafeInteger(probe.pid) || probe.pid <= 0 || child.pid === probe.pid || typeof probe.stdout !== 'string') return false;
      const match = /^\s*(\d+)\s+(\d+)\s+([IRSTU][A-Za-z+<>]*)\s*$/.exec(probe.stdout);
      return match !== null && match[1] === String(child.pid) && match[2] === String(process.pid) && !match[3].includes('E') && child.exitCode === null && child.signalCode === null;
    } catch { return false; }
  }
  // 其他非 Linux 平台沿用 ChildProcess 已观测的状态。
  if (process.platform !== 'linux') return true;
  try {
    const raw = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    if (end < 0 || raw[end + 1] !== ' ') return false;
    const [state, parent] = raw.slice(end + 2).split(' ', 2);
    return /^[RSDTtKWPI]$/.test(state) && parent === String(process.pid);
  } catch { return false; }
}

const exec = promisify(execFile);
async function ps(columns) {
  const { stdout } = await exec('/bin/ps', ['-ww', '-U', String(process.getuid()), '-o', columns], { maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  return stdout.split('\n');
}

let snapshot;
// Concurrent adapters share the in-flight snapshot, not a stale PID cache. comm can
// contain spaces on macOS, so never split comm and args on whitespace.
export function processes() {
  return snapshot ??= Promise.all([ps('pid=,ppid=,tty=,comm='), ps('pid=,args=')]).then(([rows, commands]) => {
    const args = new Map();
    for (const line of commands) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) args.set(Number(m[1]), m[2]);
    }
    const result = [];
    for (const row of rows) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(row);
      if (m && args.has(Number(m[1]))) result.push({ pid: Number(m[1]), ppid: Number(m[2]), tty: m[3], comm: m[4].trimEnd(), args: args.get(Number(m[1])) });
    }
    return result;
  }).finally(() => { snapshot = undefined; });
}
