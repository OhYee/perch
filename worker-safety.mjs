import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isWriteRole } from './perch-config.mjs';

// 只按启动关联标识或目标窗格前台 PID 接受唯一会话，工作目录和模型不是归属凭据。
export function matchingNativeSessions(rows, { provider, launchId, pid, expectedResumeId, beforeIds, hasTask, allowTaskId, resumeId }) {
  return rows.filter(row => {
    const id = typeof row?.id === 'string' ? row.id : '';
    const owned = launchId ? row.launchId === launchId : Number.isSafeInteger(pid) && pid > 0 && row.pid === pid;
    const resumed = !expectedResumeId || id === `${provider}:${expectedResumeId}` || resumeId(provider, id) === expectedResumeId;
    return id && owned && resumed && !beforeIds.has(id) && (!hasTask(id) || id === allowTaskId) && row.kind === 'session' && row.send === true;
  });
}

// 仅接受启动回执中的同一代际；缺失或变化时撤销重试许可。
export function observeCloseState(previous, status, pid, generation) {
  if (!previous?.generation || generation !== previous.generation) return { ...previous, status: undefined, pid: undefined, retry: false };
  if (typeof status !== 'string' || status === 'unknown' || !Number.isSafeInteger(pid) || pid <= 0) return { ...previous, retry: false };
  const sameProcess = previous.pid === pid;
  return { ...previous, status, pid, retry: sameProcess && (previous.retry === true || (previous.status !== undefined && previous.status !== status)) };
}

// 只有处理完成且超过空闲阈值的 worker 才可自动回收；未知关闭始终由人工处理。
export function canAutoReap(task, uncertain, busy, now, thresholdMs) {
  if (!task || uncertain || busy || task.state === 'running' || task.unhandled || task.finishedAt === undefined) return false;
  return now - Math.max(task.finishedAt, task.acknowledgedAt ?? 0) >= thresholdMs;
}

// 持有的托管 worker 必须用原始代际关闭；外部显式目标沿用原有接口。
export function managedCloseArgs(id, identity, force, owned) {
  const close = ['close', id, ...(force ? ['--force'] : []), '--json'];
  if (!owned && !identity) return close;
  if (!identity || identity.id !== id || typeof identity.generation !== 'string' || !identity.generation) {
    throw new Error('Managed worker generation is unavailable; inspect the worker before closing. Do not repeat perch op=close (force=true cannot bypass a missing startup generation). Inspect status with perch op=list/history, steer a running worker with perch op=send steer=true, or verify the target process and close it externally.');
  }
  return ['--perch-internal-managed', JSON.stringify(identity), ...close];
}

// 只恢复当前会话最后一条可信格式的岗位记录，已消费记录不会重新注入。
export function pendingNativeRole(branch, sessionId) {
  if (!Array.isArray(branch)) return undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i], data = entry?.data;
    if (entry?.type !== 'custom' || entry.customType !== 'perch-native-role' || data?.sessionId !== sessionId) continue;
    if (!/^[a-f0-9]{32}$/.test(data.launchId ?? '') || typeof data.role !== 'string' || !data.role || !['pending', 'consumed'].includes(data.state)) return { sessionId, invalid: true };
    return data.state === 'pending' ? { sessionId, launchId: data.launchId, role: data.role } : undefined;
  }
  return undefined;
}

// 在发送终止信号前登记退出监听；超时或缺失退出状态时不确认关闭。
export function waitForChildExit(child, timeoutMs = 2500, startClose) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const exited = () => Number.isInteger(child.exitCode) || (typeof child.signalCode === 'string' && child.signalCode.length > 0);
    const onExit = () => finish(exited());
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
    if (!settled && startClose) {
      try { startClose(); } catch { finish(false); }
    }
    if (!settled && exited()) finish(true);
  });
}

// 仅在子进程退出已确认时返回关闭成功，否则向调用方保留未知状态。
export async function confirmedChildClose(child, startClose, timeoutMs = 2500) {
  return await waitForChildExit(child, timeoutMs, startClose)
    ? { closed: true }
    : { error: 'Claude close outcome is unknown', deliveryUnknown: true };
}

