#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cliInvocation } from '../portable-runtime.mjs';

const execFileAsync = promisify(execFile);
const VALID_PANES = new Set(['right', 'tern', 'tmux', 'herdr']);
const NATIVE_SESSION_RE = /^agy:native-([1-9]\d{0,9})\.([0-9a-f]{16})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export const USAGE = [
  'Usage: node scripts/smoke-agy-native.mjs (--dry-run | --live) [options]',
  '',
  'Opt-in smoke check for a single AGY native pane lifecycle:',
  '  1) launch one AGY native pane via `perch start agy --native`',
  '  2) assert controllable native status and inner session ID discovery',
  '  3) automatically close the pane and report cleanup status',
  '',
  'Options:',
  '  --dry-run            Run offline with synthetic launcher/list/close (safe for CI)',
  '  --live               Opt in to launch a real local AGY native pane',
  '  --pane <backend>     Pane target: right | tern | tmux | herdr (default: right)',
  '  --workspace <name>   Workspace name (required for tern/tmux/herdr)',
  '  --tab <name>         Tab name (required for tern/tmux/herdr)',
  '  --cwd <dir>          Working directory (default: current directory)',
  '  --prompt <text>      Initial smoke prompt (default: short read-only ping)',
  '  --timeout <seconds>  Discovery timeout in seconds, 1..120 (default: 30)',
  '  --json               Emit JSON summary',
  '  --help               Show this help',
].join('\n');

