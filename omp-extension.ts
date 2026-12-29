import { execFile, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { existsSync, mkdirSync, lstatSync, chmodSync, openSync, writeFileSync, closeSync, unlinkSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { systemLanguage } from './locale.mjs';
import { translateDiagnostic } from './diagnostics.mjs';
import { resolveNodeExecutable } from './portable-runtime.mjs';
import { paneForegroundPid } from './terminal-input.mjs';
import {
  canAutoReap,
  checkNonBlockingWaitCooldown,
  createExtensionDriftDetector,
  extractToolTargetPaths,
  filterWorkerActiveTools,
  findWorktreeWriteConflict,
  formatBusySendError,
  formatWorktreeWriteConflict,
  INSTALLED_SKILL_WRITE_BLOCK_REASON,
  isForceHeadless,
  isInstalledSkillPath,
  isNestedTaskDisabled,
  managedCloseArgs,
  matchingNativeSessions,
  NESTED_TASK_BLOCK_REASON,
  observeCloseState,
  pendingNativeRole,
} from './worker-safety.mjs';
import { loadPerchConfig, renderPerchSystemPromptWithWarnings, renderRolesTable, buildWorkerPrompt, resolveWorkerSkills, skillReceiptMeta, isWriteRole, type PerchModeConfig, type PerchRoleConfig, type ResolvedWorkerSkills } from './perch-config.ts';
import { BoardStore, sameWorkerIdentity, type Command, type ReceiptNotice } from './board/store.ts';
import { createBoardBridge } from './board/bridge.ts';
import { DiscussionFailure, summarizeDiscussion, type DiscussionModelContext } from './board/discussion.ts';
import { startBoardWeb } from './board/web.ts';
import {
  actorFor, awaitSpawn, boardPath, boardView, captureTurn, directorHasExited, itemSummary, managerGuidance, mutationSummary, newSpawnToken,
  perchWorkerBoardPrompt, promptSpawnToken, recordPerchWorkerReceipt, recordTurn, rootSession, runBoardCommand, withBoard,
  workerContext, workerDecisionVersion, type CapturedTurn, type SessionContext, type TodoPhase,
} from './board/runtime.ts';

const execFileAsync = promisify(execFile);

const PROVIDERS = new Set(['omp', 'codex', 'claude', 'agy']);
const NATIVE_DEFAULT_PROVIDERS = new Set(['omp', 'agy']);
const PANES = new Set(['right', 'tern', 'tmux', 'herdr']);
const MAX_CLI_STDOUT = 16 * 1024 * 1024;
const MAX_NOTIFICATION_CHARS = 4000;
const DEFAULT_HEARTBEAT_SECONDS = 180;
const DEFAULT_NATIVE_DISCOVER_MS = 40000;
const SEND_BUSY_GRACE_MS = 3000;
const AGY_READ_FILE_HINT = 'AGY read_file 必须传绝对路径（含工作目录前缀）';

function withAgyFirstTurnHint(provider: string | undefined, text: string): string {
  if (provider !== 'agy' || text.includes(AGY_READ_FILE_HINT)) return text;
  return `${text}\n\n${AGY_READ_FILE_HINT}`;
}

type PaneRef = {
  backend: string;
  id: string;
};

type PerchToolParams = {
  op: string;
  role?: string;
  provider?: string;
  id?: string;
  name?: string;
  owned?: boolean;
  native?: boolean;
  cwd?: string;
  model?: string;
  executable?: string;
  pane?: string;
  workspace?: string;
  tab?: string;
  prompt?: string;
  skills?: string[];
  text?: string;
  steer?: boolean;
  queue?: boolean;
  allowNestedTask?: boolean;
  allowSharedWorktree?: boolean;
  writeCwd?: string;
  readOnly?: boolean;
  reason?: string;
  boardHandoff?: string;
  item?: string;
  boardRole?: 'execute' | 'review';
  boardAutoCreate?: boolean;
  notify?: boolean;
  heartbeatSeconds?: number;
  timeout?: number;
  limit?: number;
  all?: boolean;
  full?: boolean;
  force?: boolean;
};

type CliRunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

type TaskState = 'idle' | 'running' | 'completed' | 'failed' | 'needs_input' | 'interrupted';

type QueuedFollowUp = {
  text: string;
  notify: boolean;
  heartbeatMs: number;
  name?: string;
  allowSharedWorktree?: boolean;
  writeCwd?: string;
  readOnly?: boolean;
};

type TrackedTask = {
  identitySeq: number;
  id: string;
  name?: string;
  role?: string;
  allowNestedTask?: boolean;
  repoRoot?: string;
  writeCwd?: string;
  roleIsWrite?: boolean;
  isWriteRole?: boolean;
  pendingRolePrompt?: { config: PerchModeConfig; role?: PerchRoleConfig; skills?: string[]; boardContext?: string; boardRole?: 'execute' | 'review' };
  pendingBoardGuide?: string;
  pendingRoleInFlight?: boolean;
  pendingAgyHint?: boolean;
  provider?: string;
  mode?: 'managed' | 'native';
  pid?: number;
  launchTokenOnly?: boolean;
  resumeId?: string;
  conversationId?: string;
  model?: string;
  requestedModel?: string;
  thinkingLevel?: string;
  cwd?: string;
  pane?: PaneRef;
  boardItem?: string;
  boardRoot?: string;
  state: TaskState;
  unhandled: boolean;
  turnSeq: number;
  finishSeq: number;
  lastNonBlockingWaitAt?: number;
  lastNonBlockingWaitTurnSeq?: number;
  queuedMessage?: QueuedFollowUp;
  boardReceiptSeq?: number;
  replyTurnSeq?: number;
  replyFinishSeq?: number;
  replyText?: string;
  replyHistory?: Array<{ role: string; text: string }>;
  replyHistoryValid?: boolean;
  lastReplyText?: string;
  lastHistory?: Array<{ role: string; text: string }>;
  historyStartsEmpty?: boolean;
  sentText?: string;
  startedAt?: number;
  finishedAt?: number;
  acknowledgedAt?: number;
  error?: string;
  heartbeatCount: number;
};

type RetiredWorker = {
  id: string;
  name?: string;
  role?: string;
  allowNestedTask?: boolean;
  repoRoot?: string;
  writeCwd?: string;
  roleIsWrite?: boolean;
  isWriteRole?: boolean;
  pendingRolePrompt?: TrackedTask['pendingRolePrompt'];
  pendingAgyHint?: boolean;
  provider?: string;
  mode: 'managed' | 'native';
  launchTokenOnly?: boolean;
  resumeId?: string;
  conversationId?: string;
  model?: string;
  requestedModel?: string;
  thinkingLevel?: string;
  cwd?: string;
  boardItem?: string;
  boardRoot?: string;
  lastReplyText?: string;
  lastHistory?: Array<{ role: string; text: string }>;
  detached?: boolean;
  detachReason?: string;
  retiredAt: number;
};

type WatcherEntry = {
  controller: AbortController;
  generation: number;
  notify: boolean;
  timer?: ReturnType<typeof setInterval>;
};

type WorkerOperation = {
  id?: string;
  originId?: string;
  pane?: PaneRef;
  writeRepoRoot?: string;
  writeWorkerName?: string;
  closed: boolean;
  epoch: number;
  done: Promise<void>;
  finish: () => void;
};

type LiveOwner = {
  sessionManager: { getSessionId(): string; getSessionFile(): string | undefined };
  getToolByName?(name: string): unknown;
  getTodoPhases?(): TodoPhase[];
};

function resolvePerchInvocation(): [string, string[]] {
  const override = process.env.PERCH_BIN?.trim();
  if (override) return [override, []];
  try {
    const url = import.meta.url;
    if (typeof url === 'string' && url.startsWith('file:')) {
      const cliPath = join(dirname(fileURLToPath(url)), 'cli.mjs');
      if (existsSync(cliPath)) {
        const runtime = /node(?:\.exe)?$/i.test(process.execPath)
          ? resolveNodeExecutable(process.execPath)
          : resolveNodeExecutable('');
        return [runtime, [cliPath]];
      }
    }
  } catch {}
  return ['perch', []];
}

function runPerchCli(
  args: string[],
  options: { input?: string; signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const [command, prefix] = resolvePerchInvocation();
    const child = spawn(command, [...prefix, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env ?? process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, result?: CliRunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(result!);
    };
    const killChild = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch {}
      }
    };
    const onAbort = () => {
      killChild();
      finish(Object.assign(new Error('Perch command aborted'), { name: 'AbortError' }));
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        killChild();
        finish(new Error(`Perch command timed out after ${options.timeoutMs}ms`));
      }, options.timeoutMs);
      timer.unref?.();
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (Buffer.byteLength(stdout) + Buffer.byteLength(chunk) > MAX_CLI_STDOUT) {
        killChild();
        finish(new Error('Perch output exceeded size limit'));
        return;
      }
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      if (Buffer.byteLength(stderr) < 256 * 1024) stderr += chunk;
    });
    child.stdin.on('error', () => {});
    child.once('error', error => finish(error));
    child.once('close', (code, signal) => finish(null, { code, signal, stdout, stderr }));
    if (options.input !== undefined) child.stdin.end(options.input, 'utf8');
    else child.stdin.end();
  });
}

function parseJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  return JSON.parse(trimmed);
}

function cliErrorMessage(result: CliRunResult, fallback: string): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  return detail || fallback;
}

function sanitizeName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f]/gu, '').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 64);
}

function resolveHeartbeatMs(heartbeatSeconds: number | undefined, config: PerchModeConfig, perchModeEnabled: boolean): number {
  if (heartbeatSeconds !== undefined) {
    if (!Number.isSafeInteger(heartbeatSeconds) || heartbeatSeconds < 0 || heartbeatSeconds > 86400) {
      throw new Error('heartbeatSeconds must be an integer between 0 and 86400');
    }
    return heartbeatSeconds * 1000;
  }
  const envValue = process.env.PERCH_HEARTBEAT_MS?.trim();
  if (envValue !== undefined && envValue !== '') {
    const parsed = Number(envValue);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  if (perchModeEnabled || config.sources.length > 0) {
    return config.heartbeatSeconds * 1000;
  }
  return DEFAULT_HEARTBEAT_SECONDS * 1000;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

function clipText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)}\n...[truncated; call perch op=history to inspect full output]`, truncated: true };
}

function taskLabel(id: string, task: TrackedTask | undefined): string {
  const meta = [task?.role, task?.provider, task?.model].filter(Boolean).join(' / ');
  const base = task?.name ? `${task.name} (${id})` : id;
  return meta ? `${base} [${meta}]` : base;
}

const MAX_RETIRED_WORKERS = 50;
const CLOSED_SESSION_RE = /Session is closed|Session no longer listed|is no longer running|stopped unexpectedly|No session found|Unknown session|local endpoint unavailable|OMP RPC process (?:exited|unavailable)|会话已关闭|会话已不在列表中|已停止|未找到会话|本地端点不可用|OMP RPC 进程|意外停止/i;
const STILL_RUNNING_CLOSE_RE = /Session is still running|会话仍在运行中/i;
const SESSION_GONE_CLOSE_RE = /Session no longer listed|No session found|is no longer running|会话已不在列表中|未找到会话/i;
const GENERATION_MISMATCH_RE = /Managed session generation|generation changed/i;

type ExtensionDriftDetector = {
  check(): string | undefined;
};

// 解析当前已加载 omp-extension.ts 同目录的 package.json，用于长驻会话版本漂移检测。
function resolveExtensionPackageJsonPath(): string | undefined {
  try {
    const url = import.meta.url;
    if (typeof url === 'string' && url.startsWith('file:')) {
      return join(dirname(fileURLToPath(url)), 'package.json');
    }
  } catch {}
  return undefined;
}

const defaultExtensionDriftDetector: ExtensionDriftDetector = createExtensionDriftDetector({
  packageJsonPath: resolveExtensionPackageJsonPath(),
});

function extractNativeResumeId(provider: string | undefined, id: string): string | undefined {
  const effectiveProvider = provider ?? (id.includes(':') ? id.split(':', 1)[0] : undefined);
  if (effectiveProvider === 'agy') {
    const nativeMatch = /^agy:native-[1-9]\d{0,9}\.[0-9a-f]{16}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(id);
    if (nativeMatch) return nativeMatch[1];
    const directMatch = /^agy:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(id);
    return directMatch?.[1];
  }
  if (effectiveProvider === 'omp') {
    if (id.startsWith('omp:pid-')) return undefined;
    const match = /^omp:([^\s:]+)$/.exec(id);
    return match?.[1];
  }
  return undefined;
}

function isResumableWorker(info: { id: string; provider?: string; mode?: 'native' | 'managed'; launchTokenOnly?: boolean; resumeId?: string; detached?: boolean }): boolean {
  if (info.detached === true) return false;
  const provider = info.provider ?? (info.id.includes(':') ? info.id.split(':', 1)[0] : undefined);
  if (!provider || !NATIVE_DEFAULT_PROVIDERS.has(provider)) return false;
  if (typeof info.resumeId === 'string' && info.resumeId.trim()) return true;
  if (info.launchTokenOnly === true) return false;
  if (info.mode === 'native') {
    return !!extractNativeResumeId(provider, info.id);
  }
  // Managed resume (`perch resume`) only supports stable omp/agy conversation IDs (not pid- or codex/claude)
  if (info.id.startsWith('omp:pid-') || info.id.startsWith('agy:pid-')) return false;
  return info.id.startsWith(`${provider}:`) && info.id.length > provider.length + 1;
}

function resolveNativeDiscoverMs(config?: PerchModeConfig): number {
  const raw = process.env.PERCH_NATIVE_DISCOVER_MS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 120000) return parsed;
  }
  return config?.discoverTimeoutMs ?? DEFAULT_NATIVE_DISCOVER_MS;
}

function normalizePaneRef(raw: unknown): PaneRef | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as { backend?: unknown; id?: unknown };
  if (typeof obj.backend !== 'string' || !['tern', 'tmux', 'herdr'].includes(obj.backend)) return undefined;
  if (typeof obj.id !== 'string' && typeof obj.id !== 'number') return undefined;
  const id = String(obj.id).trim();
  return id ? { backend: obj.backend, id } : undefined;
}

async function closePaneRef(pane: PaneRef | undefined): Promise<boolean> {
  if (!pane) return false;
  try {
    if (pane.backend === 'tern') {
      await execFileAsync('tern', ['close', pane.id], { timeout: 5000 });
      return true;
    }
    if (pane.backend === 'tmux') {
      await execFileAsync('tmux', ['kill-pane', '-t', pane.id], { timeout: 5000 });
      return true;
    }
    if (pane.backend === 'herdr') {
      await execFileAsync('herdr', ['pane', 'close', pane.id], { timeout: 5000 });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function isTernBlockLive(blockId: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('tern', ['ls', '--json'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
    const parsed = JSON.parse(stdout) as { sessions?: Array<{ tabs?: Array<{ blocks?: Array<{ id?: unknown; live?: boolean }> }> }> };
    for (const session of parsed.sessions ?? []) {
      for (const tab of session.tabs ?? []) {
        for (const block of tab.blocks ?? []) {
          if (String(block.id) === blockId && block.live === true) return true;
        }
      }
    }
  } catch {}
  return false;
}

function stageAgyNativePrompt(uid: number, text: string): string {
  const promptDir = join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', `agent-session-agy-prompts-${uid}`);
  try {
    mkdirSync(promptDir, { mode: 0o700 });
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
  }
  const info = lstatSync(promptDir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error('Private prompt staging directory is unavailable');
  }
  const filePath = join(promptDir, `msg-${randomBytes(12).toString('hex')}.md`);
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, text, 'utf8');
  } finally {
    closeSync(fd);
  }
  return filePath;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function perchCommandLine(): string {
  const [command, prefix] = resolvePerchInvocation();
  return [command, ...prefix].map(shellQuote).join(' ');
}

function buildBoardWorkerGuide(commandLine: string, socket: string, token: string, role: 'execute' | 'review', itemId: string | undefined): string {
  const base = `${commandLine} board <op> --socket ${shellQuote(socket)} --token ${token}`;
  const ops = [
    '  snapshot                         live item, acceptance criteria, handoffs and related decisions',
    '  progress --text "..." [--handoff]   record milestones, confirmed/ruled-out findings, blockers (--handoff keeps it for the next worker)',
    ...(role === 'execute'
      ? ['  submit --text "evidence"          submit for independent review once the acceptance criteria are met']
      : [
        '  approve --text "evidence"         approve the item when it meets the criteria (you cannot review work you executed)',
        '  reject --target same|pool --text "reason"   send it back to the same executor or the pool',
      ]),
    '  decide --title "..." --text "..." record a decision on your item',
  ];
  return [
    '[Session Board access]',
    `You are bound to board item ${itemId ?? '(assigned by the director)'} as ${role}. Read and update it from your shell (works in any provider):`,
    `  ${base}`,
    'Operations (each runs against your own item only; errors are printed and nothing is applied):',
    ...ops,
    'Use it at real milestones and before handoff, not for routine steps. Your final reply is recorded automatically but never submits or approves.',
  ].join('\n');
}

const THINKING_SUFFIX_RE = /^(.*):(off|minimal|low|medium|high|xhigh|max|auto)$/i;

// 将配置模型与运行时真实生效的 thinkingLevel 对齐，避免事件与回执虚报被钳制前的配置档位。
function resolveEffectiveModel(
  configuredModel: string | undefined,
  actualThinkingLevel: string | undefined,
): { model?: string; requestedModel?: string; thinkingLevel?: string } {
  const thinkingLevel = typeof actualThinkingLevel === 'string' && actualThinkingLevel.trim()
    ? actualThinkingLevel.trim()
    : undefined;
  if (!thinkingLevel) {
    return configuredModel ? { model: configuredModel } : {};
  }
  if (!configuredModel) return { thinkingLevel };
  const match = THINKING_SUFFIX_RE.exec(configuredModel);
  if (!match) return { model: configuredModel, thinkingLevel };
  const [, baseModel, requestedLevel] = match;
  if (requestedLevel.toLowerCase() === thinkingLevel.toLowerCase()) {
    return { model: configuredModel, thinkingLevel };
  }
  return {
    model: `${baseModel}:${thinkingLevel}`,
    requestedModel: configuredModel,
    thinkingLevel,
  };
}


function formatClockMinute(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatLedger(activeTasks: TrackedTask[], _now: number): string {
  const rows = activeTasks.map(task => {
    const label = taskLabel(task.id, task);
    const boardTag = task.boardItem ? ` [board:${task.boardItem}]` : '';
    const turnTag = task.turnSeq ? `turn #${task.turnSeq}, ` : '';
    if (task.state === 'running') {
      const started = task.startedAt !== undefined ? `started ${formatClockMinute(task.startedAt)}` : 'starting';
      return `- ${label}${boardTag}: running (${turnTag}${started})`;
    }
    const err = task.error ? ` — ${task.error}` : '';
    const flag = task.unhandled ? ' [UNHANDLED — inspect/report via perch history|send|close]' : '';
    return `- ${label}${boardTag}: ${task.state}${err}${flag}`;
  });
  return [
    '[Perch active task ledger]',
    ...rows,
    'Track every running or UNHANDLED task above; do not drop dispatched work.',
  ].join('\n');
}

function formatWorkspaceView(allTasks: TrackedTask[], resumableRetired: RetiredWorker[], _now: number): string {
  const lines: string[] = ['[Perch workspace view]'];
  if (allTasks.length) {
    lines.push('Open workers (live panes/sessions):');
    for (const task of allTasks) {
      const label = taskLabel(task.id, task);
      const paneTag = task.pane ? ` [pane:${task.pane.backend}:${task.pane.id}]` : '';
      const boardTag = task.boardItem ? ` [board:${task.boardItem}]` : '';
      const ref = task.name ?? task.id;
      const openKind = task.pane ? 'open pane' : 'open session';
      if (task.state === 'running') {
        const turnTag = task.turnSeq ? `turn #${task.turnSeq}, ` : '';
        const started = task.startedAt !== undefined ? `started ${formatClockMinute(task.startedAt)}` : 'starting';
        lines.push(`- ${label}${paneTag}${boardTag}: running (${turnTag}${started})`);
      } else if (task.unhandled) {
        const err = task.error ? ` — ${task.error}` : '';
        lines.push(`- ${label}${paneTag}${boardTag}: ${task.state}${err} [UNHANDLED — inspect/report, then send or close]`);
      } else if (task.finishedAt === undefined) {
        lines.push(`- ${label}${paneTag}${boardTag}: ready (${openKind} — send via perch op=send id="${ref}" or close via perch op=close id="${ref}")`);
      } else {
        const statusWord = task.state === 'completed' || task.state === 'idle' ? 'finished' : task.state;
        const err = task.error ? ` — ${task.error}` : '';
        const at = formatClockMinute(task.finishedAt);
        lines.push(`- ${label}${paneTag}${boardTag}: idle (${statusWord} at ${at}${err}; ${openKind} — reuse via perch op=send id="${ref}" or close via perch op=close id="${ref}")`);
      }
    }
  }
  const recentResumable = resumableRetired.slice(-8);
  if (recentResumable.length) {
    const names = recentResumable.map(r => `${r.name ?? r.id}${r.role ? ` [${r.role}]` : ''}`).join(', ');
    lines.push(`Closed resumable workers (auto-resumes on perch op=send id="<name>"): ${names}`);
  }
  lines.push('Track running/UNHANDLED work above; close idle open panes/sessions you no longer need (you can always auto-resume them later via perch op=send).');
  return lines.join('\n');
}

function discussionText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(part => part && typeof part === 'object' && (part as { type?: string }).type === 'text' && typeof (part as { text?: unknown }).text === 'string'
    ? [(part as { text: string }).text]
    : []).join('\n');
}

function safeSessionFile(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const sm = ctx?.sessionManager as { getSessionFile?: () => string | undefined } | undefined;
    const file = sm?.getSessionFile?.();
    return typeof file === 'string' && file.endsWith('.jsonl') ? file : undefined;
  } catch {
    return undefined;
  }
}

// Loaded explicitly or through the user's opt-in OMP integration.
type CommandCompletion = { value: string; label: string; description?: string };

const PERCH_SUBCOMMANDS: CommandCompletion[] = [
  { value: 'on', label: 'on', description: 'Enable /perch orchestration mode' },
  { value: 'off', label: 'off', description: 'Disable /perch mode and restore default tools' },
  { value: 'toggle', label: 'toggle', description: 'Toggle /perch mode' },
  { value: 'status', label: 'status', description: 'Show tracked workers' },
  { value: 'roles', label: 'roles', description: 'Show configured roles' },
  { value: 'close', label: 'close', description: 'Close worker panes: close <name> | all' },
];

/** 解析 ENABLE_PERCH 环境变量覆盖值；仅识别显式布尔字面量，未设置或无效时返回 undefined。 */
export function resolveEnvPerchOverride(env: Record<string, string | undefined> = process.env): boolean | undefined {
  const raw = typeof env?.ENABLE_PERCH === 'string' ? env.ENABLE_PERCH.trim().toLowerCase() : '';
  if (!raw) return undefined;
  if (raw === 'false' || raw === '0' || raw === 'off' || raw === 'no') return false;
  if (raw === 'true' || raw === '1' || raw === 'on' || raw === 'yes') return true;
  return undefined;
}

/** Argument completions for `/perch`: subcommands, then worker names after `close`. Free-form prompts get none. */
export function completePerchCommand(
  prefix: string,
  workers: Iterable<{ id: string; name?: string; state?: string }>,
): CommandCompletion[] | null {
  const close = /^close\s+(\S*)$/.exec(prefix);
  if (close) {
    const typed = close[1] ?? '';
    const options: CommandCompletion[] = [{ value: 'all', label: 'all', description: 'Close every tracked worker pane' }];
    const seen = new Set(['all']);
    for (const worker of workers) {
      const key = worker.name || worker.id;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      options.push({ value: key, label: key, description: worker.state ? `worker · ${worker.state}` : 'worker' });
    }
    const matches = options.filter(option => option.value.startsWith(typed));
    return matches.length ? matches.map(option => ({ ...option, value: `close ${option.value}` })) : null;
  }
  if (/\s/.test(prefix)) return null;
  const matches = PERCH_SUBCOMMANDS.filter(option => option.value.startsWith(prefix));
  return matches.length ? matches : null;
}