export const NESTED_TASK_BLOCK_REASON = 'Nested task spawning is disabled for managed perch workers unless explicitly authorized via allowNestedTask=true.';
export const INSTALLED_SKILL_WRITE_BLOCK_REASON = 'Installed skill directory is managed by cortex sync and is read-only. Read skill://modify-skills and edit ~/projects/self/skills/<name>/ instead, then run cortex sync --global --no-cache.';
export const NONBLOCKING_WAIT_COOLDOWN_MS = 10_000;

// 判断当前托管 worker 是否应禁用嵌套 task 工具调用。
export function isNestedTaskDisabled(env = process.env) {
  return Boolean(typeof env?.PERCH_WORKER_ROLE === 'string' && env.PERCH_WORKER_ROLE.trim())
    && env?.PERCH_ALLOW_NESTED_TASK !== '1';
}

// 在受管控的托管 worker 环境中从活跃工具列表剔除 task 工具。
export function filterWorkerActiveTools(tools, env = process.env) {
  if (!Array.isArray(tools)) return [];
  return isNestedTaskDisabled(env) ? tools.filter(tool => tool !== 'task') : [...tools];
}

// 检查同一 Git worktree 根目录下是否存在另一个运行中的写角色冲突。
export function findWorktreeWriteConflict(tasks, targetRoot, targetRole, excludeId, options = {}) {
  if (!targetRoot || typeof targetRoot !== 'string') return null;
  const targetIsWrite = typeof targetRole === 'object' && targetRole !== null
    ? (typeof targetRole.isWrite === 'boolean' ? targetRole.isWrite : isWriteRole(targetRole.role, targetRole.roleConfig))
    : isWriteRole(targetRole, options?.targetRoleConfig);
  if (!targetIsWrite) return null;
  const list = tasks instanceof Map ? tasks.values() : tasks;
  if (!list || typeof list[Symbol.iterator] !== 'function') return null;
  for (const task of list) {
    if (!task || task.state !== 'running') continue;
    if (excludeId && task.id === excludeId) continue;
    const root = task.writeRoot !== undefined ? task.writeRoot : (task.repoRoot ?? task.worktreeRoot);
    if (!root || root !== targetRoot) continue;
    const taskIsWrite = typeof task.isWriteRole === 'boolean'
      ? task.isWriteRole
      : isWriteRole(task.role, task.roleConfig ?? options?.resolveRoleConfig?.(task.role));
    if (taskIsWrite) return task;
  }
  return null;
}

// 构造同 worktree 写互斥拒绝文案，提示串行等待、复用或独立 worktree。
export function formatWorktreeWriteConflict(conflict, repoRoot) {
  const name = conflict?.name || conflict?.id || 'unknown';
  const id = conflict?.id || 'unknown';
  return `WORKTREE_WRITE_CONFLICT: worker ${name} (${id}) is currently writing in ${repoRoot}. Wait for it to finish, serialize via perch send, pass writeCwd="<target-dir>" (or readOnly=true) if not writing to this worktree, or use an isolated git worktree (pass allowSharedWorktree=true only if directories are strictly disjoint).`;
}

// 防止主控在已有异步 watcher 的同一轮次内短时间忙轮询非阻塞 wait。
export function checkNonBlockingWaitCooldown(task, { watcherAttached = false, now = Date.now(), cooldownMs = NONBLOCKING_WAIT_COOLDOWN_MS } = {}) {
  if (!task || task.state !== 'running' || !watcherAttached) return null;
  if (task.lastNonBlockingWaitAt === undefined || task.lastNonBlockingWaitTurnSeq !== task.turnSeq) return null;
  if (now - task.lastNonBlockingWaitAt >= cooldownMs) return null;
  const ref = task.name || task.id;
  return `ALREADY_WATCHING_NONBLOCKING: worker ${ref} is still running on the same turn; end your turn now and wait for the automatic [Perch async update] instead of polling.`;
}