export function parseSmokeArgs(argv) {
  const opts = {
    dryRun: false,
    live: false,
    help: false,
    json: false,
    pane: 'right',
    workspace: undefined,
    tab: undefined,
    cwd: process.cwd(),
    prompt: 'Reply with OK only and make no file changes.',
    timeoutSeconds: 30,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg === '--live') { opts.live = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const nextValue = flag => {
      const value = argv[++i];
      if (value === undefined || !value.trim()) throw new Error(`${flag} requires a value`);
      return value;
    };
    if (arg === '--pane') {
      const pane = nextValue('--pane');
      if (!VALID_PANES.has(pane)) throw new Error(`Unsupported pane: ${pane}`);
      opts.pane = pane;
      continue;
    }
    if (arg === '--workspace') { opts.workspace = nextValue('--workspace'); continue; }
    if (arg === '--tab') { opts.tab = nextValue('--tab'); continue; }
    if (arg === '--cwd') { opts.cwd = resolve(nextValue('--cwd')); continue; }
    if (arg === '--prompt') { opts.prompt = nextValue('--prompt'); continue; }
    if (arg === '--timeout') {
      const raw = Number(nextValue('--timeout'));
      if (!Number.isSafeInteger(raw) || raw < 1 || raw > 120) throw new Error('timeout must be an integer between 1 and 120 seconds');
      opts.timeoutSeconds = raw;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.help) return opts;
  if (opts.dryRun && opts.live) throw new Error('--dry-run and --live cannot be combined');
  if (!opts.dryRun && !opts.live) throw new Error('Explicit mode required: pass --dry-run (offline) or --live (real AGY opt-in)');
  if (opts.pane !== 'right' && (!opts.workspace || !opts.tab)) {
    throw new Error(`pane ${opts.pane} requires --workspace and --tab`);
  }
  return opts;
}

export function assertDiscoveredNativeSession(session) {
  if (!session || typeof session !== 'object') throw new Error('Discovered session must be an object');
  if (session.provider !== 'agy') throw new Error(`Expected provider "agy", got "${session.provider}"`);
  if (session.kind !== 'session') throw new Error(`Expected kind "session", got "${session.kind}"`);
  if (session.send !== true) throw new Error('Discovered AGY native session is not send-capable (send !== true)');
  const match = typeof session.id === 'string' ? NATIVE_SESSION_RE.exec(session.id) : null;
  if (!match) throw new Error(`Invalid AGY native session ID: ${String(session.id)}`);
  if (typeof session.status !== 'string' || !session.status) throw new Error('Discovered AGY native session is missing status');
  return {
    sessionId: session.id,
    pid: Number(match[1]),
    generation: match[2],
    innerSessionId: match[3],
    status: session.status,
  };
}

async function defaultRunPerch(args, { cwd }) {
  const [command, ...prefix] = cliInvocation();
  try {
    const { stdout, stderr } = await execFileAsync(command, [...prefix, ...args], {
      cwd,
      timeout: 45000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr: typeof error.stderr === 'string' ? error.stderr : String(error?.message ?? error),
    };
  }
}

async function defaultClosePane(pane) {
  if (!pane?.backend || !pane?.id) return false;
  try {
    if (pane.backend === 'tern') {
      await execFileAsync('tern', ['close', String(pane.id)], { timeout: 5000 });
      return true;
    }
    if (pane.backend === 'tmux') {
      await execFileAsync('tmux', ['kill-pane', '-t', String(pane.id)], { timeout: 5000 });
      return true;
    }
    if (pane.backend === 'herdr') {
      await execFileAsync('herdr', ['pane', 'close', String(pane.id)], { timeout: 5000 });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function createDryRunDeps() {
  const innerId = randomUUID();
  const pid = process.pid;
  const sessionId = `agy:native-${pid}.0123456789abcdef-${innerId}`;
  let started = false;
  return {
    runPerch: async args => {
      if (args[0] === 'list') {
        const rows = started
          ? [{ id: sessionId, provider: 'agy', kind: 'session', pid, status: 'running', send: true, history: true, wait: true }]
          : [];
        return { code: 0, stdout: JSON.stringify(rows), stderr: '' };
      }
      if (args[0] === 'start') {
        started = true;
        return { code: 0, stdout: JSON.stringify({ provider: 'agy', mode: 'native', pane: { backend: 'tern', id: 'dry-run-pane-1' }, pid }), stderr: '' };
      }
      throw new Error(`Unexpected dry-run command: ${args.join(' ')}`);
    },
    closePane: async () => true,
  };
}

function parseJsonList(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function runSmokeAgyNative(opts, deps = {}) {
  const effectiveDeps = opts.dryRun ? createDryRunDeps() : deps;
  const runPerch = effectiveDeps.runPerch ?? defaultRunPerch;
  const closePane = effectiveDeps.closePane ?? defaultClosePane;
  const pollIntervalMs = opts.pollIntervalMs ?? (opts.dryRun ? 5 : 250);
  const discoverTimeoutMs = opts.discoverTimeoutMs ?? opts.timeoutSeconds * 1000;

  const beforeRes = await runPerch(['list', '--provider', 'agy', '--json'], { cwd: opts.cwd });
  const beforeIds = new Set(
    beforeRes.code === 0
      ? parseJsonList(beforeRes.stdout).filter(r => typeof r?.id === 'string').map(r => r.id)
      : [],
  );

  const startArgs = ['start', 'agy', '--native', `--prompt=${opts.prompt}`, '--pane', opts.pane, '--cwd', opts.cwd, '--json'];
  if (opts.workspace) startArgs.push('--workspace', opts.workspace);
  if (opts.tab) startArgs.push('--tab', opts.tab);

  const startedRes = await runPerch(startArgs, { cwd: opts.cwd });
  if (startedRes.code !== 0) {
    throw new Error(`perch start agy --native failed: ${startedRes.stderr.trim() || startedRes.stdout.trim()}`);
  }
  let started;
  try { started = JSON.parse(startedRes.stdout); }
  catch { throw new Error('Invalid JSON returned by perch start agy --native'); }
  const pane = started?.pane && typeof started.pane.backend === 'string' && started.pane.id !== undefined
    ? { backend: started.pane.backend, id: String(started.pane.id) }
    : undefined;
  if (!pane) throw new Error('perch start agy --native did not return a valid pane handle');

  let discovered;
  let paneClosed = false;
  try {
    const deadline = Date.now() + discoverTimeoutMs;
    while (Date.now() < deadline) {
      const listRes = await runPerch(['list', '--provider', 'agy', '--json'], { cwd: opts.cwd });
      if (listRes.code === 0) {
        const rows = parseJsonList(listRes.stdout);
        const candidate = rows.find(row =>
          typeof row?.id === 'string'
          && !beforeIds.has(row.id)
          && row.kind === 'session'
          && row.send === true,
        );
        if (candidate) {
          discovered = assertDiscoveredNativeSession(candidate);
          break;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollIntervalMs, remaining));
    }
    if (!discovered) {
      throw new Error(`AGY native smoke did not discover a controllable session within ${Math.round(discoverTimeoutMs / 1000)}s`);
    }
  } finally {
    paneClosed = (await closePane(pane)) === true;
  }

  return {
    ok: true,
    dryRun: opts.dryRun,
    pane,
    paneClosed,
    sessionId: discovered.sessionId,
    innerSessionId: discovered.innerSessionId,
    status: discovered.status,
    cleanupNote: opts.dryRun
      ? 'Dry run completed without touching real AGY or local receipts.'
      : `Pane ${pane.backend}:${pane.id} ${paneClosed ? 'closed automatically' : 'could not be closed (close manually)'}; temporary smoke conversation ${discovered.innerSessionId} can be removed from ~/.gemini/antigravity-cli/brain/ if not needed.`,
  };
}

async function main() {
  const opts = parseSmokeArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  const summary = await runSmokeAgyNative(opts);
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`AGY native smoke passed (${summary.dryRun ? 'dry-run' : 'live'}):`);
  console.log(`  sessionId:      ${summary.sessionId}`);
  console.log(`  innerSessionId: ${summary.innerSessionId}`);
  console.log(`  status:         ${summary.status}`);
  console.log(`  pane:           ${summary.pane.backend}:${summary.pane.id} (closed=${summary.paneClosed})`);
  console.log(`  cleanup:        ${summary.cleanupNote}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
