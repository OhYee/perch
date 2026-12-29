import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_PROMPT_FILE_BYTES = 256 * 1024;
const VALID_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SKILL_READ_BYTES = 64 * 1024;
const MAX_SKILL_FILE_BYTES = 16 * 1024;
const MAX_SKILLS_TOTAL_BYTES = 32 * 1024;
const MAX_INJECTED_SKILLS = 8;

/** @param {string} raw @returns {string} */
function stripInlineComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i).trimEnd();
  }
  return raw.trimEnd();
}

/** @param {string} inner @returns {string[]} */
function splitFlow(inner) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) { parts.push(inner.slice(start, i)); start = i + 1; }
  }
  const last = inner.slice(start);
  if (last.trim()) parts.push(last);
  return parts;
}

/**
 * YAML flow collections such as `[a, b]` and `{ k: v }` (the forms people write in config.yml).
 * @param {string} value
 * @returns {unknown | undefined}
 */
function parseFlow(value) {
  const open = value[0];
  const close = value[value.length - 1];
  if (!((open === '[' && close === ']') || (open === '{' && close === '}'))) return undefined;
  const inner = value.slice(1, -1).trim();
  const parts = inner ? splitFlow(inner) : [];
  if (open === '[') return parts.map(part => parseYamlScalar(part));
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const part of parts) {
    const kv = splitKeyValue(part.trim());
    if (!kv) return undefined;
    out[String(parseYamlScalar(kv[0]))] = parseYamlScalar(kv[1]);
  }
  return out;
}

/** @param {string} raw @returns {unknown} */
function parseYamlScalar(raw) {
  const value = stripInlineComment(raw).trim();
  if (!value || value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if ((value.startsWith('[') && value.endsWith(']')) || (value.startsWith('{') && value.endsWith('}'))) {
    const flow = parseFlow(value);
    if (flow !== undefined) return flow;
    try { return JSON.parse(value); } catch { /* fall through */ }
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return value;
}

/** @param {string} line @returns {[string, string] | null} */
function splitKeyValue(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ':' && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      const keyRaw = line.slice(0, i).trim();
      if (!keyRaw) return null;
      const key = String(parseYamlScalar(keyRaw));
      return [key, line.slice(i + 1).trim()];
    }
  }
  return null;
}

const VALID_PROFILE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function isValidProfile(value) {
  return VALID_PROFILE.test(value) && !value.endsWith('.') && !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i.test(value);
}

/** @param {NodeJS.ProcessEnv} env @returns {string} */
export function resolveOmpAgentDir(env = process.env) {
  const home = env.HOME ? resolve(env.HOME) : resolve(homedir());
  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE ?? '').trim();
  const namedProfile = profile && profile !== 'default' && isValidProfile(profile);
  const root = join(home, env.PI_CONFIG_DIR || '.omp');
  const legacyProfile = (env.PI_PROFILE ?? '').trim();
  const inheritedProfileDir = legacyProfile && legacyProfile !== 'default' && isValidProfile(legacyProfile)
    ? join(root, 'profiles', legacyProfile, 'agent')
    : undefined;
  const agentOverride = env.PI_CODING_AGENT_DIR;
  if (namedProfile) return join(root, 'profiles', profile, 'agent');
  if (agentOverride && agentOverride !== inheritedProfileDir) return resolve(agentOverride);
  return join(root, 'agent');
}

function resolvePerchConfigDir(env) {
  const override = env.PERCH_CONFIG_DIR?.trim();
  if (override) return resolve(override);
  const home = env.HOME ? resolve(env.HOME) : resolve(homedir());
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg && isAbsolute(xdg) ? resolve(xdg) : join(home, '.config'), 'perch');
}

function tokenizeYaml(source) {
  const result = [];
  for (const rawLine of source.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue;
    let indent = 0;
    while (indent < rawLine.length && rawLine[indent] === ' ') indent++;
    result.push({ indent, raw: rawLine, text: rawLine.slice(indent) });
  }
  return result;
}

function parseBlockScalar(lines, startIndex, parentIndent, indicator) {
  const folded = indicator.startsWith('>');
  const chomp = indicator.endsWith('-') ? 'strip' : indicator.endsWith('+') ? 'keep' : 'clip';
  const collected = [];
  let blockIndent;
  let i = startIndex;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      collected.push('');
      continue;
    }
    let indent = 0;
    while (indent < line.length && line[indent] === ' ') indent++;
    if (indent <= parentIndent) break;
    if (blockIndent === undefined) blockIndent = indent;
    collected.push(line.slice(Math.min(indent, blockIndent)));
  }
  while (collected.length && collected.at(-1) === '' && chomp === 'strip') collected.pop();
  let trailing = '';
  if (chomp !== 'strip') {
    let blanks = 0;
    while (collected.length && collected.at(-1) === '') { collected.pop(); blanks++; }
    trailing = chomp === 'keep' ? '\n'.repeat(blanks + 1) : (collected.length ? '\n' : '');
  }
  let body;
  if (!folded) {
    body = collected.join('\n');
  } else {
    const parts = [];
    for (let j = 0; j < collected.length; j++) {
      const curr = collected[j];
      if (j === 0) { parts.push(curr); continue; }
      const prev = collected[j - 1];
      if (curr === '' || prev === '' || /^\s/.test(curr) || /^\s/.test(prev)) parts.push('\n' + curr);
      else parts.push(' ' + curr);
    }
    body = parts.join('');
  }
  return { value: body + trailing, nextIndex: i };
}