// 优化忙碌态 send 拒绝文案，明示当前轮次及 steer=true / queue=true 两种显式选项。
export function formatBusySendError(id, task, rawError) {
  const label = task?.name ? `${task.name} (${id})` : id;
  const turnPart = Number.isSafeInteger(task?.turnSeq) && task.turnSeq > 0 ? ` (turn #${task.turnSeq})` : '';
  return `${rawError}. Worker ${label}${turnPart} is busy; pass steer=true to redirect the running turn, or queue=true to enqueue 1 follow-up message after it completes.`;
}

// 解析可能尚不存在的目标路径的真实路径：向上追溯最近存在祖先做 realpath 后拼回尾部段。
function resolveRealishPath(targetPath) {
  let cursor = resolve(targetPath);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(targetPath);
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

// 判断路径是否位于给定目录内（严格按路径分隔符边界匹配，避免前缀误伤）。
function isPathInsideDir(candidate, dir) {
  return candidate === dir || candidate.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

// 判定目标路径是否落入 cortex sync 管理的只读已安装技能目录（~/.agents/skills 或 ~/.gemini/skills）。
export function isInstalledSkillPath(filePath, homeDir, cwd = process.cwd()) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const raw = filePath.trim();
  const home = resolve(homeDir || process.env.HOME || homedir());
  const expanded = raw === '~'
    ? home
    : raw.startsWith('~/')
      ? join(home, raw.slice(2))
      : isAbsolute(raw)
        ? resolve(raw)
        : resolve(cwd || process.cwd(), raw);
  const realTarget = resolveRealishPath(expanded);
  const protectedDirs = [
    join(home, '.agents', 'skills'),
    join(home, '.gemini', 'skills'),
  ];
  for (const dir of protectedDirs) {
    const lexicalDir = resolve(dir);
    const realDir = resolveRealishPath(lexicalDir);
    if (isPathInsideDir(expanded, lexicalDir) || isPathInsideDir(realTarget, realDir)) {
      return true;
    }
  }
  return false;
}

const DIRECT_PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'file', 'new_path', 'old_path', 'move_to', 'destination'];
const NESTED_PATH_KEYS = ['files', 'edits', 'paths', 'operations', 'changes'];
const PATCH_TEXT_KEYS = ['input', 'patch', 'diff'];

// 从 apply_patch、unified diff 或 OMP hashline 补丁文本中提取全部变更目标文件路径，忽略 /dev/null。
function extractPathsFromPatchText(text, out) {
  const push = raw => {
    const candidate = raw.trim().replace(/^["']|["']$/g, '');
    if (candidate && candidate !== '/dev/null') out.add(candidate);
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const patchMatch = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/.exec(rawLine);
    if (patchMatch) { push(patchMatch[1]); continue; }
    const hashlineMatch = /^\[([^\]\r\n]+?)(?:#[^\]\r\n]+)?\]\s*$/.exec(rawLine.trim());
    if (hashlineMatch) { push(hashlineMatch[1]); continue; }
    const mvPairMatch = /^MV\s+(.+?)\s*(?:->|=>)\s*(.+)$/.exec(rawLine.trim());
    if (mvPairMatch) { push(mvPairMatch[1]); push(mvPairMatch[2]); continue; }
    const mvSingleMatch = /^MV\s+([^\r\n]+)$/.exec(rawLine.trim());
    if (mvSingleMatch) { push(mvSingleMatch[1]); continue; }
    const diffMatch = /^(?:\+\+\+|---)\s+([^\t\r\n]+)/.exec(rawLine);
    if (diffMatch) {
      let candidate = diffMatch[1].trim();
      if (!candidate || candidate === '/dev/null') continue;
      if ((candidate.startsWith('a/') || candidate.startsWith('b/')) && !candidate.startsWith('a//') && !candidate.startsWith('b//')) {
        candidate = candidate.slice(2);
      }
      push(candidate);
    }
  }
}

// 从 edit/write 工具入参中提取全部待写入目标路径（兼容顶层字段、多文件数组及 patch/diff 文本）。
export function extractToolTargetPaths(toolName, input) {
  const out = new Set();
  const add = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed && trimmed !== '/dev/null') out.add(trimmed);
  };
  const visit = (node, depth) => {
    if (depth > 4 || node == null) return;
    if (typeof node === 'string') {
      if (toolName === 'edit') extractPathsFromPatchText(node, out);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === 'string') add(item);
        else visit(item, depth + 1);
      }
      return;
    }
    if (typeof node !== 'object') return;
    for (const key of DIRECT_PATH_KEYS) add(node[key]);
    for (const key of NESTED_PATH_KEYS) {
      if (node[key] !== undefined) visit(node[key], depth + 1);
    }
    if (toolName === 'edit') {
      for (const key of PATCH_TEXT_KEYS) {
        if (typeof node[key] === 'string') extractPathsFromPatchText(node[key], out);
      }
    }
  };
  visit(input, 0);
  return [...out];
}

