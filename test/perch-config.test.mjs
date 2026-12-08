import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_ALLOW_TOOLS,
  loadPerchConfig,
  parseYaml,
  renderPerchSystemPrompt,
  renderPerchSystemPromptWithWarnings,
  resolveModelAlias,
} from '../perch-config.ts';

test('parseYaml handles real OMP config.yml structures including modelRoles, arrays, and folded block scalars', () => {
  const sample = `
# OMP configuration
modelRoles:
  ultra: openai-codex/gpt-6.2-astra:medium
  slow: openai-codex/gpt-6.2-sol:medium
  default: "@deepseek"
  deepseek: qoder/Deepseek-Flash
perch:
  default: true
  native: true
  layout: stack
  heartbeatSeconds: 0
  discoverTimeoutMs: 40000
  disableTools:
    - task
  systemPromptFiles:
    - ~/.agents/skills/cortex-team/SKILL.md
  workerPromptPrefix: >-
    [Worker 身份] 你是专项执行 worker。
    不要再派生子会话。
  board:
    enabled: true
    autoCreate: true
  roles:
    investigate:
      label: 问题排查
      provider: agy
      model: gemini-4-neon
      write: false
      capabilities: 长上下文只读定位
      constraints: 严格只读，不改代码
    complex-dev:
      label: 复杂开发
      provider: omp
      model: "@slow"
      write: true
`;
  const parsed = parseYaml(sample);
  assert.equal(parsed.modelRoles.ultra, 'openai-codex/gpt-6.2-astra:medium');
  assert.equal(parsed.modelRoles.default, '@deepseek');
  assert.equal(parsed.perch.default, true);
  assert.equal(parsed.perch.layout, 'stack');
  assert.equal(parsed.perch.heartbeatSeconds, 0);
  assert.deepEqual(parsed.perch.disableTools, ['task']);
  assert.equal(parsed.perch.workerPromptPrefix, '[Worker 身份] 你是专项执行 worker。 不要再派生子会话。');
  assert.equal(parsed.perch.roles.investigate.write, false);
  assert.equal(parsed.perch.roles['complex-dev'].model, '@slow');
});

test('parseYaml understands flow lists and maps people write in config.yml', () => {
  const parsed = parseYaml(`
perch: { default: false, layout: stack }
other:
  allowTools: [perch, board, "read", 'ask']
  empty: []
  nested: { a: [1, 2], b: { c: true }, d: "x, y" }
  json: ["a", "b"]
`);
  assert.deepEqual(parsed.perch, { default: false, layout: 'stack' });
  assert.deepEqual(parsed.other.allowTools, ['perch', 'board', 'read', 'ask']);
  assert.deepEqual(parsed.other.empty, []);
  assert.deepEqual(parsed.other.nested, { a: [1, 2], b: { c: true }, d: 'x, y' });
  assert.deepEqual(parsed.other.json, ['a', 'b']);
});

test('resolveModelAlias expands chained @aliases and guards cycles', () => {
  const roles = {
    a: '@b',
    b: 'openai-codex/gpt-6.2-sol:medium',
    loop1: '@loop2',
    loop2: '@loop1',
  };
  assert.equal(resolveModelAlias('@a', roles), 'openai-codex/gpt-6.2-sol:medium');
  assert.equal(resolveModelAlias('gemini-4-neon', roles), 'gemini-4-neon');
  assert.equal(resolveModelAlias('@missing', roles), '@missing');
  assert.equal(resolveModelAlias('@loop1', roles), '@loop1');
});

