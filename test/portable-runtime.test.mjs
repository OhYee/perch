import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveNodeExecutable } from '../portable-runtime.mjs';

test('resolveNodeExecutable falls back from deleted Homebrew Cellar path to stable prefix bin/node', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-node-exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const stableBinDir = join(root, 'bin');
  const stableNode = join(stableBinDir, 'node');
  await mkdir(stableBinDir, { recursive: true });
  await writeFile(stableNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await chmod(stableNode, 0o755);

  const deletedCellar = join(root, 'Cellar', 'node', '25.8.0', 'bin', 'node');
  assert.equal(resolveNodeExecutable(deletedCellar, { env: { PATH: '' }, fallbacks: [] }), stableNode);
});

test('resolveNodeExecutable prefers versioned Homebrew opt/<formula>/bin/node when Cellar path is deleted', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-node-ver-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const optBin = join(root, 'opt', 'node@22', 'bin', 'node');
  const prefixBin = join(root, 'bin', 'node');
  await mkdir(join(root, 'opt', 'node@22', 'bin'), { recursive: true });
  await mkdir(join(root, 'bin'), { recursive: true });
  await writeFile(optBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(prefixBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const deletedCellar = join(root, 'Cellar', 'node@22', '22.13.0', 'bin', 'node');
  assert.equal(resolveNodeExecutable(deletedCellar, { env: { PATH: '' }, fallbacks: [] }), optBin);
});

test('resolveNodeExecutable normalizes live Homebrew Cellar path to matching stable symlink', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-node-live-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const cellarBin = join(root, 'Cellar', 'node', '25.8.0', 'bin', 'node');
  const stableBin = join(root, 'bin', 'node');
  await mkdir(join(root, 'Cellar', 'node', '25.8.0', 'bin'), { recursive: true });
  await mkdir(join(root, 'bin'), { recursive: true });
  await writeFile(cellarBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await symlink(cellarBin, stableBin);

  assert.equal(resolveNodeExecutable(cellarBin, { env: { PATH: '' }, fallbacks: [] }), stableBin);
});

test('resolveNodeExecutable preserves existing non-Cellar execPath and falls back through PATH then fallbacks then node', async t => {
  const root = await mkdtemp(join(tmpdir(), 'perch-node-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const customNode = join(root, 'custom', 'node');
  const pathBinDir = join(root, 'path-bin');
  const pathNode = join(pathBinDir, 'node');
  const fallbackNode = join(root, 'fallback', 'node');
  await mkdir(join(root, 'custom'), { recursive: true });
  await mkdir(pathBinDir, { recursive: true });
  await mkdir(join(root, 'fallback'), { recursive: true });
  await writeFile(customNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(pathNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(fallbackNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  assert.equal(resolveNodeExecutable(customNode, { env: { PATH: pathBinDir }, fallbacks: [fallbackNode] }), customNode);
  assert.equal(resolveNodeExecutable(join(root, 'missing', 'node'), { env: { PATH: pathBinDir }, fallbacks: [fallbackNode] }), pathNode);
  assert.equal(resolveNodeExecutable(join(root, 'missing', 'node'), { env: { PATH: '' }, fallbacks: [fallbackNode] }), fallbackNode);
  assert.equal(resolveNodeExecutable(join(root, 'missing', 'node'), { env: { PATH: '' }, fallbacks: [] }), 'node');
});