// 当 PERCH_FORCE_HEADLESS=1 或 true 时，强制禁用 native 窗格模式，走 headless/managed 隔离。
export function isForceHeadless(env = process.env) {
  const raw = typeof env?.PERCH_FORCE_HEADLESS === 'string' ? env.PERCH_FORCE_HEADLESS.trim().toLowerCase() : '';
  return raw === '1' || raw === 'true';
}

export const EXTENSION_DRIFT_CHECK_INTERVAL_MS = 60_000;

// 读取并解析 package.json 快照（版本号、mtime、字节大小与内容摘要），读取失败时返回 null。
function readPackageManifestSnapshot(packageJsonPath) {
  try {
    const info = statSync(packageJsonPath);
    if (!info.isFile()) return null;
    const raw = readFileSync(packageJsonPath, 'utf8');
    const parsed = JSON.parse(raw);
    const version = typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined;
    if (!version) return null;
    const hash = createHash('sha256').update(raw).digest('hex');
    return { version, mtimeMs: info.mtimeMs, size: info.size, hash };
  } catch {
    return null;
  }
}

// 1. 启动时记录加载时的 package.json 版本、mtime 与内容哈希；
// 2. 后续调用按节流周期（默认 60s）最多 stat 一次磁盘；
// 3. 发现版本或内容漂移时返回单行 [STALE_EXTENSION] 提示，读取失败静默降级不破坏主流程。
export function createExtensionDriftDetector(options = {}) {
  const packageJsonPath = typeof options?.packageJsonPath === 'string' ? options.packageJsonPath : '';
  const intervalMs = Number.isFinite(options?.intervalMs) && options.intervalMs >= 0 ? options.intervalMs : EXTENSION_DRIFT_CHECK_INTERVAL_MS;
  const now = typeof options?.now === 'function' ? options.now : Date.now;
  const baseline = packageJsonPath ? readPackageManifestSnapshot(packageJsonPath) : null;
  let lastCheckedAt = baseline ? now() : -Infinity;
  let lastStatMtimeMs = baseline?.mtimeMs;
  let lastStatSize = baseline?.size;
  let lastNotice;

  return {
    loadedVersion: baseline?.version,
    check() {
      if (!baseline || !packageJsonPath) return undefined;
      const currentTime = now();
      if (currentTime - lastCheckedAt < intervalMs) return lastNotice;
      lastCheckedAt = currentTime;
      try {
        const info = statSync(packageJsonPath);
        if (!info.isFile()) return lastNotice;
        if (info.mtimeMs === lastStatMtimeMs && info.size === lastStatSize) return lastNotice;
        const latest = readPackageManifestSnapshot(packageJsonPath);
        if (!latest) return lastNotice;
        lastStatMtimeMs = latest.mtimeMs;
        lastStatSize = latest.size;
        if (latest.version !== baseline.version) {
          lastNotice = `[STALE_EXTENSION] Loaded perch extension v${baseline.version} differs from installed v${latest.version}; start a new session or reload to pick up fixes.`;
        } else if (latest.hash !== baseline.hash) {
          lastNotice = `[STALE_EXTENSION] Loaded perch extension v${baseline.version} differs from installed package.json; start a new session or reload to pick up fixes.`;
        } else {
          lastNotice = undefined;
        }
      } catch {
        // 磁盘瞬态异常不破坏正常 tool 调用，沿用上次结果。
      }
      return lastNotice;
    },
  };
}
