import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml, resolveOmpAgentDir } from './perch-config.mjs';
export { parseYaml, resolveOmpAgentDir } from './perch-config.mjs';

export type PerchProvider = 'omp' | 'codex' | 'claude' | 'agy';
export type PerchLayout = 'stack' | 'right' | 'tab';

export type PerchRoleConfig = {
  name: string;
  label?: string;
  provider: PerchProvider;
  model?: string;
  native?: boolean;
  write?: boolean;
  capabilities?: string;
  constraints?: string;
  promptPrefix?: string;
  /** Automatically review the director's replies with this role: every assistant turn, or once when the agent run ends. */
  reviewMode?: 'turn' | 'agent-end';
  /** Skip automatic review for replies shorter than this many characters. */
  reviewMinChars?: number;
  /** Detailed review criteria sent to the reviewer in addition to `capabilities` (only used with reviewMode). */
  reviewPrompt?: string;
  /** Include the main session's persisted .jsonl file path in review requests (only used with reviewMode). */
  reviewSessionFile?: boolean;
};

export type PerchBoardConfig = {
  enabled: boolean;
  autoCreate: boolean;
};

export type PerchPromptEntry = {
  value: string;
  kind: 'file' | 'auto';
};

export type PerchPromptCandidate = {
  scope: 'global' | 'project';
  entries: PerchPromptEntry[];
  baseDir: string;
};

export type PerchModeConfig = {
  default: boolean;
  native?: boolean;
  layout: PerchLayout;
  heartbeatSeconds: number;
  idleCloseSeconds: number;
  discoverTimeoutMs: number;
  allowTools?: string[];
  disableTools: string[];
  /** Ordered system prompt override candidates (highest priority first). */
  systemPromptCandidates: PerchPromptCandidate[];
  /** Ordered append prompt layers (global then project). */
  appendPromptLayers: PerchPromptCandidate[];
  workerPromptPrefix?: string;
  board: PerchBoardConfig;
  roles: Record<string, PerchRoleConfig>;
  sources: string[];
};

export const DEFAULT_ALLOW_TOOLS = Object.freeze(['perch', 'board', 'read', 'ask']);

const PROVIDERS = new Set<PerchProvider>(['omp', 'codex', 'claude', 'agy']);
const LAYOUTS = new Set<PerchLayout>(['stack', 'right', 'tab']);
const MAX_PROMPT_FILE_BYTES = 256 * 1024;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asStringList(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map(item => item.trim());
  }
  return [];
}

function readYamlFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const text = readFileSync(path, 'utf8');
    return asRecord(parseYaml(text));
  } catch {
    return undefined;
  }
}

export function resolveModelAlias(model: string | undefined, modelRoles: Record<string, string>): string | undefined {
  if (!model || typeof model !== 'string') return undefined;
  let current = model.trim();
  if (!current) return undefined;
  const visited = new Set<string>();
  while (current.startsWith('@')) {
    const alias = current.slice(1).trim();
    if (!alias || visited.has(alias) || visited.size >= 8) break;
    visited.add(alias);
    const resolved = modelRoles[alias];
    if (typeof resolved !== 'string' || !resolved.trim()) break;
    current = resolved.trim();
  }
  return current;
}

function parseRoleEntry(name: string, raw: unknown, modelRoles: Record<string, string>): PerchRoleConfig | undefined {
  if (typeof raw === 'string') {
    const idx = raw.indexOf(':');
    if (idx <= 0) return undefined;
    const provider = raw.slice(0, idx).trim() as PerchProvider;
    const model = resolveModelAlias(raw.slice(idx + 1).trim(), modelRoles);
    if (!PROVIDERS.has(provider)) return undefined;
    return { name, provider, ...(model ? { model } : {}) };
  }
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const provider = typeof obj.provider === 'string' ? obj.provider.trim() as PerchProvider : undefined;
  if (!provider || !PROVIDERS.has(provider)) return undefined;
  const model = typeof obj.model === 'string' ? resolveModelAlias(obj.model, modelRoles) : undefined;
  return {
    name,
    provider,
    ...(typeof obj.label === 'string' && obj.label.trim() ? { label: obj.label.trim() } : {}),
    ...(model ? { model } : {}),
    ...(typeof obj.native === 'boolean' ? { native: obj.native } : {}),
    ...(typeof obj.write === 'boolean' ? { write: obj.write } : {}),
    ...(typeof obj.capabilities === 'string' && obj.capabilities.trim() ? { capabilities: obj.capabilities.trim() } : {}),
    ...(typeof obj.constraints === 'string' && obj.constraints.trim() ? { constraints: obj.constraints.trim() } : {}),
    ...(typeof obj.promptPrefix === 'string' && obj.promptPrefix.trim() ? { promptPrefix: obj.promptPrefix.trim() } : {}),
    ...(obj.reviewMode === 'turn' || obj.reviewMode === 'agent-end' ? { reviewMode: obj.reviewMode } : {}),
    ...(typeof obj.reviewPrompt === 'string' && obj.reviewPrompt.trim() ? { reviewPrompt: obj.reviewPrompt.trim().slice(0, 4000) } : {}),
    ...(typeof obj.reviewMinChars === 'number' && Number.isSafeInteger(obj.reviewMinChars) && obj.reviewMinChars >= 0 && obj.reviewMinChars <= 100000
      ? { reviewMinChars: obj.reviewMinChars } : {}),
    ...(typeof obj.reviewSessionFile === 'boolean' ? { reviewSessionFile: obj.reviewSessionFile } : {}),
  };
}

