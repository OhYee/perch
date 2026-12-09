import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import manifest from './package.json' with { type: 'json' };
import { sourceVersion } from './version.mjs';

const portable = typeof __PERCH_PORTABLE__ !== 'undefined' && __PERCH_PORTABLE__;
const native = typeof __PERCH_NATIVE__ !== 'undefined' && __PERCH_NATIVE__;
export const clientVersion = typeof __PERCH_VERSION__ === 'string' ? __PERCH_VERSION__ : manifest.version;

let versionPromise;
export function getVersion() {
  if (typeof __PERCH_VERSION__ === 'string') return Promise.resolve(__PERCH_VERSION__);
  return versionPromise ??= sourceVersion(manifest, fileURLToPath(new URL('.', import.meta.url)));
}
export const repository = (typeof __PERCH_REPOSITORY__ === 'string' && __PERCH_REPOSITORY__)
  || (typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url);
export const kind = native ? 'native' : portable ? 'mjs' : 'package';
export const entry = native ? process.execPath : fileURLToPath(portable ? import.meta.url : new URL('./cli.mjs', import.meta.url));

export const embeddedOmpExtension = typeof __PERCH_OMP_EXTENSION__ === 'string' ? __PERCH_OMP_EXTENSION__ : null;
export const embeddedAgySkill = typeof __PERCH_AGY_SKILL__ === 'string' ? __PERCH_AGY_SKILL__ : null;

const HOMEBREW_CELLAR_NODE_RE = /^(.+)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/(node(?:\.exe)?)$/i;
const DEFAULT_POSIX_NODE_FALLBACKS = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];

function isExecutableFile(path, platform) {
  if (typeof path !== 'string' || !path) return false;
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function sameResolvedPath(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

// 1. Homebrew Cellar 版本化路径在 brew upgrade 后会被删除，优先收敛到稳定的 prefix/opt 符号链接；
// 2. 当前 execPath 失效时按 Cellar 稳定入口 → PATH → 常见安装路径 → 'node' 依次回退。
export function resolveNodeExecutable(
  execPath = process.execPath,
  { env = process.env, platform = process.platform, fallbacks } = {},
) {
  const binName = platform === 'win32' ? 'node.exe' : 'node';
  const cellar = typeof execPath === 'string' ? HOMEBREW_CELLAR_NODE_RE.exec(execPath) : null;
  const cellarCandidates = cellar
    ? (cellar[2].toLowerCase() === 'node'
        ? [join(cellar[1], 'bin', cellar[3]), join(cellar[1], 'opt', cellar[2], 'bin', cellar[3])]
        : [join(cellar[1], 'opt', cellar[2], 'bin', cellar[3]), join(cellar[1], 'bin', cellar[3])])
    : [];

  const execExists = isExecutableFile(execPath, platform);
  if (execExists) {
    if (cellarCandidates.length) {
      for (const candidate of cellarCandidates) {
        if (isExecutableFile(candidate, platform) && sameResolvedPath(candidate, execPath)) {
          return candidate;
        }
      }
    }
    return execPath;
  }

  for (const candidate of cellarCandidates) {
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  const pathEnv = typeof env?.PATH === 'string' ? env.PATH : '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, binName);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  const staticFallbacks = fallbacks ?? (platform === 'win32' ? [] : DEFAULT_POSIX_NODE_FALLBACKS);
  for (const candidate of staticFallbacks) {
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return 'node';
}

export function cliInvocation() {
  if (native) return [process.execPath];
  const script = portable ? import.meta.url : new URL('./cli.mjs', import.meta.url);
  return [resolveNodeExecutable(), fileURLToPath(script)];
}

export function bridgeInvocation(moduleURL) {
  if (portable) return [...cliInvocation(), '--perch-internal-bridge', basename(fileURLToPath(moduleURL))];
  return [resolveNodeExecutable(), fileURLToPath(moduleURL)];
}