/** Pure-JS YAML parser fallback for Node; Bun runtime uses Bun.YAML.parse directly.
 * @param {string} source
 * @returns {unknown}
 */
export function parseYaml(source) {
  const bunYaml = globalThis.Bun?.YAML?.parse;
  if (typeof bunYaml === 'function') {
    return bunYaml(source);
  }
  const rawLines = source.replace(/\r\n/g, '\n').split('\n');

  function nextNonEmpty(start) {
    let i = start;
    while (i < rawLines.length) {
      const trimmed = rawLines[i].trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed !== '---' && trimmed !== '...') return i;
      i++;
    }
    return rawLines.length;
  }

  function indentOf(index) {
    const line = rawLines[index];
    let n = 0;
    while (n < line.length && line[n] === ' ') n++;
    return n;
  }

  function parseNode(start, minIndent) {
    const idx = nextNonEmpty(start);
    if (idx >= rawLines.length) return { value: null, next: idx };
    const indent = indentOf(idx);
    if (indent < minIndent) return { value: null, next: idx };
    const trimmed = rawLines[idx].slice(indent);
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      return parseSequence(idx, indent);
    }
    if (splitKeyValue(trimmed)) {
      return parseMapping(idx, indent);
    }
    return { value: parseYamlScalar(trimmed), next: idx + 1 };
  }

  function parseSequence(start, baseIndent) {
    const out = [];
    let i = start;
    while (i < rawLines.length) {
      i = nextNonEmpty(i);
      if (i >= rawLines.length) break;
      const indent = indentOf(i);
      if (indent !== baseIndent) break;
      const text = rawLines[i].slice(indent);
      if (!(text === '-' || text.startsWith('- '))) break;
      const rest = text.slice(1).trim();
      if (!rest) {
        const nested = parseNode(i + 1, baseIndent + 1);
        out.push(nested.value);
        i = nested.next;
        continue;
      }
      if (/^[|>][+-]?$/.test(rest)) {
        const block = parseBlockScalar(rawLines, i + 1, baseIndent, rest);
        out.push(block.value);
        i = block.nextIndex;
        continue;
      }
      const kv = splitKeyValue(rest);
      if (kv) {
        const itemObj = {};
        const itemIndent = baseIndent + 2;
        const [k, v] = kv;
        if (!v) {
          const nested = parseNode(i + 1, itemIndent + 1);
          itemObj[k] = nested.value;
          i = nested.next;
        } else if (/^[|>][+-]?$/.test(v)) {
          const block = parseBlockScalar(rawLines, i + 1, itemIndent, v);
          itemObj[k] = block.value;
          i = block.nextIndex;
        } else {
          itemObj[k] = parseYamlScalar(v);
          i = i + 1;
        }
        const extra = parseMapping(i, itemIndent);
        if (extra.value && typeof extra.value === 'object' && !Array.isArray(extra.value)) {
          Object.assign(itemObj, extra.value);
        }
        i = extra.next;
        out.push(itemObj);
        continue;
      }
      out.push(parseYamlScalar(rest));
      i++;
    }
    return { value: out, next: i };
  }

  function parseMapping(start, baseIndent) {
    const out = {};
    let i = start;
    while (i < rawLines.length) {
      i = nextNonEmpty(i);
      if (i >= rawLines.length) break;
      const indent = indentOf(i);
      if (indent !== baseIndent) break;
      const text = rawLines[i].slice(indent);
      if (text === '-' || text.startsWith('- ')) break;
      const kv = splitKeyValue(text);
      if (!kv) break;
      const [key, valRaw] = kv;
      const val = stripInlineComment(valRaw).trim();
      if (!val) {
        const nextIdx = nextNonEmpty(i + 1);
        if (nextIdx < rawLines.length && indentOf(nextIdx) > baseIndent) {
          const nested = parseNode(nextIdx, indentOf(nextIdx));
          out[key] = nested.value;
          i = nested.next;
        } else {
          out[key] = null;
          i++;
        }
        continue;
      }
      if (/^[|>][+-]?$/.test(val)) {
        const block = parseBlockScalar(rawLines, i + 1, baseIndent, val);
        out[key] = block.value;
        i = block.nextIndex;
        continue;
      }
      out[key] = parseYamlScalar(val);
      i++;
    }
    return { value: out, next: i };
  }

  if (!tokenizeYaml(source).length) return {};
  return parseNode(0, 0).value;
}

/** @param {string} entry @returns {boolean} */
function isExplicitFilePath(entry) {
  if (!entry || /[\r\n]/.test(entry)) return false;
  if (entry.startsWith('~/') || entry.startsWith('./') || entry.startsWith('../') || entry.startsWith('file://')) {
    return true;
  }
  if (entry.startsWith('/') && !/\s/.test(entry)) {
    return true;
  }
  return !/\s/.test(entry) && /\.(?:md|txt|prompt)$/i.test(entry);
}