test('loadPerchConfig merges global and project config.yml, expands @aliases, and renders system prompt with stripped frontmatter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-config-test-'));
  const home = join(root, 'home');
  const agentDir = join(home, '.omp', 'agent');
  const projectDir = join(root, 'project');
  const skillDir = join(home, '.agents', 'skills', 'cortex-team');
  await Promise.all([
    mkdir(agentDir, { recursive: true }),
    mkdir(join(projectDir, '.omp'), { recursive: true }),
    mkdir(skillDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(join(skillDir, 'SKILL.md'), `---\nname: team\ndescription: "demo"\n---\n# Team Rules\nAlways report tables.\n`);
  await writeFile(join(agentDir, 'config.yml'), `
modelRoles:
  slow: openai-codex/gpt-6.2-sol:medium
  smol: openai-codex/gpt-6.1-terra:xhigh
perch:
  default: true
  layout: stack
  heartbeatSeconds: 0
  appendSystemPromptFiles:
    - ~/.agents/skills/cortex-team/SKILL.md
  appendSystemPrompt: "Extra append rule."
  roles:
    dev:
      label: 常规开发
      provider: omp
      model: "@smol"
      write: true
    investigate:
      label: 排查
      provider: agy
      model: gemini-4-neon
      write: false
`);
  await writeFile(join(projectDir, '.omp', 'config.yml'), `
perch:
  roles:
    dev:
      label: 项目定制开发
      provider: omp
      model: "@slow"
      write: true
`);

  const env = { HOME: home };
  const cfg = loadPerchConfig({ cwd: projectDir, env });
  assert.equal(cfg.default, true);
  assert.equal(cfg.layout, 'stack');
  assert.equal(cfg.heartbeatSeconds, 0);
  assert.equal(cfg.roles.dev.model, 'openai-codex/gpt-6.2-sol:medium');
  assert.equal(cfg.roles.dev.label, '项目定制开发');
  assert.equal(cfg.roles.investigate.provider, 'agy');
  assert.equal(cfg.roles.investigate.model, 'gemini-4-neon');
  assert.equal(cfg.roles.investigate.write, false);

  const appended = renderPerchSystemPrompt(cfg, { cwd: projectDir, env });
  assert.match(appended, /# Perch Mode/);
  assert.match(appended, /`investigate`.*`agy`.*`gemini-4-neon`.*只读/);
  assert.match(appended, /`dev`.*`openai-codex\/gpt-6\.2-sol:medium`/);
  assert.match(appended, /# Team Rules\nAlways report tables\./);
  assert.match(appended, /Extra append rule\./);
  assert.doesNotMatch(appended, /description: "demo"/);

  // Override mode: project-local systemPrompt path replaces built-in skeleton and expands {{roles}} in place
  const projectPrompt = join(projectDir, '.omp', 'custom-director.md');
  await writeFile(projectPrompt, `# Custom Director\n\n{{roles}}\n\nCustom footer.\n`);
  await writeFile(join(projectDir, '.omp', 'config.yml'), `
perch:
  systemPrompt: ./.omp/custom-director.md
  appendSystemPrompt: "Appended tail."
  roles:
    dev:
      label: 项目定制开发
      provider: omp
      model: "@slow"
      write: true
`);
  const overrideCfg = loadPerchConfig({ cwd: projectDir, env });
  const overridden = renderPerchSystemPrompt(overrideCfg, { cwd: projectDir, env });
  assert.doesNotMatch(overridden, /# Perch Mode/);
  assert.match(overridden, /# Custom Director/);
  assert.equal((overridden.match(/`investigate`/g) ?? []).length, 1, 'roles table expanded once in place');
  assert.match(overridden, /Custom footer\.\n\n# Team Rules\nAlways report tables\.\n\nExtra append rule\.\n\nAppended tail\./);
});

test('loadPerchConfig defaults allowTools, auto-discovers PERCH_SYSTEM.md by precedence, stacks appendSystemPrompt, confines project paths, and warns on missing/escaped paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-config-prec-'));
  const home = join(root, 'home');
  const agentDir = join(home, '.omp', 'agent');
  const projectDir = join(root, 'project');
  await Promise.all([
    mkdir(agentDir, { recursive: true }),
    mkdir(join(projectDir, '.omp'), { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const env = { HOME: home };

  // 1. Default allowTools when neither allowTools nor disableTools is configured
  const bare = loadPerchConfig({ cwd: projectDir, env });
  assert.deepEqual(bare.allowTools, DEFAULT_ALLOW_TOOLS);
  assert.equal(bare.allowTools.includes('todo'), false);
  assert.equal(bare.idleCloseSeconds, 0);
  assert.match(renderPerchSystemPrompt(bare, { cwd: projectDir, env }), /Reuse workers for continuity/);

  // 2. Global ~/.omp/agent/PERCH_SYSTEM.md is auto-discovered without config.yml
  await writeFile(join(agentDir, 'PERCH_SYSTEM.md'), '# Global File Prompt\n{{roles}}\n');
  const fromGlobalFile = loadPerchConfig({ cwd: projectDir, env });
  const rGlobalFile = renderPerchSystemPromptWithWarnings(fromGlobalFile, { cwd: projectDir, env });
  assert.equal(rGlobalFile.warnings.length, 0);
  assert.match(rGlobalFile.prompt, /# Global File Prompt/);

  // 3. Global config.yml systemPrompt overrides global PERCH_SYSTEM.md; appendSystemPrompt accumulates global -> project
  await writeFile(join(agentDir, 'config.yml'), `
perch:
  idleCloseSeconds: 300
  systemPrompt: "# Global Config Inline"
  appendSystemPrompt: "Global append line."
`);
  const fromGlobalCfg = loadPerchConfig({ cwd: projectDir, env });
  assert.equal(fromGlobalCfg.idleCloseSeconds, 300);
  assert.match(renderPerchSystemPrompt(fromGlobalCfg, { cwd: projectDir, env }), /# Global Config Inline\n\nGlobal append line\./);

  // 4. Project .omp/PERCH_SYSTEM.md overrides global config.yml systemPrompt; project idleCloseSeconds overrides global
  await writeFile(join(projectDir, '.omp', 'PERCH_SYSTEM.md'), '# Project Auto Prompt\n');
  await writeFile(join(projectDir, '.omp', 'config.yml'), `
perch:
  idleCloseSeconds: 0
  allowTools:
    - perch
    - read
  appendSystemPrompt: "/perch rules: always delegate."
`);
  const fromProjectFile = loadPerchConfig({ cwd: projectDir, env });
  assert.equal(fromProjectFile.idleCloseSeconds, 0);
  assert.deepEqual(fromProjectFile.allowTools, ['perch', 'read']);
  const rProjectFile = renderPerchSystemPromptWithWarnings(fromProjectFile, { cwd: projectDir, env });
  assert.equal(rProjectFile.warnings.length, 0, 'inline text starting with / and spaces is not treated as a file path');
  assert.match(rProjectFile.prompt, /^# Project Auto Prompt\n\nGlobal append line\.\n\n\/perch rules: always delegate\.$/);

  // 5. Missing explicit file path and project-escaping paths emit warnings and never leak secrets outside project root
  const secretFile = join(home, 'secret.txt');
  await writeFile(secretFile, 'SUPER_SECRET_TOKEN');
  await rm(join(projectDir, '.omp', 'PERCH_SYSTEM.md'));
  await symlink(secretFile, join(projectDir, '.omp', 'PERCH_SYSTEM.md'));
  await writeFile(join(projectDir, '.omp', 'config.yml'), `
perch:
  systemPrompt: ./missing-prompt.md
  appendSystemPrompt:
    - ~/secret.txt
    - "Inline still works."
`);
  const withMissing = loadPerchConfig({ cwd: projectDir, env });
  const rMissing = renderPerchSystemPromptWithWarnings(withMissing, { cwd: projectDir, env });
  assert.ok(rMissing.warnings.some(w => w.includes('missing-prompt.md')));
  assert.ok(rMissing.warnings.some(w => w.includes('PERCH_SYSTEM.md') && w.includes('non-symlink')));
  assert.ok(rMissing.warnings.some(w => w.includes('~/secret.txt') && w.includes('escape project root')));
  assert.doesNotMatch(rMissing.prompt, /SUPER_SECRET_TOKEN/);
  assert.match(rMissing.prompt, /# Global Config Inline/);
  assert.match(rMissing.prompt, /Inline still works\./);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'perch-standalone-'));
  const home = join(root, 'home');
  const cwd = join(root, 'project');
  for (const dir of [join(home, '.omp', 'agent'), join(home, '.config', 'perch'), join(cwd, '.omp'), join(cwd, '.perch')]) {
    await mkdir(dir, { recursive: true });
  }
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, cwd, env: { HOME: home } };
}

for (const [name, idleCloseSeconds, roles] of [
  ['hybrid-lead', 300, ['backend', 'reviewer', 'advisor']],
  ['pure-secretary', 600, ['scout', 'architect', 'coder', 'reviewer']],
]) {
  test(`standalone ${name} example loads through loadPerchConfig`, async t => {
    const { home, cwd, env } = await fixture(t);
    const source = fs.readFileSync(new URL(`../examples/${name}.yml`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /guard:/);
    await writeFile(join(home, '.config', 'perch', 'config.yml'), source);
    const cfg = loadPerchConfig({ cwd, env });
    assert.equal(cfg.native, true);
    assert.equal(cfg.layout, 'stack');
    assert.equal(cfg.idleCloseSeconds, idleCloseSeconds);
    assert.equal(cfg.maxConcurrent, 3);
    assert.deepEqual(Object.keys(cfg.roles), roles);
    if (name === 'hybrid-lead') assert.deepEqual(cfg.disableTools, ['task']);
    else assert.deepEqual(cfg.allowTools, ['perch', 'board', 'read', 'ask']);
  });
}

test('standalone layers combine with OMP configuration and project roles take precedence', async t => {
  const { home, cwd, env } = await fixture(t);
  const globalOmp = join(home, '.omp', 'agent', 'config.yml');
  const globalPerch = join(home, '.config', 'perch', 'config.yml');
  const projectOmp = join(cwd, '.omp', 'config.yml');
  const projectPerch = join(cwd, '.perch', 'config.yml');
  await writeFile(globalOmp, 'modelRoles:\n  worker: global-model\nperch:\n  default: true\n  heartbeatSeconds: 12\n  board:\n    enabled: false\n  roles:\n    removed: "omp:global"\n    coder: "omp:@worker"\n');
  await writeFile(globalPerch, 'defaults:\n  heartbeatSeconds: 23\n  native: true\nmodels:\n  worker: standalone-model\nroles:\n  removed: null\n  coder:\n    provider: agy\n    model: global-perch\n  global-only: "omp:@worker"\nboard:\n  autoCreate: false\n');
  await writeFile(projectOmp, 'modelRoles:\n  worker: project-model\nperch:\n  heartbeatSeconds: 34\n  roles:\n    coder: "omp:@worker"\n    project-only: "omp:project"\n');
  await writeFile(projectPerch, 'defaults:\n  heartbeatSeconds: 45\nperch:\n  defaults:\n    layout: right\n  roles:\n    project-only: false\n    reviewer: "omp:@worker"\nmodels:\n  worker: final-model\n');
  const cfg = loadPerchConfig({ cwd, env });
  assert.equal(cfg.default, true);
  assert.equal(cfg.heartbeatSeconds, 45);
  assert.equal(cfg.native, true);
  assert.equal(cfg.layout, 'right');
  assert.deepEqual(cfg.board, { enabled: false, autoCreate: false });
  assert.equal(cfg.roles.removed, undefined);
  assert.equal(cfg.roles['project-only'], undefined);
  assert.equal(cfg.roles.coder.model, 'final-model');
  assert.equal(cfg.roles['global-only'].model, 'final-model');
  assert.equal(cfg.roles.reviewer.model, 'final-model');
  assert.deepEqual(cfg.sources, [globalOmp, globalPerch, projectOmp, projectPerch]);
});

test('standalone prompt candidates fall back in order and append all four layers', async t => {
  const { root, home, cwd, env } = await fixture(t);
  const globalOmp = join(home, '.omp', 'agent');
  const globalPerch = join(home, '.config', 'perch');
  await writeFile(join(globalOmp, 'config.yml'), 'perch:\n  systemPrompt: "legacy global"\n  appendSystemPrompt: "append one"\n');
  await writeFile(join(globalPerch, 'config.yml'), 'systemPrompt: "standalone global"\nappendSystemPrompt: "append two"\n');
  await writeFile(join(cwd, '.omp', 'config.yml'), 'perch:\n  systemPrompt: "legacy project"\n  appendSystemPrompt: "append three"\n');
  await writeFile(join(cwd, '.perch', 'config.yml'), 'systemPrompt: ./missing.md\nappendSystemPrompt: "append four"\n');
  await writeFile(join(globalPerch, 'SYSTEM.md'), 'global auto');
  await writeFile(join(cwd, '.perch', 'SYSTEM.md'), 'project auto');
  const cfg = loadPerchConfig({ cwd, env });
  const { prompt, warnings } = renderPerchSystemPromptWithWarnings(cfg, { cwd, env });
  assert.ok(warnings.some(w => w.includes('missing.md')));
  assert.match(prompt, /^project auto/);
  assert.match(prompt, /append one[\s\S]*append two[\s\S]*append three[\s\S]*append four/);
  await rm(join(cwd, '.perch', 'SYSTEM.md'));
  assert.match(renderPerchSystemPromptWithWarnings(loadPerchConfig({ cwd, env }), { cwd, env }).prompt, /^legacy project/);
  await writeFile(join(root, 'outside.md'), 'outside secret');
  await symlink(join(root, 'outside.md'), join(cwd, '.perch', 'SYSTEM.md'));
  const escaped = renderPerchSystemPromptWithWarnings(loadPerchConfig({ cwd, env }), { cwd, env });
  assert.match(escaped.prompt, /^legacy project/);
  assert.doesNotMatch(escaped.prompt, /outside secret/);
  assert.ok(escaped.warnings.some(w => w.includes('non-symlink')));
});

test('project Perch config symlinks are confined while legacy and in-project links remain usable', async t => {
  const { root, home, cwd, env } = await fixture(t);
  await writeFile(join(home, '.config', 'perch', 'config.yml'), 'heartbeatSeconds: 10\n');
  await writeFile(join(root, 'outside.yml'), 'heartbeatSeconds: 99\nperch:\n  layout: tab\n');
  await symlink(join(root, 'outside.yml'), join(cwd, '.perch', 'config.yml'));
  await symlink(join(root, 'outside.yml'), join(cwd, '.omp', 'config.yml'));
  let cfg = loadPerchConfig({ cwd, env });
  assert.equal(cfg.heartbeatSeconds, 10);
  assert.equal(cfg.layout, 'tab');
  await rm(join(cwd, '.perch', 'config.yml'));
  await rm(join(cwd, '.omp', 'config.yml'));
  await writeFile(join(cwd, 'perch.yml'), 'heartbeatSeconds: 20\n');
  await writeFile(join(cwd, 'omp.yml'), 'perch:\n  layout: right\n');
  await symlink('../perch.yml', join(cwd, '.perch', 'config.yml'));
  await symlink('../omp.yml', join(cwd, '.omp', 'config.yml'));
  cfg = loadPerchConfig({ cwd, env });
  assert.equal(cfg.heartbeatSeconds, 20);
  assert.equal(cfg.layout, 'right');
});

test('standalone config directory honors explicit and absolute XDG overrides', async t => {
  const { root, home, cwd } = await fixture(t);
  const override = join(root, 'override');
  const xdg = join(root, 'xdg');
  await mkdir(override);
  await mkdir(join(xdg, 'perch'), { recursive: true });
  await writeFile(join(override, 'config.yml'), 'idleCloseSeconds: 17\n');
  await writeFile(join(xdg, 'perch', 'config.yml'), 'idleCloseSeconds: 18\n');
  await writeFile(join(home, '.config', 'perch', 'config.yml'), 'idleCloseSeconds: 19\n');
  assert.equal(loadPerchConfig({ cwd, env: { HOME: home, XDG_CONFIG_HOME: xdg, PERCH_CONFIG_DIR: override } }).idleCloseSeconds, 17);
  assert.equal(loadPerchConfig({ cwd, env: { HOME: home, XDG_CONFIG_HOME: xdg } }).idleCloseSeconds, 18);
  assert.equal(loadPerchConfig({ cwd, env: { HOME: home, XDG_CONFIG_HOME: 'relative' } }).idleCloseSeconds, 19);
});

test('legacy global config remains readable beyond the standalone size limit', async t => {
  const { home, cwd, env } = await fixture(t);
  await writeFile(join(home, '.omp', 'agent', 'config.yml'), `# ${'x'.repeat(256 * 1024)}\nperch:\n  heartbeatSeconds: 31\n`);
  assert.equal(loadPerchConfig({ cwd, env }).heartbeatSeconds, 31);
});

test('legacy project config remains readable beyond the standalone size limit', async t => {
  const { cwd, env } = await fixture(t);
  await writeFile(join(cwd, '.omp', 'config.yml'), `# ${'x'.repeat(256 * 1024)}\nperch:\n  heartbeatSeconds: 32\n`);
  assert.equal(loadPerchConfig({ cwd, env }).heartbeatSeconds, 32);
});

test('standalone defaults, top-level and nested sections merge roles and board fields', async t => {
  const { home, cwd, env } = await fixture(t);
  await writeFile(join(home, '.config', 'perch', 'config.yml'), `
defaults:
  heartbeatSeconds: 1
  board: { enabled: false, autoCreate: true }
  roles:
    keep: "omp:default"
    replace: "omp:default"
    remove: "omp:default"
heartbeatSeconds: 2
board: { autoCreate: false }
roles:
  replace: "omp:top"
  top: "omp:top"
perch:
  defaults:
    heartbeatSeconds: 3
    roles:
      replace: "omp:nested-default"
      nested-default: "omp:nested-default"
  heartbeatSeconds: 4
  roles:
    replace: "omp:nested"
    remove: null
    nested: "omp:nested"
`);
  const cfg = loadPerchConfig({ cwd, env });
  assert.equal(cfg.heartbeatSeconds, 4);
  assert.deepEqual(cfg.board, { enabled: false, autoCreate: false });
  assert.equal(cfg.roles.keep.model, 'default');
  assert.equal(cfg.roles.top.model, 'top');
  assert.equal(cfg.roles['nested-default'].model, 'nested-default');
  assert.equal(cfg.roles.nested.model, 'nested');
  assert.equal(cfg.roles.replace.model, 'nested');
  assert.equal(cfg.roles.remove, undefined);
});

test('project root containment accepts files when the real project root is filesystem root', async t => {
  const { cwd, env } = await fixture(t);
  const configPath = join(cwd, '.perch', 'config.yml');
  const promptPath = join(cwd, '.perch', 'SYSTEM.md');
  await writeFile(configPath, 'heartbeatSeconds: 33\n');
  await writeFile(promptPath, 'root prompt');
  const realpath = fs.realpathSync;
  const patch = t.mock.method(fs, 'realpathSync', path => {
    if (path === cwd) return '/';
    if (path === configPath) return '/.perch/config.yml';
    if (path === promptPath) return '/.perch/SYSTEM.md';
    return realpath(path);
  });
  syncBuiltinESMExports();
  try {
    const cfg = loadPerchConfig({ cwd, env });
    assert.equal(cfg.heartbeatSeconds, 33);
    assert.match(renderPerchSystemPromptWithWarnings(cfg, { cwd, env }).prompt, /^root prompt/);
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
});

test('identical legacy global and project paths do not promote automatic prompt over explicit config', async t => {
  const { cwd, env } = await fixture(t);
  await writeFile(join(cwd, '.omp', 'config.yml'), 'perch:\n  systemPrompt: "explicit config"\n');
  await writeFile(join(cwd, '.omp', 'PERCH_SYSTEM.md'), 'automatic prompt');
  env.PI_CODING_AGENT_DIR = join(cwd, '.omp');
  const prompt = renderPerchSystemPromptWithWarnings(loadPerchConfig({ cwd, env }), { cwd, env }).prompt;
  assert.match(prompt, /^explicit config/);
});

test('shared OMP and Perch directory loads both legacy and standalone sections', async t => {
  const { home, cwd, env } = await fixture(t);
  env.PERCH_CONFIG_DIR = join(home, '.omp', 'agent');
  await writeFile(join(env.PERCH_CONFIG_DIR, 'config.yml'), 'perch:\n  heartbeatSeconds: 21\nnative: true\n');
  const cfg = loadPerchConfig({ cwd, env });
  assert.equal(cfg.heartbeatSeconds, 21);
  assert.equal(cfg.native, true);
});

test('legacy OMP models maps do not override modelRoles aliases', async t => {
  const { home, cwd, env } = await fixture(t);
  await writeFile(join(home, '.omp', 'agent', 'config.yml'), 'modelRoles:\n  worker: correct\nmodels:\n  worker: incorrect\nperch:\n  roles:\n    worker: "omp:@worker"\n');
  assert.equal(loadPerchConfig({ cwd, env }).roles.worker.model, 'correct');
});

test('shared global config appends once and keeps both automatic prompt fallbacks', async t => {
  const { home, cwd, env } = await fixture(t);
  const dir = join(home, '.omp', 'agent');
  env.PERCH_CONFIG_DIR = dir;
  const config = join(dir, 'config.yml');
  await writeFile(config, 'perch:\n  systemPrompt: "Director"\n  appendSystemPrompt: "Global rule."\n');
  let prompt = renderPerchSystemPromptWithWarnings(loadPerchConfig({ cwd, env }), { cwd, env }).prompt;
  assert.match(prompt, /^Director/);
  assert.equal(prompt.match(/Global rule\./g)?.length, 1);

  await writeFile(config, 'appendSystemPrompt: "Top rule."\nperch:\n  appendSystemPrompt: "Nested rule."\n');
  await writeFile(join(dir, 'SYSTEM.md'), 'Standalone system');
  await writeFile(join(dir, 'PERCH_SYSTEM.md'), 'Legacy system');
  prompt = renderPerchSystemPromptWithWarnings(loadPerchConfig({ cwd, env }), { cwd, env }).prompt;
  assert.match(prompt, /^Standalone system/);
  assert.doesNotMatch(prompt, /Top rule\./);
  assert.equal(prompt.match(/Nested rule\./g)?.length, 1);
  await rm(join(dir, 'SYSTEM.md'));
  prompt = renderPerchSystemPromptWithWarnings(loadPerchConfig({ cwd, env }), { cwd, env }).prompt;
  assert.match(prompt, /^Legacy system/);
  assert.equal(prompt.match(/Nested rule\./g)?.length, 1);
});
