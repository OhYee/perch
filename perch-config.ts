import {
  DEFAULT_ALLOW_TOOLS as defaultAllowTools,
  loadPerchConfig as loadConfig,
  resolveModelAlias as resolveAlias,
  renderRolesTable as renderRolesTableImpl,
  renderPerchSystemPromptWithWarnings as renderPerchSystemPromptWithWarningsImpl,
  renderPerchSystemPrompt as renderPerchSystemPromptImpl,
  buildWorkerPrompt as buildWorkerPromptImpl,
  resolveSkillsDir as resolveSkillsDirImpl,
  resolveWorkerSkills as resolveWorkerSkillsImpl,
  skillReceiptMeta as skillReceiptMetaImpl,
  isWriteRole as isWriteRoleImpl,
} from './perch-config.mjs';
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
  writeCapability?: boolean;
  /** Whether perch op=start without an explicit board item should auto-create a board item for this role. */
  boardAutoCreate?: boolean;
  capabilities?: string;
  constraints?: string;
  promptPrefix?: string;
  /** Default skills automatically preloaded into the worker's first prompt. */
  defaultSkills?: string[];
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
  maxConcurrent: number;
  allowTools?: string[];
  disableTools: string[];
  /** Ordered system prompt override candidates (highest priority first). */
  systemPromptCandidates: PerchPromptCandidate[];
  /** Ordered append prompt layers (global then project). */
  appendPromptLayers: PerchPromptCandidate[];
  workerPromptPrefix?: string;
  skillsDir?: string;
  skillsDirScope?: 'global' | 'project';
  skillsDirBaseDir?: string;
  board: PerchBoardConfig;
  roles: Record<string, PerchRoleConfig>;
  sources: string[];
};

export type ResolvedWorkerSkill = {
  name: string;
  path: string;
  content: string;
  truncated: boolean;
  source: 'default' | 'explicit';
  block: string;
};

export type ResolvedWorkerSkills = {
  skillsRoot: string;
  items: ResolvedWorkerSkill[];
  injectedSkills: string[];
  missingDefaultSkills: string[];
  prompt: string;
};

export type BuildWorkerPromptOptions = {
  skills?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  resolvedSkills?: ResolvedWorkerSkills;
};

export const DEFAULT_ALLOW_TOOLS: readonly string[] = defaultAllowTools;
export const resolveModelAlias: (model: string | undefined, modelRoles: Record<string, string>) => string | undefined = resolveAlias;
export const loadPerchConfig: (options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => PerchModeConfig = loadConfig;
export const resolveSkillsDir: (config?: PerchModeConfig, env?: NodeJS.ProcessEnv) => string = resolveSkillsDirImpl;
export const resolveWorkerSkills: (params?: {
  config?: PerchModeConfig;
  roleCfg?: PerchRoleConfig;
  skills?: unknown;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}) => ResolvedWorkerSkills = resolveWorkerSkillsImpl;
export const skillReceiptMeta: (
  resolved: ResolvedWorkerSkills | undefined | null,
) => { injectedSkills?: string[]; missingDefaultSkills?: string[] } = skillReceiptMetaImpl;
export const isWriteRole: (roleName?: string, roleConfig?: PerchRoleConfig) => boolean = isWriteRoleImpl;
export const buildWorkerPrompt: (
  rawPrompt: string,
  config: PerchModeConfig,
  roleCfg: PerchRoleConfig | undefined,
  boardContext?: string | undefined,
  options?: BuildWorkerPromptOptions,
) => string = buildWorkerPromptImpl;

export function renderRolesTable(roles: Record<string, PerchRoleConfig>): string {
  return renderRolesTableImpl(roles);
}

export function renderPerchSystemPromptWithWarnings(
  config: PerchModeConfig,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): { prompt: string; warnings: string[] } {
  return renderPerchSystemPromptWithWarningsImpl(config, options);
}

export function renderPerchSystemPrompt(config: PerchModeConfig, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return renderPerchSystemPromptImpl(config, options);
}