function extractModelRoles(doc: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = asRecord(doc?.modelRoles);
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

function extractPromptEntries(section: Record<string, unknown> | undefined, primaryKey: string, legacyFilesKey: string): PerchPromptEntry[] {
  if (!section) return [];
  return [
    ...asStringList(section[legacyFilesKey]).map(value => ({ value, kind: 'file' as const })),
    ...asStringList(section[primaryKey]).map(value => ({ value, kind: 'auto' as const })),
  ];
}

export function loadPerchConfig(options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): PerchModeConfig {
  const env = options.env ?? process.env;
  const agentDir = resolveOmpAgentDir(env);
  const globalPath = join(agentDir, 'config.yml');
  const projectBase = options.cwd ? resolve(options.cwd) : undefined;
  const projectPath = projectBase ? join(projectBase, '.omp', 'config.yml') : undefined;

  const globalDoc = readYamlFile(globalPath);
  const projectDoc = projectPath && projectPath !== globalPath ? readYamlFile(projectPath) : undefined;

  const modelRoles: Record<string, string> = {
    ...extractModelRoles(globalDoc),
    ...extractModelRoles(projectDoc),
  };

  const sources: string[] = [];
  const globalPerch = asRecord(globalDoc?.perch);
  const projectPerch = asRecord(projectDoc?.perch);
  if (globalPerch) sources.push(globalPath);
  if (projectPerch && projectPath) sources.push(projectPath);

  const merged: Record<string, unknown> = {
    ...(globalPerch ?? {}),
    ...(projectPerch ?? {}),
  };

  const rawLayout = typeof merged.layout === 'string' ? merged.layout.trim() as PerchLayout : 'stack';
  const layout: PerchLayout = LAYOUTS.has(rawLayout) ? rawLayout : 'stack';

  const rawHeartbeat = merged.heartbeatSeconds;
  const heartbeatSeconds = typeof rawHeartbeat === 'number' && Number.isSafeInteger(rawHeartbeat) && rawHeartbeat >= 0 && rawHeartbeat <= 86400
    ? rawHeartbeat
    : 0;

  const rawIdleClose = merged.idleCloseSeconds;
  const idleCloseSeconds = typeof rawIdleClose === 'number' && Number.isSafeInteger(rawIdleClose) && rawIdleClose >= 0 && rawIdleClose <= 86400
    ? rawIdleClose
    : 0;

  const rawDiscover = merged.discoverTimeoutMs;
  const discoverTimeoutMs = typeof rawDiscover === 'number' && Number.isSafeInteger(rawDiscover) && rawDiscover >= 1000 && rawDiscover <= 120000
    ? rawDiscover
    : 40000;

  const hasExplicitAllow = Array.isArray(merged.allowTools);
  const hasExplicitDisable = Array.isArray(merged.disableTools);
  const allowTools = hasExplicitAllow
    ? asStringList(merged.allowTools)
    : hasExplicitDisable
      ? undefined
      : [...DEFAULT_ALLOW_TOOLS];
  const disableTools = hasExplicitDisable ? asStringList(merged.disableTools) : ['task'];

  const globalAutoFile = join(agentDir, 'PERCH_SYSTEM.md');
  const projectAutoFile = projectBase ? join(projectBase, '.omp', 'PERCH_SYSTEM.md') : undefined;
  const hasProjectAuto = !!(projectAutoFile && projectAutoFile !== globalAutoFile && existsSync(projectAutoFile));
  const hasGlobalAuto = existsSync(globalAutoFile);

  // System prompt override priority: project config > project PERCH_SYSTEM.md > global config > global PERCH_SYSTEM.md > built-in
  const systemPromptCandidates: PerchPromptCandidate[] = [];
  const projectSystemEntries = extractPromptEntries(projectPerch, 'systemPrompt', 'systemPromptFiles');
  if (projectSystemEntries.length && projectBase) {
    systemPromptCandidates.push({ scope: 'project', entries: projectSystemEntries, baseDir: projectBase });
  }
  if (hasProjectAuto && projectAutoFile && projectBase) {
    systemPromptCandidates.push({ scope: 'project', entries: [{ value: projectAutoFile, kind: 'file' }], baseDir: projectBase });
  }
  const globalSystemEntries = extractPromptEntries(globalPerch, 'systemPrompt', 'systemPromptFiles');
  if (globalSystemEntries.length) {
    systemPromptCandidates.push({ scope: 'global', entries: globalSystemEntries, baseDir: agentDir });
  }
  if (hasGlobalAuto) {
    systemPromptCandidates.push({ scope: 'global', entries: [{ value: globalAutoFile, kind: 'file' }], baseDir: agentDir });
  }

  // Append prompt layers accumulate: global -> project
  const appendPromptLayers: PerchPromptCandidate[] = [];
  const globalAppendEntries = extractPromptEntries(globalPerch, 'appendSystemPrompt', 'appendSystemPromptFiles');
  if (globalAppendEntries.length) {
    appendPromptLayers.push({ scope: 'global', entries: globalAppendEntries, baseDir: agentDir });
  }
  const projectAppendEntries = extractPromptEntries(projectPerch, 'appendSystemPrompt', 'appendSystemPromptFiles');
  if (projectAppendEntries.length && projectBase) {
    appendPromptLayers.push({ scope: 'project', entries: projectAppendEntries, baseDir: projectBase });
  }

  const globalBoard = asRecord(globalPerch?.board);
  const projectBoard = asRecord(projectPerch?.board);
  const mergedBoard = { ...(globalBoard ?? {}), ...(projectBoard ?? {}) };
  const board: PerchBoardConfig = {
    enabled: typeof mergedBoard.enabled === 'boolean' ? mergedBoard.enabled : true,
    autoCreate: typeof mergedBoard.autoCreate === 'boolean' ? mergedBoard.autoCreate : true,
  };

  const roles: Record<string, PerchRoleConfig> = {};
  for (const rawRoles of [asRecord(globalPerch?.roles), asRecord(projectPerch?.roles)]) {
    if (!rawRoles) continue;
    for (const [roleName, roleValue] of Object.entries(rawRoles)) {
      const parsed = parseRoleEntry(roleName.trim(), roleValue, modelRoles);
      if (parsed) roles[parsed.name] = parsed;
    }
  }

  return {
    default: merged.default === true,
    ...(typeof merged.native === 'boolean' ? { native: merged.native } : {}),
    layout,
    heartbeatSeconds,
    idleCloseSeconds,
    discoverTimeoutMs,
    ...(allowTools !== undefined ? { allowTools } : {}),
    disableTools,
    systemPromptCandidates,
    appendPromptLayers,
    ...(typeof merged.workerPromptPrefix === 'string' && merged.workerPromptPrefix.trim() ? { workerPromptPrefix: merged.workerPromptPrefix.trim() } : {}),
    board,
    roles,
    sources,
  };
}

function isExplicitFilePath(entry: string): boolean {
  if (!entry || /[\r\n]/.test(entry)) return false;
  if (entry.startsWith('~/') || entry.startsWith('./') || entry.startsWith('../') || entry.startsWith('file://')) {
    return true;
  }
  if (entry.startsWith('/') && !/\s/.test(entry)) {
    return true;
  }
  return !/\s/.test(entry) && /\.(?:md|txt|prompt)$/i.test(entry);
}

function expandPath(rawPath: string, baseDir: string, env: NodeJS.ProcessEnv): string {
  if (rawPath.startsWith('file://')) {
    try { return fileURLToPath(rawPath); } catch { /* fall through */ }
  }
  const home = env.HOME ? resolve(env.HOME) : resolve(homedir());
  if (rawPath === '~') return home;
  if (rawPath.startsWith('~/')) return join(home, rawPath.slice(2));
  return isAbsolute(rawPath) ? rawPath : resolve(baseDir, rawPath);
}

function stripMarkdownFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return match ? text.slice(match[0].length).trim() : text.trim();
}