/** @param {string} rawPath @param {string} baseDir @param {NodeJS.ProcessEnv} env @returns {string} */
function expandPath(rawPath, baseDir, env) {
  if (rawPath.startsWith('file://')) {
    try { return fileURLToPath(rawPath); } catch { /* fall through */ }
  }
  const home = env.HOME ? resolve(env.HOME) : resolve(homedir());
  if (rawPath === '~') return home;
  if (rawPath.startsWith('~/')) return join(home, rawPath.slice(2));
  return isAbsolute(rawPath) ? rawPath : resolve(baseDir, rawPath);
}

/** @param {string} text @returns {string} */
function stripMarkdownFrontmatter(text) {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return match ? text.slice(match[0].length).trim() : text.trim();
}

/** @param {string} filePath @param {string} baseDir @returns {boolean} */
function isWithinDir(filePath, baseDir) {
  try {
    const realBase = realpathSync(baseDir);
    const realFile = realpathSync(filePath);
    return realFile === realBase || realFile.startsWith(realBase.endsWith(sep) ? realBase : `${realBase}${sep}`);
  } catch {
    return false;
  }
}

/** @param {import('./perch-config.ts').PerchPromptCandidate} candidate @param {NodeJS.ProcessEnv} env @param {string[]} warnings @returns {string[]} */
function resolvePromptEntries(candidate, env, warnings) {
  const resolved = [];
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

/** @param {Record<string, import('./perch-config.ts').PerchRoleConfig>} roles @returns {string} */
export function renderRolesTable(roles) {
  const entries = Object.values(roles);
  if (!entries.length) return '';
  const rows = [
    '| `role` | 名称 | Provider | Model | 写权限 | 能力与约束 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const role of entries) {
    const label = role.label ?? role.name;
    const write = role.write === false ? '只读' : role.write === true ? '可写' : '默认';
    const desc = [
      role.capabilities,
      role.constraints,
      role.defaultSkills?.length ? `默认技能：${role.defaultSkills.join(', ')}` : undefined,
      role.reviewMode ? `自动评审（${role.reviewMode}）：其建议会以 [Perch review: ${role.name}] 到达` : undefined,
    ].filter(Boolean).join('；') || '—';
    rows.push(`| \`${role.name}\` | ${label} | \`${role.provider}\` | \`${role.model ?? 'default'}\` | ${write} | ${desc.replaceAll('|', '\\|')} |`);
  }
  return rows.join('\n');
}

/** @param {import('./perch-config.ts').PerchModeConfig} config @param {string} roleTable @returns {string} */
function buildMinimalDefaultPrompt(config, roleTable) {
  const sections = [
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

/**
 * @param {import('./perch-config.ts').PerchModeConfig} config
 * @param {{ cwd?: string; env?: NodeJS.ProcessEnv }} options
 * @returns {{ prompt: string; warnings: string[] }}
 */
export function renderPerchSystemPromptWithWarnings(config, options = {}) {
  const env = options.env ?? process.env;
  const warnings = [];
  const roleTable = renderRolesTable(config.roles);

  let overrideParts = [];
  for (const candidate of config.systemPromptCandidates) {
    const parts = resolvePromptEntries(candidate, env, warnings);
    if (parts.length) {
      overrideParts = parts;
      break;
    }
  }

  const sections = [];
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

/** @param {import('./perch-config.ts').PerchModeConfig} config @param {{ cwd?: string; env?: NodeJS.ProcessEnv }} options @returns {string} */
export function renderPerchSystemPrompt(config, options = {}) {
  return renderPerchSystemPromptWithWarnings(config, options).prompt;
}

export const DEFAULT_ALLOW_TOOLS = Object.freeze(['perch', 'board', 'read', 'ask']);

const PROVIDERS = new Set(['omp', 'codex', 'claude', 'agy']);
const LAYOUTS = new Set(['stack', 'right', 'tab']);

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function asStringList(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter(item => typeof item === 'string' && item.trim().length > 0)
      .map(item => item.trim());
  }
  return [];
}

function readYamlFile(path, projectRoot, standalone = false) {
  if (!existsSync(path)) return undefined;
  try {
    if (projectRoot) {
      const root = realpathSync(projectRoot);
      const target = realpathSync(path);
      if (target !== root && !target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) return undefined;
    }
    const info = statSync(path);
    if (!info.isFile() || (standalone && info.size > 256 * 1024)) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || (standalone && opened.size > 256 * 1024)) return undefined;
      return asRecord(parseYaml(readFileSync(fd, 'utf8')));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** @param {string | undefined} model @param {Record<string, string>} modelRoles @returns {string | undefined} */
export function resolveModelAlias(model, modelRoles) {
  if (!model || typeof model !== 'string') return undefined;
  let current = model.trim();
  if (!current) return undefined;
  const visited = new Set();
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

function parseRoleEntry(name, raw, modelRoles) {
  if (typeof raw === 'string') {
    const idx = raw.indexOf(':');
    if (idx <= 0) return undefined;
    const provider = raw.slice(0, idx).trim();
    const model = resolveModelAlias(raw.slice(idx + 1).trim(), modelRoles);
    if (!PROVIDERS.has(provider)) return undefined;
    return { name, provider, ...(model ? { model } : {}) };
  }
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const provider = typeof obj.provider === 'string' ? obj.provider.trim() : undefined;
  if (!provider || !PROVIDERS.has(provider)) return undefined;
  const model = typeof obj.model === 'string' ? resolveModelAlias(obj.model, modelRoles) : undefined;
  const defaultSkills = Array.isArray(obj.defaultSkills)
    ? [...new Set(obj.defaultSkills.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim()))]
    : [];
  return {
    name,
    provider,
    ...(typeof obj.label === 'string' && obj.label.trim() ? { label: obj.label.trim() } : {}),
    ...(model ? { model } : {}),
    ...(typeof obj.native === 'boolean' ? { native: obj.native } : {}),
    ...(typeof obj.write === 'boolean' ? { write: obj.write } : {}),
    ...(typeof obj.writeCapability === 'boolean' ? { writeCapability: obj.writeCapability } : {}),
    ...(typeof obj.boardAutoCreate === 'boolean' ? { boardAutoCreate: obj.boardAutoCreate } : {}),
    ...(typeof obj.capabilities === 'string' && obj.capabilities.trim() ? { capabilities: obj.capabilities.trim() } : {}),
    ...(typeof obj.constraints === 'string' && obj.constraints.trim() ? { constraints: obj.constraints.trim() } : {}),
    ...(typeof obj.promptPrefix === 'string' && obj.promptPrefix.trim() ? { promptPrefix: obj.promptPrefix.trim() } : {}),
    ...(defaultSkills.length ? { defaultSkills } : {}),
    ...(obj.reviewMode === 'turn' || obj.reviewMode === 'agent-end' ? { reviewMode: obj.reviewMode } : {}),
    ...(typeof obj.reviewPrompt === 'string' && obj.reviewPrompt.trim() ? { reviewPrompt: obj.reviewPrompt.trim().slice(0, 4000) } : {}),
    ...(typeof obj.reviewMinChars === 'number' && Number.isSafeInteger(obj.reviewMinChars) && obj.reviewMinChars >= 0 && obj.reviewMinChars <= 100000
      ? { reviewMinChars: obj.reviewMinChars } : {}),
    ...(typeof obj.reviewSessionFile === 'boolean' ? { reviewSessionFile: obj.reviewSessionFile } : {}),
  };
}

function extractModelRoles(doc, standalone = false) {
  const out = {};
  for (const key of standalone ? ['modelRoles', 'models'] : ['modelRoles']) {
    const raw = asRecord(doc?.[key]);
    if (!raw) continue;
    for (const [alias, value] of Object.entries(raw)) {
      if (typeof value === 'string' && value.trim()) out[alias] = value.trim();
    }
  }
  return out;
}

function normalizeStandaloneSection(doc) {
  if (!doc) return undefined;
  const nested = asRecord(doc.perch);
  const sections = [asRecord(doc.defaults), doc, asRecord(nested?.defaults), nested];
  const combined = Object.assign({}, ...sections);
  for (const key of ['roles', 'board']) {
    const mappings = sections.map(section => asRecord(section?.[key])).filter(Boolean);
    if (mappings.length) combined[key] = Object.assign({}, ...mappings);
  }
  delete combined.perch;
  delete combined.defaults;
  delete combined.models;
  delete combined.modelRoles;
  return Object.keys(combined).length ? combined : undefined;
}

function extractPromptEntries(section, primaryKey, legacyFilesKey) {
  if (!section) return [];
  return [
    ...asStringList(section[legacyFilesKey]).map(value => ({ value, kind: 'file' })),
    ...asStringList(section[primaryKey]).map(value => ({ value, kind: 'auto' })),
  ];
}

/** @param {{ cwd?: string; env?: NodeJS.ProcessEnv }} [options] @returns {import('./perch-config.ts').PerchModeConfig} */
export function loadPerchConfig(options = {}) {
  const env = options.env ?? process.env;
  const agentDir = resolveOmpAgentDir(env);
  const perchDir = resolvePerchConfigDir(env);
  const globalPath = join(agentDir, 'config.yml');
  const standaloneGlobalPath = join(perchDir, 'config.yml');
  const projectBase = options.cwd ? resolve(options.cwd) : undefined;
  const projectPath = projectBase ? join(projectBase, '.omp', 'config.yml') : undefined;
  const standaloneProjectPath = projectBase ? join(projectBase, '.perch', 'config.yml') : undefined;

  const globalDoc = readYamlFile(globalPath);
  const standaloneGlobalDoc = standaloneGlobalPath === globalPath ? globalDoc : readYamlFile(standaloneGlobalPath, undefined, true);
  const projectDoc = projectPath && projectPath !== globalPath ? readYamlFile(projectPath) : undefined;
  const standaloneProjectDoc = standaloneProjectPath && standaloneProjectPath !== standaloneGlobalPath
    ? readYamlFile(standaloneProjectPath, projectBase, true) : undefined;
  const modelRoles = {
    ...extractModelRoles(globalDoc),
    ...extractModelRoles(standaloneGlobalDoc, true),
    ...extractModelRoles(projectDoc),
    ...extractModelRoles(standaloneProjectDoc, true),
  };

  const globalPerch = asRecord(globalDoc?.perch);
  const standaloneGlobalPerch = normalizeStandaloneSection(standaloneGlobalDoc);
  const projectPerch = asRecord(projectDoc?.perch);
  const standaloneProjectPerch = normalizeStandaloneSection(standaloneProjectDoc);
  const layers = [
    { section: globalPerch, path: globalPath, scope: 'global', baseDir: agentDir },
    { section: standaloneGlobalPerch, path: standaloneGlobalPath, scope: 'global', baseDir: perchDir },
    { section: projectPerch, path: projectPath, scope: 'project', baseDir: projectBase },
    { section: standaloneProjectPerch, path: standaloneProjectPath, scope: 'project', baseDir: projectBase },
  ];
  const sources = layers.filter(layer => layer.section && layer.path).map(layer => layer.path);
  const merged = Object.assign({}, ...layers.map(layer => layer.section));
  let skillsDir;
  let skillsDirScope;
  let skillsDirBaseDir;
  for (const layer of layers) {
    if (typeof layer.section?.skillsDir === 'string' && layer.section.skillsDir.trim()) {
      skillsDir = layer.section.skillsDir.trim();
      skillsDirScope = layer.scope;
      skillsDirBaseDir = layer.baseDir;
    }
  }

  const rawLayout = typeof merged.layout === 'string' ? merged.layout.trim() : 'stack';
  const layout = LAYOUTS.has(rawLayout) ? rawLayout : 'stack';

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

  const systemPromptCandidates = [];
  const appendPromptLayers = [];
  // 同一层先尝试显式配置，再尝试自动发现文件；失败时继续回退。
  const promptLayers = [
    { section: globalPerch, scope: 'global', baseDir: agentDir, auto: join(agentDir, 'PERCH_SYSTEM.md') },
    { section: standaloneGlobalPerch, scope: 'global', baseDir: perchDir, auto: join(perchDir, 'SYSTEM.md') },
    ...(projectBase ? [
      { section: projectPerch, scope: 'project', baseDir: projectBase, auto: join(projectBase, '.omp', 'PERCH_SYSTEM.md'), duplicate: projectPath === globalPath },
      { section: standaloneProjectPerch, scope: 'project', baseDir: projectBase, auto: join(projectBase, '.perch', 'SYSTEM.md'), duplicate: standaloneProjectPath === standaloneGlobalPath },
    ] : []),
  ];
  for (const [index, layer] of promptLayers.entries()) {
    if (index === 0 && globalPath === standaloneGlobalPath) continue;
    const append = extractPromptEntries(layer.section, 'appendSystemPrompt', 'appendSystemPromptFiles');
    if (append.length) appendPromptLayers.push({ scope: layer.scope, entries: append, baseDir: layer.baseDir });
  }
  for (const layer of promptLayers.reverse()) {
    const entries = extractPromptEntries(layer.section, 'systemPrompt', 'systemPromptFiles');
    if (entries.length) systemPromptCandidates.push({ scope: layer.scope, entries, baseDir: layer.baseDir });
    if (!layer.duplicate && existsSync(layer.auto)) systemPromptCandidates.push({ scope: layer.scope, entries: [{ value: layer.auto, kind: 'file' }], baseDir: layer.baseDir });
  }

  const mergedBoard = Object.assign({}, ...layers.map(layer => asRecord(layer.section?.board)));
  const board = {
    enabled: typeof mergedBoard.enabled === 'boolean' ? mergedBoard.enabled : true,
    autoCreate: typeof mergedBoard.autoCreate === 'boolean' ? mergedBoard.autoCreate : true,
  };

  const roles = {};
  for (const layer of layers) {
    const rawRoles = asRecord(layer.section?.roles);
    if (!rawRoles) continue;
    for (const [roleName, roleValue] of Object.entries(rawRoles)) {
      const name = roleName.trim();
      if (!name) continue;
      if (roleValue === null || roleValue === false) {
        delete roles[name];
        continue;
      }
      const parsed = parseRoleEntry(name, roleValue, modelRoles);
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
    maxConcurrent: Number.isSafeInteger(merged.maxConcurrent) && merged.maxConcurrent >= 0 && merged.maxConcurrent <= 100
      ? merged.maxConcurrent : 0,
    ...(allowTools !== undefined ? { allowTools } : {}),
    disableTools,
    systemPromptCandidates,
    appendPromptLayers,
    ...(typeof merged.workerPromptPrefix === 'string' && merged.workerPromptPrefix.trim() ? { workerPromptPrefix: merged.workerPromptPrefix.trim() } : {}),
    ...(skillsDir ? { skillsDir, skillsDirScope, skillsDirBaseDir } : {}),
    board,
    roles,
    sources,
  };
}

/** @param {string} name @returns {boolean} */
function isValidSkillName(name) {
  return typeof name === 'string' && VALID_SKILL_NAME.test(name) && !name.includes('..');
}

/** @param {string} targetPath @param {string} baseDir @returns {boolean} */
function isLexicallyWithinDir(targetPath, baseDir) {
  const absBase = resolve(baseDir);
  const absTarget = resolve(targetPath);
  return absTarget === absBase || absTarget.startsWith(absBase.endsWith(sep) ? absBase : `${absBase}${sep}`);
}

/** @param {string} targetPath @param {string} projectBase @returns {boolean} */
function isProjectPathAllowed(targetPath, projectBase) {
  if (existsSync(targetPath)) return isWithinDir(targetPath, projectBase);
  try {
    // 悬空符号链接一律拒绝，避免绕过目录边界。
    if (lstatSync(targetPath).isSymbolicLink()) return false;
  } catch { /* 路径尚不存在，继续按词法边界校验 */ }
  if (isLexicallyWithinDir(targetPath, projectBase)) return true;
  try {
    return isLexicallyWithinDir(targetPath, realpathSync(projectBase));
  } catch {
    return false;
  }
}

/**
 * 解析技能根目录，优先级：env.PERCH_SKILLS_DIR > config.skillsDir > ~/.agents/skills。
 * 项目层配置的 skillsDir 相对路径按所属项目根目录解析，且禁止逃逸项目目录。
 * @param {import('./perch-config.ts').PerchModeConfig | undefined} config
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveSkillsDir(config, env = process.env) {
  const envDir = env?.PERCH_SKILLS_DIR?.trim();
  const home = env?.HOME ? resolve(env.HOME) : resolve(homedir());
  if (envDir) {
    if (envDir === '~') return home;
    if (envDir.startsWith('~/')) return join(home, envDir.slice(2));
    return resolve(envDir);
  }
  const configDir = config?.skillsDir?.trim();
  if (configDir) {
    const baseDir = config?.skillsDirBaseDir ?? process.cwd();
    const resolved = configDir === '~'
      ? home
      : configDir.startsWith('~/')
        ? join(home, configDir.slice(2))
        : isAbsolute(configDir)
          ? resolve(configDir)
          : resolve(baseDir, configDir);
    if (config?.skillsDirScope === 'project' && config?.skillsDirBaseDir && !isProjectPathAllowed(resolved, config.skillsDirBaseDir)) {
      throw new Error(`Project skillsDir cannot escape project root: ${configDir}`);
    }
    return resolved;
  }
  return join(home, '.agents', 'skills');
}

/** @param {Buffer} buf @returns {Buffer} */
function trimIncompleteUtf8Tail(buf) {
  if (!buf.length) return buf;
  let i = buf.length - 1;
  while (i >= 0 && i >= buf.length - 4 && (buf[i] & 0xc0) === 0x80) i--;
  if (i < 0) return buf;
  const lead = buf[i];
  const expected = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  return buf.length - i < expected ? buf.subarray(0, i) : buf;
}

/**
 * 有界读取常规 SKILL.md 文件：拒绝非普通文件、项目越界软链以及含 NUL 字节的内容。
 * @param {string} filePath
 * @param {string | undefined} projectConfineRoot
 * @returns {{ text: string; fileTruncated: boolean } | { escaped: true } | undefined}
 */
function readRegularSkillFile(filePath, projectConfineRoot) {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return undefined;
    if (projectConfineRoot && !isWithinDir(filePath, projectConfineRoot)) return { escaped: true };
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile()) return undefined;
      // 最多读取 MAX_SKILL_READ_BYTES + 1 字节，既避免大文件内存放大又能判定是否超长截断。
      const buf = Buffer.allocUnsafe(MAX_SKILL_READ_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const bytesRead = readSync(fd, buf, total, buf.length - total, null);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      const fileTruncated = total > MAX_SKILL_READ_BYTES;
      const slice = buf.subarray(0, fileTruncated ? MAX_SKILL_READ_BYTES : total);
      if (slice.includes(0)) return undefined;
      const safeSlice = fileTruncated ? trimIncompleteUtf8Tail(slice) : slice;
      return { text: safeSlice.toString('utf8'), fileTruncated };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** @param {string} raw @returns {string} */
function cleanSkillMarkdown(raw) {
  const normalized = raw.replace(/\r\n/g, '\n');
  const withoutFrontmatter = stripMarkdownFrontmatter(normalized);
  return withoutFrontmatter.replace(/\n---[ \t]*\n+\*\*team-context metadata\*\*[\s\S]*$/, '').trim();
}

/**
 * 按 Unicode 码点边界安全截断字符串，确保 UTF-8 字节数不超过 maxBytes。
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string; truncated: boolean }}
 */
function truncateUtf8Safe(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  if (maxBytes <= 0) return { text: '', truncated: true };
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

/** @param {string} name @param {string} filePath @param {boolean} [truncated] @returns {string} */
function formatSkillHeader(name, filePath, truncated = false) {
  if (truncated) {
    return `[Skill: ${name} | ${filePath}]\n以下为预加载的 \`${name}\` 技能主入口（路径：\`${filePath}\`），因长度限制已截断；如需未展示部分或同目录 \`references/\` / \`scripts/\`，请按需读取。`;
  }
  return `[Skill: ${name} | ${filePath}]\n以下已内联本轮必需 skill 规则（\`${name}\`，来源：\`${filePath}\`），直接遵循无需重复读取 \`SKILL.md\`（即使系统提示要求先读 \`SKILL.md\` 也无需重读；仅需按需读取同目录 \`references/\` 或 \`scripts/\` 下子文档）。`;
}

/** @param {string} name @param {string} filePath @param {string} notice @returns {string} */
function formatCompactSkillNotice(name, filePath, notice) {
  return `[Skill: ${name} | ${filePath}]\n${notice}`;
}

/**
 * 统一构造三端回执的技能元数据字段，无内容时返回空对象。
 * @param {import('./perch-config.ts').ResolvedWorkerSkills | undefined | null} resolved
 * @returns {{ injectedSkills?: string[]; missingDefaultSkills?: string[] }}
 */
export function skillReceiptMeta(resolved) {
  return {
    ...(resolved?.injectedSkills?.length ? { injectedSkills: resolved.injectedSkills } : {}),
    ...(resolved?.missingDefaultSkills?.length ? { missingDefaultSkills: resolved.missingDefaultSkills } : {}),
  };
}

/**
 * 合并角色 defaultSkills 与显式 skills，校验名称并读取轻量主 SKILL.md。
 * 显式 skills 非法、超限或缺失时立即抛错；角色 defaultSkills 缺失时记录到 missingDefaultSkills 不崩溃。
 * @param {{ config?: import('./perch-config.ts').PerchModeConfig; roleCfg?: import('./perch-config.ts').PerchRoleConfig; skills?: unknown; env?: NodeJS.ProcessEnv }} [params]
 * @returns {import('./perch-config.ts').ResolvedWorkerSkills}
 */
export function resolveWorkerSkills(params = {}) {
  const { config, roleCfg, skills, cwd, env = process.env } = params;
  const explicitSkills = [];
  if (skills !== undefined) {
    if (!Array.isArray(skills)) throw new Error('skills must be an array of skill names');
    for (const item of skills) {
      if (typeof item !== 'string') throw new Error(`Invalid skill name: ${JSON.stringify(item)}`);
      const name = item.trim();
      if (!isValidSkillName(name)) throw new Error(`Invalid skill name: ${JSON.stringify(item)}`);
      explicitSkills.push(name);
    }
  }
  const explicitSet = new Set(explicitSkills);
  const defaultRaw = Array.isArray(roleCfg?.defaultSkills) ? roleCfg.defaultSkills : [];
  let ordered = [];
  const seen = new Set();
  const missingDefaultSkills = [];
  for (const raw of defaultRaw) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    if (!isValidSkillName(name)) {
      if (!explicitSet.has(name)) missingDefaultSkills.push(name);
      seen.add(name);
      continue;
    }
    seen.add(name);
    ordered.push({ name, explicit: explicitSet.has(name) });
  }
  for (const name of explicitSkills) {
    if (seen.has(name)) continue;
    seen.add(name);
    ordered.push({ name, explicit: true });
  }
  if (ordered.length > MAX_INJECTED_SKILLS) {
    if (explicitSkills.length > 0) {
      throw new Error(`Too many skills requested: ${ordered.length} exceeds limit of ${MAX_INJECTED_SKILLS}`);
    }
    ordered = ordered.slice(0, MAX_INJECTED_SKILLS);
  }

  const skillsRoot = resolveSkillsDir(config, env);
  const home = env?.HOME ? resolve(env.HOME) : resolve(homedir());
  const ompManagedSkillsDir = join(home, '.omp', 'agent', 'managed-skills');
  const projectConfineRoot = !env?.PERCH_SKILLS_DIR?.trim() && config?.skillsDirScope === 'project'
    ? config.skillsDirBaseDir
    : undefined;
  const searchRoots = [];
  const resolvedCwd = typeof cwd === 'string' && cwd.trim() ? resolve(cwd.trim()) : undefined;
  if (resolvedCwd) {
    const repoSkillsDir = join(resolvedCwd, '.agents', 'skills');
    if (repoSkillsDir !== skillsRoot) {
      searchRoots.push({ dir: repoSkillsDir, confineRoot: resolvedCwd });
    }
  }
  searchRoots.push({ dir: skillsRoot, confineRoot: projectConfineRoot });
  if (!searchRoots.some(root => root.dir === ompManagedSkillsDir)) {
    searchRoots.push({ dir: ompManagedSkillsDir, confineRoot: undefined });
  }

  // 按顺序查找：<cwd>/.agents/skills（若传了 cwd）→ skillsRoot（默认 ~/.agents/skills）→ ~/.omp/agent/managed-skills。
  const loaded = [];
  for (const entry of ordered) {
    let foundPath;
    let readResult;
    let escapedPath;
    const searchedPaths = [];
    for (const candidate of searchRoots) {
      const candidatePath = join(candidate.dir, entry.name, 'SKILL.md');
      if (!isLexicallyWithinDir(candidatePath, candidate.dir)) continue;
      searchedPaths.push(candidatePath);
      const result = readRegularSkillFile(candidatePath, candidate.confineRoot);
      if (result && 'escaped' in result) {
        escapedPath = candidatePath;
        break;
      }
      if (result) {
        foundPath = candidatePath;
        readResult = result;
        break;
      }
    }
    if (!readResult || escapedPath) {
      if (entry.explicit) {
        if (escapedPath) {
          throw new Error(`Skill "${entry.name}" cannot escape project root: ${escapedPath}`);
        }
        throw new Error(`Skill "${entry.name}" not found or unreadable at ${searchedPaths.join(' or ')}`);
      }
      missingDefaultSkills.push(entry.name);
      continue;
    }
    loaded.push({
      ...entry,
      filePath: foundPath,
      cleaned: cleanSkillMarkdown(readResult.text),
      fileTruncated: readResult.fileTruncated,
      notice: `（已截断，完整内容请直接读取 \`${foundPath}\`）`,
    });
  }

  const compactSizes = loaded.map(entry => Buffer.byteLength(formatCompactSkillNotice(entry.name, entry.filePath, entry.notice), 'utf8'));
  const items = [];
  const injectedSkills = [];
  let usedBytes = 0;
  for (let i = 0; i < loaded.length; i++) {
    const entry = loaded[i];
    const sepBytes = items.length > 0 ? 2 : 0;
    let reservedForRest = 0;
    for (let j = i + 1; j < loaded.length; j++) reservedForRest += 2 + compactSizes[j];

    const fullHeader = formatSkillHeader(entry.name, entry.filePath, false);
    const fullHeaderBytes = Buffer.byteLength(fullHeader, 'utf8');
    const truncatedHeader = formatSkillHeader(entry.name, entry.filePath, true);
    const truncatedHeaderBytes = Buffer.byteLength(truncatedHeader, 'utf8');
    const noticeBytes = Buffer.byteLength(entry.notice, 'utf8');
    const noticeInline = `\n\n${entry.notice}`;
    const noticeInlineBytes = Buffer.byteLength(noticeInline, 'utf8');
    const availBlockBytes = MAX_SKILLS_TOTAL_BYTES - usedBytes - sepBytes - reservedForRest;
    const fullContentBudget = Math.min(MAX_SKILL_FILE_BYTES, availBlockBytes - fullHeaderBytes - 2);
    const truncatedContentBudget = Math.min(MAX_SKILL_FILE_BYTES, availBlockBytes - truncatedHeaderBytes - 2);

    let content;
    let truncated = entry.fileTruncated;
    let block;
    if (!entry.fileTruncated && Buffer.byteLength(entry.cleaned, 'utf8') <= fullContentBudget) {
      content = entry.cleaned;
      block = content ? `${fullHeader}\n\n${content}` : fullHeader;
    } else if (truncatedContentBudget >= noticeBytes) {
      truncated = true;
      if (truncatedContentBudget > noticeInlineBytes) {
        const sliced = truncateUtf8Safe(entry.cleaned, truncatedContentBudget - noticeInlineBytes).text.trimEnd();
        content = sliced ? `${sliced}${noticeInline}` : entry.notice;
      } else {
        content = entry.notice;
      }
      block = `${truncatedHeader}\n\n${content}`;
    } else {
      truncated = true;
      content = entry.notice;
      block = formatCompactSkillNotice(entry.name, entry.filePath, entry.notice);
    }

    usedBytes += sepBytes + Buffer.byteLength(block, 'utf8');
    items.push({
      name: entry.name,
      path: entry.filePath,
      content,
      truncated,
      source: entry.explicit ? 'explicit' : 'default',
      block,
    });
    injectedSkills.push(entry.name);
  }

  return {
    skillsRoot,
    items,
    injectedSkills,
    missingDefaultSkills,
    prompt: items.map(item => item.block).join('\n\n'),
  };
}

const DEFAULT_WRITE_ROLES = new Set(['coder', 'writer', 'specialist']);

// 判断角色是否具备写工作区能力：显式 writeCapability / write 配置优先，其余按默认写角色集合判定。
export function isWriteRole(roleName, roleConfig) {
  if (typeof roleConfig?.writeCapability === 'boolean') return roleConfig.writeCapability;
  if (typeof roleConfig?.write === 'boolean') return roleConfig.write;
  const normalized = typeof roleName === 'string' ? roleName.trim().toLowerCase() : '';
  return normalized ? DEFAULT_WRITE_ROLES.has(normalized) : false;
}

// 1. 避免重复前置 worker 提示词；2. 追加角色提示、只读约束与预加载技能（幂等去重）；3. 保留看板上下文和用户原文。
export function buildWorkerPrompt(rawPrompt, config, roleCfg, boardContext, options) {
  const parts = [];
  if (config?.workerPromptPrefix && !rawPrompt.includes(config.workerPromptPrefix.slice(0, 24))) parts.push(config.workerPromptPrefix);
  if (roleCfg) {
    const roleHints = [];
    if (roleCfg.promptPrefix) roleHints.push(roleCfg.promptPrefix);
    if (roleCfg.write === false) roleHints.push('只读边界：本轮禁止修改源码、配置文件或执行提交/推送。');
    if (roleCfg.constraints) roleHints.push(`角色约束：${roleCfg.constraints}`);
    if (roleHints.length) parts.push(`[Role: ${roleCfg.name}${roleCfg.label ? ` / ${roleCfg.label}` : ''}]\n${roleHints.join('\n')}`);
  }
  const hasSkillsInput = options?.resolvedSkills !== undefined || options?.skills !== undefined || Boolean(roleCfg?.defaultSkills?.length);
  if (hasSkillsInput) {
    const resolved = options?.resolvedSkills ?? resolveWorkerSkills({
      config,
      roleCfg,
      skills: options?.skills,
      cwd: options?.cwd,
      env: options?.env,
    });
    const skillBlocks = resolved.items
      .filter(item => !rawPrompt.includes(`[Skill: ${item.name} |`))
      .map(item => item.block);
    if (skillBlocks.length) parts.push(skillBlocks.join('\n\n'));
  }
  if (boardContext) parts.push(boardContext);
  parts.push(rawPrompt);
  return parts.join('\n\n');
}