export default function (pi: ExtensionAPI, testOptions?: { driftDetector?: ExtensionDriftDetector }) {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const driftDetector = testOptions?.driftDetector ?? defaultExtensionDriftDetector;
  const dir = `/tmp/agent-session-${uid}`;
  const name = `${process.pid}-${randomBytes(16).toString('hex')}.sock`;
  const path = join(dir, name);
  let current: ExtensionContext | undefined;
  let identity = '';
  let server: Server | undefined;
  let stopping = false;
  let sessionEpoch = 0;
  let watcherGeneration = 0;
  let finishCounter = 0;
  let pendingLedgerAck: Map<string, number> | undefined;
  // Guard native OMP `send -> wait` race until agent loop flips isIdle() or emits agent_end.
  let sendSeq = 0;
  let agentEndSeq = 0;
  let pendingSendUntil = 0;

  // /perch mode state
  let perchModeEnabled = false;
  let savedToolsBeforePerch: string[] | undefined;

  // Session board state (merged from omp-vibe-spawn)
  let turn: CapturedTurn | undefined;
  let decisionVersion: string | undefined;
  let mainRoot: string | undefined;
  let previousRoot: string | undefined;
  let unsubscribeRegistry: (() => void) | undefined;
  let decisionWatch: { root: string; store: BoardStore; version: number } | undefined;
  let receiptContext: { root: string; sessionId: string; owner?: LiveOwner; notices: ReceiptNotice[] } | undefined;
  let web: { root: string; sessionId: string; owner?: LiveOwner; store: BoardStore; server: { url: string; close(): void } } | undefined;
  const discussionProcessing = new Map<string, { again: boolean }>();

  const admissions = new Set<Promise<void>>();
  const ownedSessions = new Set<string>();
  const tasks = new Map<string, TrackedTask>();
  const readFingerprints = new Map<string, string>();
  let taskIdentitySeq = 0;
  const retiredWorkers = new Map<string, RetiredWorker>();
  const boardBridge = createBoardBridge(uid);
  const ownedBoardRoots = new Set<string>();
  const unidentifiedBoardGrants = new Map<string, string>();
  const roleReviewers = new Map<string, string>();
  const reviewsInFlight = new Set<string>();
  const reviewControllers = new Set<AbortController>();
  const lastReviewedHash = new Map<string, string>();
  let lastUserPrompt = '';
  let lastAssistantText = '';
  let reviewSkipNext = false;
  const warnedPromptMessages = new Set<string>();
  const watchers = new Map<string, WatcherEntry>();
  const terminalReads = new Map<string, { turn: number; controller: AbortController; promise: Promise<{ reply?: string; history?: Array<{ role: string; text: string }> }> }>();
  const pendingEvents = new Map<string, { epoch: number; turnSeq: number; finishSeq: number; content: string; details: Record<string, unknown> }>();
  const turnPollCounts = new Map<string, number>();
  let notificationTimer: NodeJS.Timeout | undefined;
  let mainContinuing = false;
  let mainAborted = false;
  const inFlightSends = new Map<string, number>();
  const workerOperations = new Set<WorkerOperation>();
  const closingWorkers = new Set<string>();
  const pendingHandoffTargets = new Set<string>();
  const uncertainWorkers = new Set<string>();
  const uncertainCloses = new Set<string>();
  const managedIdentities = new Map<string, { id: string; generation: string }>();
  const managedPids = new Map<string, number>();
  const closeObservations = new Map<string, { status?: string; pid?: number; generation?: string; retry: boolean }>();
  const nativeLaunchChains = new Map<string, Promise<void>>();
  const rightPaneStack: Array<{ id: string; sessionId: string }> = [];
  let idleReaperTimer: ReturnType<typeof setInterval> | undefined;
  let reapingIdle = false;

  const isManagedWorker = process.env.PERCH_MANAGED_WORKER === '1';
  let nativeRoleBootstrap = process.env.PERCH_NATIVE_ROLE_ID || process.env.PERCH_NATIVE_ROLE_NAME
    ? { launchId: process.env.PERCH_NATIVE_ROLE_ID, role: process.env.PERCH_NATIVE_ROLE_NAME, resume: process.env.PERCH_NATIVE_ROLE_RESUME === '1' } : undefined;
  delete process.env.PERCH_NATIVE_ROLE_ID;
  delete process.env.PERCH_NATIVE_ROLE_NAME;
  delete process.env.PERCH_NATIVE_ROLE_RESUME;
  let nativeRole: { sessionId: string; launchId?: string; role?: string; invalid?: boolean; inFlight?: boolean } | undefined;
  let blockedNativeRoleSession: string | undefined;

  const anyPi = pi as unknown as {
    pi?: { AgentRegistry?: { global(): { get(id: string): { session?: unknown } | undefined; onChange(cb: (ev: { type: string; ref: { kind: string; id: string; status: string; sessionFile?: string } }) => void): () => void } } };
    arktype?: (schema: Record<string, unknown>) => unknown;
    registerTool?: (tool: Record<string, unknown>) => void;
    registerCommand?: (name: string, def: Record<string, unknown>) => void;
    getActiveTools?: () => string[];
    setActiveTools?: (names: string[]) => Promise<void>;
    appendEntry?: (customType: string, data?: unknown) => void;
    sendMessage?: (message: Record<string, unknown>, options?: Record<string, unknown>) => void;
    sendUserMessage?: (content: string, options?: Record<string, unknown>) => Promise<void>;
    getSessionName?: () => string | undefined;
    exec?: (cmd: string, args: string[], opts?: { timeout?: number }) => Promise<{ code: number }>;
  };

  function isSubAgent(ctx: ExtensionContext | undefined): boolean {
    return (ctx as unknown as { agent?: { kind?: string } } | undefined)?.agent?.kind === 'sub';
  }

  function currentAgentId(ctx: ExtensionContext | undefined): string {
    return (ctx as unknown as { agent?: { id?: string } } | undefined)?.agent?.id ?? 'main';
  }

  function liveOwner(ctx: ExtensionContext): LiveOwner | undefined {
    try {
      const reg = anyPi.pi?.AgentRegistry?.global?.();
      return reg?.get(currentAgentId(ctx))?.session as LiveOwner | undefined;
    } catch {
      return undefined;
    }
  }

  function closeWeb() {
    if (!web) return;
    try { web.server.close(); } catch {}
    try { web.store.close(); } catch {}
    web = undefined;
  }

  function closeDecisionWatch() {
    try { decisionWatch?.store.close(); } catch {}
    decisionWatch = undefined;
  }

  function watchDecisions(root: string) {
    if (decisionWatch?.root === root) return;
    closeDecisionWatch();
    const store = new BoardStore(boardPath(root));
    decisionWatch = { root, store, version: store.dataVersion() };
  }

  // 退出前的归属已经与预留/绑定一起持久化，数据库暂不可写时无需另写清理日志。
  function recoverBoard(root: string | undefined, reason: string, own?: 'pending' | 'all', context = current, preserveWorkers: readonly string[] = []) {
    if (root?.endsWith('.jsonl')) {
      try {
        withBoard(root, store => {
          if (own) store.recoverDirector(name, reason, own === 'all', preserveWorkers);
          for (const director of store.directors()) {
            if (directorHasExited(director)) store.recoverDirector(director, reason);
          }
        }, false);
      } catch (error) {
        context?.ui?.notify?.(`Board recovery deferred: ${String(error)}`, 'warning');
      }
    }
  }

  function updatePerchUi(ctx?: ExtensionContext) {
    const target = ctx ?? current;
    if (!target || isManagedWorker || isSubAgent(target)) return;
    const ui = (target as unknown as { hasUI?: boolean; ui?: { setStatus?: (key: string, text: string | undefined) => void } }).ui;
    if (!ui || typeof ui.setStatus !== 'function') return;
    const running = [...tasks.values()].filter(t => t.state === 'running');
    const unhandled = [...tasks.values()].filter(t => t.unhandled && t.state !== 'running');
    if (!perchModeEnabled && !running.length && !unhandled.length) {
      ui.setStatus('perch', undefined);
      return;
    }
    ui.setStatus('perch', `perch(${running.length} running/${unhandled.length} done)`);
  }

  function isVibeActive(ctx: ExtensionContext): boolean {
    return (ctx as unknown as { sessionModes?: { getState?: () => { vibe?: { status?: string } } } })?.sessionModes?.getState?.()?.vibe?.status === 'active';
  }

  function restorePerchModeFromBranch(ctx: ExtensionContext, config: PerchModeConfig): boolean {
    if (isManagedWorker || isSubAgent(ctx)) return false;
    // ENABLE_PERCH 有明确值时强制覆盖 config.default 与历史分支 perch-mode 记录。
    const envOverride = resolveEnvPerchOverride();
    if (envOverride !== undefined) return envOverride;
    try {
      const branch = ctx.sessionManager.getBranch() as Array<{ type?: string; customType?: string; data?: { enabled?: unknown } }>;
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry?.type === 'custom' && entry.customType === 'perch-mode' && typeof entry.data?.enabled === 'boolean') {
          return entry.data.enabled;
        }
      }
    } catch {}
    return ctx.mode === 'tui' && config.default === true;
  }

  // 解析目标目录所属的真实 Git worktree 根目录；目标尚不存在或指向文件时向上追溯最近存在目录，防止新建子目录或文件路径绕过同仓写互斥。
  async function resolveWorktreeRoot(cwd: string): Promise<string> {
    let cursor = resolve(cwd);
    const tail: string[] = [];
    let existingPath = cursor;
    for (;;) {
      try {
        existingPath = realpathSync(cursor);
        break;
      } catch {
        const parent = dirname(cursor);
        if (parent === cursor) {
          existingPath = cursor;
          break;
        }
        tail.push(basename(cursor));
        cursor = parent;
      }
    }
    const fallback = tail.length ? join(existingPath, ...tail.reverse()) : existingPath;
    let gitDir = existingPath;
    try {
      if (!statSync(existingPath).isDirectory()) {
        gitDir = dirname(existingPath);
      }
    } catch {
      gitDir = dirname(existingPath);
    }
    try {
      const { stdout } = await execFileAsync('git', ['-C', gitDir, 'rev-parse', '--show-toplevel'], { timeout: 3000 });
      const top = stdout.trim();
      if (top) {
        try { return realpathSync(top); } catch { return top; }
      }
    } catch {}
    return fallback;
  }

  // 解析本轮显式写作用域（writeCwd / readOnly），将写锁从 worker 初始 cwd 解耦而不削弱同 worktree 防并发写保护。
  async function resolveWriteLockTarget(
    baseCwd: string,
    baseWriteRole: boolean,
    opts: { writeCwd?: string; readOnly?: boolean; priorWriteCwd?: string; priorRepoRoot?: string; priorIsWriteRole?: boolean },
  ): Promise<{ isWriteRole: boolean; writeCwd?: string; repoRoot?: string }> {
    if (opts.readOnly === true) {
      return { isWriteRole: false, writeCwd: opts.priorWriteCwd, repoRoot: undefined };
    }
    const effectiveWriteRole = opts.readOnly === false || opts.writeCwd !== undefined
      ? baseWriteRole
      : (opts.priorIsWriteRole ?? baseWriteRole);
    if (!effectiveWriteRole) {
      return { isWriteRole: false, writeCwd: undefined, repoRoot: undefined };
    }
    if (opts.writeCwd !== undefined) {
      const rawWriteCwd = opts.writeCwd.trim();
      const home = resolve(process.env.HOME || homedir());
      const expandedWriteCwd = rawWriteCwd === '~'
        ? home
        : rawWriteCwd.startsWith('~/')
          ? join(home, rawWriteCwd.slice(2))
          : rawWriteCwd;
      const normalizedWriteCwd = resolve(baseCwd, expandedWriteCwd);
      return {
        isWriteRole: true,
        writeCwd: normalizedWriteCwd,
        repoRoot: await resolveWorktreeRoot(normalizedWriteCwd),
      };
    }
    const inheritedWriteCwd = opts.priorWriteCwd;
    const inheritedRoot = opts.priorRepoRoot ?? await resolveWorktreeRoot(inheritedWriteCwd ?? baseCwd);
    return {
      isWriteRole: true,
      ...(inheritedWriteCwd ? { writeCwd: inheritedWriteCwd } : {}),
      repoRoot: inheritedRoot,
    };
  }

  // 在进入任何异步启动/恢复前同步校验并登记写角色的 worktree 占用，消除并发 TOCTOU 竞态。
  function claimWriteWorktree(
    operation: WorkerOperation | undefined,
    repoRoot: string,
    excludeId: string | undefined,
    label?: string,
  ): void {
    const activeEntries: Array<{ id: string; name?: string; state: string; repoRoot?: string; isWriteRole?: boolean; role?: string }> = [...tasks.values()];
    for (const op of workerOperations) {
      if (op === operation || op.closed || op.epoch !== sessionEpoch || !op.writeRepoRoot) continue;
      activeEntries.push({
        id: op.id ?? 'pending-worker',
        name: op.writeWorkerName ?? op.id ?? 'pending-worker',
        state: 'running',
        repoRoot: op.writeRepoRoot,
        isWriteRole: true,
      });
    }
    const conflict = findWorktreeWriteConflict(activeEntries, repoRoot, { isWrite: true }, excludeId);
    if (conflict) throw new Error(formatWorktreeWriteConflict(conflict, repoRoot));
    if (operation) {
      operation.writeRepoRoot = repoRoot;
      operation.writeWorkerName = label ?? excludeId;
    }
  }

  // 在受管控的托管 worker 进程中自动剔除非授权 task 工具，防止越权嵌套派生子代理。
  async function syncManagedWorkerTools(): Promise<void> {
    if (!isNestedTaskDisabled(process.env)) return;
    if (typeof anyPi.getActiveTools !== 'function' || typeof anyPi.setActiveTools !== 'function') return;
    const active = anyPi.getActiveTools();
    const next = filterWorkerActiveTools(active, process.env);
    if (next.length !== active.length || next.some((t, i) => t !== active[i])) {
      await anyPi.setActiveTools(next);
    }
  }

  async function syncPerchTools(ctx: ExtensionContext, config: PerchModeConfig): Promise<void> {
    if (isManagedWorker || isSubAgent(ctx)) {
      await syncManagedWorkerTools();
      return;
    }
    if (typeof anyPi.getActiveTools !== 'function' || typeof anyPi.setActiveTools !== 'function') return;
    const active = anyPi.getActiveTools();
    const vibeActive = isVibeActive(ctx);
    // 非 Perch 且非 Vibe 模式下显式隔离 perch 与 board；受管控 worker 同时剔除非授权 task 工具。
    const filterIsolatedTools = (tools: string[]) => filterWorkerActiveTools(
      tools.filter(tool => vibeActive || (tool !== 'perch' && tool !== 'board')),
      process.env,
    );
    if (perchModeEnabled) {
      if (!savedToolsBeforePerch) savedToolsBeforePerch = filterIsolatedTools(active);
      const basePool = [...new Set([...savedToolsBeforePerch, ...active])];
      const disabled = new Set(config.disableTools);
      let next: string[];
      if (config.allowTools !== undefined) {
        const allowed = new Set(config.allowTools);
        next = basePool.filter(tool => allowed.has(tool) && !disabled.has(tool));
      } else {
        next = basePool.filter(tool => !disabled.has(tool));
      }
      if (!disabled.has('perch') && !next.includes('perch')) next.push('perch');
      if (config.board.enabled && !disabled.has('board') && !next.includes('board')) next.push('board');
      if (next.length !== active.length || next.some((t, i) => t !== active[i])) {
        await anyPi.setActiveTools(next);
      }
      return;
    }
    const base = savedToolsBeforePerch ?? active;
    savedToolsBeforePerch = undefined;
    const next = filterIsolatedTools(base);
    if (next.length !== active.length || next.some((t, i) => t !== active[i])) {
      await anyPi.setActiveTools(next);
    }
  }

  function stopIdleReaper() {
    if (idleReaperTimer) {
      clearInterval(idleReaperTimer);
      idleReaperTimer = undefined;
    }
  }

  async function reapIdleWorkers(idleCloseSeconds: number): Promise<void> {
    if (stopping || !perchModeEnabled || idleCloseSeconds <= 0 || reapingIdle) return;
    reapingIdle = true;
    try {
      const thresholdMs = idleCloseSeconds * 1000;
      const isEligible = (task: TrackedTask | undefined): boolean => {
        if (!task || stopping || !perchModeEnabled) return false;
        const key = workerKey(task.id);
        const uncertain = [...uncertainCloses, ...uncertainWorkers].some(target => workerKey(target) === key);
        const operationPending = [...workerOperations].some(op => workerKey(op.id ?? '') === key || workerKey(op.originId ?? '') === key);
        return canAutoReap(task, uncertain, operationPending || inFlightSends.has(task.id) || watchers.has(task.id), Date.now(), thresholdMs);
      };
      const candidates = [...tasks.values()].filter(isEligible).map(task => task.id);
      for (const id of candidates) {
        if (!isEligible(tasks.get(id))) continue;
        await closeTrackedWorker(id, undefined, { force: true }).catch(() => {});
      }
    } finally {
      reapingIdle = false;
    }
  }

  function syncIdleReaper(ctx: ExtensionContext, config: PerchModeConfig) {
    stopIdleReaper();
    if (stopping || !perchModeEnabled || config.idleCloseSeconds <= 0 || isManagedWorker || isSubAgent(ctx)) return;
    const intervalMs = Math.max(1000, Math.min(30000, Math.floor((config.idleCloseSeconds * 1000) / 2)));
    idleReaperTimer = setInterval(() => {
      if (stopping || !perchModeEnabled) {
        stopIdleReaper();
        return;
      }
      const latest = loadPerchConfig({ cwd: ctx.cwd });
      if (latest.idleCloseSeconds <= 0) {
        stopIdleReaper();
        return;
      }
      void reapIdleWorkers(latest.idleCloseSeconds);
    }, intervalMs);
    idleReaperTimer.unref?.();
  }

  async function setPerchMode(ctx: ExtensionContext, enabled: boolean, persist: boolean): Promise<PerchModeConfig> {
    const config = loadPerchConfig({ cwd: ctx.cwd });
    perchModeEnabled = enabled;
    if (persist && typeof anyPi.appendEntry === 'function') {
      try { anyPi.appendEntry('perch-mode', { enabled }); } catch {}
    }
    await syncPerchTools(ctx, config);
    syncIdleReaper(ctx, config);
    updatePerchUi(ctx);
    return config;
  }

  // Native pane launches share ONE global chain (not per-provider): the right-side stack target is global,
  // so concurrent omp + agy starts must not both see an empty stack and each split the main pane horizontally.
  async function withNativeLaunchLock<T>(_provider: string, fn: () => Promise<T>): Promise<T> {
    const lockKey = 'native-pane-layout';
    const previous = nativeLaunchChains.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const next = previous.then(() => gate);
    nativeLaunchChains.set(lockKey, next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (nativeLaunchChains.get(lockKey) === next) nativeLaunchChains.delete(lockKey);
    }
  }

  async function findLiveRightStackTarget(): Promise<string | undefined> {
    for (let i = rightPaneStack.length - 1; i >= 0; i--) {
      const candidate = rightPaneStack[i];
      if (await isTernBlockLive(candidate.id)) return candidate.id;
      rightPaneStack.splice(i, 1);
    }
    return undefined;
  }

  function removePaneFromStack(sessionId: string) {
    for (let i = rightPaneStack.length - 1; i >= 0; i--) {
      if (rightPaneStack[i].sessionId === sessionId) rightPaneStack.splice(i, 1);
    }
  }

  // 原生 AGY 的进程句柄会变化，名额与关闭屏障按持久对话身份关联。
  function workerKey(id: string): string {
    const resumeId = id.startsWith('agy:native-') ? extractNativeResumeId('agy', id) : undefined;
    return resumeId ? `agy:native:${resumeId.toLowerCase()}` : id;
  }

  // 在首次异步前预留名额；同一运行任务的 steer/queued 共享已有名额。
  function reserveWorker(id: string | undefined, maxConcurrent: number): WorkerOperation {
    if (stopping) throw new Error('Perch session is shutting down.');
    const key = id ? workerKey(id) : undefined;
    if (key && [...workerOperations].some(op => op.epoch !== sessionEpoch && workerKey(op.id ?? '') === key)) {
      throw new Error(`Worker ${id} is still settling in a previous session; retry after cleanup.`);
    }
    if (key && [...closingWorkers, ...uncertainWorkers, ...uncertainCloses].some(target => workerKey(target) === key)) {
      throw new Error(`Worker ${id} is closing or its outcome is unknown; inspect it before retrying.`);
    }
    const active = new Set<string | WorkerOperation>([...uncertainWorkers, ...uncertainCloses].map(workerKey));
    for (const task of tasks.values()) if (task.state === 'running') active.add(workerKey(task.id));
    for (const pending of workerOperations) active.add(pending.id ? workerKey(pending.id) : pending);
    for (const closing of closingWorkers) active.add(workerKey(closing));
    if ((!key || !active.has(key)) && maxConcurrent > 0 && active.size >= maxConcurrent) {
      throw new Error(`Perch maxConcurrent limit reached (${active.size}/${maxConcurrent}). Wait for or close a worker.`);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const operation = { id, originId: id, closed: false, epoch: sessionEpoch, done: promise, finish: resolve };
    workerOperations.add(operation);
    return operation;
  }

  // 回执仅能写入发起它的主控代次；关闭一旦开始就禁止后续补发。
  function checkOperation(operation?: WorkerOperation) {
    if (stopping || (operation && operation.epoch !== sessionEpoch)) throw new Error('Perch session changed; late receipt ignored. Inspect the worker before retrying.');
    if (operation?.closed) throw new Error('Worker is closing; no further message was sent.');
  }

  // 只有匹配身份、状态与退出码的回执才证明本轮已经结束。
  function terminalReceipt(result: CliRunResult, id: string): boolean {
    try {
      const receipt = parseJson(result.stdout) as { id?: string; status?: string } | undefined;
      if (!receipt || (receipt.id !== undefined && receipt.id !== id)) return false;
      return (receipt.status === 'completed' && result.code === 0)
        || (receipt.status === 'needs_input' && result.code === 3)
        || (['failed', 'interrupted'].includes(receipt.status ?? '') && result.code === 1);
    } catch { return false; }
  }

  // 恢复托管 AGY 时保留原角色绑定的 model 与 thought level，避免重连后漂移回默认档位。
  function resolveAgyResumeModel(
    ref: { model?: string; requestedModel?: string; thinkingLevel?: string; role?: string } | undefined,
    provider: string | undefined,
    config: PerchModeConfig,
  ): string | undefined {
    if (!ref || provider !== 'agy') return undefined;
    const base = ref.requestedModel ?? ref.model ?? (ref.role ? config.roles[ref.role]?.model : undefined);
    if (!base) return undefined;
    if (!base.includes(':') && ref.thinkingLevel && ['low', 'medium', 'high', 'xhigh'].includes(ref.thinkingLevel)) {
      return `${base}:${ref.thinkingLevel}`;
    }
    return base;
  }

  // 恢复结果必须携带明确身份；未知结果保留名额并禁止再次自动恢复。
  async function resumeManagedWorker(id: string, signal?: AbortSignal, operation?: WorkerOperation, model?: string) {
    checkOperation(operation);
    let confirmed = false;
    try {
      const resumeArgs = ['resume', id, ...(model ? ['--model', model] : []), '--json'];
      const result = await runPerchCli(resumeArgs, { signal, timeoutMs: 45000, env: { ...process.env, PERCH_RETURN_IDENTITY: '1' } });
      if (result.code !== 0) throw new Error(cliErrorMessage(result, 'perch resume failed'));
      const resumed = parseJson(result.stdout) as { id?: string; provider?: string; conversationId?: string; pid?: unknown; _pid?: unknown; _identity?: { id?: string; generation?: string } } | undefined;
      if (!resumed || resumed.id !== id) throw new Error(`Resume outcome for ${id} is unknown; inspect the session before retrying.`);
      const { _identity, _pid, ...publicResumed } = resumed;
      const resumedConversationId = typeof resumed.conversationId === 'string' && resumed.conversationId.trim() ? resumed.conversationId.trim() : undefined;
      const generation = _identity?.id === id && typeof _identity.generation === 'string' ? _identity.generation : undefined;
      const resumedPid = parsePositivePid(_pid ?? resumed.pid) ?? pidFromOmpGeneration(generation);
      const task = tasks.get(id);
      if (task && resumedConversationId) {
        task.conversationId = resumedConversationId;
      }
      if (task && (!generation || generation !== managedIdentities.get(id)?.generation)) {
        // 同 ID 换进程时废弃旧轮次的完成凭据和迟到回执。
        cancelWatcher(id);
        pendingEvents.delete(id);
        ensureTask(id, {
          state: 'idle', unhandled: false, turnSeq: task.turnSeq + 1,
          pid: resumedPid,
          sentText: undefined, startedAt: undefined, finishedAt: undefined, acknowledgedAt: undefined,
          error: undefined, heartbeatCount: 0,
        });
      } else if (task && resumedPid !== undefined) {
        task.pid = resumedPid;
      }
      if (generation) {
        managedIdentities.set(id, { id, generation });
      } else managedIdentities.delete(id);
      if (resumedPid !== undefined) {
        managedPids.set(id, resumedPid);
      } else managedPids.delete(id);
      // 1. 身份确认后先承担归属责任，不能因代际已变而遗失实际恢复的进程。
      confirmed = true;
      ownedSessions.add(id);
      if (stopping || (operation && operation.epoch !== sessionEpoch)) {
        // 2. 原操作保留屏障直到清理完成；新代际不能在此期间接管相同 ID。
        uncertainCloses.add(id);
        closeObservations.set(workerKey(id), { generation: managedIdentities.get(id)?.generation, retry: false });
        try {
          const identity = managedIdentities.get(id);
          const closeArgs = managedCloseArgs(id, identity, true, true);
          const cleanup = await runPerchCli(closeArgs, { timeoutMs: 3000 });
          const receipt = parseJson(cleanup.stdout) as { id?: string; closed?: boolean } | undefined;
          if (cleanup.code === 0 && receipt?.id === id && receipt.closed === true) {
            ownedSessions.delete(id);
            uncertainCloses.delete(id);
            uncertainWorkers.delete(id);
            managedIdentities.delete(id);
            managedPids.delete(id);
            closeObservations.delete(workerKey(id));
          }
        } catch { /* 未确认清理时保留归属与名额；shutdown 保留绑定，显式重试需要新证据。 */ }
      }
      checkOperation(operation);
      return publicResumed as { id: string; provider?: string; conversationId?: string };
    } catch (error) {
      if (!confirmed) uncertainWorkers.add(id);
      throw error;
    }
  }

  async function deliverPrompt(
    id: string,
    message: string,
    options: {
      signal?: AbortSignal; notify: boolean; heartbeatMs: number; name?: string; steer?: boolean; operation?: WorkerOperation; monitor?: boolean;
      writeScope?: Pick<TrackedTask, 'roleIsWrite' | 'isWriteRole' | 'writeCwd' | 'repoRoot'>;
      explicitScope?: boolean;
    },
  ): Promise<{ accepted: boolean | null; steered?: boolean; running?: boolean; queued?: boolean; queueLength?: number; notify: boolean; warning?: string; injectedSkills?: string[]; missingDefaultSkills?: string[] }> {
    checkOperation(options.operation);
    const task = tasks.get(id);
    const isManagedAgy = id.startsWith('agy:') && !/^agy:(?:native|pid)-/.test(id) && task?.mode !== 'native';
    const preserveRunningTurn = options.steer === true || isManagedAgy;
    const monitoredRunningTurn = preserveRunningTurn && task?.state === 'running' && watchers.get(id)?.notify ? task.turnSeq : undefined;
    if (task?.pendingRoleInFlight) throw new Error('The first role prompt is still being delivered.');
    const pendingRole = task?.pendingRolePrompt;
    const pendingBoardGuide = task?.pendingBoardGuide;
    const pendingAgyHint = task?.pendingAgyHint === true;
    let pendingSkills: ResolvedWorkerSkills | undefined;
    if (task && pendingRole) {
      pendingSkills = resolveWorkerSkills({
        config: pendingRole.config,
        roleCfg: pendingRole.role,
        skills: pendingRole.skills,
        cwd: task.cwd,
        env: process.env,
      });
      task.pendingRolePrompt = undefined;
      task.pendingRoleInFlight = true;
      message = buildWorkerPrompt(message, pendingRole.config, pendingRole.role, pendingRole.boardContext, { resolvedSkills: pendingSkills, cwd: task.cwd });
    }
    if (task && pendingBoardGuide) {
      task.pendingBoardGuide = undefined;
      message = `${pendingBoardGuide}\n\n${message}`;
    }
    if (task && pendingAgyHint) {
      task.pendingAgyHint = false;
      message = withAgyFirstTurnHint(task.provider, message);
    }
    inFlightSends.set(id, (inFlightSends.get(id) ?? 0) + 1);
    // 无法确认的新投递使旧轮次的完成凭据失效，直到重新观察到终态。
    const markUncertainDelivery = () => {
      const current = tasks.get(id);
      if (options.monitor || current) uncertainWorkers.add(id);
      if (!current || stopping || (options.operation && options.operation.epoch !== sessionEpoch)) return;
      if (preserveRunningTurn && current.state === 'running') {
        // 未确认的 steer 或托管 AGY 排队投递不替换正在运行的轮次。保留 watcher，隔离发送前发起的显式 wait。
        tasks.set(id, { ...current, finishedAt: undefined, acknowledgedAt: undefined, pendingRoleInFlight: false });
        const notify = options.notify || (current === task && current.turnSeq === monitoredRunningTurn);
        if (!watchers.has(id) && !options.operation?.closed && (notify || options.monitor)) {
          startWatcher(id, options.heartbeatMs, notify);
        }
        return watchers.get(id);
      }
      cancelWatcher(id);
      terminalReads.get(id)?.controller.abort();
      terminalReads.delete(id);
      const preservePending = pendingEvents.has(id) || current.unhandled;
      tasks.set(id, {
        ...current, state: 'idle', turnSeq: current.turnSeq + (preservePending ? 0 : 1),
        sentText: message, startedAt: undefined, finishedAt: undefined, acknowledgedAt: undefined,
        error: undefined, heartbeatCount: 0, pendingRoleInFlight: false,
      });
      updatePerchUi();
    };
    try {
      const result = await runPerchCli(['send', id, '--stdin', '--json', ...(options.steer ? ['--steer'] : [])], {
        input: message,
        signal: options.signal,
        timeoutMs: 120000,
      });
      checkOperation(options.operation);
      let receipt: Record<string, unknown> | undefined;
      try {
        const parsed = parseJson(result.stdout);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) receipt = parsed as Record<string, unknown>;
      } catch {}
      const validReceipt = receipt && (receipt.accepted === true || receipt.accepted === false || receipt.accepted === null)
        && (receipt.steered === undefined || typeof receipt.steered === 'boolean')
        && (receipt.queued === undefined || typeof receipt.queued === 'boolean')
        && (receipt.queueLength === undefined || (typeof receipt.queueLength === 'number' && Number.isSafeInteger(receipt.queueLength) && receipt.queueLength > 0 && receipt.queued === true))
        && (receipt.accepted === true || (receipt.steered === undefined && receipt.queued === undefined && receipt.queueLength === undefined));
      if (result.code === 0 && validReceipt && receipt?.accepted === true) {
        const currentTask = tasks.get(id);
        if (receipt.steered === true && currentTask?.state === 'running') {
          // 同轮纠偏沿用当前作用域，只有显式改锁才覆盖。后端排队时原轮次仍在执行。
          if (options.explicitScope && !receipt.queued) Object.assign(currentTask, options.writeScope);
          if (options.name) currentTask.name = options.name;
          if (options.notify && !watchers.get(id)?.notify) startWatcher(id, options.heartbeatMs);
          updatePerchUi();
          return { ...receipt, accepted: true, notify: watchers.get(id)?.notify === true, ...skillReceiptMeta(pendingSkills) };
        }
        const effectiveNotify = options.notify || (receipt.queued === true && currentTask?.state === 'running' && watchers.get(id)?.notify === true);
        const prevTurn = tasks.get(id)?.turnSeq ?? 0;
        pendingEvents.delete(id);
        ensureTask(id, {
          ...(!receipt.queued || currentTask?.state !== 'running' ? options.writeScope : undefined),
          ...(options.name ? { name: options.name } : {}),
          state: 'running',
          unhandled: false,
          turnSeq: prevTurn + 1,
          lastNonBlockingWaitAt: undefined,
          lastNonBlockingWaitTurnSeq: undefined,
          sentText: message,
          startedAt: Date.now(),
          finishedAt: undefined,
          acknowledgedAt: undefined,
          error: undefined,
          heartbeatCount: 0,
        });
        if (effectiveNotify || options.monitor) startWatcher(id, options.heartbeatMs, effectiveNotify);
        else cancelWatcher(id);
        updatePerchUi();
        return { ...receipt, accepted: true, notify: effectiveNotify, ...skillReceiptMeta(pendingSkills) };
      }
      if (result.code !== 0 && validReceipt && receipt?.accepted === null) {
        const probe = await runPerchCli(['wait', id, '--timeout', '0', '--json'], {
          signal: options.signal,
          timeoutMs: 5000,
        }).catch(() => undefined);
        checkOperation(options.operation);
        let probeJson: { id?: string; status?: string; reason?: string } | undefined;
        try { probeJson = probe ? parseJson(probe.stdout) as typeof probeJson : undefined; } catch {}
        if (probe?.code === 2 && probeJson?.status === 'timeout' && probeJson.reason !== 'monitor_not_ready'
            && (probeJson.id === undefined || probeJson.id === id)) {
          const currentTask = tasks.get(id);
          if (preserveRunningTurn && currentTask?.state === 'running') {
            if (options.name) currentTask.name = options.name;
            if (options.notify && !watchers.get(id)?.notify) startWatcher(id, options.heartbeatMs);
            updatePerchUi();
            return {
              accepted: null,
              running: true,
              notify: watchers.get(id)?.notify === true,
              warning: options.steer === true
                ? 'Steer delivery is unknown; the worker is running. Do not resend.'
                : 'Queued delivery is unknown; the worker is running. Do not resend.',
              ...skillReceiptMeta(pendingSkills),
            };
          }
          const prevTurn = currentTask?.turnSeq ?? 0;
          // 投递未知不能确认旧结果已消费；新 watcher 仍可在确定终态后覆盖它。
          const preservePending = pendingEvents.has(id) || currentTask?.unhandled === true;
          ensureTask(id, {
            ...options.writeScope,
            ...(options.name ? { name: options.name } : {}),
            state: 'running',
            unhandled: preservePending && currentTask?.unhandled === true,
            turnSeq: preservePending ? prevTurn : prevTurn + 1,
            sentText: message,
            startedAt: Date.now(),
            finishedAt: undefined,
            acknowledgedAt: undefined,
            error: undefined,
            heartbeatCount: 0,
          });
          if (options.notify || options.monitor) startWatcher(id, options.heartbeatMs, options.notify);
          else cancelWatcher(id);
          updatePerchUi();
          return {
            accepted: null,
            running: true,
            notify: options.notify,
            warning: 'Delivery confirmation timed out, but the worker is running; async watcher attached. Do not resend.',
            ...skillReceiptMeta(pendingSkills),
          };
        }
        const watcher = markUncertainDelivery();
        return {
          accepted: null,
          ...(watcher ? { running: true } : {}),
          notify: watcher?.notify === true,
          warning: `Delivery outcome is unknown; do not resend. ${cliErrorMessage(result, 'perch send failed')}`,
          ...skillReceiptMeta(pendingSkills),
        };
      }
      const rawError = cliErrorMessage(result, 'perch send failed');
      const isBusyRejection = result.code !== 0 && validReceipt && receipt?.accepted === false && /\bbusy\b/i.test(rawError);
      const error = new Error(isBusyRejection ? formatBusySendError(id, tasks.get(id), rawError) : rawError);
      if (result.code !== 0 && validReceipt && receipt?.accepted === false) {
        Object.assign(error, { deliveryRejected: true });
      }
      throw error;
    } catch (error) {
      if (task && pendingRole && error instanceof Error && 'deliveryRejected' in error && error.deliveryRejected === true) task.pendingRolePrompt = pendingRole;
      if (task && pendingBoardGuide && error instanceof Error && 'deliveryRejected' in error && error.deliveryRejected === true) task.pendingBoardGuide = pendingBoardGuide;
      if (task && pendingAgyHint && error instanceof Error && 'deliveryRejected' in error && error.deliveryRejected === true) task.pendingAgyHint = true;
      if (!(error instanceof Error && 'deliveryRejected' in error)) markUncertainDelivery();
      throw error;
    } finally {
      if (task && pendingRole) task.pendingRoleInFlight = false;
      const remaining = (inFlightSends.get(id) ?? 1) - 1;
      if (remaining) inFlightSends.set(id, remaining);
      else inFlightSends.delete(id);
    }
  }

  async function listProviderSessions(provider: string, signal?: AbortSignal): Promise<Array<Record<string, unknown>>> {
    const res = await runPerchCli(['list', '--provider', provider, '--json'], { signal, timeoutMs: 10000 });
    if (res.code !== 0) return [];
    try {
      const parsed = parseJson(res.stdout);
      return Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
    } catch {
      return [];
    }
  }

  async function waitForNewNativeSession(
    provider: string,
    beforeIds: Set<string>,
    discoverMs: number,
    signal?: AbortSignal,
    options: { pane?: PaneRef; launchId?: string; expectedResumeId?: string; allowTaskId?: string } = {},
  ): Promise<{ id: string; launchTokenOnly: boolean; resumeId?: string } | undefined> {
    const deadline = Date.now() + discoverMs;
    const toDiscovered = (row: Record<string, unknown>) => {
      const resumeId = typeof row.conversationId === 'string' && row.conversationId.trim() ? row.conversationId.trim() : undefined;
      return {
        id: row.id as string,
        ...(resumeId ? { resumeId } : {}),
        // 仅在尚无真实 conversationId 时才标记 launchTokenOnly；一旦 hook 回填真实 UUID 即可恢复。
        launchTokenOnly: !resumeId && (row.launchTokenOnly === true || (provider === 'agy' && row.history === false)),
      };
    };
    while (Date.now() < deadline) {
      if (signal?.aborted) throw Object.assign(new Error('Perch command aborted'), { name: 'AbortError' });
      const pid = options.launchId ? undefined : await paneForegroundPid(options.pane);
      const rows = await listProviderSessions(provider, signal);
      const candidates = matchingNativeSessions(rows, {
        provider, launchId: options.launchId, pid, expectedResumeId: options.expectedResumeId,
        beforeIds, hasTask: (id: string) => tasks.has(id), allowTaskId: options.allowTaskId, resumeId: extractNativeResumeId,
      });
      if (candidates.length === 1) return toDiscovered(candidates[0]);
      if (candidates.length > 1) throw new Error('Native session ownership is ambiguous; inspect the opened pane.');
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(250, remaining), undefined, { signal }).catch(() => {});
    }
    return undefined;
  }

  function sessionStatus(ctx: ExtensionContext): 'running' | 'idle' | 'unknown' {
    const idle = ctx.isIdle();
    const queued = ctx.hasPendingMessages();
    const jobs = ctx.getAsyncJobSnapshot?.();
    if (idle === false) pendingSendUntil = 0;
    const sendGraceActive = sendSeq > agentEndSeq && Date.now() < pendingSendUntil;
    if (admissions.size || watchers.size || sendGraceActive || idle === false || queued === true || jobs?.running?.length || jobs?.delivery?.queued) return 'running';
    return idle === true && queued === false ? 'idle' : 'unknown';
  }

  function ensureTask(id: string, patch?: Partial<TrackedTask>): TrackedTask {
    let task = tasks.get(id);
    if (!task) {
      task = {
        identitySeq: ++taskIdentitySeq,
        id,
        provider: id.includes(':') ? id.split(':', 1)[0] : undefined,
        state: 'idle',
        unhandled: false,
        turnSeq: 0,
        finishSeq: 0,
        heartbeatCount: 0,
      };
      tasks.set(id, task);
    }
    if (patch) Object.assign(task, patch);
    return task;
  }

  function cancelWatcher(id: string) {
    const existing = watchers.get(id);
    if (!existing) return;
    watchers.delete(id);
    if (existing.timer) clearInterval(existing.timer);
    existing.controller.abort();
  }

  function cancelAllWatchers() {
    for (const [id, entry] of watchers) {
      watchers.delete(id);
      if (entry.timer) clearInterval(entry.timer);
      entry.controller.abort();
    }
  }

  function pushAgentEvent(customType: string, content: string, details: Record<string, unknown>): boolean {
    if (typeof anyPi.sendMessage === 'function') {
      try {
        anyPi.sendMessage(
          { customType, content, display: true, attribution: 'agent', details },
          { triggerTurn: true, deliverAs: 'followUp' },
        );
        return true;
      } catch {
        return false;
      }
    }
    if (typeof anyPi.sendUserMessage === 'function') {
      try {
        void anyPi.sendUserMessage(content, { deliverAs: 'followUp' }).catch(() => {});
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  // 主会话空闲后一次投递当前代际仍未消费的完成提醒；仅在投递成功后才移除队列，避免并发打断丢事件。
  function scheduleWorkerNotifications(ctx: ExtensionContext | undefined) {
    if (!ctx || mainAborted || mainContinuing) return;
    clearTimeout(notificationTimer);
    const epoch = sessionEpoch;
    notificationTimer = setTimeout(() => {
      notificationTimer = undefined;
      if (stopping || epoch !== sessionEpoch || !current || current.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId() || mainAborted || mainContinuing || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      const events = [...pendingEvents.entries()].filter(([id, event]) => {
        const task = tasks.get(id);
        return event.epoch === epoch && task?.turnSeq === event.turnSeq && task.finishSeq === event.finishSeq;
      });
      if (!events.length) return;
      const sent = pushAgentEvent('perch-worker-event', events.map(([, event]) => event.content).join('\n'), {
        workers: events.map(([, event]) => event.details),
      });
      if (sent) {
        for (const [id] of events) pendingEvents.delete(id);
      }
    }, 0);
    notificationTimer.unref?.();
  }

  // 1. 完整历史用于证明轮次边界；2. 不完整时仍读取正文，但不据此确认历史已消费。
  function readTerminalHistory(id: string, turn: number) {
    const existing = terminalReads.get(id);
    if (existing?.turn === turn) return existing.promise;
    const controller = new AbortController();
    const promise = (async () => {
      let result: CliRunResult | undefined;
      try {
        result = await runPerchCli(['history', id, '--all', '--json'], { signal: controller.signal, timeoutMs: 5000 });
      } catch (error) {
        if (controller.signal.aborted) throw error;
      }
      const complete = result?.code === 0;
      if (!complete) result = await runPerchCli(['history', id, '--limit', '4', '--json'], { signal: controller.signal, timeoutMs: 5000 });
      if (!result || result.code !== 0) return {};
      const parsed = parseJson(result.stdout);
      if (!Array.isArray(parsed) || !parsed.every(entry => entry && typeof entry.role === 'string' && typeof entry.text === 'string')) return {};
      const lastUser = parsed.findLastIndex(entry => entry.role === 'user');
      const lastAssistant = parsed.findLastIndex(entry => entry.role === 'assistant');
      const reply = lastAssistant > lastUser ? parsed[lastAssistant].text.trim() || undefined : undefined;
      return { reply, ...(complete ? { history: parsed } : {}) };
    })().catch(() => ({}));
    terminalReads.set(id, { turn, controller, promise });
    void promise.finally(() => { if (terminalReads.get(id)?.promise === promise) terminalReads.delete(id); });
    return promise;
  }
  // 角色评审沿用有限历史读取，并随评审取消信号退出。
  async function readLatestAssistantReply(id: string, signal: AbortSignal, timeoutMs: number) {
    try {
      const result = await runPerchCli(['history', id, '--limit', '4', '--json'], { signal, timeoutMs });
      if (result.code !== 0) return undefined;
      const messages = parseJson(result.stdout);
      if (!Array.isArray(messages)) return undefined;
      const last = messages.findLast(entry => entry && entry.role === 'assistant' && typeof entry.text === 'string');
      return last?.text.trim() || undefined;
    } catch {
      return undefined;
    }
  }


  // 相同轮次的 wait 与 watcher 使用同一回执键；同时落盘已刷出的历史缓冲，避免退出后丢失正文。
  function recordTerminal(id: string, task: TrackedTask, turn: number, status: string, error: string | undefined, data: { reply?: string; history?: Array<{ role: string; text: string }> }) {
    if (data.history?.length) task.lastHistory = data.history;
    if (data.reply) task.lastReplyText = data.reply;
    if (task.replyFinishSeq !== task.finishSeq && data.history && data.reply) {
      const previous = task.replyHistory;
      const lastUser = data.history.findLast(entry => entry.role === 'user');
      const matchesPrompt = task.sentText === undefined || lastUser?.text === task.sentText;
      const valid = matchesPrompt && (task.replyFinishSeq === undefined ? turn === 1 && task.historyStartsEmpty === true : task.replyHistoryValid === true && !!previous
        && data.history.length > previous.length && previous.every((entry, index) => entry.role === data.history![index]?.role && entry.text === data.history![index]?.text));
      if (valid) {
        task.replyTurnSeq = turn;
        task.replyFinishSeq = task.finishSeq;
        task.replyHistoryValid = true;
        task.replyHistory = data.history;
        task.replyText = data.reply;
      }
    }
    let recorded = task.boardReceiptSeq === task.finishSeq;
    const body = error
      ? (data.reply ? `Worker ${status}: ${error}\n\n${data.reply}` : `Worker ${status}: ${error}`)
      : data.reply;
    if (!recorded && body && task.boardRoot && task.boardItem) {
      try {
        recorded = recordPerchWorkerReceipt(task.boardRoot, id, `perch:${task.finishSeq}`, body);
        if (recorded) task.boardReceiptSeq = task.finishSeq;
      } catch {}
    }
    return recorded;
  }

  // 查询单个 worker 的实时运行状态、thinkingLevel 与真实 conversationId，用于 interrupted 保护、UUID 尽早回填与 close 守卫。
  async function readLiveWorkerInfo(
    id: string,
    provider: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ status?: string; thinkingLevel?: string; conversationId?: string; launchTokenOnly?: boolean } | undefined> {
    const inferred = provider ?? (id.includes(':') ? id.split(':', 1)[0] : undefined);
    const args = inferred && PROVIDERS.has(inferred)
      ? ['list', '--provider', inferred, '--json']
      : ['list', '--json'];
    try {
      const res = await runPerchCli(args, { signal, timeoutMs: 10000 });
      if (res.code !== 0) return undefined;
      const rows = parseJson(res.stdout);
      if (!Array.isArray(rows)) return undefined;
      const match = (rows as Array<Record<string, unknown>>).find(row => row?.id === id);
      if (!match) return undefined;
      const conversationId = typeof match.conversationId === 'string' && match.conversationId.trim() ? match.conversationId.trim() : undefined;
      const launchTokenOnly = !conversationId && match.launchTokenOnly === true;
      const task = tasks.get(id);
      if (task && conversationId) {
        task.conversationId = conversationId;
        if (task.mode !== 'managed') {
          task.resumeId = conversationId;
          task.launchTokenOnly = false;
        }
      }
      if (task && !uncertainCloses.has(id) && task.pid === undefined) {
        const livePid = parsePositivePid(match.pid);
        if (livePid !== undefined) {
          task.pid = livePid;
          managedPids.set(id, livePid);
        }
      }
      return {
        status: typeof match.status === 'string' ? match.status : undefined,
        thinkingLevel: typeof match.thinkingLevel === 'string' && match.thinkingLevel ? match.thinkingLevel : undefined,
        ...(conversationId ? { conversationId } : {}),
        ...(launchTokenOnly ? { launchTokenOnly: true } : {}),
      };
    } catch {
      return undefined;
    }
  }

  function deliverAsyncNotification(
    id: string,
    status: string,
    task: TrackedTask | undefined,
    errorText: string | undefined,
    replyText: string | undefined,
    receiptRecorded = false,
    queueFailure?: { queuedNotDelivered: number; reason?: string },
  ) {
    if (!task) return;
    const summaryRaw = errorText && replyText
      ? `${errorText} | ${replyText}`
      : (errorText || replyText || '');
    const summary = summaryRaw.replace(/\s+/g, ' ').slice(0, 160);
    const content = `- ${taskLabel(id, task)} (turn #${task.turnSeq}): ${status}${task.boardItem ? ` [board:${task.boardItem}]` : ''}${summary ? ` — ${summary}` : ''}. Read with perch op=history id="${id}".`;
    const conversationId = task.conversationId ?? task.resumeId;
    pendingEvents.set(id, {
      epoch: sessionEpoch, turnSeq: task.turnSeq, finishSeq: task.finishSeq, content,
      details: { id, status, ...(task.name ? { name: task.name } : {}), ...(task.boardItem ? { boardItem: task.boardItem } : {}), ...(conversationId ? { conversationId } : {}), ...(task.model ? { model: task.model } : {}), ...(task.requestedModel ? { requestedModel: task.requestedModel } : {}), ...(task.thinkingLevel ? { thinkingLevel: task.thinkingLevel } : {}), receiptRecorded, ...queueFailure },
    });
    scheduleWorkerNotifications(current);
  }

  // 在 WorkerOperation 保护下自动投递单槽排队消息：同时校验写互斥并防 close 竞态复活已关闭任务。
  async function deliverQueuedFollowUp(id: string, task: TrackedTask, queued: QueuedFollowUp, epoch: number): Promise<void> {
    if (stopping || epoch !== sessionEpoch || closingWorkers.has(id) || !tasks.has(id)) return;
    const maxConcurrent = loadPerchConfig({ cwd: current?.cwd }).maxConcurrent;
    let queueOp: WorkerOperation | undefined;
    try {
      queueOp = reserveWorker(id, maxConcurrent);
      const queueRoleCfg = task.role ? loadPerchConfig({ cwd: task.cwd ?? current?.cwd }).roles[task.role] : undefined;
      const queueBaseWrite = task.roleIsWrite ?? isWriteRole(task.role, queueRoleCfg);
      const queueWriteTarget = await resolveWriteLockTarget(task.cwd ?? current?.cwd ?? process.cwd(), queueBaseWrite, {
        writeCwd: queued.writeCwd,
        readOnly: queued.readOnly,
        priorWriteCwd: task.writeCwd,
        priorRepoRoot: task.repoRoot,
      });
      checkOperation(queueOp);
      if (queueWriteTarget.isWriteRole && queueWriteTarget.repoRoot && !queued.allowSharedWorktree) {
        claimWriteWorktree(queueOp, queueWriteTarget.repoRoot, id, queued.name ?? task.name ?? id);
      }
      await deliverPrompt(id, queued.text, {
        writeScope: { roleIsWrite: queueBaseWrite, ...queueWriteTarget },
        operation: queueOp,
        monitor: maxConcurrent > 0,
        notify: queued.notify,
        heartbeatMs: queued.heartbeatMs,
        name: queued.name,
      });
    } catch (queueErr) {
      if (stopping || epoch !== sessionEpoch || queueOp?.closed || closingWorkers.has(id) || !tasks.has(id)) return;
      const qMsg = queueErr instanceof Error ? queueErr.message : String(queueErr);
      const latestTask = tasks.get(id);
      if (latestTask) {
        latestTask.error = `Queued follow-up failed to deliver: ${qMsg}`;
        if (queued.notify) latestTask.unhandled = true;
      }
      updatePerchUi();
      if (queued.notify) {
        deliverAsyncNotification(id, 'failed', latestTask ?? task, `Queued follow-up failed to deliver: ${qMsg}`, undefined, false, { queuedNotDelivered: 1, reason: qMsg });
      }
    } finally {
      if (queueOp) {
        workerOperations.delete(queueOp);
        queueOp.finish();
      }
    }
  }

  function startWatcher(id: string, heartbeatMs: number, notify = true) {
    cancelWatcher(id);
    const controller = new AbortController();
    const generation = ++watcherGeneration;
    const epoch = sessionEpoch;
    const expectedTurnSeq = tasks.get(id)?.turnSeq ?? 0;
    const expectedFinishSeq = tasks.get(id)?.finishSeq;
    const entry: WatcherEntry = { controller, generation, notify };
    if (notify && heartbeatMs > 0) {
      entry.timer = setInterval(() => {
        if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
        const task = tasks.get(id);
        if (watchers.get(id)?.generation !== generation || !task || task.state !== 'running' || task.turnSeq !== expectedTurnSeq) return;
        task.heartbeatCount += 1;
        updatePerchUi();
      }, heartbeatMs);
      entry.timer.unref?.();
    }
    watchers.set(id, entry);
    void (async () => {
      try {
        let status: TaskState;
        let queueFailure: { queuedNotDelivered: number; reason?: string } | undefined;
        let errorText: string | undefined;
        let nonTerminalRetries = 0;
        const MAX_WAIT_RECONNECTS = 5;
        // 非终态 wait 或传输异常时先核验 liveStatus：仍在运行则退避重连，超限时仅发 running 提醒而不伪造 failed。
        const recoverIfStillRunning = async (reason: string): Promise<'retry' | 'stop' | 'not_running'> => {
          const live = await readLiveWorkerInfo(id, tasks.get(id)?.provider, controller.signal);
          if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return 'stop';
          if (watchers.get(id)?.generation !== generation || (tasks.get(id)?.turnSeq ?? 0) !== expectedTurnSeq || closingWorkers.has(id)) return 'stop';
          if (live?.status !== 'running') return 'not_running';
          nonTerminalRetries += 1;
          if (nonTerminalRetries <= MAX_WAIT_RECONNECTS) {
            const backoffMs = Math.min(3000, 300 * 2 ** (nonTerminalRetries - 1));
            await delay(backoffMs, undefined, { signal: controller.signal }).catch(() => {});
            if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return 'stop';
            if (watchers.get(id)?.generation !== generation || (tasks.get(id)?.turnSeq ?? 0) !== expectedTurnSeq || closingWorkers.has(id)) return 'stop';
            return 'retry';
          }
          if (watchers.get(id)?.generation === generation) {
            if (entry.timer) clearInterval(entry.timer);
            watchers.delete(id);
          }
          const task = ensureTask(id, {
            state: 'running',
            unhandled: notify,
            finishSeq: ++finishCounter,
            error: `Perch wait disconnected while worker is still running (${reason}); inspect with perch op=history or op=list.`,
          });
          updatePerchUi();
          if (notify) deliverAsyncNotification(id, 'running', task, task.error, undefined, false);
          return 'stop';
        };
        for (;;) {
          let result: CliRunResult;
          try {
            result = await runPerchCli(['wait', id, '--json'], { signal: controller.signal });
          } catch (waitError) {
            if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
            const waitMsg = waitError instanceof Error ? waitError.message : String(waitError);
            const action = await recoverIfStillRunning(waitMsg);
            if (action === 'retry') continue;
            if (action === 'stop') return;
            throw waitError;
          }
          if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
          let waitResult: { status?: string; error?: string; reason?: string } | undefined;
          try { waitResult = parseJson(result.stdout) as typeof waitResult; } catch {}
          if (waitResult?.status === 'timeout' && waitResult.reason === 'monitor_not_ready') {
            // 未知投递与 AGY 原生初始化期均沿用同一轮次等待监控就绪，避免静默脱管导致后续 wait 退化或漏通知。
            const canRetry = () => {
              const task = tasks.get(id);
              if (watchers.get(id)?.generation !== generation || task?.turnSeq !== expectedTurnSeq
                || task.state !== 'running' || closingWorkers.has(id)) return false;
              if (uncertainWorkers.has(id)) return true;
              return task.provider === 'agy' && task.mode === 'native' && nonTerminalRetries < MAX_WAIT_RECONNECTS;
            };
            if (canRetry()) {
              const isNativeAgyInit = !uncertainWorkers.has(id);
              if (isNativeAgyInit) nonTerminalRetries += 1;
              const backoffMs = isNativeAgyInit ? Math.min(3000, 300 * 2 ** (nonTerminalRetries - 1)) : 300;
              await delay(backoffMs, undefined, { signal: controller.signal }).catch(() => {});
              if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
              if (canRetry()) continue;
            }
            if (watchers.get(id)?.generation === generation) watchers.delete(id);
            clearInterval(entry.timer);
            const pending = tasks.get(id);
            if (pending && pending.turnSeq === expectedTurnSeq) pending.error = waitResult.error;
            updatePerchUi();
            return;
          }
          if (!terminalReceipt(result, id)) {
            const action = await recoverIfStillRunning(cliErrorMessage(result, 'non-terminal wait'));
            if (action === 'retry') continue;
            if (action === 'stop') return;
            throw new Error('Perch wait did not confirm a terminal state; inspect the worker before retrying.');
          }
          let parsed: { status?: string; error?: string; queuedNotDelivered?: number; reason?: string } | undefined;
          try { parsed = parseJson(result.stdout) as typeof parsed; } catch {}
          status = parsed?.status && ['completed', 'failed', 'needs_input', 'interrupted'].includes(parsed.status)
            ? parsed.status as TaskState
            : result.code === 0 ? 'completed' : result.code === 3 ? 'needs_input' : 'failed';
          // 硬保护：只要实时 liveStatus 仍为 running，禁止向主控发出 interrupted 崩溃事件，退避后继续监听。
          if (status === 'interrupted') {
            const live = await readLiveWorkerInfo(id, tasks.get(id)?.provider, controller.signal);
            if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
            if (watchers.get(id)?.generation !== generation || (tasks.get(id)?.turnSeq ?? 0) !== expectedTurnSeq || closingWorkers.has(id)) return;
            if (live?.status === 'running') {
              await delay(300, undefined, { signal: controller.signal }).catch(() => {});
              if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
              continue;
            }
          }
          queueFailure = ['failed', 'interrupted'].includes(status) && Number.isSafeInteger(parsed?.queuedNotDelivered)
            && parsed!.queuedNotDelivered! > 0
            ? { queuedNotDelivered: parsed!.queuedNotDelivered!, ...(typeof parsed?.reason === 'string' ? { reason: parsed.reason } : {}) }
            : undefined;
          const baseError = typeof parsed?.error === 'string'
            ? parsed.error
            : status === 'failed' ? cliErrorMessage(result, 'Perch wait failed') : undefined;
          errorText = queueFailure
            ? `${baseError ? `${baseError}; ` : ''}${queueFailure.queuedNotDelivered} queued follow-up(s) not delivered; do not resend automatically${queueFailure.reason ? ` (${queueFailure.reason})` : ''}`
            : baseError;
          break;
        }
        const trackedBeforeFlush = tasks.get(id);
        const shouldFlushHistory = notify || status === 'interrupted' || trackedBeforeFlush?.provider === 'agy';
        const data = shouldFlushHistory ? await readTerminalHistory(id, expectedTurnSeq) : {};
        if (trackedBeforeFlush?.provider === 'agy' && !trackedBeforeFlush.conversationId && !trackedBeforeFlush.resumeId && status !== 'interrupted') {
          await readLiveWorkerInfo(id, 'agy', controller.signal).catch(() => undefined);
        }
        const replyText = queueFailure ? undefined : data.reply;
        if (watchers.get(id)?.generation === generation) {
          if (entry.timer) clearInterval(entry.timer);
          watchers.delete(id);
        }
        if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
        if ((tasks.get(id)?.turnSeq ?? 0) !== expectedTurnSeq) return;
        if (closingWorkers.has(id)) return;
        uncertainWorkers.delete(id);
        const existing = tasks.get(id);
        const pendingQueued = existing?.queuedMessage;
        if (existing && pendingQueued) existing.queuedMessage = undefined;
        if (status !== 'completed' && pendingQueued) {
          queueFailure = {
            queuedNotDelivered: (queueFailure?.queuedNotDelivered ?? 0) + 1,
            reason: queueFailure?.reason ?? `worker ${status}`,
          };
          errorText = `${errorText ? `${errorText}; ` : ''}1 queued follow-up(s) cleared and not delivered because worker ${status}`;
        }
        const queuedFailureNeedsNotify = status !== 'completed' && pendingQueued?.notify === true;
        const shouldNotify = notify || queuedFailureNeedsNotify;
        const alreadyObserved = existing?.finishSeq !== expectedFinishSeq && existing?.state !== 'running';
        const task = alreadyObserved ? existing! : ensureTask(id, {
          state: status,
          unhandled: shouldNotify,
          finishSeq: ++finishCounter,
          finishedAt: Date.now(),
          acknowledgedAt: undefined,
          error: errorText,
        });
        if (alreadyObserved && shouldNotify && task.acknowledgedAt === undefined) task.unhandled = true;
        if (data.history?.length) task.lastHistory = data.history;
        if (replyText) task.lastReplyText = replyText;
        const receiptRecorded = notify && recordTerminal(id, task, expectedTurnSeq, status, errorText, { ...data, reply: replyText });
        updatePerchUi();
        if (status === 'completed' && pendingQueued && !stopping && epoch === sessionEpoch && !closingWorkers.has(id)) {
          void deliverQueuedFollowUp(id, task, pendingQueued, epoch);
        } else if ((shouldNotify && !alreadyObserved) || queuedFailureNeedsNotify) {
          if (alreadyObserved && queuedFailureNeedsNotify) {
            task.error = errorText;
            task.unhandled = true;
            task.finishSeq = ++finishCounter;
            updatePerchUi();
          }
          deliverAsyncNotification(id, status, task, errorText, replyText, receiptRecorded, queueFailure);
        }
      } catch (error) {
        if (watchers.get(id)?.generation === generation) {
          if (entry.timer) clearInterval(entry.timer);
          watchers.delete(id);
        }
        if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
        if ((tasks.get(id)?.turnSeq ?? 0) !== expectedTurnSeq) return;
        if (closingWorkers.has(id) || tasks.get(id)?.state !== 'running') return;
        const rawMessage = error instanceof Error ? error.message : String(error);
        const queuedForNotify = tasks.get(id)?.queuedMessage;
        const queuedDropped = queuedForNotify ? 1 : 0;
        if (queuedForNotify) tasks.get(id)!.queuedMessage = undefined;
        const message = queuedDropped
          ? `${rawMessage}; ${queuedDropped} queued follow-up(s) cleared and not delivered`
          : rawMessage;
        const shouldNotifyCatch = notify || queuedForNotify?.notify === true;
        const task = ensureTask(id, {
          state: 'running',
          unhandled: shouldNotifyCatch,
          finishSeq: ++finishCounter,
          error: message,
        });
        let receiptRecorded = false;
        if (notify && task.boardRoot && task.boardItem) {
          try {
            receiptRecorded = recordPerchWorkerReceipt(task.boardRoot, id, `perch:${task.finishSeq}`, `Worker failed: ${message}`);
          } catch {}
        }
        updatePerchUi();
        if (shouldNotifyCatch) {
          deliverAsyncNotification(
            id,
            'failed',
            task,
            message,
            undefined,
            receiptRecorded,
            queuedDropped > 0 ? { queuedNotDelivered: queuedDropped, reason: rawMessage } : undefined,
          );
        }
      } finally {
        if (entry.timer) clearInterval(entry.timer);
        if (watchers.get(id)?.generation === generation) watchers.delete(id);
      }
    })();
  }

  function retireTask(task: TrackedTask, options?: { detached?: boolean; detachReason?: string }) {
    if (task.name) {
      for (const [oldId, old] of retiredWorkers) {
        if (old.name === task.name && oldId !== task.id) retiredWorkers.delete(oldId);
      }
    }
    const inferredProvider = task.provider ?? (task.id.includes(':') ? task.id.split(':', 1)[0] : undefined);
    const inferredMode: 'managed' | 'native' = task.mode ?? (task.pane || task.id.startsWith('agy:native-') ? 'native' : 'managed');
    retiredWorkers.delete(task.id);
    retiredWorkers.set(task.id, {
      id: task.id,
      name: task.name,
      role: task.role,
      ...(task.allowNestedTask ? { allowNestedTask: true } : {}),
      ...(task.repoRoot ? { repoRoot: task.repoRoot } : {}),
      ...(task.writeCwd ? { writeCwd: task.writeCwd } : {}),
      ...(typeof task.roleIsWrite === 'boolean' ? { roleIsWrite: task.roleIsWrite } : {}),
      ...(typeof task.isWriteRole === 'boolean' ? { isWriteRole: task.isWriteRole } : {}),
      pendingRolePrompt: task.pendingRolePrompt ? { ...task.pendingRolePrompt, boardContext: undefined } : undefined,
      ...(task.pendingAgyHint ? { pendingAgyHint: true } : {}),
      provider: inferredProvider,
      mode: inferredMode,
      ...(task.conversationId ? { conversationId: task.conversationId } : {}),
      ...(task.resumeId ? { resumeId: task.resumeId } : task.launchTokenOnly ? { launchTokenOnly: true } : {}),
      model: task.model,
      requestedModel: task.requestedModel,
      thinkingLevel: task.thinkingLevel,
      cwd: task.cwd,
      boardItem: task.boardItem,
      boardRoot: task.boardRoot,
      ...(task.lastReplyText ?? task.replyText ? { lastReplyText: task.lastReplyText ?? task.replyText } : {}),
      ...(task.lastHistory ?? task.replyHistory ? { lastHistory: task.lastHistory ?? task.replyHistory } : {}),
      ...(options?.detached ? { detached: true, ...(options.detachReason ? { detachReason: options.detachReason } : {}) } : {}),
      retiredAt: Date.now(),
    });
    while (retiredWorkers.size > MAX_RETIRED_WORKERS) {
      const oldest = retiredWorkers.keys().next().value;
      if (oldest === undefined) break;
      retiredWorkers.delete(oldest);
    }
  }

  function evictRetiredByName(name: string | undefined) {
    if (!name) return;
    for (const [oldId, old] of retiredWorkers) {
      if (old.name === name) retiredWorkers.delete(oldId);
    }
  }

  // 为已绑定看板项的 worker 续期/签发新 token，并组装最新的 board 上下文与访问指引。
  async function refreshBoardAccessForWorker(
    boardRoot: string | undefined,
    workerId: string,
    itemId: string,
    role: 'execute' | 'review',
    includeContext: boolean,
  ): Promise<string | undefined> {
    if (!boardRoot) return undefined;
    try {
      const socket = await boardBridge.ensure();
      const token = boardBridge.mintForWorker(boardRoot, workerId, itemId, role);
      const contextBlock = includeContext ? perchWorkerBoardPrompt(boardRoot, itemId, role) : undefined;
      return [
        contextBlock,
        buildBoardWorkerGuide(perchCommandLine(), socket, token, role, itemId),
      ].filter(Boolean).join('\n\n');
    } catch {
      return undefined;
    }
  }

  // 1. 优先处理显式重绑请求，否则复用原 worker 的看板绑定；2. 同步迁移既有 bridge 授权并返回最新 item/role。
  function rebindBoardForRevivedWorker(
    boardRoot: string | undefined,
    oldWorkerId: string,
    newWorkerId: string,
    rebindRequest?: { item: string; role: 'execute' | 'review' },
  ): { item: string; role: 'execute' | 'review' } | undefined {
    if (!boardRoot) return undefined;
    try {
      ownedBoardRoots.add(boardRoot);
      if (rebindRequest) {
        withBoard(boardRoot, store => {
          const existing = store.bindingForWorker(newWorkerId);
          const item = store.snapshot().items.find(entry => entry.id === rebindRequest.item);
          const alreadyActive = !!existing && existing.item === rebindRequest.item && existing.role === rebindRequest.role && (
            (rebindRequest.role === 'execute' && item?.state === 'working' && sameWorkerIdentity(item.owner, newWorkerId))
            || (rebindRequest.role === 'review' && item?.state === 'reviewing' && sameWorkerIdentity(item.reviewer, newWorkerId))
          );
          if (!alreadyActive) {
            store.apply({ kind: 'main', id: 'main' }, { op: 'assign', item: rebindRequest.item, worker: newWorkerId, role: rebindRequest.role });
          }
          store.rebindWorker(newWorkerId, newWorkerId, name);
        });
        boardBridge.rebind(oldWorkerId, newWorkerId, rebindRequest.item, rebindRequest.role);
        return rebindRequest;
      }
      const reboundItem = withBoard(boardRoot, store => store.rebindWorker(oldWorkerId, newWorkerId, name), false);
      if (!reboundItem) return undefined;
      const binding = withBoard(boardRoot, store => store.bindingForWorker(newWorkerId), false);
      const role: 'execute' | 'review' = binding?.role ?? 'execute';
      boardBridge.rebind(oldWorkerId, newWorkerId, reboundItem, role);
      return { item: reboundItem, role };
    } catch {
      return undefined;
    }
  }

  function resolveWorkerTarget(idOrName: string): { id: string; task?: TrackedTask; retired?: RetiredWorker } {
    const directTask = tasks.get(idOrName);
    if (directTask) return { id: directTask.id, task: directTask };
    let matchedTask: TrackedTask | undefined;
    for (const task of tasks.values()) {
      if (task.name === idOrName) matchedTask = task;
    }
    if (matchedTask) return { id: matchedTask.id, task: matchedTask };

    const directRetired = retiredWorkers.get(idOrName);
    if (directRetired) return { id: directRetired.id, retired: directRetired };
    let matchedRetired: RetiredWorker | undefined;
    for (const retired of retiredWorkers.values()) {
      if (retired.name === idOrName) matchedRetired = retired;
    }
    if (matchedRetired) return { id: matchedRetired.id, retired: matchedRetired };

    return { id: idOrName };
  }

  async function reviveWorkerAndDeliver(
    ref: {
      id: string;
      name?: string;
      role?: string;
      allowNestedTask?: boolean;
      repoRoot?: string;
      writeCwd?: string;
      roleIsWrite?: boolean;
      isWriteRole?: boolean;
      pendingRolePrompt?: TrackedTask['pendingRolePrompt'];
      pendingAgyHint?: boolean;
      provider?: string;
      mode?: 'native' | 'managed';
      launchTokenOnly?: boolean;
      resumeId?: string;
      conversationId?: string;
      model?: string;
      requestedModel?: string;
      thinkingLevel?: string;
      cwd?: string;
      boardItem?: string;
      boardRoot?: string;
      detached?: boolean;
    },
    message: string,
    ctx: ExtensionContext,
    config: PerchModeConfig,
    options: {
      signal?: AbortSignal;
      notify: boolean;
      heartbeatMs: number;
      name?: string;
      steer?: boolean;
      operation?: WorkerOperation;
      monitor?: boolean;
      rebindRequest?: { boardRoot: string; item: string; role: 'execute' | 'review' };
    },
  ): Promise<Record<string, unknown>> {
    checkOperation(options.operation);
    if (ref.detached) {
      throw new Error(`Worker ${ref.id} was detached after an unconfirmed close and cannot be resumed or messaged. Start a fresh worker with perch op=start instead.`);
    }
    const provider = ref.provider ?? (ref.id.includes(':') ? ref.id.split(':', 1)[0] : undefined);
    const effectiveName = options.name ?? ref.name;
    const effectiveBoardRoot = options.rebindRequest?.boardRoot ?? ref.boardRoot;
    if (ref.mode === 'native' && provider === 'agy' && options.steer === true) {
      throw new Error('--steer is supported only for OMP, Codex, Claude and managed AGY');
    }

    if (ref.mode === 'native') {
      if (isForceHeadless(process.env)) {
        throw new Error(`PERCH_FORCE_HEADLESS is enabled; refusing to reopen native pane for ${ref.id}. Start a new headless managed worker with perch op=start instead.`);
      }
      if (!ref.resumeId && ref.launchTokenOnly === true) {
        throw new Error(`Cannot auto-resume native ${provider ?? 'worker'} session ${ref.id}: only a temporary launch token was recorded (real conversation ID is unavailable). Start a fresh worker with perch op=start and full handoff.`);
      }
      const resumeId = ref.resumeId ?? extractNativeResumeId(provider, ref.id);
      if (!resumeId || !provider || !NATIVE_DEFAULT_PROVIDERS.has(provider)) {
        throw new Error(`Cannot auto-resume native ${provider ?? 'worker'} session ${ref.id}: resumable conversation ID is unavailable. Start a new worker with op=start.`);
      }
      const cwd = ref.cwd || ctx.cwd;
      // 原生 AGY 的恢复提示词在发现新会话 ID 前就需要写入文件；预先签发刷新 token 并在发现后绑定。
      let preMintedAgyToken: string | undefined;
      let agyMessage = message;
      if (provider === 'agy' && effectiveBoardRoot && (options.rebindRequest || ref.boardItem)) {
        try {
          const prior = options.rebindRequest
            ? { item: options.rebindRequest.item, role: options.rebindRequest.role }
            : withBoard(effectiveBoardRoot, store => {
                const b = store.bindingForWorker(ref.id);
                if (!b) return undefined;
                const item = store.snapshot().items.find(entry => entry.id === b.item);
                if (!item || item.state === 'done' || item.state === 'cancelled' || item.state === 'archived') return undefined;
                return { item: b.item, role: b.role };
              }, false);
          if (prior) {
            const socket = await boardBridge.ensure();
            preMintedAgyToken = boardBridge.mint(effectiveBoardRoot, prior.item, prior.role);
            const block = [
              options.rebindRequest ? perchWorkerBoardPrompt(effectiveBoardRoot, prior.item, prior.role) : undefined,
              buildBoardWorkerGuide(perchCommandLine(), socket, preMintedAgyToken, prior.role, prior.item),
            ].filter(Boolean).join('\n\n');
            agyMessage = `${block}\n\n${message}`;
          }
        } catch {
          preMintedAgyToken = undefined;
        }
      }
      let agyPendingSkills: ResolvedWorkerSkills | undefined;
      if (provider === 'agy' && ref.pendingRolePrompt) {
        agyPendingSkills = resolveWorkerSkills({
          config: ref.pendingRolePrompt.config,
          roleCfg: ref.pendingRolePrompt.role,
          skills: ref.pendingRolePrompt.skills,
          cwd,
          env: process.env,
        });
        agyMessage = buildWorkerPrompt(agyMessage, ref.pendingRolePrompt.config, ref.pendingRolePrompt.role, undefined, { resolvedSkills: agyPendingSkills, cwd });
      }
      if (provider === 'agy' && ref.pendingAgyHint) {
        agyMessage = withAgyFirstTurnHint(provider, agyMessage);
      }
      const agyInlinePrompt = provider === 'agy'
        ? `请阅读并严格执行该文件中的完整指令:${stageAgyNativePrompt(uid, agyMessage)}`
        : undefined;
      const discoverMs = resolveNativeDiscoverMs(config);

      const revived = await withNativeLaunchLock(provider, async () => {
        checkOperation(options.operation);
        // Re-check inside lock in case a concurrent send already revived this worker
        const existingLive = [...tasks.values()].find(t => {
          if (t.id === ref.id) return false;
          if (t.mode !== 'native' || t.provider !== provider) return false;
          return extractNativeResumeId(provider, t.id) === resumeId;
        });
        if (existingLive) {
          return { id: existingLive.id, started: { pane: existingLive.pane }, promptAlreadyDelivered: false, alreadyRevived: true };
        }

        // Clean up any dead/stale pane from a crashed live task before finding a stack target
        const staleTask = tasks.get(ref.id);
        if (staleTask?.pane) {
          await closePaneRef(staleTask.pane);
          removePaneFromStack(ref.id);
        }

        const beforeRows = await listProviderSessions(provider, options.signal);
        const beforeIds = new Set(
          beforeRows
            .filter(r => r?.kind === 'session' && r?.send === true && typeof r?.id === 'string')
            .map(r => r.id as string),
        );
        const nativeArgs = ['start', provider];
        if (agyInlinePrompt !== undefined) nativeArgs.push(agyInlinePrompt);
        nativeArgs.push('--native', '--pane', 'right', '--resume', resumeId, '--cwd', cwd, '--json');
        if (config.layout === 'stack') {
          const stackTarget = await findLiveRightStackTarget();
          if (stackTarget) {
            nativeArgs.push('--split', 'down', '--target', stackTarget);
          }
        }
        const nativeResumeModel = resolveAgyResumeModel(ref, provider, config) ?? ref.model;
        if (nativeResumeModel) nativeArgs.push('--model', nativeResumeModel);
        const launchId = provider === 'omp' ? randomBytes(16).toString('hex') : undefined;
        const childEnv = provider === 'omp'
          ? {
              ...process.env,
              PERCH_MANAGED_WORKER: '1',
              PERCH_LAUNCH_ID: launchId!,
              PERCH_WORKER_ROLE: ref.role ?? 'worker',
              PERCH_ALLOW_NESTED_TASK: ref.allowNestedTask ? '1' : '0',
            }
          : process.env;
        checkOperation(options.operation);
        const startedResult = await runPerchCli(nativeArgs, { signal: options.signal, timeoutMs: 45000, env: childEnv });
        if (startedResult.code !== 0) {
          throw new Error(cliErrorMessage(startedResult, `Failed to auto-resume native ${provider} worker ${ref.id}`));
        }
        const started = parseJson(startedResult.stdout) as { provider?: string; mode?: string; pane?: unknown };
        const paneRef = normalizePaneRef(started.pane);
        if (options.operation) options.operation.pane = paneRef;
        if (stopping || (options.operation && options.operation.epoch !== sessionEpoch)) {
          await closePaneRef(paneRef);
          checkOperation(options.operation);
        }

        let discovered: { id: string; launchTokenOnly: boolean; resumeId?: string } | undefined;
        try {
          discovered = await waitForNewNativeSession(provider, beforeIds, discoverMs, options.signal, {
            pane: paneRef, launchId,
            expectedResumeId: resumeId,
            allowTaskId: ref.id,
          });
          if (!discovered) {
            throw new Error(`Auto-resumed native ${provider} pane opened, but no controllable session registered in time (${Math.round(discoverMs / 1000)}s). ${agyInlinePrompt !== undefined ? 'Inline task may be running; pane preserved. Inspect it before retrying or close it explicitly.' : 'Orphan pane closed.'}`);
          }
        } catch (error) {
          if (agyInlinePrompt !== undefined && !stopping && (!options.operation || options.operation.epoch === sessionEpoch)) {
            // 内联恢复可能已执行；保留旧句柄的名额与新窗格，禁止未知结果下重复恢复。
            cancelWatcher(ref.id);
            uncertainWorkers.add(ref.id);
            ensureTask(ref.id, {
              ...ref, ...(effectiveName ? { name: effectiveName } : {}),
              ...(paneRef ? { pane: paneRef } : {}),
              state: 'running', unhandled: false,
              turnSeq: (tasks.get(ref.id)?.turnSeq ?? 0) + 1,
              startedAt: Date.now(), finishedAt: undefined, acknowledgedAt: undefined,
            });
            updatePerchUi(ctx);
          } else await closePaneRef(paneRef);
          throw error;
        }
        const discoveredId = discovered.id;

        if (options.operation) options.operation.id = discoveredId;
        checkOperation(options.operation);
        // Only replace old task/retired entries AFTER discovery succeeds
        cancelWatcher(ref.id);
        if (discoveredId !== ref.id) tasks.delete(ref.id);
        retiredWorkers.delete(ref.id);
        evictRetiredByName(effectiveName);
        removePaneFromStack(ref.id);

        if (paneRef?.backend === 'tern') {
          rightPaneStack.push({ id: paneRef.id, sessionId: discoveredId });
        }
        const rebound = (options.rebindRequest || ref.boardItem)
          ? rebindBoardForRevivedWorker(effectiveBoardRoot, ref.id, discoveredId, options.rebindRequest)
          : undefined;
        if (preMintedAgyToken) {
          if (rebound) boardBridge.bind(preMintedAgyToken, discoveredId, rebound.item);
          else boardBridge.revoke(preMintedAgyToken);
        }
        ensureTask(discoveredId, {
          ...(effectiveName ? { name: effectiveName } : {}),
          ...(ref.role ? { role: ref.role } : {}),
          ...(ref.allowNestedTask ? { allowNestedTask: true } : {}),
          ...(ref.repoRoot ? { repoRoot: ref.repoRoot } : {}),
          ...(ref.writeCwd ? { writeCwd: ref.writeCwd } : {}),
          ...(typeof ref.roleIsWrite === 'boolean' ? { roleIsWrite: ref.roleIsWrite } : {}),
          ...(typeof ref.isWriteRole === 'boolean' ? { isWriteRole: ref.isWriteRole } : {}),
          ...(provider !== 'agy' && ref.pendingRolePrompt ? { pendingRolePrompt: ref.pendingRolePrompt } : {}),
          provider,
          mode: 'native',
          ...(discovered.resumeId ?? resumeId ? { conversationId: discovered.resumeId ?? resumeId, resumeId: discovered.resumeId ?? resumeId, launchTokenOnly: false } : discovered.launchTokenOnly ? { launchTokenOnly: true } : {}),
          ...(ref.model ? { model: ref.model } : {}),
          ...(ref.requestedModel ? { requestedModel: ref.requestedModel } : {}),
          ...(ref.thinkingLevel ? { thinkingLevel: ref.thinkingLevel } : {}),
          cwd,
          ...(paneRef ? { pane: paneRef } : {}),
          boardItem: rebound?.item,
          boardRoot: rebound ? effectiveBoardRoot : undefined,
          state: agyInlinePrompt !== undefined ? 'running' : 'idle',
          unhandled: false,
          ...(agyInlinePrompt !== undefined
            ? { turnSeq: (tasks.get(discoveredId)?.turnSeq ?? 0) + 1, startedAt: Date.now(), finishedAt: undefined, acknowledgedAt: undefined }
            : { finishedAt: undefined, acknowledgedAt: undefined }),
          error: undefined,
          heartbeatCount: 0,
        });
        updatePerchUi(ctx);
        const resolvedConversationId = discovered.resumeId ?? resumeId;
        return { id: discoveredId, started, reboundItem: rebound?.item, reboundRole: rebound?.role, conversationId: resolvedConversationId, promptAlreadyDelivered: agyInlinePrompt !== undefined, alreadyRevived: false };
      });

      checkOperation(options.operation);
      if (revived.promptAlreadyDelivered) {
        if (options.notify || options.monitor) startWatcher(revived.id, options.heartbeatMs, options.notify);
        return {
          id: revived.id,
          ...(revived.id !== ref.id ? { previousId: ref.id } : {}),
          ...(effectiveName ? { name: effectiveName } : {}),
          ...(ref.role ? { role: ref.role } : {}),
          ...(revived.conversationId ? { conversationId: revived.conversationId } : {}),
          ...(revived.reboundItem ? { boardItem: revived.reboundItem } : {}),
          ...skillReceiptMeta(agyPendingSkills),
          provider,
          mode: 'native',
          pane: revived.started.pane,
          autoResumed: true,
          accepted: true,
          notify: options.notify,
        };
      }

      let nativeMessage = message;
      if (revived.reboundItem && effectiveBoardRoot) {
        const refreshed = await refreshBoardAccessForWorker(
          effectiveBoardRoot,
          revived.id,
          revived.reboundItem,
          revived.reboundRole ?? 'execute',
          Boolean(options.rebindRequest),
        );
        if (refreshed) nativeMessage = `${refreshed}\n\n${message}`;
      }
      const delivered = await deliverPrompt(revived.id, nativeMessage, {
        operation: options.operation, monitor: options.monitor,
        signal: options.signal,
        notify: options.notify,
        heartbeatMs: options.heartbeatMs,
        name: effectiveName,
        steer: options.steer,
      });
      return {
        id: revived.id,
        ...(revived.id !== ref.id ? { previousId: ref.id } : {}),
        ...(effectiveName ? { name: effectiveName } : {}),
        ...(ref.role ? { role: ref.role } : {}),
        ...(revived.conversationId ? { conversationId: revived.conversationId } : {}),
        ...(revived.reboundItem ? { boardItem: revived.reboundItem } : {}),
        provider,
        mode: 'native',
        pane: revived.started.pane,
        autoResumed: true,
        ...delivered,
      };
    }

    // Managed worker auto-resume via `perch resume <id> --json`
    const resumeModel = resolveAgyResumeModel(ref, provider, config);
    const resumed = await resumeManagedWorker(ref.id, options.signal, options.operation, resumeModel);
    const targetId = resumed.id;
    const managedConversationId = resumed.conversationId ?? ref.conversationId;
    retiredWorkers.delete(ref.id);
    retiredWorkers.delete(targetId);
    evictRetiredByName(effectiveName);
    ownedSessions.add(targetId);
    const rebound = (options.rebindRequest || ref.boardItem)
      ? rebindBoardForRevivedWorker(effectiveBoardRoot, ref.id, targetId, options.rebindRequest)
      : undefined;
    if (!tasks.has(targetId)) ensureTask(targetId, {
      ...(effectiveName ? { name: effectiveName } : {}),
      ...(ref.role ? { role: ref.role } : {}),
      ...(ref.allowNestedTask ? { allowNestedTask: true } : {}),
      ...(ref.repoRoot ? { repoRoot: ref.repoRoot } : {}),
      ...(ref.writeCwd ? { writeCwd: ref.writeCwd } : {}),
      ...(typeof ref.roleIsWrite === 'boolean' ? { roleIsWrite: ref.roleIsWrite } : {}),
      ...(typeof ref.isWriteRole === 'boolean' ? { isWriteRole: ref.isWriteRole } : {}),
      ...(ref.pendingRolePrompt ? { pendingRolePrompt: ref.pendingRolePrompt } : {}),
      provider: resumed?.provider ?? provider,
      mode: 'managed',
      ...(managedPids.get(targetId) !== undefined ? { pid: managedPids.get(targetId) } : {}),
      ...(managedConversationId ? { conversationId: managedConversationId } : {}),
      ...(ref.model ? { model: ref.model } : {}),
      ...(ref.requestedModel ? { requestedModel: ref.requestedModel } : {}),
      ...(ref.thinkingLevel ? { thinkingLevel: ref.thinkingLevel } : {}),
      ...(ref.cwd ? { cwd: ref.cwd } : {}),
      boardItem: rebound?.item,
      boardRoot: rebound ? effectiveBoardRoot : undefined,
      state: 'idle',
      unhandled: false,
      finishedAt: undefined,
      acknowledgedAt: undefined,
      error: undefined,
    });
    else if (rebound || managedConversationId) {
      ensureTask(targetId, {
        ...(rebound ? { boardItem: rebound.item, boardRoot: effectiveBoardRoot } : {}),
        ...(managedConversationId ? { conversationId: managedConversationId } : {}),
      });
    }
    updatePerchUi(ctx);
    let managedMessage = message;
    if (rebound && effectiveBoardRoot) {
      const refreshed = await refreshBoardAccessForWorker(
        effectiveBoardRoot,
        targetId,
        rebound.item,
        rebound.role,
        Boolean(options.rebindRequest),
      );
      if (refreshed) managedMessage = `${refreshed}\n\n${message}`;
    }
    const delivered = await deliverPrompt(targetId, managedMessage, {
      operation: options.operation, monitor: options.monitor,
      signal: options.signal,
      notify: options.notify,
      heartbeatMs: options.heartbeatMs,
      name: effectiveName,
      steer: options.steer,
    });
    return {
      id: targetId,
      ...(targetId !== ref.id ? { previousId: ref.id } : {}),
      ...(effectiveName ? { name: effectiveName } : {}),
      ...(ref.role ? { role: ref.role } : {}),
      ...(managedConversationId ? { conversationId: managedConversationId } : {}),
      ...(rebound?.item ? { boardItem: rebound.item } : {}),
      mode: 'managed',
      autoResumed: true,
      ...delivered,
    };
  }

  // 校验本地是否持有与目标 ID 匹配的托管启动代际，避免缺失代际时盲调 CLI close 误杀同 ID 替换或复用 PID 进程。
  function hasManagedGeneration(id: string): boolean {
    const identity = managedIdentities.get(id);
    return !!identity && identity.id === id && typeof identity.generation === 'string' && identity.generation.length > 0;
  }

  type CloseWorkerResult = {
    id: string;
    closed: boolean;
    detached?: boolean;
    closeConfirmed?: boolean;
    reason?: 'generation_unavailable' | 'close_outcome_unknown';
    closeReason?: string;
    pane?: PaneRef;
    paneClosed?: boolean;
    boardHandoff?: { item: string; role: 'execute' | 'review'; state: string; assignee: string };
    queuedNotDelivered?: number;
    warning?: string;
    note?: string;
  };

  function parsePositivePid(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }

  function pidFromOmpGeneration(generation: string | undefined): number | undefined {
    const match = generation ? /^omp:(\d+):[a-f0-9]{32}$/.exec(generation) : null;
    if (!match) return undefined;
    const parsed = Number(match[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  function extractRecordedWorkerPid(id: string): number | undefined {
    const taskPid = parsePositivePid(tasks.get(id)?.pid);
    if (taskPid !== undefined) return taskPid;
    const managedPid = parsePositivePid(managedPids.get(id));
    if (managedPid !== undefined) return managedPid;
    const observedPid = parsePositivePid(closeObservations.get(workerKey(id))?.pid);
    if (observedPid !== undefined) return observedPid;
    return pidFromOmpGeneration(managedIdentities.get(id)?.generation);
  }

  function isPidConfirmedExited(pid: number | undefined): boolean {
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
    }
  }

  function isManagedEndpointAbsent(id: string, provider: string | undefined, pid: number): boolean {
    const inferred = provider ?? (id.includes(':') ? id.split(':', 1)[0] : undefined);
    const colonIdx = id.indexOf(':');
    const rawId = colonIdx >= 0 ? id.slice(colonIdx + 1) : '';
    if (!inferred || !rawId || rawId.includes('/') || rawId.includes('\\') || rawId === '.' || rawId === '..') return false;
    if (inferred === 'omp') {
      const dir = `/tmp/agent-session-${uid}`;
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
      }
      const pattern = new RegExp(`^${pid}-[a-f0-9]{32}\\.sock$`);
      return !names.some(entry => pattern.test(entry));
    }
    let socketFile: string;
    if (inferred === 'agy') {
      const hash = createHash('sha256').update(resolve(homedir())).digest('hex').slice(0, 12);
      socketFile = join('/tmp', `agent-session-agy-${uid}-${hash}`, `${rawId}.sock`);
    } else if (inferred === 'claude') {
      socketFile = join(`/tmp/agent-session-claude-${uid}`, `${rawId}.sock`);
    } else if (inferred === 'codex') {
      const codexHome = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
      const hash = createHash('sha256').update(codexHome).digest('hex').slice(0, 12);
      socketFile = join('/tmp', `agent-session-codex-${uid}-${hash}`, `${rawId}.sock`);
    } else {
      return false;
    }
    try {
      lstatSync(socketFile);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return code === 'ENOENT' || code === 'ENOTDIR';
    }
  }

  // 只有当原记录 PID 已确认不可达（ESRCH）且对应托管 socket/endpoint 已不存在时，才可认定真实进程已退出；记录无 PID 时绝不推定退出。
  function isManagedWorkerConfirmedExited(id: string, provider?: string): boolean {
    const task = tasks.get(id);
    if (task?.pane || task?.mode === 'native') return false;
    const pid = extractRecordedWorkerPid(id);
    if (!isPidConfirmedExited(pid)) return false;
    return isManagedEndpointAbsent(id, provider ?? task?.provider, pid!);
  }

  function hasActiveBoardBinding(id: string, boardRoot?: string, ctx?: ExtensionContext): boolean {
    const roots = new Set<string>();
    if (boardRoot) roots.add(boardRoot);
    const activeRoot = safeSessionFile(ctx ?? current);
    if (activeRoot) roots.add(activeRoot);
    for (const root of ownedBoardRoots) roots.add(root);
    for (const root of roots) {
      try {
        const binding = withBoard(root, store => store.bindingForWorker(id), false);
        if (binding) return true;
      } catch {}
    }
    return false;
  }

  // 统一清理单个或多个 worker 的全部本地追踪、等待队列、事件缓冲、轮询计数与临时看板授权。
  function cleanupTrackedWorkerTargets(
    targets: Iterable<string>,
    options?: {
      retire?: boolean;
      retireOptions?: { detached?: boolean; detachReason?: string };
      releaseBoard?: { closeReason?: string };
    },
  ): { droppedQueued: number; retiredIds: Set<string> } {
    let droppedQueued = 0;
    const retiredIds = new Set<string>();
    for (const target of new Set(targets)) {
      const tracked = tasks.get(target);
      if (tracked?.queuedMessage) {
        droppedQueued += 1;
        tracked.queuedMessage = undefined;
      }
      cancelWatcher(target);
      ownedSessions.delete(target);
      pendingEvents.delete(target);
      for (const pollKey of turnPollCounts.keys()) {
        if (pollKey.startsWith(`wait:${target}:`) || pollKey.startsWith(`history:${target}:`)) turnPollCounts.delete(pollKey);
      }
      tasks.delete(target);
      uncertainWorkers.delete(target);
      uncertainCloses.delete(target);
      managedIdentities.delete(target);
      managedPids.delete(target);
      closeObservations.delete(workerKey(target));
      removePaneFromStack(target);
      if (tracked && options?.retire !== false) {
        retireTask(tracked, options?.retireOptions);
        retiredIds.add(target);
      }
      if (tracked?.boardRoot && options?.releaseBoard) {
        try {
          withBoard(
            tracked.boardRoot,
            store => store.releaseWorker(
              target,
              options.releaseBoard!.closeReason ? `Perch worker closed (${options.releaseBoard!.closeReason}).` : 'Perch worker closed.',
              name,
            ),
            false,
          );
        } catch {}
      }
      const grant = unidentifiedBoardGrants.get(target);
      if (grant) boardBridge.revoke(grant);
      unidentifiedBoardGrants.delete(target);
    }
    if (pendingEvents.size === 0 && notificationTimer !== undefined) {
      clearTimeout(notificationTimer);
      notificationTimer = undefined;
    }
    return { droppedQueued, retiredIds };
  }

  // 查询目标会话当前真实存活状态与代际，用于 close 遭遇瞬态竞态/uncertainCloses 时的安全核验与收敛。
  async function probeLiveCloseState(
    id: string,
    provider: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ ok: true; row?: Record<string, unknown>; generation?: string; confirmedExited: boolean } | { ok: false }> {
    const inferred = provider ?? (id.includes(':') ? id.split(':', 1)[0] : undefined);
    const args = inferred && PROVIDERS.has(inferred)
      ? ['list', '--provider', inferred, '--json']
      : ['list', '--json'];
    try {
      const res = await runPerchCli(args, { signal, timeoutMs: 10000, env: { ...process.env, PERCH_INCLUDE_IDENTITIES: '1' } });
      if (res.code !== 0) return { ok: false };
      const rows = parseJson(res.stdout);
      if (!Array.isArray(rows)) return { ok: false };
      const row = (rows as Array<Record<string, unknown>>).find(entry => entry?.id === id);
      const identity = row?._identity as { id?: unknown; generation?: unknown } | undefined;
      const generation = identity?.id === id && typeof identity.generation === 'string' ? identity.generation : undefined;
      // list 缺行可能源于桥接卡死/超时静默丢行；必须叠加真实 PID 不可达（ESRCH）与托管 endpoint 不存在才可判已退出。
      const confirmedExited = !row && isManagedWorkerConfirmedExited(id, inferred);
      return { ok: true, row, generation, confirmedExited };
    } catch {
      return { ok: false };
    }
  }

  // 遇到不可恢复的关闭态（代际缺失或关闭结果未知）时执行幂等脱管：安全释放本地追踪与并发槽位，保留看板归属不误释放，并提示人工核查孤儿进程/窗格。
  function detachTrackedWorker(
    id: string,
    targets: Iterable<string>,
    reason: 'generation_unavailable' | 'close_outcome_unknown',
    detail: string,
    pane?: PaneRef,
    closeReason?: string,
  ): CloseWorkerResult {
    const { droppedQueued, retiredIds } = cleanupTrackedWorkerTargets([id, ...targets], {
      retire: true,
      retireOptions: { detached: true, detachReason: reason },
    });
    if (!retiredIds.has(id)) {
      retiredWorkers.set(id, {
        id,
        provider: id.includes(':') ? id.split(':', 1)[0] : undefined,
        mode: pane || id.startsWith('agy:native-') ? 'native' : 'managed',
        detached: true,
        detachReason: reason,
        retiredAt: Date.now(),
      });
    }
    updatePerchUi();
    const paneHint = pane ? ` Orphan pane ${pane.backend}:${pane.id} may still be open — close it manually if needed.` : ' If an orphan process or pane remains, inspect and close it manually.';
    return {
      id,
      closed: true,
      detached: true,
      closeConfirmed: false,
      reason,
      ...(closeReason ? { closeReason } : {}),
      ...(pane ? { pane, paneClosed: false } : {}),
      ...(droppedQueued > 0 ? { queuedNotDelivered: droppedQueued } : {}),
      warning: `Worker ${id} was detached from perch tracking and its concurrency slot was released (${detail}). Do not retry perch op=close.${paneHint}`,
      ...(droppedQueued > 0 ? { note: `${droppedQueued} queued follow-up(s) cleared and not delivered because the worker was detached.` } : {}),
    };
  }

  async function closeTrackedWorker(
    id: string,
    signal?: AbortSignal,
    options?: { force?: boolean; boardHandoff?: string; closeReason?: string },
  ): Promise<CloseWorkerResult> {
    const closeReason = options?.closeReason?.trim() || undefined;
    const key = workerKey(id);
    if ([...closingWorkers].some(target => workerKey(target) === key)) throw new Error(`Worker ${id} is already closing.`);
    if ([...pendingHandoffTargets].some(target => workerKey(target) === key)) {
      throw new Error(`Cannot close worker ${id} while it is an active boardHandoff target.`);
    }
    const existingRetired = retiredWorkers.get(id);
    const pending = [...workerOperations].filter(op => workerKey(op.id ?? '') === key || workerKey(op.originId ?? '') === key);
    if (pending.some(op => op.originId && op.originId !== id)) throw new Error('Native worker identity changed; inspect the current handle before closing.');
    const epoch = sessionEpoch;
    // 在进入任何异步核验（含 probeLiveCloseState）之前先登记 closingWorkers 屏障，阻止并发 op=close 绕过抢先 detach 丢失 boardHandoff。
    closingWorkers.add(id);
    let attempted = false;
    let lockedHandoffTarget: string | undefined;
    try {
      let verifiedAlreadyExited = false;
      if ([...uncertainCloses].some(target => workerKey(target) === key) && !closeObservations.get(key)?.retry) {
        if (options?.boardHandoff !== undefined) {
          const uncertainTask = tasks.get(id);
          const probe = !uncertainTask?.pane ? await probeLiveCloseState(id, uncertainTask?.provider, signal) : { ok: false as const };
          if (stopping || epoch !== sessionEpoch) throw new Error('Perch session changed during close.');
          const expectedGen = managedIdentities.get(id)?.generation;
          if (probe.ok && probe.confirmedExited) {
            // 原记录 PID 已确认不可达且托管 endpoint 不存在：清除未知态并继续安全完成 boardHandoff 与收尾。
            uncertainCloses.delete(id);
            closeObservations.delete(key);
            verifiedAlreadyExited = true;
          } else if (probe.ok && probe.row && expectedGen && probe.generation === expectedGen && options.force === true) {
            // 同一受信任原始代际仍存活且调用方显式 force=true：允许重试带代际保护的关闭。
            closeObservations.set(key, { generation: expectedGen, retry: true });
          } else {
            throw new Error(`Close outcome for ${id} is unknown; inspect new worker state before retrying.`);
          }
        } else {
          const uncertainTask = tasks.get(id);
          return detachTrackedWorker(
            id,
            pending.flatMap(op => op.id ? [op.id] : []),
            'close_outcome_unknown',
            `Close outcome for ${id} is unknown`,
            uncertainTask?.pane,
            closeReason,
          );
        }
      }
      let handoffTarget: { kind: 'director' } | { kind: 'worker'; id: string } | undefined;
      if (options?.boardHandoff !== undefined) {
        const rawHandoff = options.boardHandoff.trim();
        if (!rawHandoff) throw new Error('boardHandoff must be "director" or a live worker ID/name.');
        if (rawHandoff === 'director') {
          handoffTarget = { kind: 'director' };
        } else {
          const resolvedHandoff = resolveWorkerTarget(rawHandoff);
          if (!resolvedHandoff.task || resolvedHandoff.id === id
            || [...closingWorkers].some(target => workerKey(target) === workerKey(resolvedHandoff.id))) {
            throw new Error(`Invalid boardHandoff target "${options.boardHandoff}": specify "director" or another live worker ID/name.`);
          }
          handoffTarget = { kind: 'worker', id: resolvedHandoff.id };
        }
      }
      if (!tasks.has(id) && existingRetired && !pending.length && !uncertainWorkers.has(id) && !uncertainCloses.has(id)) {
        return existingRetired.detached
          ? {
              id,
              closed: true,
              detached: true,
              closeConfirmed: false,
              ...(existingRetired.detachReason === 'generation_unavailable' || existingRetired.detachReason === 'close_outcome_unknown'
                ? { reason: existingRetired.detachReason }
                : {}),
              ...(closeReason ? { closeReason } : {}),
              note: `Worker ${id} is already detached from perch tracking.`,
            }
          : { id, closed: true, ...(closeReason ? { closeReason } : {}) };
      }
      // 缺失启动代际且无在途启动/恢复时直接幂等脱管，既守住不误杀复用 PID 的边界，也避免主控死循环重试 close。
      const preTask = tasks.get(id);
      if (!verifiedAlreadyExited && !pending.length && !preTask?.pane && (ownedSessions.has(id) || preTask?.mode === 'managed') && !hasManagedGeneration(id)) {
        if (handoffTarget) {
          throw new Error(`Managed worker generation is unavailable for ${id}; cannot perform boardHandoff safely.`);
        }
        return detachTrackedWorker(id, [], 'generation_unavailable', 'Managed worker generation is unavailable', undefined, closeReason);
      }
      // 在取消 watcher 或改动任务前完成只读交接预检，预检失败时保持原 watcher 与排队消息完好无损。
      if (handoffTarget && preTask?.boardRoot) {
        const targetAssignee = handoffTarget.kind === 'director' ? 'director' : handoffTarget.id;
        withBoard(preTask.boardRoot, store => store.validateHandoffWorker(id, targetAssignee, name), false);
      }
      // 先占位再查询，防止查询期间另一条关闭或发送路径越过屏障。
      if (!verifiedAlreadyExited && !options?.force && !pending.length) {
        const live = await readLiveWorkerInfo(id, tasks.get(id)?.provider, signal);
        if (live?.status === 'running') throw new Error(`Worker ${id} is still running (liveStatus: running); inspect it with op=history or op=wait, or pass force=true to close it.`);
      }
      // 进入实际关闭前同步锁定交接目标，阻止并发 close 提前关闭目标 worker。
      if (handoffTarget?.kind === 'worker') {
        const targetKey = workerKey(handoffTarget.id);
        if (!tasks.has(handoffTarget.id) || [...closingWorkers].some(target => workerKey(target) === targetKey)) {
          throw new Error(`Invalid boardHandoff target "${options?.boardHandoff}": target worker is closing or no longer live.`);
        }
        pendingHandoffTargets.add(handoffTarget.id);
        lockedHandoffTarget = handoffTarget.id;
      }
      for (const operation of pending) operation.closed = true;
      cancelWatcher(id);
      // 1. 等待启动/恢复回执确定身份，以及已连接的 board 请求（如 submit）落库，禁止其继续发消息。
      await Promise.all(pending.map(operation => operation.done));
      await boardBridge.drain();
      if (stopping || epoch !== sessionEpoch) throw new Error('Perch session changed during close.');
      const task = tasks.get(id);
      // 1b. 排空在途 board 写入后复核只读预检，绝不提前提交写入。
      if (handoffTarget && task?.boardRoot) {
        const targetAssignee = handoffTarget.kind === 'director' ? 'director' : handoffTarget.id;
        withBoard(task.boardRoot, store => store.validateHandoffWorker(id, targetAssignee, name), false);
      }
      const pane = pending.find(operation => operation.pane)?.pane ?? task?.pane;
      let paneClosed: boolean | undefined;
      if (verifiedAlreadyExited) {
        attempted = false;
      } else if (pane) {
        attempted = true;
        paneClosed = await closePaneRef(pane);
        if (!paneClosed) {
          if (handoffTarget) throw new Error(`Close outcome for ${id} is unknown; inspect the pane before retrying.`);
          attempted = false;
          return detachTrackedWorker(
            id,
            pending.flatMap(op => op.id ? [op.id] : []),
            'close_outcome_unknown',
            `Close outcome for ${id} is unknown`,
            pane,
            closeReason,
          );
        }
      } else {
        const isOwnedManaged = ownedSessions.has(id) || task?.mode === 'managed';
        if (isOwnedManaged && !hasManagedGeneration(id)) {
          if (handoffTarget) {
            throw new Error(`Managed worker generation is unavailable for ${id}; cannot perform boardHandoff safely.`);
          }
          return detachTrackedWorker(
            id,
            pending.flatMap(op => op.id ? [op.id] : []),
            'generation_unavailable',
            'Managed worker generation is unavailable',
            undefined,
            closeReason,
          );
        }
        const args = managedCloseArgs(id, managedIdentities.get(id), options?.force === true, isOwnedManaged);
        attempted = true;
        const result = await runPerchCli(args, { signal, timeoutMs: 15000 });
        let receipt: { id?: string; closed?: boolean } | undefined;
        try { receipt = parseJson(result.stdout) as typeof receipt; } catch {}
        if (result.code !== 0 || receipt?.id !== id || receipt?.closed !== true) {
          const detail = cliErrorMessage(result, 'Close was not confirmed');
          // 外部事件（如 irc:incoming）在预检与 CLI close 间唤醒 worker 导致 CLI 前置拒关时，未触发终止且绝不毒化 uncertainCloses。
          if (!options?.force && STILL_RUNNING_CLOSE_RE.test(detail)) {
            attempted = false;
            throw new Error(`Worker ${id} is still running (woke up before close); inspect it with op=history or op=wait, or pass force=true to close it.`);
          }
          // 若 CLI 反馈会话已不在列表且复核原记录 PID 不可达及托管 endpoint 不存在，按正常关闭收敛而非毒化未知关闭态。
          if (!GENERATION_MISMATCH_RE.test(detail) && SESSION_GONE_CLOSE_RE.test(detail)) {
            const probe = await probeLiveCloseState(id, task?.provider, signal);
            if (probe.ok && probe.confirmedExited) {
              attempted = false;
            } else {
              if (handoffTarget) {
                throw new Error(`Close outcome for ${id} is unknown; inspect the worker before retrying. ${detail}`);
              }
              attempted = false;
              return detachTrackedWorker(
                id,
                pending.flatMap(op => op.id ? [op.id] : []),
                'close_outcome_unknown',
                `Close outcome for ${id} is unknown: ${detail}`,
                undefined,
                closeReason,
              );
            }
          } else {
            if (handoffTarget) {
              throw new Error(`Close outcome for ${id} is unknown; inspect the worker before retrying. ${detail}`);
            }
            attempted = false;
            return detachTrackedWorker(
              id,
              pending.flatMap(op => op.id ? [op.id] : []),
              'close_outcome_unknown',
              `Close outcome for ${id} is unknown: ${detail}`,
              undefined,
              closeReason,
            );
          }
        }
      }
      // 底层关闭已确认成功，后续仅做交接提交与本地清理，不再误标 uncertainCloses。
      attempted = false;
      if (stopping || epoch !== sessionEpoch) throw new Error('Perch session changed during close.');
      // 2. 只有确认关闭并排空在途 board 写入后才提交 boardHandoff、撤销旧授权并释放账本/名额。
      await boardBridge.drain();
      let handoffReceipt: { item: string; role: 'execute' | 'review'; state: string; assignee: string } | undefined;
      let handoffError: Error | undefined;
      const primaryTask = tasks.get(id);
      if (handoffTarget && primaryTask?.boardRoot) {
        const targetAssignee = handoffTarget.kind === 'director' ? 'director' : handoffTarget.id;
        if (handoffTarget.kind === 'worker' && !tasks.has(handoffTarget.id)) {
          handoffError = new Error(`Worker ${id} closed, but boardHandoff to "${handoffTarget.id}" failed because target worker is no longer live; board ownership was preserved.`);
        } else {
          try {
            handoffReceipt = withBoard(
              primaryTask.boardRoot,
              store => store.handoffWorker(id, targetAssignee, `Worker ${id} closed with boardHandoff=${targetAssignee}${closeReason ? ` (${closeReason})` : ''}.`, name),
              false,
            );
          } catch (err) {
            handoffError = new Error(`Worker ${id} closed, but boardHandoff to "${targetAssignee}" failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (handoffReceipt) {
          boardBridge.revokeWorker(id);
          if (handoffTarget.kind === 'worker') {
            const destTask = tasks.get(handoffTarget.id);
            const refreshedGuide = await refreshBoardAccessForWorker(
              primaryTask.boardRoot,
              handoffTarget.id,
              handoffReceipt.item,
              handoffReceipt.role,
              true,
            );
            if (destTask) {
              destTask.boardItem = handoffReceipt.item;
              destTask.boardRoot = primaryTask.boardRoot;
              if (refreshedGuide) {
                if (destTask.pendingRolePrompt) {
                  destTask.pendingRolePrompt.boardContext = refreshedGuide;
                  destTask.pendingRolePrompt.boardRole = handoffReceipt.role;
                } else {
                  destTask.pendingBoardGuide = refreshedGuide;
                }
              }
            }
          }
          primaryTask.boardItem = undefined;
        }
      }
      // 交接失败时严禁静默退化为普通 releaseWorker，保留原看板归属并显式抛错。
      const { droppedQueued } = cleanupTrackedWorkerTargets([id, ...pending.flatMap(op => op.id ? [op.id] : [])], {
        retire: true,
        ...(!handoffError ? { releaseBoard: { closeReason } } : {}),
      });
      updatePerchUi();
      if (handoffError) throw handoffError;
      return {
        id,
        closed: true,
        ...(closeReason ? { closeReason } : {}),
        ...(paneClosed !== undefined ? { paneClosed } : {}),
        ...(handoffReceipt ? { boardHandoff: handoffReceipt } : {}),
        ...(droppedQueued > 0 ? { queuedNotDelivered: droppedQueued, note: `${droppedQueued} queued follow-up(s) cleared and not delivered because the worker was closed.` } : {}),
      };
    } catch (error) {
      if (attempted) {
        uncertainCloses.add(id);
        closeObservations.set(key, { generation: managedIdentities.get(id)?.generation, retry: false });
      }
      throw error;
    } finally {
      if (lockedHandoffTarget) pendingHandoffTargets.delete(lockedHandoffTarget);
      closingWorkers.delete(id);
    }
  }

  async function ensureToolActiveInVibe(ctx: ExtensionContext) {
    if (isManagedWorker || isSubAgent(ctx)) return;
    const anyCtx = ctx as unknown as {
      sessionModes?: { getState?: () => { vibe?: { status?: string } } };
    };
    if (anyCtx.sessionModes?.getState?.()?.vibe?.status !== 'active') return;
    if (typeof anyPi.getActiveTools !== 'function' || typeof anyPi.setActiveTools !== 'function') return;
    const active = anyPi.getActiveTools();
    const toAdd = ['perch', 'board'].filter(tool => !active.includes(tool));
    if (toAdd.length) await anyPi.setActiveTools([...new Set([...active, ...toAdd])]);
  }

  // 将直接启动的岗位绑定到首个顶层 TUI 会话；恢复时只读取该会话自己的最后一条记录。
  function activate(ctx: ExtensionContext) {
    current = ctx;
    identity = randomBytes(16).toString('hex');
    if (ctx.mode !== 'tui' || isSubAgent(ctx) || isManagedWorker) { nativeRole = undefined; return; }
    const sessionId = ctx.sessionManager.getSessionId();
    if (blockedNativeRoleSession !== undefined && blockedNativeRoleSession === sessionId) { nativeRole = { sessionId, invalid: true }; return; }
    const bootstrap = nativeRoleBootstrap;
    nativeRoleBootstrap = undefined;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (bootstrap) {
      const role = bootstrap.role ? loadPerchConfig({ cwd: ctx.cwd }).roles[bootstrap.role] : undefined;
      if (!uuid.test(sessionId) || !/^[a-f0-9]{32}$/.test(bootstrap.launchId ?? '') || role?.provider !== 'omp' || typeof anyPi.appendEntry !== 'function') {
        blockedNativeRoleSession = sessionId;
        nativeRole = { sessionId, invalid: true };
        return;
      }
      if (bootstrap.resume) {
        try {
          const branch = ctx.sessionManager.getBranch();
          const marker = [...branch].reverse().find((entry: { type?: string; customType?: string; data?: { sessionId?: string } }) => entry.type === 'custom' && entry.customType === 'perch-native-role' && entry.data?.sessionId === sessionId) as { data?: { role?: string; state?: string } } | undefined;
          const restored = pendingNativeRole(branch, sessionId);
          if (!marker || marker.data?.role !== bootstrap.role || restored?.invalid || (marker.data?.state !== 'consumed' && !restored)) throw new Error('Native role history is unavailable');
          nativeRole = restored;
        } catch { blockedNativeRoleSession = sessionId; nativeRole = { sessionId, invalid: true }; }
        return;
      }
      try {
        anyPi.appendEntry('perch-native-role', { sessionId, launchId: bootstrap.launchId, role: bootstrap.role, state: 'pending' });
        nativeRole = { sessionId, launchId: bootstrap.launchId, role: bootstrap.role };
      } catch { blockedNativeRoleSession = sessionId; nativeRole = { sessionId, invalid: true }; }
      return;
    }
    try { nativeRole = pendingNativeRole(ctx.sessionManager.getBranch(), sessionId); }
    catch { nativeRole = { sessionId, invalid: true }; }
  }
  function pause() { current = undefined; identity = ''; }
  async function pauseAndDrain() {
    sessionEpoch++;
    readFingerprints.clear();
    turnPollCounts.clear();
    clearTimeout(notificationTimer);
    notificationTimer = undefined;
    pendingEvents.clear();
    pendingLedgerAck = undefined;
    cancelAllWatchers();
    for (const read of terminalReads.values()) read.controller.abort();
    terminalReads.clear();
    for (const controller of reviewControllers) controller.abort();
    reviewControllers.clear();
    pause();
    await Promise.allSettled(admissions);
  }

  // ---- Role reviewers: perch.roles.<name>.reviewMode = turn | agent-end ----
  function assistantText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .flatMap(part => part && typeof part === 'object' && (part as { type?: string }).type === 'text' && typeof (part as { text?: unknown }).text === 'string'
        ? [(part as { text: string }).text] : [])
      .join('\n');
  }

  async function runRoleReview(ctx: ExtensionContext, config: PerchModeConfig, role: PerchRoleConfig, replyText: string, epoch: number) {
    const controller = new AbortController();
    reviewControllers.add(controller);
    try {
      const sessionFile = role.reviewSessionFile ? safeSessionFile(ctx) : undefined;
      const prompt = [
        `[Perch review request — role: ${role.name}${role.label ? ` / ${role.label}` : ''}]`,
        ...(role.capabilities ? [`Role capabilities: ${role.capabilities}`] : []),
        ...(role.constraints ? [`Constraints: ${role.constraints}`] : []),
        ...(role.promptPrefix ? [role.promptPrefix] : []),
        ...(role.reviewPrompt ? [`Review criteria:\n${role.reviewPrompt}`] : []),
        'If no follow-up to the director is needed, reply with exactly: OK',
        ...(sessionFile ? ['', '[Session file]', sessionFile] : []),
        '',
        '[User request]',
        clipText(lastUserPrompt || '(unavailable)', 2000).text,
        '',
        '[Director reply]',
        clipText(replyText, 12000).text,
      ].join('\n');

      const send = (target: string) => runPerchCli(['send', target, '--stdin', '--json'], { input: prompt, signal: controller.signal, timeoutMs: 120000 });
      let id = roleReviewers.get(role.name);
      let sent = id ? await send(id) : undefined;
      if (!id || !sent || sent.code !== 0) {
        const args = ['start', role.provider, '--cwd', ctx.cwd, '--json'];
        if (role.model) args.push('--model', role.model);
        const started = await runPerchCli(args, {
          signal: controller.signal,
          timeoutMs: 45000,
          env: {
            ...process.env,
            PERCH_RETURN_IDENTITY: '1',
            ...(role.provider === 'omp' ? { PERCH_WORKER_ROLE: role.name, PERCH_ALLOW_NESTED_TASK: '0' } : {}),
          },
        });
        if (started.code !== 0) throw new Error(cliErrorMessage(started, 'review session start failed'));
        const parsed = parseJson(started.stdout) as { id?: string; _identity?: { id?: string; generation?: string } } | undefined;
        if (!parsed?.id) throw new Error('review session start did not return an ID');
        id = parsed.id;
        if (parsed._identity?.id === id && typeof parsed._identity.generation === 'string' && parsed._identity.generation) {
          managedIdentities.set(id, { id, generation: parsed._identity.generation });
        } else managedIdentities.delete(id);
        roleReviewers.set(role.name, id);
        ownedSessions.add(id);
        sent = await send(id);
        if (sent.code !== 0) throw new Error(cliErrorMessage(sent, 'review send failed'));
      }
      const waited = await runPerchCli(['wait', id, '--json'], { signal: controller.signal, timeoutMs: 600000 });
      let status: string | undefined;
      try { status = (parseJson(waited.stdout) as { status?: string } | undefined)?.status; } catch {}
      if (stopping || controller.signal.aborted || epoch !== sessionEpoch || (status !== undefined && status !== 'completed')) return;
      const reply = (await readLatestAssistantReply(id, controller.signal, 5000))?.trim();
      if (stopping || controller.signal.aborted || epoch !== sessionEpoch) return;
      if (!reply || /^OK[.!。]?$/i.test(reply)) return;
      reviewSkipNext = true;
      const clipped = clipText(reply, MAX_NOTIFICATION_CHARS);
      pushAgentEvent('perch-review-note', [
        `[Perch review: ${role.name}] (${role.reviewMode})`,
        clipped.text,
      ].join('\n'), { role: role.name, mode: role.reviewMode, reviewer: id });
    } catch (error) {
      if (stopping || controller.signal.aborted) return;
      const warning = `Perch review by ${role.name} failed: ${error instanceof Error ? error.message : String(error)}`;
      if (!warnedPromptMessages.has(warning)) {
        warnedPromptMessages.add(warning);
        ctx.ui?.notify?.(warning, 'warning');
      }
    } finally {
      reviewControllers.delete(controller);
    }
  }

  async function maybeReviewReply(ctx: ExtensionContext, mode: 'turn' | 'agent-end', replyText: string) {
    if (stopping || !perchModeEnabled || isManagedWorker || isSubAgent(ctx)) return;
    const text = replyText.trim();
    if (!text) return;
    const config = loadPerchConfig({ cwd: ctx.cwd });
    const roles = Object.values(config.roles).filter(role => role.reviewMode === mode);
    if (!roles.length) return;
    if (reviewSkipNext) {
      // This reply answers a review note; do not review the revision again.
      reviewSkipNext = false;
      return;
    }
    const epoch = sessionEpoch;
    for (const role of roles) {
      if (text.length < (role.reviewMinChars ?? 0)) continue;
      if (reviewsInFlight.has(role.name)) continue;
      const hash = createHash('sha256').update(`${role.name}\0${text}`).digest('hex');
      if (lastReviewedHash.get(role.name) === hash) continue;
      lastReviewedHash.set(role.name, hash);
      reviewsInFlight.add(role.name);
      void runRoleReview(ctx, config, role, text, epoch).finally(() => reviewsInFlight.delete(role.name));
    }
  }

  pi.registerCommand('perch-reconnect', {
    description: translateDiagnostic('Reconnect the local Perch bridge after a cancelled session transition', systemLanguage()),
    handler: async (_args, ctx) => {
      if (stopping || !server?.listening || admissions.size) return;
      activate(ctx);
      if (ctx.hasUI) ctx.ui.notify(translateDiagnostic('Perch bridge reconnected', systemLanguage()), 'info');
    },
  });

  if (!isManagedWorker && typeof anyPi.registerCommand === 'function') {
    anyPi.registerCommand('perch', {
      description: 'Toggle /perch orchestration mode, inspect workers/roles, or close worker panes',
      getArgumentCompletions: (prefix: string) => completePerchCommand(prefix, tasks.values()),
      handler: async (rawArgs: string | undefined, ctx: ExtensionContext) => {
        if (isSubAgent(ctx)) throw new Error('/perch is only available in the main session.');
        const trimmed = (rawArgs ?? '').trim();
        const [sub, ...rest] = trimmed ? trimmed.split(/\s+/) : [''];
        const argRest = rest.join(' ').trim();

        if (!sub || sub === 'toggle') {
          const next = !perchModeEnabled;
          const config = await setPerchMode(ctx, next, true);
          const roleCount = Object.keys(config.roles).length;
          if (ctx.hasUI) {
            ctx.ui.notify(
              next
                ? `Perch mode ON (${roleCount} roles, layout=${config.layout}, board=${config.board.enabled ? 'on' : 'off'})`
                : 'Perch mode OFF (restored default tools)',
              'info',
            );
          }
          return;
        }
        if (sub === 'on' || sub === 'off') {
          const next = sub === 'on';
          const config = await setPerchMode(ctx, next, true);
          if (ctx.hasUI) {
            ctx.ui.notify(
              next
                ? `Perch mode ON (${Object.keys(config.roles).length} roles, layout=${config.layout})`
                : 'Perch mode OFF (restored default tools)',
              'info',
            );
          }
          return;
        }
        if (sub === 'roles') {
          const config = loadPerchConfig({ cwd: ctx.cwd });
          const table = renderRolesTable(config.roles);
          if (ctx.hasUI) {
            ctx.ui.notify(table || 'No perch.roles configured in config.yml', 'info');
          }
          return;
        }
        if (sub === 'status') {
          const now = Date.now();
          const lines = [`Perch mode: ${perchModeEnabled ? 'ON' : 'OFF'}`];
          if (!tasks.size) {
            lines.push('No tracked workers.');
          } else {
            for (const task of tasks.values()) {
              const elapsed = task.startedAt !== undefined
                ? formatDuration((task.state === 'running' ? now : (task.finishedAt ?? now)) - task.startedAt)
                : '-';
              const paneText = task.pane ? ` pane=${task.pane.backend}:${task.pane.id}` : '';
              const boardText = task.boardItem ? ` board=${task.boardItem}` : '';
              lines.push(`- ${taskLabel(task.id, task)}: ${task.state} (${elapsed})${paneText}${boardText}`);
            }
          }
          if (ctx.hasUI) ctx.ui.notify(lines.join('\n'), 'info');
          return;
        }
        if (sub === 'close') {
          const target = argRest || 'all';
          const matches = target === 'all'
            ? [...tasks.keys()]
            : [...tasks.values()].filter(t => t.id === target || t.name === target).map(t => t.id);
          if (!matches.length) {
            if (ctx.hasUI) ctx.ui.notify(`No tracked worker matching "${target}".`, 'warning');
            return;
          }
          const results = await Promise.allSettled(matches.map(id => closeTrackedWorker(id)));
          const closed = results.filter(r => r.status === 'fulfilled').length;
          if (ctx.hasUI) ctx.ui.notify(`Closed ${closed}/${matches.length} worker(s).`, 'info');
          return;
        }
        // `/perch <task prompt>`: enable mode and immediately send prompt to director.
        if (!perchModeEnabled) {
          await setPerchMode(ctx, true, true);
        }
        if (typeof anyPi.sendUserMessage === 'function') {
          await anyPi.sendUserMessage(trimmed);
        }
      },
    });

    anyPi.registerCommand('board', {
      description: 'Open this session’s shared board',
      handler: async (_args: string | undefined, ctx: ExtensionContext) => {
        if (isSubAgent(ctx) || !ctx.hasUI) throw new Error('/board is available in the owning interactive session.');
        const root = rootSession(ctx as unknown as SessionContext);
        const owner = liveOwner(ctx);
        if (owner && owner.sessionManager.getSessionFile() !== root) throw new Error('Board owner session is unavailable.');
        const sessionId = owner?.sessionManager.getSessionId() ?? ctx.sessionManager.getSessionId();
        if (web && (web.root !== root || web.sessionId !== sessionId || web.owner !== owner)) closeWeb();
        if (!web) {
          mkdirSync(dirname(boardPath(root)), { recursive: true });
          const store = new BoardStore(boardPath(root));
          try {
            const webServer = await startBoardWeb(store, (message, target) => {
              const currentOwner = liveOwner(ctx);
              if (web?.server !== webServer || (owner && currentOwner !== owner) ||
                  safeSessionFile(ctx) !== root || ctx.sessionManager.getSessionId() !== sessionId) {
                throw new Error('The board’s owning session is no longer active.');
              }
              const token = newSpawnToken();
              store.reserveDiscussion(token, target);
              void anyPi.sendUserMessage?.(`${message}\n\nomp-board-discussion:${token}`);
            }, () => ({ id: sessionId, name: anyPi.getSessionName?.() }));
            web = { root, sessionId, owner, store, server: webServer };
          } catch (error) {
            store.close();
            throw error;
          }
        }
        const ui = ctx.ui;
        ui?.notify?.(`Board: ${web.server.url}`, 'info');
        const ternPane = process.env.TERN_PANE;
        if (ternPane && /^\d+$/.test(ternPane) && Number.isSafeInteger(Number(ternPane))) {
          try {
            const operation = JSON.stringify({ op: 'open', owner: Number(ternPane), url: web.server.url, how: 'beside' });
            if (typeof anyPi.exec === 'function') {
              if ((await anyPi.exec('tern', ['browser', operation, '--timeout', '3'], { timeout: 5000 })).code === 0) return;
            } else {
              await execFileAsync('tern', ['browser', operation, '--timeout', '3'], { timeout: 5000 });
              return;
            }
          } catch {}
        }
        const opener = process.platform === 'darwin' ? ['open'] :
          process.platform === 'linux' ? ['xdg-open'] :
          process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler'] : undefined;
        try {
          if (!opener) throw new Error('Browser opener unavailable');
          if (typeof anyPi.exec === 'function') {
            if ((await anyPi.exec(opener[0], [...opener.slice(1), web.server.url], { timeout: 5000 })).code !== 0) {
              throw new Error('Browser opener unavailable');
            }
          } else {
            await execFileAsync(opener[0], [...opener.slice(1), web.server.url], { timeout: 5000 });
          }
        } catch {
          ui?.notify?.('Could not open the browser automatically; use the board link shown above.', 'warning');
        }
      },
    });
  }

  if (!isManagedWorker && typeof anyPi.registerTool === 'function' && typeof anyPi.arktype === 'function') {
    const type = anyPi.arktype;
    const stripNullParams = <T extends Record<string, unknown>>(raw: T): T => {
      const cleaned: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (value !== null && value !== undefined) cleaned[key] = value;
      }
      return cleaned as T;
    };
    // 只压缩已完整返回过的同一目标与代际，保留 details 供已有调用方使用。
    function emitRead(key: unknown[], details: unknown, fingerprint: unknown, full: boolean, summary: string, display: unknown = details) {
      const cacheKey = JSON.stringify(key);
      const digest = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');
      const unchanged = !full && readFingerprints.get(cacheKey) === digest;
      if (!readFingerprints.has(cacheKey) && readFingerprints.size >= 256) readFingerprints.delete(readFingerprints.keys().next().value!);
      readFingerprints.set(cacheKey, digest);
      return { content: [{ type: 'text', text: unchanged ? `No change since your last read. ${summary} Use full=true to read the full result.` : JSON.stringify(display) }], details };
    }

    // 无跟踪代际的外部会话无法证明同一身份，不对其结果去重。
    function workerReadVersion(id: string) {
      const task = tasks.get(id);
      return task ? [task.identitySeq, task.turnSeq, task.finishSeq, task.state, task.replyText] : undefined;
    }

    // 运行秒数不是状态变化，不应让列表因计时而反复输出。
    function listReadResult(rows: Array<Record<string, unknown>>, ctx: ExtensionContext, provider: string | undefined, owned: boolean, full: boolean) {
      const versions = rows.map(row => typeof row.id === 'string' ? workerReadVersion(row.id) : undefined);
      if (versions.some(version => !version)) return { content: [{ type: 'text', text: JSON.stringify(rows) }], details: rows };
      const stableRows = rows.map(({ elapsedSeconds: _elapsedSeconds, ...row }) => row);
      return emitRead(['list', sessionEpoch, ctx.sessionManager.getSessionId(), provider ?? null, owned], rows, [stableRows, versions], full, 'Worker list is unchanged.');
    }


    anyPi.registerTool({
      name: 'board',
      label: 'Session Board',
      approval: 'write',
      loadMode: 'essential',
      strict: false,
      description: 'Inspect and update this root session’s shared work items and decisions. Unchanged snapshot reads are summarized; pass full=true to read the full result again.\nCore state transitions: unassigned -> (assign execute) -> working -> (submit) -> awaiting_review -> (assign review -> reviewing -> approve/reject | main approve/accept | main reopen) -> done -> (archive) -> archived; direct close: working|awaiting_review -> (main complete) -> done; any open -> (cancel) -> cancelled.\nCommon ops & exact params:\n- snapshot: list items/decisions (optional item or decision ID for details)\n- create: title (<=80 chars), criteria (REQUIRED non-empty acceptance criteria), optional description/parentId/priority\n- edit: item, optional title/description/criteria/priority\n- assign: item, worker, role ("execute" | "review") — for already-live workers only; when spawning a new worker via perch op=start, pass item+boardRole on perch start instead of pre-calling board op=assign\n- progress: item, text (set handoff=true for durable findings/blockers/next steps)\n- submit / release / cancel: item, text\n- approve / accept: item, text (main can directly approve/accept awaiting_review items atomically)\n- reopen: item, text (reason), optional target ("same" [default, returns awaiting_review/reviewing item to original executor in working] | "pool" [returns to unassigned]) — manager-only atomic rework transition\n- complete: item, text (evidence) — manager-only direct transition from working or awaiting_review to done for read-only/scout/lightweight T0 items that do not require formal review\n- archive: item (optional text; only done or cancelled items — approve/accept, complete, or cancel first)\n- reject: item, target ("same" | "pool"), text (reviewer only while reviewing)\n- decide: title, text (optional items[]) — NOTE: decision body uses "text", NOT "decision"!\n- note_decision: decision (ID), revision, text\n- replace: decision (ID), revision, title, text (optional items[])',
      parameters: type({
        op: 'string > 0',
        'item?': 'string | null',
        'parentId?': 'string | null',
        'decision?': 'string | null',
        'title?': 'string | null',
        'description?': 'string | null',
        'criteria?': 'string | null',
        'text?': 'string | null',
        'worker?': 'string | null',
        'role?': "'execute' | 'review' | null",
        'target?': "'same' | 'pool' | null",
        'revision?': 'number | null',
        'source?': 'string | null',
        'items?': 'string[] | null',
        'priority?': 'number | null',
        'handoff?': 'boolean | null',
        'task?': 'string | null',
        'phase?': 'string | null',
        'full?': 'boolean | null',
      }),
      async execute(_id: string, rawParams: Record<string, unknown>, _signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) {
        const params = stripNullParams(rawParams);
        const root = rootSession(ctx as unknown as SessionContext);
        if (params.op === 'todos' || params.op === 'promote') {
          if (isSubAgent(ctx)) throw new Error('Only the main session can access its native todos.');
          const owner = liveOwner(ctx);
          if (!owner || owner.sessionManager.getSessionFile() !== root || typeof owner.getTodoPhases !== 'function') {
            throw new Error('Native session todos are unavailable.');
          }
          const phases = owner.getTodoPhases();
          const result = params.op === 'todos'
            ? phases
            : withBoard(root, store => ({
                item: itemSummary(promoteTodo(store, phases, String(params.task ?? ''), typeof params.phase === 'string' ? params.phase : undefined, String(params.criteria ?? ''))),
              }));
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        }
        const { task: _task, phase: _phase, full: _full, ...command } = params;
        if (params.op === 'snapshot') {
          const result = withBoard(root, store => {
            const snapshot = store.snapshot();
            return { snapshot, view: boardView(snapshot, typeof params.item === 'string' ? params.item : undefined, typeof params.decision === 'string' ? params.decision : undefined) };
          })!;
          const receiptCounts = result.snapshot.items.flatMap(item => {
            const count = item.history.filter(entry => entry.kind === 'receipt').length;
            return count ? [{ item: item.id, count }] : [];
          });
          const display = !params.item && !params.decision && receiptCounts.length ? { ...result.view, receiptCounts } : result.view;
          return emitRead(['board', sessionEpoch, ctx.sessionManager.getSessionId(), currentAgentId(ctx), root, params.item ?? null, params.decision ?? null], result.view, result.snapshot, params.full === true, 'Board snapshot is unchanged.', display);
        }
        if (isSubAgent(ctx) && (!turn || turn.root !== root || turn.worker !== currentAgentId(ctx))) {
          throw new Error('Worker has no board assignment for this turn.');
        }
        if (params.op === 'decide' && !(typeof params.text === 'string' && params.text.trim()) && typeof params.decision === 'string' && params.decision.trim()) {
          throw new Error('board op=decide requires "title" and "text" (use "text" for the decision body, not "decision").');
        }
        if (params.op === 'assign' && typeof command.worker === 'string' && command.worker !== 'main' && command.worker !== 'user') {
          const matched = resolveWorkerTarget(command.worker);
          if (matched.task || matched.retired) {
            command.worker = matched.id;
          } else {
            const candidates = [...new Set([...tasks.keys(), ...retiredWorkers.keys()])]
              .filter(knownId => sameWorkerIdentity(knownId, command.worker as string));
            if (candidates.length === 1) command.worker = candidates[0];
          }
        }
        const result = mutationSummary(
          runBoardCommand(root, actorFor(ctx as unknown as SessionContext, root, turn?.attempt), command as Command),
          command as Command,
        );
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    });

    // 在 perch 工具返回值文本尾部附加节流检测到的 [STALE_EXTENSION] 漂移提示，不破坏 details 结构。
    function attachStaleExtensionNotice<T extends { content: Array<{ type: string; text: string }>; details: unknown }>(result: T): T {
      const notice = driftDetector.check();
      if (!notice || !Array.isArray(result.content) || result.content.length === 0) return result;
      const first = result.content[0];
      if (!first || first.type !== 'text' || typeof first.text !== 'string' || first.text.includes(notice)) return result;
      return {
        ...result,
        content: [{ ...first, text: `${first.text}\n${notice}` }, ...result.content.slice(1)],
      };
    }

    anyPi.registerTool({
      name: 'perch',
      label: 'Perch',
      approval: 'exec',
      loadMode: 'essential',
      strict: false,
      description: 'Delegate work to Perch worker agents (agy, omp, codex, claude). Use start to dispatch, send to reuse a worker, list to inspect workers, wait to check/await a worker (pass id or name; if omitted and exactly 1 active worker exists, it is inferred automatically), history to read a finished reply, and close when done. Directory vs pane params: use cwd for the worker\'s filesystem working directory; use writeCwd (or readOnly=true) on start/send/resume when a write-role worker writes to a different directory/worktree than cwd (or performs a read-only turn) so the worktree write lock matches the actual write target; workspace and tab are terminal multiplexer targets ONLY used with --pane (tern/tmux/herdr) — never pass a filesystem path in workspace. Pass skills (only effective for op=start) to automatically inline each skill\'s SKILL.md entry (searching <cwd>/.agents/skills/<name>/SKILL.md first, then ~/.agents/skills/<name>/SKILL.md, then ~/.omp/agent/managed-skills/<name>/SKILL.md), merged and deduplicated with the role\'s defaultSkills — do not instruct the worker to re-read an already-inlined SKILL.md. Pass boardAutoCreate=false on op=start to skip auto-creating a board item for lightweight T0 tasks. When binding a board item on start or send, ALWAYS pass BOTH item and boardRole ("execute" | "review") together, and do NOT pre-call board op=assign before perch op=start (perch start reserves and assigns the item atomically). By default, active workers notify the director automatically when they finish; do not repeatedly poll history, wait, list, or board snapshot for progress. Read a completed reply or board item once when needed for a decision. Unchanged reads are summarized; use full=true to read the full result again.',
      parameters: type({
        op: "'list' | 'start' | 'send' | 'wait' | 'history' | 'resume' | 'close'",
        'role?': 'string | null',
        'provider?': "'omp' | 'codex' | 'claude' | 'agy' | null",
        'id?': 'string | null',
        'name?': 'string | null',
        'owned?': 'boolean | null',
        'native?': 'boolean | null',
        'cwd?': 'string | null',
        'model?': 'string | null',
        'executable?': 'string | null',
        'pane?': "'right' | 'tern' | 'tmux' | 'herdr' | null",
        'workspace?': 'string | null',
        'tab?': 'string | null',
        'prompt?': 'string | null',
        'skills?': 'string[] | null',
        'text?': 'string | null',
        'steer?': 'boolean | null',
        'queue?': 'boolean | null',
        'allowNestedTask?': 'boolean | null',
        'allowSharedWorktree?': 'boolean | null',
        'writeCwd?': 'string | null',
        'readOnly?': 'boolean | null',
        'reason?': 'string | null',
        'boardHandoff?': 'string | null',
        'item?': 'string | null',
        'boardRole?': "'execute' | 'review' | null",
        'boardAutoCreate?': 'boolean | null',
        'notify?': 'boolean | null',
        'heartbeatSeconds?': 'number | null',
        'timeout?': 'number | null',
        'limit?': 'number | null',
        'all?': 'boolean | null',
        'full?': 'boolean | null',
        'force?': 'boolean | null',
      }),
      async execute(_toolCallId: string, rawParams: PerchToolParams, signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) {
        const params = stripNullParams(rawParams as Record<string, unknown>) as PerchToolParams;
        if (params.op !== 'send' && params.steer !== undefined) {
          throw new Error('steer is only supported for perch send');
        }
        if (params.steer !== undefined && typeof params.steer !== 'boolean') throw new Error('steer must be a boolean');
        if (params.op !== 'send' && params.queue !== undefined) {
          throw new Error('queue is only supported for perch send');
        }
        if (params.queue !== undefined && typeof params.queue !== 'boolean') throw new Error('queue must be a boolean');
        if (params.steer === true && params.queue === true) {
          throw new Error('steer=true and queue=true are mutually exclusive; choose one.');
        }
        if (params.op !== 'start' && params.allowNestedTask !== undefined) {
          throw new Error('allowNestedTask is only supported for perch start');
        }
        if (params.allowNestedTask !== undefined && typeof params.allowNestedTask !== 'boolean') {
          throw new Error('allowNestedTask must be a boolean');
        }
        if (!['start', 'send', 'resume'].includes(params.op) && params.allowSharedWorktree !== undefined) {
          throw new Error('allowSharedWorktree is only supported for perch start, send, or resume');
        }
        if (params.allowSharedWorktree !== undefined && typeof params.allowSharedWorktree !== 'boolean') {
          throw new Error('allowSharedWorktree must be a boolean');
        }
        if (!['start', 'send', 'resume'].includes(params.op) && params.writeCwd !== undefined) {
          throw new Error('writeCwd is only supported for perch start, send, or resume');
        }
        if (params.writeCwd !== undefined && (typeof params.writeCwd !== 'string' || !params.writeCwd.trim() || params.writeCwd.includes('\0'))) {
          throw new Error('writeCwd must be a non-empty path string');
        }
        if (!['start', 'send', 'resume'].includes(params.op) && params.readOnly !== undefined) {
          throw new Error('readOnly is only supported for perch start, send, or resume');
        }
        if (params.readOnly !== undefined && typeof params.readOnly !== 'boolean') {
          throw new Error('readOnly must be a boolean');
        }
        if (params.readOnly === true && params.writeCwd !== undefined) {
          throw new Error('readOnly=true and writeCwd cannot be combined; choose one.');
        }
        if (params.reason !== undefined) {
          if (typeof params.reason !== 'string') throw new Error('reason must be a string');
          if (params.op !== 'close' && params.allowSharedWorktree !== true) {
            throw new Error('reason is only supported alongside allowSharedWorktree=true or for perch close');
          }
        }
        const sharedWorktreeMeta = params.allowSharedWorktree === true
          ? { allowSharedWorktree: true, ...(params.reason?.trim() ? { sharedWorktreeReason: params.reason.trim() } : {}) }
          : {};
        if (params.op !== 'close' && params.boardHandoff !== undefined) {
          throw new Error('boardHandoff is only supported for perch close');
        }
        if (params.boardHandoff !== undefined && (typeof params.boardHandoff !== 'string' || !params.boardHandoff.trim())) {
          throw new Error('boardHandoff must be "director" or a live worker ID/name.');
        }
        if (params.op !== 'close' && params.force !== undefined) {
          throw new Error('force is only supported for perch close');
        }
        if (params.force !== undefined && typeof params.force !== 'boolean') throw new Error('force must be a boolean');
        if (params.op !== 'start' && params.executable !== undefined) {
          throw new Error(`executable is only supported for perch start with provider "claude" (got op="${params.op}"); remove executable from this call.`);
        }
        if (params.op !== 'start' && params.skills !== undefined) {
          throw new Error('skills is only supported for perch start');
        }
        if (params.op !== 'start' && params.boardAutoCreate !== undefined) {
          throw new Error(`boardAutoCreate is only supported for perch start (got op="${params.op}"); remove boardAutoCreate from this call.`);
        }
        if (params.boardAutoCreate !== undefined && typeof params.boardAutoCreate !== 'boolean') {
          throw new Error('boardAutoCreate must be a boolean');
        }
        if (!['start', 'send'].includes(params.op) && (params.item !== undefined || params.boardRole !== undefined)) {
          throw new Error(`item and boardRole are only supported for perch start or send (got op="${params.op}"); remove them from this call.`);
        }
        if ((params.op === 'start' || params.op === 'send') && (params.item !== undefined) !== (params.boardRole !== undefined)) {
          const targetHint = params.op === 'send' ? `, id: "${params.id ?? params.name ?? '<worker-id>'}", text: "..."` : ', ...';
          const example = params.item !== undefined
            ? `Pass boardRole="execute" (or "review") alongside item="${params.item}", e.g. { op: "${params.op}"${targetHint}, item: "${params.item}", boardRole: "execute" }.${params.op === 'start' ? ' Do not pre-call board op=assign before perch op=start.' : ''}`
            : `Pass item="<board-item-id>" alongside boardRole="${params.boardRole}", e.g. { op: "${params.op}"${targetHint}, item: "i-...", boardRole: "${params.boardRole}" }.`;
          throw new Error(`Binding a board item requires both item and boardRole (execute or review). ${example}`);
        }
        if (isSubAgent(ctx)) {
          throw new Error('perch tool is only available in the main orchestrator session, not inside subagents.');
        }
        const config = loadPerchConfig({ cwd: params.cwd || ctx.cwd });
        const emit = (details: unknown) => attachStaleExtensionNotice({
          content: [{ type: 'text', text: JSON.stringify(details) }],
          details,
        });
        const emitPerchRead = (key: unknown[], details: unknown, fingerprint: unknown, full: boolean, summary: string, display: unknown = details) =>
          attachStaleExtensionNotice(emitRead(key, details, fingerprint, full, summary, display));
        const listPerchReadResult = (rows: Array<Record<string, unknown>>, context: ExtensionContext, provider: string | undefined, owned: boolean, full: boolean) =>
          attachStaleExtensionNotice(listReadResult(rows, context, provider, owned, full));
        const epoch = sessionEpoch;
        const maxConcurrent = loadPerchConfig({ cwd: ctx.cwd }).maxConcurrent;
        const operation = ['start', 'send', 'resume'].includes(params.op)
          ? reserveWorker(params.op === 'start' ? undefined : resolveWorkerTarget(params.id ?? params.name ?? '').id, maxConcurrent)
          : undefined;
        try {
        if (params.op === 'list') {
          const observedUncertain = new Map([...uncertainCloses].map(id => [workerKey(id), closeObservations.get(workerKey(id))]));
          const args = ['list', '--json'];
          if (params.provider) {
            if (!PROVIDERS.has(params.provider)) throw new Error(`Unsupported provider: ${params.provider}`);
            args.push('--provider', params.provider);
          }
          const result = await runPerchCli(args, { signal, timeoutMs: 15000, ...(observedUncertain.size ? { env: { ...process.env, PERCH_INCLUDE_IDENTITIES: '1' } } : {}) });
          if (result.code !== 0) throw new Error(cliErrorMessage(result, 'perch list failed'));
          const liveRows = (parseJson(result.stdout) ?? []) as Array<Record<string, unknown>>;
          // 只消费关闭结果未知之后启动的显式查询，迟到的旧查询不能解锁重试。
          let convergedAnyUncertain = false;
          for (const id of [...uncertainCloses]) {
            const key = workerKey(id);
            if ([...closingWorkers].some(target => workerKey(target) === key)) continue;
            if (!observedUncertain.has(key) || observedUncertain.get(key) !== closeObservations.get(key)) continue;
            const inferredProvider = id.includes(':') ? id.split(':', 1)[0] : undefined;
            if (params.provider && inferredProvider !== params.provider) continue;
            const row = liveRows.find(row => row?.id === id);
            const previous = closeObservations.get(key);
            const tracked = tasks.get(id);
            if (!row && !tracked?.pane) {
              // 不可仅凭 list 缺行推定退出；必须原记录 PID 确认不可达（ESRCH）且对应托管 endpoint 不存在。
              if (!isManagedWorkerConfirmedExited(id, inferredProvider)) continue;
              // 尊重本地及外部看板绑定：有绑定时仅解锁 retry 交由显式 close 安全收口；无绑定时复用统一清理逻辑。
              if (!tracked?.boardItem && !hasActiveBoardBinding(id, tracked?.boardRoot, ctx)) {
                cleanupTrackedWorkerTargets([id], { retire: true });
                convergedAnyUncertain = true;
              } else {
                closeObservations.set(key, { ...(previous ?? { generation: managedIdentities.get(id)?.generation }), retry: true });
              }
              continue;
            }
            const identity = row?._identity as { id?: unknown; generation?: unknown } | undefined;
            const generation = identity?.id === id && typeof identity.generation === 'string' ? identity.generation : undefined;
            const next = observeCloseState(previous, row?.status, row?.pid, generation);
            if (next !== previous && next) closeObservations.set(key, next);
          }
          if (convergedAnyUncertain) updatePerchUi(ctx);
          for (const row of liveRows) delete row._identity;
          const liveById = new Map(liveRows.filter(r => typeof r?.id === 'string').map(r => [r.id as string, r]));
          const now = Date.now();
          const showOwned = params.owned ?? perchModeEnabled;
          if (showOwned) {
            const ownedIds = new Set([...ownedSessions, ...tasks.keys()]);
            const rows: Array<Record<string, unknown>> = [];
            for (const id of ownedIds) {
              const task = tasks.get(id);
              const live = liveById.get(id);
              const provider = task?.provider ?? (typeof live?.provider === 'string' ? live.provider : id.split(':', 1)[0]);
              if (params.provider && provider !== params.provider) continue;
              const elapsedSeconds = task?.startedAt !== undefined
                ? Math.max(0, Math.floor(((task.state === 'running' ? now : (task.finishedAt ?? now)) - task.startedAt) / 1000))
                : undefined;
              const liveStatus = typeof live?.status === 'string' ? live.status : 'stopped';
              const liveConversationId = typeof live?.conversationId === 'string' && live.conversationId.trim() ? live.conversationId.trim() : undefined;
              if (task && liveConversationId) {
                task.conversationId = liveConversationId;
                if (task.mode !== 'managed') {
                  task.resumeId = liveConversationId;
                  task.launchTokenOnly = false;
                }
              }
              if (task && !uncertainCloses.has(id) && task.pid === undefined) {
                const livePid = parsePositivePid(live?.pid);
                if (livePid !== undefined) {
                  task.pid = livePid;
                  managedPids.set(id, livePid);
                }
              }
              const effectiveConversationId = task?.conversationId ?? task?.resumeId ?? liveConversationId;
              const isLaunchTokenOnly = !task?.resumeId && (
                task?.launchTokenOnly === true
                || live?.launchTokenOnly === true
                || (provider === 'agy' && task?.mode === 'native' && live?.history === false)
              );
              const effectiveResumable = isResumableWorker({
                id,
                provider,
                mode: task?.mode,
                launchTokenOnly: isLaunchTokenOnly,
                resumeId: task?.resumeId,
              });
              const liveThinking = typeof live?.thinkingLevel === 'string' && live.thinkingLevel ? live.thinkingLevel : task?.thinkingLevel;
              const resolvedModel = task && liveThinking
                ? resolveEffectiveModel(task.requestedModel ?? task.model, liveThinking)
                : { model: task?.model, requestedModel: task?.requestedModel, thinkingLevel: liveThinking };
              if (task && liveThinking && task.thinkingLevel !== liveThinking) {
                task.thinkingLevel = liveThinking;
                if (resolvedModel.model) task.model = resolvedModel.model;
                if (resolvedModel.requestedModel) task.requestedModel = resolvedModel.requestedModel;
              }
              const isUnhandled = Boolean(task?.unhandled || (task && pendingEvents.get(id)?.finishSeq === task.finishSeq));
              rows.push({
                id,
                ...(task?.name ? { name: task.name } : {}),
                ...(task?.role ? { role: task.role } : {}),
                provider,
                ...(resolvedModel.model ? { model: resolvedModel.model } : {}),
                ...(resolvedModel.requestedModel ? { requestedModel: resolvedModel.requestedModel } : {}),
                ...(resolvedModel.thinkingLevel ? { thinkingLevel: resolvedModel.thinkingLevel } : {}),
                ...(task?.mode ? { mode: task.mode } : {}),
                ...(task?.pane ? { pane: task.pane } : {}),
                ...(task?.boardItem ? { boardItem: task.boardItem } : {}),
                ...(effectiveConversationId ? { conversationId: effectiveConversationId } : {}),
                ...(task?.writeCwd ? { writeCwd: task.writeCwd } : {}),
                ...(task?.roleIsWrite && task.isWriteRole === false ? { readOnly: true } : {}),
                state: task?.state ?? liveStatus,
                unhandled: isUnhandled,
                liveStatus,
                ...(liveStatus === 'stopped' || (provider === 'agy' && task?.mode === 'native' && isLaunchTokenOnly) ? { resumable: effectiveResumable } : {}),
                ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
                ...(task?.error ? { error: task.error } : {}),
                cwd: task?.cwd ?? (typeof live?.cwd === 'string' ? live.cwd : null),
              });
            }
            for (const retired of retiredWorkers.values()) {
              if (ownedIds.has(retired.id)) continue;
              const provider = retired.provider ?? (retired.id.includes(':') ? retired.id.split(':', 1)[0] : undefined);
              if (params.provider && provider !== params.provider) continue;
              const retiredConversationId = retired.conversationId ?? retired.resumeId;
              rows.push({
                id: retired.id,
                ...(retired.name ? { name: retired.name } : {}),
                ...(retired.role ? { role: retired.role } : {}),
                ...(provider ? { provider } : {}),
                ...(retired.model ? { model: retired.model } : {}),
                ...(retired.mode ? { mode: retired.mode } : {}),
                ...(retired.boardItem ? { boardItem: retired.boardItem } : {}),
                ...(retiredConversationId ? { conversationId: retiredConversationId } : {}),
                ...(retired.writeCwd ? { writeCwd: retired.writeCwd } : {}),
                state: 'stopped',
                unhandled: false,
                liveStatus: 'stopped',
                resumable: isResumableWorker(retired),
                cwd: retired.cwd ?? null,
              });
            }
            return listPerchReadResult(rows, ctx, params.provider, true, params.full === true);
          }
          const enriched = liveRows.map(row => {
            const id = typeof row?.id === 'string' ? row.id : '';
            const task = id ? tasks.get(id) : undefined;
            const liveConversationId = typeof row?.conversationId === 'string' && row.conversationId.trim() ? row.conversationId.trim() : undefined;
            if (task && liveConversationId) {
              task.conversationId = liveConversationId;
              if (task.mode !== 'managed') {
                task.resumeId = liveConversationId;
                task.launchTokenOnly = false;
              }
            }
            const effectiveConversationId = task?.conversationId ?? task?.resumeId ?? liveConversationId;
            const launchOnly = !liveConversationId && !task?.resumeId && (row?.launchTokenOnly === true || task?.launchTokenOnly === true);
            if (!id || (!ownedSessions.has(id) && !task)) {
              return launchOnly && row?.resumable === undefined ? { ...row, resumable: false } : row;
            }
            const isUnhandled = Boolean(task?.unhandled || (task && pendingEvents.get(id)?.finishSeq === task.finishSeq));
            return {
              ...row,
              owned: true,
              ...(task?.name ? { name: task.name } : {}),
              ...(task?.role ? { role: task.role } : {}),
              ...(task?.boardItem ? { boardItem: task.boardItem } : {}),
              ...(effectiveConversationId ? { conversationId: effectiveConversationId } : {}),
              ...(task?.writeCwd ? { writeCwd: task.writeCwd } : {}),
              ...(launchOnly ? { resumable: false } : {}),
              ...(isUnhandled ? { unhandled: true } : {}),
            };
          });
          return listPerchReadResult(enriched, ctx, params.provider, false, params.full === true);
        }
        if (params.op === 'start') {
          let roleCfg: PerchRoleConfig | undefined;
          if (params.role !== undefined) {
            roleCfg = config.roles[params.role];
            if (!roleCfg) {
              const known = Object.keys(config.roles);
              throw new Error(`Unknown perch role "${params.role}".${known.length ? ` Configured roles: ${known.join(', ')}` : ' No perch.roles configured in config.yml.'}`);
            }
          }
          const provider = params.provider ?? roleCfg?.provider;
          if (!provider || !PROVIDERS.has(provider)) {
            throw new Error('perch start requires provider (agy, omp, codex, or claude) or a configured role');
          }
          if (params.executable !== undefined && provider !== 'claude') {
            throw new Error(`--executable is only supported for provider "claude" (got provider "${provider}"); remove executable to use the default "${provider}" binary.`);
          }
          const model = params.model ?? roleCfg?.model;
          if (params.prompt !== undefined && !params.prompt.trim()) throw new Error('prompt must not be empty');
          if ((params.item !== undefined) !== (params.boardRole !== undefined)) {
            const example = params.item !== undefined
              ? `Pass boardRole="execute" (or "review") alongside item="${params.item}", e.g. { op: "start", ..., item: "${params.item}", boardRole: "execute" }. Do not pre-call board op=assign before perch op=start.`
              : `Pass item="<board-item-id>" alongside boardRole="${params.boardRole}", e.g. { op: "start", ..., item: "i-...", boardRole: "${params.boardRole}" }.`;
            throw new Error(`Binding a board item requires both item and boardRole (execute or review). ${example}`);
          }

          const heartbeatMs = resolveHeartbeatMs(params.heartbeatSeconds, config, perchModeEnabled);
          const taskName = sanitizeName(params.name);
          const cwd = params.cwd || ctx.cwd;
          const baseWriteRole = isWriteRole(roleCfg?.name ?? params.role, roleCfg);
          const writeTarget = await resolveWriteLockTarget(cwd, baseWriteRole, {
            writeCwd: params.writeCwd?.trim(),
            readOnly: params.readOnly,
          });
          const repoRoot = writeTarget.repoRoot;
          const writeRole = writeTarget.isWriteRole;
          const writeScopeMeta = {
            ...(writeTarget.writeCwd ? { writeCwd: writeTarget.writeCwd } : {}),
            ...(params.readOnly === true ? { readOnly: true } : {}),
          };
          if (writeRole && repoRoot && params.allowSharedWorktree !== true) {
            claimWriteWorktree(operation, repoRoot, undefined, taskName ?? roleCfg?.name);
          }
          const forceHeadless = isForceHeadless(process.env);
          const defaultNative = !forceHeadless && ctx.mode === 'tui' && NATIVE_DEFAULT_PROVIDERS.has(provider);
          const useNative = forceHeadless
            ? false
            : params.native !== undefined
              ? params.native
              : roleCfg?.native !== undefined
                ? (ctx.mode === 'tui' ? roleCfg.native : false)
                : config.native !== undefined
                  ? (ctx.mode === 'tui' ? config.native : false)
                  : defaultNative;
          // 启动任何 worker 或预留看板之前先校验显式 skills，失败时不留空进程。
          const resolvedSkills = resolveWorkerSkills({
            config,
            roleCfg,
            skills: params.skills,
            cwd,
            env: process.env,
          });
          if (useNative && provider === 'agy' && params.prompt === undefined) {
            if (roleCfg) {
              throw new Error('Native AGY requires an initial prompt when starting with a role. Supply a prompt or use a managed session (native=false).');
            }
            if (resolvedSkills.items.length > 0) {
              throw new Error('Native AGY requires an initial prompt when starting with skills. Supply a prompt or use a managed session (native=false).');
            }
          }

          // Optional / automatic session board binding
          const boardRoot = safeSessionFile(ctx);
          const autoCreateAllowed = roleCfg?.boardAutoCreate !== false && params.boardAutoCreate !== false;
          const shouldBindBoard = !!boardRoot && (
            params.item !== undefined ||
            (config.board.enabled && config.board.autoCreate && autoCreateAllowed && (perchModeEnabled || existsSync(boardPath(boardRoot))))
          );
          let boardToken: string | undefined;
          let reservedItemId: string | undefined;
          let boardContextPrompt: string | undefined;
          if (shouldBindBoard && boardRoot) {
            ownedBoardRoots.add(boardRoot);
            boardToken = newSpawnToken();
            if (params.item !== undefined && params.boardRole !== undefined) {
              withBoard(boardRoot, store => store.beginSpawn(boardToken!, params.item!, params.boardRole!, name));
              reservedItemId = params.item;
              boardContextPrompt = perchWorkerBoardPrompt(boardRoot, reservedItemId, params.boardRole);
            } else {
              const brief = params.prompt?.split('\n').map(line => line.trim()).find(Boolean);
              const title = [taskName, roleCfg?.label ?? roleCfg?.name, brief].filter(Boolean).join(': ') || `Perch ${provider} worker`;
              withBoard(boardRoot, store => store.beginAutomaticSpawn(boardToken!, title, params.prompt ?? title, name));
              reservedItemId = withBoard(boardRoot, store => {
                const snap = store.snapshot();
                // automatic pending spawn is hidden from snapshot; read via getSpawn/items directly
                return snap.items.find(i => i.source === `spawn:${boardToken}`)?.id;
              }, false);
            }
          }

          let boardGrantToken: string | undefined;
          if (shouldBindBoard && boardRoot) {
            try {
              const boardRole = params.boardRole ?? 'execute';
              const socket = await boardBridge.ensure();
              boardGrantToken = boardBridge.mint(boardRoot, reservedItemId ?? '', boardRole);
              boardContextPrompt = [
                boardContextPrompt,
                buildBoardWorkerGuide(perchCommandLine(), socket, boardGrantToken, boardRole, reservedItemId),
              ].filter(Boolean).join('\n\n');
            } catch (error) {
              boardGrantToken = undefined;
              const warning = `Perch board access is unavailable for this worker: ${error instanceof Error ? error.message : String(error)}`;
              if (!warnedPromptMessages.has(warning)) {
                warnedPromptMessages.add(warning);
                ctx.ui?.notify?.(warning, 'warning');
              }
            }
          }

          let retainedUnidentifiedBoard = false;
          const failBoardReservation = (reason: string) => {
            if (retainedUnidentifiedBoard) return;
            if (boardGrantToken) boardBridge.revoke(boardGrantToken);
            if (boardToken && boardRoot) {
              try {
                withBoard(boardRoot, store => {
                  if (store.getSpawn(boardToken!)?.state === 'pending') store.failSpawn(boardToken!, reason);
                }, false);
              } catch {}
            }
          };

          const commitBoardReservation = (workerId: string): string | undefined => {
            if (!boardToken || !boardRoot) return undefined;
            withBoard(boardRoot, store => store.commitSpawn(boardToken!, workerId));
            const bound = withBoard(boardRoot, store => store.bindingForWorker(workerId)?.item, false) ?? reservedItemId;
            if (boardGrantToken) boardBridge.bind(boardGrantToken, workerId, bound);
            return bound;
          };

          // 发现失败不代表内联任务未执行；保留授权、窗格及名额供人工检查和关闭。
          const retainUnidentifiedBoard = (paneRef: PaneRef | undefined): string => {
            const pendingId = `perch-pending:${boardToken ?? newSpawnToken()}`;
            const boundItem = commitBoardReservation(pendingId);
            retainedUnidentifiedBoard = true;
            if (boardGrantToken) unidentifiedBoardGrants.set(pendingId, boardGrantToken);
            if (operation) { operation.id = pendingId; operation.pane = paneRef; }
            uncertainWorkers.add(pendingId);
            ensureTask(pendingId, {
              ...(taskName ? { name: taskName } : {}),
              ...(roleCfg ? { role: roleCfg.name } : {}),
              provider, mode: 'native', cwd,
              ...(paneRef ? { pane: paneRef } : {}),
              ...(boundItem ? { boardItem: boundItem, boardRoot } : {}),
              state: 'running', unhandled: false, turnSeq: 1, startedAt: Date.now(),
            });
            updatePerchUi(ctx);
            return pendingId;
          };

          const effectivePrompt = params.prompt !== undefined
            ? withAgyFirstTurnHint(provider, buildWorkerPrompt(params.prompt, config, roleCfg, boardContextPrompt, { resolvedSkills, cwd }))
            : undefined;
          const pendingAgyHint = params.prompt === undefined && provider === 'agy' ? true : undefined;
          const pendingRolePrompt = params.prompt === undefined && (roleCfg || resolvedSkills.items.length > 0)
            ? {
                config,
                ...(roleCfg ? { role: roleCfg } : {}),
                ...(params.skills !== undefined ? { skills: [...params.skills] } : {}),
                boardContext: boardContextPrompt,
                boardRole: params.boardRole ?? 'execute',
              }
            : undefined;
          const startSkillMeta = skillReceiptMeta(resolvedSkills);

          try {
            checkOperation(operation);
            if (useNative) {
              const pane = params.pane ?? 'right';
              if (!PANES.has(pane)) throw new Error(`Unsupported pane: ${pane}`);
              const agyInlineLaunchPrompt = provider === 'agy' && effectivePrompt !== undefined
                ? `请阅读并严格执行该文件中的完整指令:${stageAgyNativePrompt(uid, effectivePrompt)}`
                : undefined;
              const discoverMs = resolveNativeDiscoverMs(config);
              const nativeResult = await withNativeLaunchLock(provider, async () => {
                checkOperation(operation);
                const beforeRows = await listProviderSessions(provider, signal);
                const beforeIds = new Set(
                  beforeRows
                    .filter(r => r?.kind === 'session' && r?.send === true && typeof r?.id === 'string')
                    .map(r => r.id as string),
                );
                const nativeArgs = ['start', provider];
                if (agyInlineLaunchPrompt !== undefined) nativeArgs.push(agyInlineLaunchPrompt);
                nativeArgs.push('--native', '--pane', pane, '--cwd', cwd, '--json');
                if (pane === 'right' && config.layout === 'stack' && !params.workspace && !params.tab) {
                  const stackTarget = await findLiveRightStackTarget();
                  if (stackTarget) {
                    nativeArgs.push('--split', 'down', '--target', stackTarget);
                  }
                }
                if (model) nativeArgs.push('--model', model);
                if (params.executable) nativeArgs.push('--executable', params.executable);
                if (params.workspace) nativeArgs.push('--workspace', params.workspace);
                if (params.tab) nativeArgs.push('--tab', params.tab);
                const launchId = provider === 'omp' ? randomBytes(16).toString('hex') : undefined;
                const childEnv = provider === 'omp'
                  ? {
                      ...process.env,
                      PERCH_MANAGED_WORKER: '1',
                      PERCH_LAUNCH_ID: launchId!,
                      PERCH_WORKER_ROLE: roleCfg?.name ?? 'worker',
                      PERCH_ALLOW_NESTED_TASK: params.allowNestedTask === true ? '1' : '0',
                    }
                  : process.env;
                checkOperation(operation);
                const startedResult = await runPerchCli(nativeArgs, { signal, timeoutMs: 45000, env: childEnv });
                if (startedResult.code !== 0) {
                  if (params.native === undefined && roleCfg?.native === undefined) return { fallback: true as const };
                  throw new Error(cliErrorMessage(startedResult, 'perch start --native failed'));
                }
                const started = parseJson(startedResult.stdout) as { provider?: string; mode?: string; pane?: unknown };
                const paneRef = normalizePaneRef(started.pane);
                if (stopping || epoch !== sessionEpoch) {
                  await closePaneRef(paneRef);
                  checkOperation(operation);
                }
                if (provider === 'agy' && agyInlineLaunchPrompt === undefined) {
                  return { fallback: false as const, id: undefined, started, paneRef, promptAlreadyDelivered: false };
                }
                let discovered: { id: string; launchTokenOnly: boolean; resumeId?: string } | undefined;
                try {
                  discovered = await waitForNewNativeSession(provider, beforeIds, discoverMs, signal, { pane: paneRef, launchId });
                } catch (error) {
                  if (agyInlineLaunchPrompt !== undefined && !stopping && epoch === sessionEpoch) retainUnidentifiedBoard(paneRef);
                  else await closePaneRef(paneRef);
                  throw error;
                }
                if (!discovered) {
                  if (agyInlineLaunchPrompt !== undefined && !stopping && epoch === sessionEpoch) {
                    const pendingId = retainUnidentifiedBoard(paneRef);
                    throw new Error(`Native ${provider} pane opened, but no controllable session registered in time (${Math.round(discoverMs / 1000)}s). Inline task may be running; pane and board access preserved as ${pendingId}. Inspect it before retrying or close it explicitly.`);
                  }
                  // Clean up orphan pane on discovery timeout so it does not litter the terminal.
                  await closePaneRef(paneRef);
                  throw new Error(`Native ${provider} pane opened, but no controllable session registered in time (${Math.round(discoverMs / 1000)}s). Orphan pane closed. Ensure perch integration install ${provider} is active, or retry with native=false.`);
                }
                const discoveredId = discovered.id;
                checkOperation(operation);
                if (operation) operation.id = discoveredId;
                evictRetiredByName(taskName);
                if (paneRef?.backend === 'tern') {
                  rightPaneStack.push({ id: paneRef.id, sessionId: discoveredId });
                }
                const boundItem = commitBoardReservation(discoveredId);
                const liveNative = provider === 'omp' ? await readLiveWorkerInfo(discoveredId, provider, signal) : undefined;
                const resolvedNativeModel = resolveEffectiveModel(model, liveNative?.thinkingLevel);
                ensureTask(discoveredId, {
                  ...(taskName ? { name: taskName } : {}),
                  ...(roleCfg ? { role: roleCfg.name } : {}),
                  ...(params.allowNestedTask === true ? { allowNestedTask: true } : {}),
                  ...(repoRoot ? { repoRoot } : {}),
                  ...(writeTarget.writeCwd ? { writeCwd: writeTarget.writeCwd } : {}),
                  roleIsWrite: baseWriteRole,
                  isWriteRole: writeRole,
                  ...(pendingRolePrompt ? { pendingRolePrompt } : {}),
                  ...(pendingAgyHint ? { pendingAgyHint } : {}),
                  provider,
                  mode: 'native',
                  ...(discovered.resumeId ? { conversationId: discovered.resumeId, resumeId: discovered.resumeId, launchTokenOnly: false } : discovered.launchTokenOnly ? { launchTokenOnly: true } : {}),
                  historyStartsEmpty: true,
                  ...(resolvedNativeModel.model ? { model: resolvedNativeModel.model } : {}),
                  ...(resolvedNativeModel.requestedModel ? { requestedModel: resolvedNativeModel.requestedModel } : {}),
                  ...(resolvedNativeModel.thinkingLevel ? { thinkingLevel: resolvedNativeModel.thinkingLevel } : {}),
                  cwd,
                  ...(paneRef ? { pane: paneRef } : {}),
                  ...(boundItem ? { boardItem: boundItem, boardRoot } : {}),
                  state: agyInlineLaunchPrompt !== undefined ? 'running' : 'idle',
                  unhandled: false,
                  ...(agyInlineLaunchPrompt !== undefined ? { turnSeq: 1, startedAt: Date.now(), finishedAt: undefined } : {}),
                  error: undefined,
                  heartbeatCount: 0,
                });
                updatePerchUi(ctx);
                return {
                  fallback: false as const,
                  id: discoveredId,
                  started,
                  paneRef,
                  boardItem: boundItem,
                  conversationId: discovered.resumeId,
                  resolvedModel: resolvedNativeModel,
                  promptAlreadyDelivered: agyInlineLaunchPrompt !== undefined,
                };
              });

              checkOperation(operation);
              if (!nativeResult.fallback) {
                const { id, started, boardItem, conversationId: nativeConversationId, promptAlreadyDelivered } = nativeResult;
                const nativeModelMeta = nativeResult.resolvedModel?.thinkingLevel ? nativeResult.resolvedModel : {};
                if (!id) {
                  failBoardReservation('Native session started without initial prompt or session ID.');
                  return emit({
                    provider,
                    mode: 'native',
                    pane: started.pane,
                    ...(taskName ? { name: taskName } : {}),
                  });
                }
                if (promptAlreadyDelivered) {
                  const shouldNotify = params.notify !== false;
                  if (shouldNotify || maxConcurrent > 0) startWatcher(id, heartbeatMs, shouldNotify);
                  return emit({
                    id,
                    provider,
                    mode: 'native',
                    pane: started.pane,
                    ...(taskName ? { name: taskName } : {}),
                    ...(roleCfg ? { role: roleCfg.name } : {}),
                    ...(nativeConversationId ? { conversationId: nativeConversationId } : {}),
                    ...startSkillMeta,
                    ...nativeModelMeta,
                    ...(boardItem ? { boardItem } : {}),
                    ...writeScopeMeta,
                    ...sharedWorktreeMeta,
                    accepted: true,
                    notify: shouldNotify,
                  });
                }
                if (effectivePrompt !== undefined) {
                  const delivered = await deliverPrompt(id, effectivePrompt, {
                    operation, monitor: maxConcurrent > 0,
                    signal,
                    notify: params.notify !== false,
                    heartbeatMs,
                    name: taskName,
                  });
                  return emit({
                    id,
                    provider,
                    mode: 'native',
                    pane: started.pane,
                    ...(taskName ? { name: taskName } : {}),
                    ...(roleCfg ? { role: roleCfg.name } : {}),
                    ...(nativeConversationId ? { conversationId: nativeConversationId } : {}),
                    ...startSkillMeta,
                    ...nativeModelMeta,
                    ...(boardItem ? { boardItem } : {}),
                    ...writeScopeMeta,
                    ...sharedWorktreeMeta,
                    ...delivered,
                  });
                }
                return emit({
                  id,
                  provider,
                  mode: 'native',
                  pane: started.pane,
                  ...(taskName ? { name: taskName } : {}),
                  ...(roleCfg ? { role: roleCfg.name } : {}),
                  ...(nativeConversationId ? { conversationId: nativeConversationId } : {}),
                  ...startSkillMeta,
                  ...nativeModelMeta,
                  ...(boardItem ? { boardItem } : {}),
                  ...writeScopeMeta,
                  ...sharedWorktreeMeta,
                });
              }
            }

            const args = ['start', provider, '--cwd', cwd, '--json'];
            if (model) args.push('--model', model);
            if (params.executable) args.push('--executable', params.executable);
            if (params.pane) {
              if (!PANES.has(params.pane)) throw new Error(`Unsupported pane: ${params.pane}`);
              args.push('--pane', params.pane);
            }
            if (params.workspace) args.push('--workspace', params.workspace);
            if (params.tab) args.push('--tab', params.tab);
            const managedStartEnv: NodeJS.ProcessEnv = {
              ...process.env,
              PERCH_RETURN_IDENTITY: '1',
              ...(provider === 'omp'
                ? {
                    PERCH_WORKER_ROLE: roleCfg?.name ?? 'worker',
                    PERCH_ALLOW_NESTED_TASK: params.allowNestedTask === true ? '1' : '0',
                  }
                : {}),
            };
            const startedResult = await runPerchCli(args, { signal, timeoutMs: 45000, env: managedStartEnv });
            if (startedResult.code !== 0) throw new Error(cliErrorMessage(startedResult, 'perch start failed'));
            const started = parseJson(startedResult.stdout) as { id?: string; provider?: string; pane?: unknown; thinkingLevel?: string; conversationId?: string; pid?: unknown; _pid?: unknown; _identity?: { id?: string; generation?: string } };
            if (!started?.id) throw new Error('perch start did not return a session ID');
            const { _identity, _pid, ...publicStarted } = started;
            const startedConversationId = typeof started.conversationId === 'string' && started.conversationId.trim() ? started.conversationId.trim() : undefined;
            const managedIdentity = _identity?.id === started.id && typeof _identity.generation === 'string' && _identity.generation ? { id: started.id, generation: _identity.generation } : undefined;
            const startedPid = parsePositivePid(_pid ?? started.pid) ?? pidFromOmpGeneration(managedIdentity?.generation);
            if (managedIdentity) {
              managedIdentities.set(started.id, managedIdentity);
            } else managedIdentities.delete(started.id);
            if (startedPid !== undefined) {
              managedPids.set(started.id, startedPid);
            } else managedPids.delete(started.id);
            if (operation) operation.id = started.id;
            if (stopping || epoch !== sessionEpoch) {
              // 迟到启动也必须保留未确认关闭的名额，避免新主控再次超配。
              uncertainCloses.add(started.id);
              closeObservations.set(workerKey(started.id), { generation: managedIdentity?.generation, retry: false });
              try {
                const closeArgs = managedCloseArgs(started.id, managedIdentity, true, true);
                const cleanup = await runPerchCli(closeArgs, { timeoutMs: 3000 });
                const receipt = parseJson(cleanup.stdout) as { id?: string; closed?: boolean } | undefined;
                if (cleanup.code === 0 && receipt?.id === started.id && receipt.closed === true) {
                  uncertainCloses.delete(started.id);
                  managedIdentities.delete(started.id);
                  managedPids.delete(started.id);
                  closeObservations.delete(workerKey(started.id));
                }
              } catch {}
              checkOperation(operation);
            }
            const boundItem = commitBoardReservation(started.id);
            const resolvedManagedModel = resolveEffectiveModel(model, started.thinkingLevel);
            const managedModelMeta = resolvedManagedModel.thinkingLevel ? resolvedManagedModel : {};
            evictRetiredByName(taskName);
            ownedSessions.add(started.id);
            ensureTask(started.id, {
              ...(taskName ? { name: taskName } : {}),
              ...(roleCfg ? { role: roleCfg.name } : {}),
              ...(params.allowNestedTask === true ? { allowNestedTask: true } : {}),
              ...(repoRoot ? { repoRoot } : {}),
              ...(writeTarget.writeCwd ? { writeCwd: writeTarget.writeCwd } : {}),
              roleIsWrite: baseWriteRole,
              isWriteRole: writeRole,
              ...(pendingRolePrompt ? { pendingRolePrompt } : {}),
              ...(pendingAgyHint ? { pendingAgyHint } : {}),
              provider,
              mode: 'managed',
              ...(startedPid !== undefined ? { pid: startedPid } : {}),
              ...(startedConversationId ? { conversationId: startedConversationId } : {}),
              historyStartsEmpty: true,
              ...(resolvedManagedModel.model ? { model: resolvedManagedModel.model } : {}),
              ...(resolvedManagedModel.requestedModel ? { requestedModel: resolvedManagedModel.requestedModel } : {}),
              ...(resolvedManagedModel.thinkingLevel ? { thinkingLevel: resolvedManagedModel.thinkingLevel } : {}),
              cwd,
              ...(boundItem ? { boardItem: boundItem, boardRoot } : {}),
              state: 'idle',
              unhandled: false,
              error: undefined,
              heartbeatCount: 0,
            });
            updatePerchUi(ctx);
            if (effectivePrompt !== undefined) {
              const delivered = await deliverPrompt(started.id, effectivePrompt, {
                operation, monitor: maxConcurrent > 0,
                signal,
                notify: params.notify !== false,
                heartbeatMs,
                name: taskName,
              }).catch(error => {
                throw new Error(`Session ${started.id} started, but initial send failed: ${error instanceof Error ? error.message : String(error)}`);
              });
              return emit({
                ...publicStarted,
                ...(taskName ? { name: taskName } : {}),
                ...(roleCfg ? { role: roleCfg.name } : {}),
                ...startSkillMeta,
                ...managedModelMeta,
                ...(boundItem ? { boardItem: boundItem } : {}),
                ...writeScopeMeta,
                ...sharedWorktreeMeta,
                ...delivered,
              });
            }
            return emit({
              ...publicStarted,
              ...(taskName ? { name: taskName } : {}),
              ...(roleCfg ? { role: roleCfg.name } : {}),
              ...startSkillMeta,
              ...managedModelMeta,
              ...(boundItem ? { boardItem: boundItem } : {}),
              ...writeScopeMeta,
              ...sharedWorktreeMeta,
            });
          } catch (error) {
            failBoardReservation(error instanceof Error ? error.message : String(error));
            throw error;
          }
        }
        let rawTarget = params.id ?? params.name;
        if (!rawTarget && params.op === 'wait') {
          const runningTasks = [...tasks.values()].filter(t => t.state === 'running');
          const activeTasks = runningTasks.length > 0 ? runningTasks : [...tasks.values()];
          if (activeTasks.length === 1) rawTarget = activeTasks[0].id;
        }
        if (!rawTarget) throw new Error(`perch ${params.op} requires id or name`);
        if (/[?*]/.test(rawTarget)) throw new Error('Worker ID or name must be complete.');
        const resolved = resolveWorkerTarget(rawTarget);
        const targetId = resolved.id;

        if (params.op === 'send') {
          if (!resolved.task && resolved.retired?.detached) {
            throw new Error(`Worker ${targetId} was detached after an unconfirmed close and cannot receive messages. Start a fresh worker with perch op=start instead.`);
          }
          const rawMessage = params.text ?? params.prompt;
          if (!rawMessage || !rawMessage.trim()) throw new Error('perch send requires non-empty text');
          if ((params.item !== undefined) !== (params.boardRole !== undefined)) {
            const example = params.item !== undefined
              ? `Pass boardRole="execute" (or "review") alongside item="${params.item}", e.g. { op: "send", id: "${targetId}", text: "...", item: "${params.item}", boardRole: "execute" }.`
              : `Pass item="<board-item-id>" alongside boardRole="${params.boardRole}", e.g. { op: "send", id: "${targetId}", text: "...", item: "i-...", boardRole: "${params.boardRole}" }.`;
            throw new Error(`Binding a board item requires both item and boardRole (execute or review). ${example}`);
          }
          const heartbeatMs = resolveHeartbeatMs(params.heartbeatSeconds, config, perchModeEnabled);
          const taskName = sanitizeName(params.name);
          const sendBoardRoot = resolved.task?.boardRoot ?? resolved.retired?.boardRoot ?? safeSessionFile(ctx);
          const rebindRequest = params.item !== undefined && params.boardRole !== undefined
            ? (() => {
                if (!sendBoardRoot) throw new Error('Cannot bind a board item because the session board is unavailable.');
                return { boardRoot: sendBoardRoot, item: params.item, role: params.boardRole };
              })()
            : undefined;
          const sendOpts = {
            operation, monitor: maxConcurrent > 0,
            signal,
            notify: params.notify !== false,
            heartbeatMs,
            name: taskName ?? resolved.task?.name ?? resolved.retired?.name,
            steer: params.steer,
            ...(rebindRequest ? { rebindRequest } : {}),
          };
          const sendRole = resolved.task?.role ?? resolved.retired?.role;
          const sendRoleCfg = sendRole ? config.roles[sendRole] : undefined;
          const sendBaseWrite = resolved.task?.roleIsWrite ?? resolved.retired?.roleIsWrite ?? isWriteRole(sendRole, sendRoleCfg);
          const sendCwd = resolved.task?.cwd ?? resolved.retired?.cwd ?? ctx.cwd;
          const sendWriteTarget = await resolveWriteLockTarget(sendCwd, sendBaseWrite, {
            writeCwd: params.writeCwd?.trim(),
            readOnly: params.readOnly,
            priorWriteCwd: resolved.task?.writeCwd ?? resolved.retired?.writeCwd,
            priorRepoRoot: resolved.task?.repoRoot ?? resolved.retired?.repoRoot,
            // 未开始首轮的 worker 继承 start 指定的只读范围。后续新轮次按角色重新申请写锁。
            priorIsWriteRole: resolved.task?.turnSeq === 0 ? resolved.task.isWriteRole : undefined,
          });
          const sendWriteScopeMeta = {
            ...(params.writeCwd !== undefined && sendWriteTarget.writeCwd ? { writeCwd: sendWriteTarget.writeCwd } : {}),
            ...(params.readOnly === true ? { readOnly: true } : {}),
          };
          const reactivatingIdleWriter = (resolved.retired && !resolved.task)
            || (resolved.task !== undefined && resolved.task.state !== 'running');
          const explicitScope = params.writeCwd !== undefined || params.readOnly !== undefined;
          const changingRunningWriteTarget = resolved.task?.state === 'running'
            && params.queue !== true
            && (explicitScope || (sendWriteTarget.isWriteRole && resolved.task.isWriteRole === false));
          const isManagedAgyTarget = targetId.startsWith('agy:') && !/^agy:(?:native|pid)-/.test(targetId) && resolved.task?.mode !== 'native';
          if (changingRunningWriteTarget && isManagedAgyTarget) {
            throw new Error(`Cannot change writeCwd or readOnly while managed AGY worker ${taskLabel(targetId, resolved.task)} is running (AGY queues follow-ups behind the active turn). Wait for the current turn to complete or pass queue=true to apply the new write scope on the next turn.`);
          }
          // Claude/Codex 的托管 steer 会直接进入后端队列，收到回执后已无法撤销。
          if (changingRunningWriteTarget && params.steer && resolved.task?.mode !== 'native' && /^(claude|codex):/.test(targetId)) {
            throw new Error(`Cannot change writeCwd or readOnly while steering managed worker ${taskLabel(targetId, resolved.task)}. Wait for completion or use queue=true without steer to change scope on the next turn.`);
          }
          if ((reactivatingIdleWriter || changingRunningWriteTarget) && sendWriteTarget.isWriteRole && sendWriteTarget.repoRoot && params.allowSharedWorktree !== true) {
            claimWriteWorktree(operation, sendWriteTarget.repoRoot, targetId, sendOpts.name ?? targetId);
          }
          if (params.queue === true && resolved.task?.state === 'running') {
            // 运行中排队前先拒绝看板改绑与满队列，避免失败路径提前污染看板状态。
            if (rebindRequest) {
              throw new Error('Cannot combine queue=true with board item/boardRole rebinding while the worker is still running. Wait for the current turn to complete before rebinding a board item.');
            }
            if (resolved.task.queuedMessage) {
              throw new Error(`QUEUE_FULL: worker ${taskLabel(targetId, resolved.task)} already has 1 queued follow-up message (turn #${resolved.task.turnSeq}). Wait for it to finish or pass steer=true.`);
            }
            resolved.task.queuedMessage = {
              text: rawMessage,
              notify: params.notify !== false,
              heartbeatMs,
              name: sendOpts.name,
              ...(params.allowSharedWorktree === true ? { allowSharedWorktree: true } : {}),
              ...(params.writeCwd !== undefined ? { writeCwd: params.writeCwd.trim() } : {}),
              ...(params.readOnly !== undefined ? { readOnly: params.readOnly } : {}),
            };
            if (!watchers.has(targetId)) {
              startWatcher(targetId, heartbeatMs, false);
            }
            updatePerchUi(ctx);
            return emit({
              id: targetId,
              ...(sendOpts.name ? { name: sendOpts.name } : {}),
              accepted: true,
              queued: true,
              queueLength: 1,
              turnSeq: resolved.task.turnSeq,
              notify: params.notify !== false,
              ...sendWriteScopeMeta,
              ...sharedWorktreeMeta,
            });
          }
          if (resolved.retired && !resolved.task) {
            const retiredWithScope = {
              ...resolved.retired,
              roleIsWrite: sendBaseWrite,
              isWriteRole: sendWriteTarget.isWriteRole,
              writeCwd: sendWriteTarget.writeCwd,
              repoRoot: sendWriteTarget.repoRoot,
            };
            return emit({ ...(await reviveWorkerAndDeliver(retiredWithScope, rawMessage, ctx, config, sendOpts)), ...sendWriteScopeMeta, ...sharedWorktreeMeta });
          }
          // 热复用已有 live worker 时支持直接改绑新 board item，或同步外部 board op=assign 后的最新绑定并刷新 token。
          let message = rawMessage;
          let reboundBoardItem: string | undefined;
          if (rebindRequest) {
            ownedBoardRoots.add(rebindRequest.boardRoot);
            withBoard(rebindRequest.boardRoot, store => {
              const existing = store.bindingForWorker(targetId);
              const item = store.snapshot().items.find(entry => entry.id === rebindRequest.item);
              const alreadyActive = !!existing && existing.item === rebindRequest.item && existing.role === rebindRequest.role && (
                (rebindRequest.role === 'execute' && item?.state === 'working' && sameWorkerIdentity(item.owner, targetId))
                || (rebindRequest.role === 'review' && item?.state === 'reviewing' && sameWorkerIdentity(item.reviewer, targetId))
              );
              if (!alreadyActive) {
                store.apply({ kind: 'main', id: 'main' }, { op: 'assign', item: rebindRequest.item, worker: targetId, role: rebindRequest.role });
              }
              store.rebindWorker(targetId, targetId, name);
            });
            boardBridge.rebind(targetId, targetId, rebindRequest.item, rebindRequest.role);
            if (resolved.task?.pendingRolePrompt) resolved.task.pendingRolePrompt.boardContext = undefined;
            reboundBoardItem = rebindRequest.item;
            const refreshed = await refreshBoardAccessForWorker(rebindRequest.boardRoot, targetId, rebindRequest.item, rebindRequest.role, true);
            if (!refreshed && resolved.task?.pendingRolePrompt) throw new Error('Cannot refresh board access for the reassigned worker.');
            ensureTask(targetId, { boardItem: rebindRequest.item, boardRoot: rebindRequest.boardRoot });
            if (refreshed && resolved.task?.pendingRolePrompt) {
              resolved.task.pendingRolePrompt.boardContext = refreshed;
              resolved.task.pendingRolePrompt.boardRole = rebindRequest.role;
            } else if (refreshed) message = `${refreshed}\n\n${rawMessage}`;
          } else if (sendBoardRoot && resolved.task) {
            const liveBinding = withBoard(sendBoardRoot, store => store.bindingForWorker(targetId), false);
            if (liveBinding && (liveBinding.item !== resolved.task.boardItem || (resolved.task.pendingRolePrompt?.boardRole && liveBinding.role !== resolved.task.pendingRolePrompt.boardRole))) {
              boardBridge.rebind(targetId, targetId, liveBinding.item, liveBinding.role);
              if (resolved.task.pendingRolePrompt) resolved.task.pendingRolePrompt.boardContext = undefined;
              reboundBoardItem = liveBinding.item;
              const refreshed = await refreshBoardAccessForWorker(sendBoardRoot, targetId, liveBinding.item, liveBinding.role, true);
              if (!refreshed && resolved.task.pendingRolePrompt) throw new Error('Cannot refresh board access for the reassigned worker.');
              ensureTask(targetId, { boardItem: liveBinding.item, boardRoot: sendBoardRoot });
              if (refreshed && resolved.task.pendingRolePrompt) {
                resolved.task.pendingRolePrompt.boardContext = refreshed;
                resolved.task.pendingRolePrompt.boardRole = liveBinding.role;
              } else if (refreshed) message = `${refreshed}\n\n${rawMessage}`;
            } else if (!liveBinding && resolved.task.pendingRolePrompt) {
              resolved.task.pendingRolePrompt.boardContext = undefined;
            }
          }
          try {
            const delivered = await deliverPrompt(targetId, message, {
              ...sendOpts,
              explicitScope,
              writeScope: { roleIsWrite: sendBaseWrite, ...sendWriteTarget },
            });
            if (changingRunningWriteTarget && delivered.queued === true) {
              throw new Error(`Cannot change writeCwd or readOnly while worker ${taskLabel(targetId, resolved.task)} is running: the follow-up was queued behind the active turn, so the original write lock remains held until the current turn completes.`);
            }
            return emit({
              id: targetId,
              ...(sendOpts.name ? { name: sendOpts.name } : {}),
              ...(reboundBoardItem ? { boardItem: reboundBoardItem } : {}),
              ...sendWriteScopeMeta,
              ...sharedWorktreeMeta,
              ...delivered,
            });
          } catch (error) {
            checkOperation(operation);
            const errMsg = error instanceof Error ? error.message : String(error);
            const fallbackBase = resolved.task ?? resolved.retired ?? {
              id: targetId,
              provider: targetId.includes(':') ? targetId.split(':', 1)[0] : undefined,
              mode: (targetId.startsWith('agy:native-') ? 'native' : 'managed') as 'native' | 'managed',
            };
            const fallbackRef = {
              ...fallbackBase,
              roleIsWrite: sendBaseWrite,
              isWriteRole: sendWriteTarget.isWriteRole,
              writeCwd: sendWriteTarget.writeCwd,
              repoRoot: sendWriteTarget.repoRoot,
            };
            if (error instanceof Error && 'deliveryRejected' in error && error.deliveryRejected === true && CLOSED_SESSION_RE.test(errMsg) && isResumableWorker(fallbackRef)) {
              return emit({ ...(await reviveWorkerAndDeliver(fallbackRef, rawMessage, ctx, config, sendOpts)), ...sendWriteScopeMeta, ...sharedWorktreeMeta });
            }
            throw error;
          }
        }
        if (params.op === 'wait') {
          if (params.timeout !== undefined && (!Number.isSafeInteger(params.timeout) || params.timeout < 0 || params.timeout > 86400)) {
            throw new Error('timeout must be an integer between 0 and 86400 seconds');
          }
          const observedTask = tasks.get(targetId);
          const waitPollKey = observedTask ? `wait:${targetId}:${observedTask.identitySeq}:${observedTask.turnSeq}` : undefined;
          const prevWaitPolls = waitPollKey ? (turnPollCounts.get(waitPollKey) ?? 0) : 0;
          // 原生 AGY 尚未拿到 hook（launchTokenOnly）时不退化为 30s 同步阻塞；其他运行中 worker 同轮第 2 次起切有界阻塞退避。
          const isAgyMonitorInitializing = observedTask?.provider === 'agy' && observedTask?.mode === 'native' && observedTask?.launchTokenOnly === true;
          if (!isAgyMonitorInitializing) {
            const waitCooldownError = checkNonBlockingWaitCooldown(observedTask, { watcherAttached: watchers.get(targetId)?.notify === true });
            if (waitCooldownError) throw new Error(waitCooldownError);
          }
          const repeatRunningPoll = perchModeEnabled && prevWaitPolls >= 1 && observedTask?.state === 'running' && !isAgyMonitorInitializing;
          const forceNonBlocking = perchModeEnabled && !repeatRunningPoll && (params.timeout === undefined || params.timeout > 0);
          const effectiveTimeout = forceNonBlocking
            ? 0
            : repeatRunningPoll
              ? Math.min(Math.max(1, params.timeout ?? 30), 30)
              : params.timeout;
          if (waitPollKey && observedTask?.state === 'running' && !isAgyMonitorInitializing) {
            turnPollCounts.set(waitPollKey, prevWaitPolls + 1);
          }
          const args = ['wait', targetId, '--json'];
          if (effectiveTimeout !== undefined) {
            args.push('--timeout', String(effectiveTimeout));
          }
          const observedTurn = observedTask?.turnSeq;
          const observedFinish = observedTask?.finishSeq;
          const result = await runPerchCli(args, { signal });
          let parsed: { status?: string; error?: string; queuedNotDelivered?: number; reason?: string } | undefined;
          try { parsed = parseJson(result.stdout) as typeof parsed; } catch {}
          if (parsed && typeof parsed === 'object') {
            if (forceNonBlocking && parsed.status === 'timeout') {
              const isMonitorNotReady = parsed.reason === 'monitor_not_ready';
              if (isMonitorNotReady && resolved.task && !closingWorkers.has(targetId) && watchers.get(targetId)?.notify !== true) {
                startWatcher(targetId, resolveHeartbeatMs(params.heartbeatSeconds, config, perchModeEnabled), true);
              }
              const hasWatcher = watchers.get(targetId)?.notify === true;
              if (observedTask && hasWatcher && !isMonitorNotReady) {
                observedTask.lastNonBlockingWaitAt = Date.now();
                observedTask.lastNonBlockingWaitTurnSeq = observedTask.turnSeq;
              }
              const details = {
                id: targetId,
                ...(resolved.task?.name ? { name: resolved.task.name } : {}),
                status: 'running',
                ...(isMonitorNotReady ? { reason: 'monitor_not_ready' } : {}),
                nonBlocking: true,
                watcherAttached: hasWatcher,
                note: isMonitorNotReady
                  ? (hasWatcher
                    ? 'Worker is starting (AGY monitoring is initializing) and async watcher is attached. End your turn and wait for the automatic [Perch async update].'
                    : 'Worker is starting (AGY monitoring is initializing); check later with perch op=list or op=history.')
                  : (hasWatcher
                    ? 'Worker is still running. End your turn and wait for the automatic [Perch async update].'
                    : 'Worker is still running (no async watcher attached; check later with perch op=list or op=history).'),
              };
              const version = workerReadVersion(targetId);
              return version ? emitPerchRead(['wait', epoch, ctx.sessionManager.getSessionId(), targetId, effectiveTimeout ?? null], details, [version, details], params.full === true, `Worker ${targetId}: running.`) : emit(details);
            }
            if (!forceNonBlocking && perchModeEnabled && effectiveTimeout === 0 && parsed.status === 'timeout' && parsed.reason !== 'monitor_not_ready' && observedTask && watchers.get(targetId)?.notify === true) {
              observedTask.lastNonBlockingWaitAt = Date.now();
              observedTask.lastNonBlockingWaitTurnSeq = observedTask.turnSeq;
            }
            const task = tasks.get(targetId);
            if (!stopping && epoch === sessionEpoch && task && task === observedTask && task.turnSeq === observedTurn
                && !closingWorkers.has(targetId) && terminalReceipt(result, targetId)) {
              const watcherWasNotifying = watchers.get(targetId)?.notify === true;
              if (task.finishSeq === observedFinish && (task.state === 'running' || task.state === 'idle')) {
                task.state = parsed.status as TaskState;
                task.finishSeq = ++finishCounter;
                task.finishedAt = Date.now();
                if (watcherWasNotifying && task.acknowledgedAt === undefined) task.unhandled = true;
              }
              uncertainWorkers.delete(targetId);
              if (typeof parsed.error === 'string') task.error = parsed.error;
              pendingEvents.delete(targetId);
              const finishSeq = task.finishSeq;
              const queueError = Number.isSafeInteger(parsed.queuedNotDelivered) && parsed.queuedNotDelivered! > 0
                ? `${parsed.error ? `${parsed.error}; ` : ''}${parsed.queuedNotDelivered} queued follow-up(s) not delivered; do not resend automatically${parsed.reason ? ` (${parsed.reason})` : ''}`
                : parsed.error;
              const terminalData = await readTerminalHistory(targetId, task.turnSeq);
              if (!stopping && epoch === sessionEpoch && tasks.get(targetId) === task && task.turnSeq === observedTurn && task.finishSeq === finishSeq) {
                recordTerminal(targetId, task, task.turnSeq, parsed.status ?? 'completed', queueError, { ...terminalData, reply: queueError ? undefined : terminalData.reply });
              }
              updatePerchUi(ctx);
            }
            const version = workerReadVersion(targetId);
            return version ? emitPerchRead(['wait', epoch, ctx.sessionManager.getSessionId(), targetId, effectiveTimeout ?? null], parsed, [version, parsed], params.full === true, `Worker ${targetId}: ${parsed.status ?? 'unknown'}.`) : emit(parsed);
          }
          throw new Error(cliErrorMessage(result, 'perch wait failed'));
        }
        if (params.op === 'history') {
          const args = ['history', targetId, '--json'];
          if (params.all) args.push('--all');
          else if (params.limit !== undefined) {
            if (!Number.isSafeInteger(params.limit) || params.limit <= 0) throw new Error('limit must be a positive integer');
            args.push('--limit', String(params.limit));
          }
          const observedTask = tasks.get(targetId);
          const observedTurn = observedTask?.turnSeq;
          const observedFinish = observedTask?.finishSeq;
          const observedState = observedTask?.state;
          const observedHistory = observedTask && observedTurn !== undefined && observedTask.replyTurnSeq === observedTurn && observedTask.replyFinishSeq === observedFinish && observedTask.replyHistoryValid ? observedTask.replyHistory : undefined;
          const result = await runPerchCli(args, { signal, timeoutMs: 15000 });
          if (result.code !== 0) {
            const errMsg = cliErrorMessage(result, 'perch history failed');
            const cachedHistory = observedTask?.lastHistory ?? observedTask?.replyHistory ?? resolved.retired?.lastHistory;
            if (CLOSED_SESSION_RE.test(errMsg) && cachedHistory?.length) {
              const sliced = params.all ? cachedHistory : cachedHistory.slice(-(params.limit ?? 20));
              if (observedTask && observedTask.state !== 'running') {
                observedTask.acknowledgedAt = Date.now();
                observedTask.unhandled = false;
                pendingEvents.delete(targetId);
                updatePerchUi(ctx);
              }
              return emit(sliced);
            }
            throw new Error(errMsg);
          }
          if (stopping || epoch !== sessionEpoch) throw new Error('Perch session changed; history receipt ignored.');
          const messages = parseJson(result.stdout);
          const task = tasks.get(targetId);
          if (task && Array.isArray(messages) && messages.length > 0
              && messages.every(entry => entry && typeof entry.role === 'string' && typeof entry.text === 'string')) {
            if (params.all || messages.length >= (task.lastHistory?.length ?? 0)) {
              task.lastHistory = messages as Array<{ role: string; text: string }>;
            }
          }
          // 返回窗口必须是已确认快照的唯一尾部，重复文本无法证明归属时保留提醒。
          let coversTurn = false;
          if (observedHistory && Array.isArray(messages) && messages.length > 0 && messages.length <= observedHistory.length) {
            const start = observedHistory.length - messages.length;
            for (let offset = 0; offset <= start; offset++) {
              if (messages.every((entry, index) => entry?.role === observedHistory[offset + index]?.role && entry?.text === observedHistory[offset + index]?.text)) {
                coversTurn = offset === start;
                break;
              }
            }
          }
          if (task && task === observedTask && observedState !== 'running' && task.turnSeq === observedTurn && task.finishSeq === observedFinish && task.replyHistory === observedHistory && coversTurn) {
            task.acknowledgedAt = Date.now();
            task.unhandled = false;
            pendingEvents.delete(targetId);
          }
          updatePerchUi(ctx);
          // 回包跨越轮次、完成代际或状态时，不用旧内容命中或写入新代际缓存。
          const version = task && task === observedTask && task.turnSeq === observedTurn && task.finishSeq === observedFinish && task.state === observedState
            ? workerReadVersion(targetId) : undefined;
          const details = messages ?? [];
          if (!version) return emit(details);
          const historyPollKey = task ? `history:${targetId}:${task.identitySeq}:${task.turnSeq}` : undefined;
          const prevHistPolls = historyPollKey ? (turnPollCounts.get(historyPollKey) ?? 0) : 0;
          if (historyPollKey && task?.state === 'running') turnPollCounts.set(historyPollKey, prevHistPolls + 1);
          const baseSummary = `Worker ${targetId}: ${task?.state ?? 'unknown'}, turn ${task?.turnSeq ?? 0}.`;
          const waitHint = watchers.get(targetId)?.notify === true
            ? 'End your turn now and wait for the automatic [Perch async update].'
            : 'Wait briefly before checking again instead of polling in a tight loop.';
          const summary = task?.state === 'running' && prevHistPolls >= 1
            ? `${baseSummary} STOP POLLING: worker is still running with no new output. ${waitHint}`
            : baseSummary;
          return emitPerchRead(['history', epoch, ctx.sessionManager.getSessionId(), targetId, params.all === true, params.limit ?? null], details, [version, details], params.full === true, summary);
        }
        if (params.op === 'resume') {
          if (!resolved.task && resolved.retired?.detached) {
            throw new Error(`Worker ${targetId} was detached after an unconfirmed close and cannot be resumed. Start a fresh worker with perch op=start instead.`);
          }
          const ref = resolved.retired ?? resolved.task;
          const resumeRole = ref?.role;
          const resumeRoleCfg = resumeRole ? config.roles[resumeRole] : undefined;
          const resumeBaseWrite = ref?.roleIsWrite ?? isWriteRole(resumeRole, resumeRoleCfg);
          const resumeCwd = ref?.cwd ?? ctx.cwd;
          const resumeWriteTarget = await resolveWriteLockTarget(resumeCwd, resumeBaseWrite, {
            writeCwd: params.writeCwd?.trim(),
            readOnly: params.readOnly,
            priorWriteCwd: ref?.writeCwd,
            priorRepoRoot: ref?.repoRoot,
            priorIsWriteRole: resolved.task?.state === 'running' ? ref?.isWriteRole : undefined,
          });
          const resumeWriteScopeMeta = {
            ...(params.writeCwd !== undefined && resumeWriteTarget.writeCwd ? { writeCwd: resumeWriteTarget.writeCwd } : {}),
            ...(params.readOnly === true ? { readOnly: true } : {}),
          };
          if (resolved.task?.state === 'running' && (params.writeCwd !== undefined || params.readOnly !== undefined)) {
            throw new Error(`Cannot change writeCwd or readOnly via perch op=resume while worker ${taskLabel(targetId, resolved.task)} is still running. Wait for the current turn to complete before changing its write scope.`);
          }
          if (resumeWriteTarget.isWriteRole && resumeWriteTarget.repoRoot && params.allowSharedWorktree !== true) {
            claimWriteWorktree(operation, resumeWriteTarget.repoRoot, targetId, sanitizeName(params.name) ?? ref?.name ?? targetId);
          }
          if (ref?.mode === 'native') {
            if (!ref.resumeId && ref.launchTokenOnly === true) {
              throw new Error(`Cannot auto-resume native ${ref.provider ?? 'worker'} session ${targetId}: only a temporary launch token was recorded (real conversation ID is unavailable). Start a fresh worker with perch op=start and full handoff.`);
            }
            const msg = params.text ?? params.prompt;
            if (msg && msg.trim()) {
              const heartbeatMs = resolveHeartbeatMs(params.heartbeatSeconds, config, perchModeEnabled);
              const refWithScope = {
                ...ref,
                roleIsWrite: resumeBaseWrite,
                isWriteRole: resumeWriteTarget.isWriteRole,
                writeCwd: resumeWriteTarget.writeCwd,
                repoRoot: resumeWriteTarget.repoRoot,
              };
              return emit({
                ...(await reviveWorkerAndDeliver(refWithScope, msg, ctx, config, {
                  operation, monitor: maxConcurrent > 0,
                  signal,
                  notify: params.notify !== false,
                  heartbeatMs,
                  name: sanitizeName(params.name) ?? ref.name,
                })),
                ...resumeWriteScopeMeta,
                ...sharedWorktreeMeta,
              });
            }
            throw new Error(`To resume native ${ref.provider ?? 'worker'} session ${targetId}, call perch op=send id="${ref.name ?? targetId}" with your next message — it will automatically reopen and resume the conversation.`);
          }
          const resumeProvider = ref?.provider ?? (targetId.includes(':') ? targetId.split(':', 1)[0] : undefined);
          const resumeModel = resolveAgyResumeModel(ref, resumeProvider, config);
          const resumed = await resumeManagedWorker(targetId, signal, operation, resumeModel);
          const resumedConversationId = resumed?.conversationId ?? ref?.conversationId;
          if (resumed?.id) {
            retiredWorkers.delete(targetId);
            retiredWorkers.delete(resumed.id);
            evictRetiredByName(ref?.name);
            ownedSessions.add(resumed.id);
            const rebound = ref?.boardItem
              ? rebindBoardForRevivedWorker(ref.boardRoot, targetId, resumed.id)
              : undefined;
            if (!tasks.has(resumed.id)) ensureTask(resumed.id, {
              ...(ref?.name ? { name: ref.name } : {}),
              ...(ref?.role ? { role: ref.role } : {}),
              ...(ref?.allowNestedTask ? { allowNestedTask: true } : {}),
              ...(resumeWriteTarget.repoRoot ? { repoRoot: resumeWriteTarget.repoRoot } : {}),
              ...(resumeWriteTarget.writeCwd ? { writeCwd: resumeWriteTarget.writeCwd } : {}),
              roleIsWrite: resumeBaseWrite,
              isWriteRole: resumeWriteTarget.isWriteRole,
              ...(ref?.pendingRolePrompt ? { pendingRolePrompt: ref.pendingRolePrompt } : {}),
              provider: resumed.provider ?? resumed.id.split(':', 1)[0],
              mode: 'managed',
              ...(managedPids.get(resumed.id) !== undefined ? { pid: managedPids.get(resumed.id) } : {}),
              ...(resumedConversationId ? { conversationId: resumedConversationId } : {}),
              ...(ref?.model ? { model: ref.model } : {}),
              ...(ref?.requestedModel ? { requestedModel: ref.requestedModel } : {}),
              ...(ref?.thinkingLevel ? { thinkingLevel: ref.thinkingLevel } : {}),
              ...(ref?.cwd ? { cwd: ref.cwd } : {}),
              boardItem: rebound?.item,
              boardRoot: rebound ? ref?.boardRoot : undefined,
              state: 'idle',
              finishedAt: undefined,
              acknowledgedAt: undefined,
            });
            else if (tasks.get(resumed.id)?.state === 'running') {
              if (resumedConversationId) ensureTask(resumed.id, { conversationId: resumedConversationId });
            } else {
              ensureTask(resumed.id, {
                repoRoot: resumeWriteTarget.repoRoot,
                writeCwd: resumeWriteTarget.writeCwd,
                roleIsWrite: resumeBaseWrite,
                isWriteRole: resumeWriteTarget.isWriteRole,
                ...(managedPids.get(resumed.id) !== undefined ? { pid: managedPids.get(resumed.id) } : {}),
                ...(resumedConversationId ? { conversationId: resumedConversationId } : {}),
              });
            }
            updatePerchUi(ctx);
          }
          const message = params.text ?? params.prompt;
          if (resumed?.id && message?.trim()) {
            const delivered = await deliverPrompt(resumed.id, message, {
              operation, monitor: maxConcurrent > 0, signal,
              notify: params.notify !== false,
              heartbeatMs: resolveHeartbeatMs(params.heartbeatSeconds, config, perchModeEnabled),
              name: sanitizeName(params.name) ?? ref?.name,
            });
            return emit({ ...resumed, ...(resumedConversationId ? { conversationId: resumedConversationId } : {}), ...resumeWriteScopeMeta, ...sharedWorktreeMeta, ...delivered });
          }
          return emit({ ...resumed, ...(resumedConversationId ? { conversationId: resumedConversationId } : {}), ...resumeWriteScopeMeta, ...sharedWorktreeMeta });
        }
        if (params.op === 'close') {
          return emit(await closeTrackedWorker(targetId, signal, {
            force: params.force === true,
            ...(params.boardHandoff !== undefined ? { boardHandoff: params.boardHandoff } : {}),
            ...(params.reason !== undefined ? { closeReason: params.reason } : {}),
          }));
        }
        throw new Error(`Unsupported perch operation: ${params.op}`);
        } finally {
          if (operation) { workerOperations.delete(operation); operation.finish(); }
        }
      },
    });
  }

  pi.on('context', (event, ctx) => {
    const existing = Array.isArray((event as { messages?: unknown[] })?.messages) ? (event as { messages: unknown[] }).messages : [];
    const additions: Array<Record<string, unknown>> = [];

    if (isSubAgent(ctx)) {
      if (!turn) {
        try { turn = captureTurn(ctx as unknown as SessionContext); } catch { return; }
      }
      if (!turn) return;
      watchDecisions(turn.root);
      const boardCurrent = workerContext(turn.root, turn.worker);
      if (!boardCurrent) { closeDecisionWatch(); return; }
      decisionVersion ??= boardCurrent.decisions;
      turn.attempt ??= boardCurrent.attempt;
      return {
        messages: [...existing, {
          role: 'custom' as const,
          customType: 'session-board-current',
          content: boardCurrent.text,
          display: false,
          attribution: 'agent' as const,
          timestamp: Date.now(),
        }],
      };
    }

    if (isManagedWorker) return;

    // 1. Perch workspace view (/perch mode) or active task ledger (plain mode)
    // toolResult 续轮且无新未处理完成项时，不在 messages 尾部追加瞬态 custom/user 消息，避免破坏 __rk16__ 推理键前缀缓存。
    const lastExisting = existing.length > 0 ? existing[existing.length - 1] : undefined;
    const isToolLoopContinuation = Boolean(lastExisting && typeof lastExisting === 'object' && (lastExisting as { role?: string }).role === 'toolResult');
    const allTasks = [...tasks.values()];
    const active = allTasks.filter(task => task.state === 'running' || task.unhandled);
    const unhandled = active.filter(task => task.unhandled);
    const resumableRetired = [...retiredWorkers.values()].filter(r => isResumableWorker(r));
    if (isToolLoopContinuation && unhandled.length === 0) {
      pendingLedgerAck = undefined;
    } else if (perchModeEnabled && (allTasks.length || resumableRetired.length)) {
      pendingLedgerAck = unhandled.length ? new Map(unhandled.map(task => [task.id, task.finishSeq])) : undefined;
      additions.push({
        role: 'custom' as const,
        customType: 'perch-task-ledger',
        display: false,
        attribution: 'agent' as const,
        content: formatWorkspaceView(allTasks, resumableRetired, Date.now()),
        timestamp: Date.now(),
      });
    } else if (active.length) {
      pendingLedgerAck = unhandled.length ? new Map(unhandled.map(task => [task.id, task.finishSeq])) : undefined;
      additions.push({
        role: 'custom' as const,
        customType: 'perch-task-ledger',
        display: false,
        attribution: 'agent' as const,
        content: formatLedger(active, Date.now()),
        timestamp: Date.now(),
      });
    } else {
      pendingLedgerAck = undefined;
    }

    // 2. Session board pending receipt notices
    const file = safeSessionFile(ctx);
    const sessionId = ctx.sessionManager.getSessionId();
    const owner = liveOwner(ctx);
    if (file && file === previousRoot && mainRoot !== file &&
        (!owner || (owner.sessionManager.getSessionFile() === file && owner.sessionManager.getSessionId() === sessionId))) {
      mainRoot = file;
    }
    const root = mainRoot ?? file;
    if (root && file === root && (!owner || (owner.sessionManager.getSessionFile() === root && owner.sessionManager.getSessionId() === sessionId))) {
      const notices = withBoard(root, store => store.pendingReceiptNotices(), false) ?? [];
      if (notices.length) {
        receiptContext = { root, sessionId, owner, notices };
        const items = [...new Map(notices.map(({ item, attempt }) => [item, { item, attempt }])).values()];
        additions.push({
          role: 'custom' as const,
          customType: 'session-board-receipts',
          display: false,
          attribution: 'agent' as const,
          content: `Board recorded worker returns for these items and attempts: ${JSON.stringify(items)}. Inspect each current item and its evidence; a return does not mean submission or approval.`,
          timestamp: Date.now(),
        });
      } else {
        receiptContext = undefined;
      }
    } else {
      receiptContext = undefined;
    }

    // In /perch mode, strip any stale eager-task-prelude injected before /perch was toggled on.
    const baseMessages = perchModeEnabled
      ? existing.filter(m => !(m && typeof m === 'object' && (m as { customType?: string }).customType === 'eager-task-prelude'))
      : existing;

    if (!additions.length && baseMessages.length === existing.length) return;
    return { messages: [...baseMessages, ...additions] };
  });

  pi.on('message_end', (event, ctx) => {
    if (isManagedWorker || isSubAgent(ctx)) return;
    const msg = (event as { message?: { role?: string; stopReason?: string; content?: unknown } })?.message;
    if (msg?.role !== 'assistant') return;
    mainAborted = msg.stopReason === 'aborted' || msg.stopReason === 'error';

    const replyText = assistantText(msg.content).trim();
    if (replyText) lastAssistantText = replyText;
    if (replyText && (msg.stopReason === 'stop' || msg.stopReason === 'toolUse')) {
      void maybeReviewReply(ctx, 'turn', replyText);
    }

    if (pendingLedgerAck) {
      const delivered = pendingLedgerAck;
      pendingLedgerAck = undefined;
      if (msg.stopReason === 'stop') {
        const ackAt = Date.now();
        for (const [id, seq] of delivered) {
          const task = tasks.get(id);
          // 若完成事件仍在 pendingEvents 中尚未真正投递给主控，绝不能在并发回合结束时提前吞掉事件或清掉 UNHANDLED。
          if (pendingEvents.get(id)?.finishSeq === seq) continue;
          if (task && task.finishSeq === seq && task.state !== 'running') {
            if (task.unhandled) task.acknowledgedAt = ackAt;
            task.unhandled = false;
          }
        }
        updatePerchUi(ctx);
      }
    }

    if (receiptContext) {
      const delivered = receiptContext;
      receiptContext = undefined;
      if (msg.stopReason === 'stop' || msg.stopReason === 'toolUse') {
        const owner = liveOwner(ctx);
        const file = safeSessionFile(ctx);
        if ((mainRoot === delivered.root || file === delivered.root) &&
            (!delivered.owner || owner === delivered.owner) &&
            file === delivered.root && ctx.sessionManager.getSessionId() === delivered.sessionId) {
          try { withBoard(delivered.root, store => store.deliverReceiptNotices(() => {}, delivered.notices), false); } catch {}
        }
      }
    }
  });

  pi.on('agent_start', (_event, ctx) => {
    pendingSendUntil = 0;
    if (isManagedWorker || isSubAgent(ctx)) return;
    turnPollCounts.clear();
    mainAborted = false;
    mainContinuing = false;
  });

  pi.on('agent_end', async (event, ctx) => {
    agentEndSeq = sendSeq;
    pendingSendUntil = 0;

    if (isSubAgent(ctx)) {
      if ((event as { willContinue?: boolean })?.willContinue || !turn) return;
      try { recordTurn(ctx as unknown as SessionContext, turn); } finally { turn = undefined; decisionVersion = undefined; closeDecisionWatch(); }
      return;
    }
    if (isManagedWorker) return;
    mainContinuing = 'willContinue' in event && event.willContinue === true;
    if (!mainContinuing) scheduleWorkerNotifications(ctx);

    if (!(event as { willContinue?: boolean })?.willContinue && lastAssistantText) {
      const finalReply = lastAssistantText;
      lastAssistantText = '';
      void maybeReviewReply(ctx, 'agent-end', finalReply);
    }

    const root = safeSessionFile(ctx);
    if (!root) return;
    const shouldScan = withBoard(root, store => !!store.activeDiscussion() && !!store.discussionScan(), false);
    if (shouldScan) {
      try {
        const branch = ctx.sessionManager.getBranch() as Array<{ id: string; type: string; message?: { role: string; content?: unknown; stopReason?: string } }>;
        withBoard(root, store => {
          const scan = store.discussionScan();
          if (!scan) return;
          const start = scan.cursor === null ? -1 : branch.findIndex(entry => entry.id === scan.cursor);
          if (scan.cursor !== null && start < 0) throw new Error('Discussion transcript cursor is unavailable');
          let token = scan.token;
          let cursor = scan.cursor;
          let cursorToken = scan.token;
          let users: { id: string; token: string | null }[] = [];
          for (const entry of branch.slice(start + 1)) {
            if (entry.type !== 'message' || !entry.message) continue;
            if (entry.message.role === 'user') {
              const marker = discussionText(entry.message.content).match(/(?:^|\n)omp-board-discussion:([0-9a-f-]{36})(?:\n|$)/)?.[1];
              if (marker) token = store.activateDiscussion(marker) ? marker : null;
              users.push({ id: entry.id, token });
            } else if (entry.message.role === 'assistant' && entry.message.stopReason === 'stop') {
              for (const user of users) {
                if (user.token) store.queueDiscussion(user.token, `${user.id}:${entry.id}`, user.id, entry.id);
              }
              users = [];
              cursor = entry.id;
              cursorToken = token;
            }
          }
          if (cursor && cursor !== scan.cursor) store.advanceDiscussionScan(cursor, cursorToken);
        }, false);
      } catch {
        ctx.ui?.notify?.('Board discussion scan failed (transcript-or-storage); later turns will retry.', 'warning');
      }
    }

    const running = discussionProcessing.get(root);
    if (running) { running.again = true; return; }
    const job = { again: false };
    discussionProcessing.set(root, job);
    const sessionId = ctx.sessionManager.getSessionId();
    const anyCtx = ctx as unknown as { model?: unknown; modelRegistry?: unknown; sessionManager: { getEntries?: () => Array<{ id: string; type: string; message?: { role: string; content?: unknown } }> } };
    const modelContext = {
      model: anyCtx.model,
      modelRegistry: anyCtx.modelRegistry,
      sessionManager: { getSessionId: () => sessionId },
    } as unknown as DiscussionModelContext;
    try {
      do {
        job.again = false;
        const pending = withBoard(root, store => store.pendingDiscussions(), false) ?? [];
        if (!pending.length) break;
        const entries = new Map((anyCtx.sessionManager.getEntries?.() ?? []).map(entry => [entry.id, entry]));
        let failed = false;
        for (const row of pending) {
          if (withBoard(root, store => store.discussionEnded(row.token), false)) {
            withBoard(root, store => store.traceDiscussion('skipped-ended', row.token, row.user_entry, row.assistant_entry), false);
            withBoard(root, store => store.completeDiscussion(row.key), false);
            continue;
          }
          const userEntry = entries.get(row.user_entry);
          const assistantEntry = entries.get(row.assistant_entry);
          if (!userEntry || userEntry.type !== 'message' || userEntry.message?.role !== 'user' ||
              !assistantEntry || assistantEntry.type !== 'message' || assistantEntry.message?.role !== 'assistant') {
            ctx.ui?.notify?.('Board discussion retry is pending: session message references are unavailable.', 'warning');
            withBoard(root, store => store.deferDiscussion(row.key), false);
            continue;
          }
          const activeDisc = withBoard(root, store => store.discussion(row.token), false);
          if (!activeDisc) continue;
          const originalUser = discussionText(userEntry.message.content);
          const initial = /(?:^|\n)omp-board-discussion:[0-9a-f-]{36}(?:\n|$)/.test(originalUser);
          const user = originalUser.replace(/(?:^|\n)omp-board-discussion:[0-9a-f-]{36}(?:\n|$)/, '\n');
          const assistant = discussionText(assistantEntry.message.content);
          if (!user.trim() || !assistant.trim()) {
            ctx.ui?.notify?.('Board discussion retry is pending: session message content is unavailable.', 'warning');
            withBoard(root, store => store.deferDiscussion(row.key), false);
            continue;
          }
          try {
            const result = await summarizeDiscussion(modelContext, activeDisc.target, activeDisc.recent, user, assistant, undefined, initial);
            const recorded = withBoard(root, store => {
              if (!result.related) { if (!initial) store.clearDiscussion(row.token); }
              else if (result.summary) store.archiveDiscussion(row.token, row.key, result.summary);
              store.traceDiscussion(!result.related ? (initial ? 'initial-unrelated' : 'unrelated') :
                result.summary ? 'archived' : 'empty', row.token, row.user_entry, row.assistant_entry);
              store.completeDiscussion(row.key);
              return true;
            }, false);
            if (!recorded) throw new Error('Board is unavailable');
          } catch (error) {
            const reason = error instanceof DiscussionFailure ? `${error.stage}:${error.category}` : 'storage-or-runtime';
            try { withBoard(root, store => store.traceDiscussion(`failure:${reason}`, row.token, row.user_entry, row.assistant_entry), false); } catch {}
            ctx.ui?.notify?.(`Board discussion archive pending (${reason}); it will retry on a later turn.`, 'warning');
            failed = true;
            break;
          }
        }
        if (failed) break;
      } while (job.again && safeSessionFile(ctx) === root);
    } finally {
      discussionProcessing.delete(root);
    }
  });

  pi.on('mode_changed', async (event, ctx) => {
    const state = (event as { state?: { vibe?: { status?: string } } })?.state;
    if (state?.vibe?.status === 'active') {
      await ensureToolActiveInVibe(ctx);
      return;
    }
    if (!perchModeEnabled && !isManagedWorker && !isSubAgent(ctx)) {
      await syncPerchTools(ctx, loadPerchConfig({ cwd: ctx.cwd }));
    }
  });

  pi.on('before_agent_start', async (event, ctx) => {
    const ev = event as { reason?: string; prompt?: string; systemPrompt?: string | string[] };
    if (isSubAgent(ctx)) {
      if (ev.reason === 'revive') return;
      const token = promptSpawnToken(ev.prompt ?? '');
      let root: string;
      try { root = rootSession(ctx as unknown as SessionContext); }
      catch (error) {
        if (token) { (ctx as unknown as { abort?: () => void }).abort?.(); throw error; }
        return;
      }
      try {
        if (token) await awaitSpawn(root, token, currentAgentId(ctx));
        turn = captureTurn(ctx as unknown as SessionContext);
        if (!turn) {
          if (token) throw new Error('Board spawn did not start in the expected child session.');
          return;
        }
        watchDecisions(turn.root);
        const boardCurrent = workerContext(turn.root, turn.worker);
        if (!boardCurrent) {
          closeDecisionWatch();
          if (token) throw new Error('Board spawn has no committed binding.');
          return;
        }
        decisionVersion = boardCurrent.decisions;
        turn.attempt ??= boardCurrent.attempt;
        return { message: { customType: 'session-board-work', content: boardCurrent.text, display: false, attribution: 'agent' } };
      } catch (error) {
        if (token) (ctx as unknown as { abort?: () => void }).abort?.();
        throw error;
      }
    }

    await ensureToolActiveInVibe(ctx);
    await syncManagedWorkerTools();
    if (isManagedWorker) return;

    if (typeof ev.prompt === 'string' && ev.reason !== 'revive' && !/^\s*\[Perch /.test(ev.prompt)) {
      lastUserPrompt = ev.prompt;
    }
    lastAssistantText = '';

    const config = loadPerchConfig({ cwd: ctx.cwd });
    await syncPerchTools(ctx, config);
    if (perchModeEnabled) {
      await reapIdleWorkers(config.idleCloseSeconds);
      syncIdleReaper(ctx, config);
    }

    const file = safeSessionFile(ctx);
    if (file && mainRoot !== file && (!mainRoot || file === previousRoot)) {
      const owner = liveOwner(ctx);
      if (!owner || (owner.sessionManager.getSessionFile() === file && owner.sessionManager.getSessionId() === ctx.sessionManager.getSessionId())) {
        mainRoot = file;
      }
    }
    if (file && ev.reason !== 'revive') {
      const token = (ev.prompt ?? '').match(/(?:^|\n)omp-board-discussion:([0-9a-f-]{36})(?:\n|$)/)?.[1];
      const activeDisc = withBoard(file, store => store.activeDiscussion(), false);
      if (token || activeDisc) {
        const branch = ctx.sessionManager.getBranch() as Array<{ id: string; type: string; message?: { role: string; stopReason?: string } }>;
        const userIndex = branch.findLastIndex(entry => entry.type === 'message' && entry.message?.role === 'user');
        const previous = branch.slice(0, userIndex < 0 ? branch.length : userIndex).findLast(entry =>
          entry.type === 'message' && entry.message?.role === 'assistant' && entry.message.stopReason === 'stop');
        withBoard(file, store => {
          store.startDiscussionScan(previous?.id ?? null, activeDisc?.token ?? null);
          if (token) store.activateDiscussion(token);
        }, false);
      }
    }

    let nextSystemPrompt: string[] | undefined;
    if (perchModeEnabled) {
      const base = Array.isArray(ev.systemPrompt) ? ev.systemPrompt : typeof ev.systemPrompt === 'string' ? [ev.systemPrompt] : [];
      const rendered = renderPerchSystemPromptWithWarnings(config, { cwd: ctx.cwd });
      for (const warning of rendered.warnings) {
        if (!warnedPromptMessages.has(warning)) {
          warnedPromptMessages.add(warning);
          ctx.ui?.notify?.(warning, 'warning');
        }
      }
      nextSystemPrompt = [...base, rendered.prompt];
    }

    let boardMessage: { customType: string; content: string; display: boolean; attribution: 'agent' } | undefined;
    const vibeActive = isVibeActive(ctx);
    // 仅在 Perch 模式或 Vibe 模式激活时注入 session-board-guide，避免普通 OMP 会话发生看板提示词泄漏。
    if (file && (vibeActive || (perchModeEnabled && (config.board.enabled || existsSync(boardPath(file)))))) {
      const snapshot = withBoard(file, store => store.snapshot(), false) ?? { items: [], decisions: [] };
      if (snapshot.items.length || snapshot.decisions.length || vibeActive) {
        boardMessage = {
          customType: 'session-board-guide',
          content: managerGuidance(snapshot),
          display: false,
          attribution: 'agent',
        };
      }
    }

    if (!nextSystemPrompt && !boardMessage) return;
    return {
      ...(nextSystemPrompt ? { systemPrompt: nextSystemPrompt } : {}),
      ...(boardMessage ? { message: boardMessage } : {}),
    };
  });

  pi.on('tool_call', (event, ctx) => {
    const ev = event as { toolName?: string; input?: Record<string, unknown> } | undefined;
    if (ev?.toolName === 'task' && isNestedTaskDisabled(process.env)) {
      return { block: true, reason: NESTED_TASK_BLOCK_REASON };
    }
    if (ev?.toolName === 'edit' || ev?.toolName === 'write') {
      const targetPaths = extractToolTargetPaths(ev.toolName, ev.input);
      if (targetPaths.some(targetPath => isInstalledSkillPath(targetPath, undefined, ctx?.cwd))) {
        return { block: true, reason: INSTALLED_SKILL_WRITE_BLOCK_REASON };
      }
    }
    return undefined;
  });

  pi.on('session_start', async (_event, ctx) => {
    await ensureToolActiveInVibe(ctx);
    await syncManagedWorkerTools();

    if (isSubAgent(ctx)) {
      const anyCtx = ctx as unknown as { setInterval?: (fn: () => void, ms: number) => void };
      anyCtx.setInterval?.(() => {
        if (ctx.isIdle() || !turn || !decisionWatch || decisionWatch.root !== turn.root) return;
        const version = decisionWatch.store.dataVersion();
        if (version === decisionWatch.version) return;
        const decisions = workerDecisionVersion(decisionWatch.store, turn.worker);
        decisionWatch.version = version;
        if (decisionVersion === undefined) { decisionVersion = decisions; return; }
        if (decisionVersion === decisions) return;
        decisionVersion = decisions;
        anyPi.sendMessage?.({
          customType: 'session-board-decisions', display: false, attribution: 'agent',
          content: 'Related effective board decisions changed. If tools are permitted, use board op=snapshot to inspect them and record important confirmed or ruled out findings and next steps with board op=progress and handoff=true. Respect explicit task and higher-priority tool restrictions.',
        }, { deliverAs: 'aside' });
      }, 1000);
    } else if (!isManagedWorker) {
      mainRoot = safeSessionFile(ctx);
      recoverBoard(mainRoot, 'Session restarted before spawn completed.', undefined, ctx);
      unsubscribeRegistry?.();
      const reg = anyPi.pi?.AgentRegistry?.global?.();
      if (reg && typeof reg.onChange === 'function') {
        unsubscribeRegistry = reg.onChange(event => {
          if (!mainRoot || (event.type !== 'removed' && !(event.type === 'status_changed' && event.ref.status === 'aborted'))) return;
          const ref = event.ref;
          if (ref.kind !== 'sub' || ref.sessionFile !== join(mainRoot.slice(0, -6), `${ref.id}.jsonl`)) return;
          const owner = liveOwner(ctx);
          if (owner && owner.sessionManager.getSessionFile() !== mainRoot) return;
          try {
            withBoard(mainRoot, store => store.releaseWorker(ref.id, 'Worker is no longer available.'), false);
          } catch (error) {
            ctx.ui?.notify?.(`Board could not release unavailable worker ${ref.id}: ${String(error)}`, 'warning');
          }
        });
      }
      const config = loadPerchConfig({ cwd: ctx.cwd });
      perchModeEnabled = restorePerchModeFromBranch(ctx, config);
      await syncPerchTools(ctx, config);
      syncIdleReaper(ctx, config);
      updatePerchUi(ctx);
    }

    if (ctx.mode !== 'tui' && ctx.mode !== 'rpc') return;
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error: unknown) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') return;
    }
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) return;
      activate(ctx);
      server = createServer(socket => {
        socket.setEncoding('utf8');
        socket.setTimeout(120000, () => socket.destroy());
        let data = '';
        socket.on('error', () => {});
        socket.on('data', async chunk => {
          data += chunk;
          if (Buffer.byteLength(data) > 1024 * 1024) return socket.destroy();
          const end = data.indexOf('\n');
          if (end < 0) return;
          socket.removeAllListeners('data');
          try {
            const req: unknown = JSON.parse(data.slice(0, end));
            if (!req || typeof req !== 'object' || !('op' in req)) throw new Error('Invalid request');
            if (!current || stopping) throw new Error('Session unavailable');
            const ctx = current;
            const sessionId = ctx.sessionManager.getSessionId();
            if (typeof sessionId !== 'string' || !sessionId) throw new Error('Session identity unavailable');
            const id = `omp:${process.pid}:${identity}`;
            if (req.op === 'info') {
              let title: string | undefined;
              try { title = pi.getSessionName(); } catch {}
              const anyCtx = ctx as unknown as { thinkingLevel?: unknown; model?: { provider?: unknown; id?: unknown } };
              let thinkingLevel: string | undefined;
              try {
                const candidate = typeof (anyPi as { getThinkingLevel?: () => unknown }).getThinkingLevel === 'function'
                  ? (anyPi as { getThinkingLevel: () => unknown }).getThinkingLevel()
                  : anyCtx.thinkingLevel;
                if (typeof candidate === 'string' && candidate) thinkingLevel = candidate;
              } catch {}
              const modelProvider = typeof anyCtx.model?.provider === 'string' && anyCtx.model.provider ? anyCtx.model.provider : undefined;
              const modelId = typeof anyCtx.model?.id === 'string' && anyCtx.model.id ? anyCtx.model.id : undefined;
              const model = modelProvider && modelId ? `${modelProvider}/${modelId}` : modelId;
              const status = sessionStatus(ctx);
              socket.end(JSON.stringify({
                ok: true, id, pid: process.pid, mode: ctx.mode, cwd: ctx.cwd, sessionId, title, status, waitIdle: true,
                ...(isManagedWorker && /^[a-f0-9]{32}$/.test(process.env.PERCH_LAUNCH_ID ?? '') ? { launchId: process.env.PERCH_LAUNCH_ID } : {}),
                ...(thinkingLevel ? { thinkingLevel } : {}),
                ...(model ? { model } : {}),
              }) + '\n');
              return;
            }
            if (!('id' in req) || req.id !== id) throw new Error('Session identity changed');
            if (req.op === 'send') {
              if (!('text' in req) || typeof req.text !== 'string' || !req.text || Buffer.byteLength(req.text) > 512 * 1024) throw new Error('Invalid message');
              const roleState = nativeRole?.sessionId === sessionId ? nativeRole : undefined;
              if (roleState?.invalid || roleState?.inFlight) throw new Error('Native role prompt is unavailable or being delivered');
              let text = req.text;
              if (roleState) {
                const config = loadPerchConfig({ cwd: ctx.cwd });
                const role = roleState.role ? config.roles[roleState.role] : undefined;
                if (!role || role.provider !== 'omp' || typeof anyPi.appendEntry !== 'function') throw new Error('Native role configuration is unavailable');
                text = buildWorkerPrompt(text, config, role);
                if (Buffer.byteLength(text) > 512 * 1024) throw new Error('Message exceeds 512 KiB after role instructions');
                anyPi.appendEntry('perch-native-role', { sessionId, launchId: roleState.launchId, role: roleState.role, state: 'consumed' });
                roleState.inFlight = true;
              }
              sendSeq += 1;
              pendingSendUntil = Date.now() + SEND_BUSY_GRACE_MS;
              let admission: Promise<void> | undefined;
              try {
                admission = pi.sendUserMessage(text, { deliverAs: 'steer' });
                admissions.add(admission);
                await admission;
                if (roleState && nativeRole === roleState) nativeRole = undefined;
              } catch (error) {
                agentEndSeq = sendSeq;
                pendingSendUntil = 0;
                if (roleState) {
                  if (error && typeof error === 'object' && 'deliveryUnknown' in error && error.deliveryUnknown === false && current === ctx) {
                    try { anyPi.appendEntry?.('perch-native-role', { sessionId, launchId: roleState.launchId, role: roleState.role, state: 'pending' }); }
                    catch { blockedNativeRoleSession = sessionId; roleState.invalid = true; }
                  } else {
                    if (nativeRole === roleState) nativeRole = undefined;
                    socket.end(JSON.stringify({ ok: false, error: 'OMP delivery outcome is unknown', deliveryUnknown: true }) + '\n');
                    return;
                  }
                }
                throw error;
              } finally {
                if (admission) admissions.delete(admission);
                if (roleState) roleState.inFlight = false;
              }
              socket.end(JSON.stringify({ ok: true }) + '\n');
              return;
            }
            if (req.op === 'wait') {
              if (!('timeoutMs' in req) || (req.timeoutMs !== null && (typeof req.timeoutMs !== 'number' || !Number.isSafeInteger(req.timeoutMs) || req.timeoutMs < 0 || req.timeoutMs > 2147470000))) throw new Error('Invalid timeout');
              socket.setTimeout(0);
              const deadline = req.timeoutMs === null ? Infinity : Date.now() + req.timeoutMs;
              while (true) {
                if (current !== ctx || stopping || id !== `omp:${process.pid}:${identity}`) throw new Error('Session identity changed');
                if (socket.destroyed) return;
                if (sessionStatus(ctx) === 'idle') {
                  socket.end(JSON.stringify({ ok: true, status: 'completed' }) + '\n');
                  return;
                }
                if (Date.now() >= deadline) {
                  socket.end(JSON.stringify({ ok: true, status: 'timeout' }) + '\n');
                  return;
                }
                await delay(Math.min(50, deadline - Date.now()));
              }
            }
            if (req.op === 'history') {
              if (!('limit' in req) || (req.limit !== null && (typeof req.limit !== 'number' || !Number.isSafeInteger(req.limit) || req.limit <= 0))) throw new Error('Invalid limit');
              const rows: Array<{ role: string; text: string }> = [];
              // 仅在原生 TUI 处于 running 时追踪最近工具调用，使用 role:'progress' 避免污染终态正文。
              let activeToolCalls = 0;
              let recentTools: string[] = [];
              let lastToolAt = '';
              for (const entry of ctx.sessionManager.getBranch() as Array<{ type?: string; timestamp?: unknown; message?: { role?: string; content?: unknown; timestamp?: unknown } }>) {
                if (entry.type !== 'message' || !['user', 'assistant'].includes(entry.message?.role ?? '')) continue;
                const role = entry.message!.role!;
                const content = entry.message!.content;
                const parts = Array.isArray(content) ? content as Array<{ type?: string; text?: unknown; name?: unknown }> : [];
                const text = typeof content === 'string'
                  ? content
                  : parts.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text as string).join('');
                if (text) rows.push({ role, text });
                if (role === 'user') {
                  activeToolCalls = 0;
                  recentTools = [];
                  lastToolAt = '';
                } else {
                  const calls = parts.filter(part => part && (part.type === 'toolCall' || part.type === 'tool_use'));
                  if (calls.length > 0) {
                    activeToolCalls += calls.length;
                    for (const call of calls) {
                      const toolName = typeof call.name === 'string' ? call.name.trim() : '';
                      if (toolName) recentTools.push(toolName);
                    }
                    if (recentTools.length > 3) recentTools = recentTools.slice(-3);
                    const rawTs = entry.timestamp ?? entry.message?.timestamp;
                    if (typeof rawTs === 'string' && rawTs.trim()) lastToolAt = rawTs.trim();
                    else if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) {
                      try { lastToolAt = new Date(rawTs).toISOString(); } catch {}
                    }
                  } else if (text.trim()) {
                    activeToolCalls = 0;
                    recentTools = [];
                    lastToolAt = '';
                  }
                }
              }
              const showProgress = sessionStatus(ctx) === 'running'
                && activeToolCalls > 0
                && (req.limit === null || req.limit >= 2);
              const selected = showProgress
                ? [
                    ...(req.limit === null ? rows : rows.slice(-(req.limit - 1))),
                    {
                      role: 'progress',
                      text: `[running] ${activeToolCalls} tool call(s) in progress (${recentTools.length ? `latest: ${recentTools.join(', ')}` : 'working'}${lastToolAt ? ` @ ${lastToolAt}` : ''}).`,
                    },
                  ]
                : (req.limit === null ? rows : rows.slice(-req.limit));
              const response = JSON.stringify({ ok: true, messages: selected });
              if (Buffer.byteLength(response) > 16 * 1024 * 1024) throw new Error('History exceeds response limit');
              socket.end(response + '\n');
              return;
            }
            throw new Error('Unsupported operation');
          } catch {
            socket.end(JSON.stringify({ ok: false, error: 'Request rejected' }) + '\n');
          }
        });
      });
      server.on('error', () => { pause(); });
      server.listen(path, () => { try { chmodSync(path, 0o600); } catch { pause(); server?.close(); } });
    } catch { pause(); }
  });

  pi.on('session_before_switch', async (_event, ctx) => {
    if (!isSubAgent(ctx) && !isManagedWorker) {
      if (mainRoot) previousRoot = mainRoot;
      mainRoot = undefined;
      receiptContext = undefined;
      retiredWorkers.clear();
      warnedPromptMessages.clear();
      stopIdleReaper();
      closeWeb();
      const ui = (ctx as unknown as { ui?: { setStatus?: (k: string, v: string | undefined) => void } }).ui;
      ui?.setStatus?.('perch', undefined);
    }
    await pauseAndDrain();
  });

  pi.on('session_switch', async (event, ctx) => {
    if (!stopping && server?.listening) activate(ctx);
    if (!isSubAgent(ctx) && !isManagedWorker) {
      receiptContext = undefined;
      mainRoot = safeSessionFile(ctx);
      recoverBoard((event as { previousSessionFile?: string })?.previousSessionFile, 'Session switched before spawn completed.', 'pending', ctx);
      recoverBoard(mainRoot, 'Session resumed before spawn completed.', undefined, ctx);
      const config = loadPerchConfig({ cwd: ctx.cwd });
      perchModeEnabled = restorePerchModeFromBranch(ctx, config);
      await syncPerchTools(ctx, config);
      syncIdleReaper(ctx, config);
      updatePerchUi(ctx);
    }
  });

  pi.on('session_before_branch', pauseAndDrain);
  pi.on('session_branch', (_event, ctx) => { if (!stopping && server?.listening) activate(ctx); });
  pi.on('session_before_tree', pauseAndDrain);
  pi.on('session_tree', (_event, ctx) => { if (!stopping && server?.listening) activate(ctx); });

  pi.on('session_shutdown', async (_event, ctx) => {
    if (isSubAgent(ctx)) {
      closeDecisionWatch();
      return;
    }
    stopping = true;
    stopIdleReaper();
    await pauseAndDrain();
    mainRoot = undefined;
    previousRoot = undefined;
    receiptContext = undefined;
    closeWeb();
    unsubscribeRegistry?.();
    unsubscribeRegistry = undefined;

    // 等待在途启动/恢复处理迟到回执及清理，再关闭仍归属本扩展的资源。
    await Promise.allSettled([...workerOperations].map(operation => operation.done));
    await boardBridge.drain();
    const toClose = [...ownedSessions].filter(id => ![...uncertainCloses, ...closingWorkers].some(target => workerKey(target) === workerKey(id)));
    const confirmedClosed = new Set<string>();
    await Promise.all(toClose.map(async id => {
      try {
        const args = managedCloseArgs(id, managedIdentities.get(id), true, true);
        const result = await runPerchCli(args, { timeoutMs: 3000 });
        const receipt = parseJson(result.stdout) as { id?: string; closed?: boolean } | undefined;
        if (result.code === 0 && receipt?.id === id && receipt.closed === true) confirmedClosed.add(workerKey(id));
      } catch { /* 未确认关闭不能释放看板绑定。 */ }
    }));
    await boardBridge.drain();
    const detachedWorkers = [...retiredWorkers.values()].filter(r => r.detached).map(r => r.id);
    const preserveWorkers = [...new Set([...tasks.keys(), ...ownedSessions, ...uncertainWorkers, ...uncertainCloses, ...closingWorkers, ...detachedWorkers])]
      .filter(id => !confirmedClosed.has(workerKey(id)));
    for (const root of ownedBoardRoots) recoverBoard(root, 'Director session shut down.', 'all', ctx, preserveWorkers);
    ownedBoardRoots.clear();
    ownedSessions.clear();
    pendingHandoffTargets.clear();
    roleReviewers.clear();
    reviewsInFlight.clear();
    lastReviewedHash.clear();
    tasks.clear();
    managedPids.clear();
    retiredWorkers.clear();
    warnedPromptMessages.clear();
    rightPaneStack.length = 0;
    boardBridge.close();
    unidentifiedBoardGrants.clear();
    server?.close();
    try { unlinkSync(path); } catch {}
  });
}