function isWithinDir(filePath: string, baseDir: string): boolean {
  try {
    const realBase = realpathSync(baseDir);
    const realFile = realpathSync(filePath);
    return realFile === realBase || realFile.startsWith(`${realBase}${sep}`);
  } catch {
    return false;
  }
}

function resolvePromptEntries(
  candidate: PerchPromptCandidate,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): string[] {
  const resolved: string[] = [];
  for (const item of candidate.entries) {
    const entry = item.value;
    const treatAsFile = item.kind === 'file' || isExplicitFilePath(entry);
    if (!treatAsFile) {
      const text = entry.trim();
      if (text) resolved.push(text);
      continue;
    }
    const filePath = expandPath(entry, candidate.baseDir, env);
    try {
      if (candidate.scope === 'project') {
        const linfo = lstatSync(filePath);
        if (linfo.isSymbolicLink() || !linfo.isFile()) {
          warnings.push(`Perch project prompt path must be a regular non-symlink file inside the project: ${entry}`);
          continue;
        }
        if (!isWithinDir(filePath, candidate.baseDir)) {
          warnings.push(`Perch project prompt path cannot escape project root: ${entry}`);
          continue;
        }
      }
      const info = statSync(filePath);
      if (!info.isFile()) {
        warnings.push(`Perch prompt path is not a regular file: ${entry}`);
        continue;
      }
      if (info.size > MAX_PROMPT_FILE_BYTES) {
        warnings.push(`Perch prompt file exceeds 256 KiB limit: ${entry}`);
        continue;
      }
      const body = stripMarkdownFrontmatter(readFileSync(filePath, 'utf8'));
      if (body) resolved.push(body);
    } catch {
      warnings.push(`Perch prompt file not found or unreadable: ${entry}`);
    }
  }
  return resolved;
}

export function renderRolesTable(roles: Record<string, PerchRoleConfig>): string {
  const entries = Object.values(roles);
  if (!entries.length) return '';
  const rows = [
    '| `role` | 名称 | Provider | Model | 写权限 | 能力与约束 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const role of entries) {
    const label = role.label ?? role.name;
    const write = role.write === false ? '只读' : role.write === true ? '可写' : '默认';
    const desc = [role.capabilities, role.constraints, role.reviewMode ? `自动评审（${role.reviewMode}）：其建议会以 [Perch review: ${role.name}] 到达` : undefined].filter(Boolean).join('；') || '—';
    rows.push(`| \`${role.name}\` | ${label} | \`${role.provider}\` | \`${role.model ?? 'default'}\` | ${write} | ${desc.replaceAll('|', '\\|')} |`);
  }
  return rows.join('\n');
}

function buildMinimalDefaultPrompt(config: PerchModeConfig, roleTable: string): string {
  const sections: string[] = [
    '# Perch Mode\n'
    + 'You are the orchestrator. Code editing, searching, and shell execution tools are restricted here by default — whenever you need to search code, edit files, run commands, or run tests, dispatch a `perch` worker (`perch({ op: "start", role: "...", name: "<short-name>", prompt: "..." })`).\n'
    + '- **Reuse workers for continuity**: to follow up on the same task, call `perch({ op: "send", id: "<name or id>", text: "..." })`; if that worker has stopped or been closed, Perch resumes its conversation automatically.\n'
    + '- **Stay non-blocking**: after dispatching, summarize briefly and end your turn to wait for `[Perch async update]` callbacks.',
  ];
  if (roleTable) {
    sections.push('## Worker Roles (`perch op=start` with `role`)\n\n' + roleTable);
  }
  if (config.board.enabled) {
    sections.push('## Session Board\nUse the `board` tool to track work items, acceptance criteria, handoffs, and decisions (UI via `/board`).');
  }
  return sections.join('\n\n');
}

export function renderPerchSystemPromptWithWarnings(
  config: PerchModeConfig,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): { prompt: string; warnings: string[] } {
  const env = options.env ?? process.env;
  const warnings: string[] = [];
  const roleTable = renderRolesTable(config.roles);

  let overrideParts: string[] = [];
  for (const candidate of config.systemPromptCandidates) {
    const parts = resolvePromptEntries(candidate, env, warnings);
    if (parts.length) {
      overrideParts = parts;
      break;
    }
  }

  const sections: string[] = [];
  if (overrideParts.length) {
    const hasRolesPlaceholder = overrideParts.some(part => part.includes('{{roles}}'));
    const expanded = overrideParts.map(part => part.replaceAll('{{roles}}', roleTable));
    sections.push(...expanded);
    if (roleTable && !hasRolesPlaceholder) {
      sections.push('## Worker Roles (`perch op=start` with `role`)\n\n' + roleTable);
    }
  } else {
    sections.push(buildMinimalDefaultPrompt(config, roleTable));
  }

  for (const layer of config.appendPromptLayers) {
    const parts = resolvePromptEntries(layer, env, warnings);
    for (const part of parts) {
      sections.push(part.replaceAll('{{roles}}', roleTable));
    }
  }

  return { prompt: sections.join('\n\n'), warnings };
}

export function renderPerchSystemPrompt(config: PerchModeConfig, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return renderPerchSystemPromptWithWarnings(config, options).prompt;
}
