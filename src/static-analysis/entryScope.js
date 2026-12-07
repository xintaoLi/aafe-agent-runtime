/*
 * Tencent is pleased to support the open source community by making
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) available.
 * Copyright (C) 2021 THL A29 Limited, a Tencent company.  All rights reserved.
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) is licensed under the MIT License.
 * License for 蓝鲸智云PaaS平台 (BlueKing PaaS):
 * ---------------------------------------------------
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation
 * the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
 * to permit persons to whom the Software is furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of
 * the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
 * THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
 * CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */

import { access, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const WORKSPACE_CONTAINERS = ['packages', 'apps'];

const SCRIPT_DIR_PATTERNS = [
  /\bpnpm\b[^;&|]*?(?:--dir(?:=|\s+)|-C\s+)['"]?([^\s'"&;|]+)['"]?/g,
  /\bnpm\b[^;&|]*?(?:--prefix(?:=|\s+))['"]?([^\s'"&;|]+)['"]?/g,
  /\byarn\b[^;&|]*?(?:--cwd(?:=|\s+))['"]?([^\s'"&;|]+)['"]?/g,
  /(?:^|[;&|]\s*)cd\s+['"]?([^\s'"&;|]+)['"]?(?:\s*&&|\s*;)/g
];

/**
 * Normalize a repository-relative entry root path.
 * Root itself is represented as `.`.
 */
export function normalizeEntryDir(value) {
  if (!value) return '.';
  const cleaned = String(value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned || cleaned === '.') return '.';
  return cleaned;
}

/**
 * Extract sub-project target directories referenced by a package.json script.
 * Examples:
 *   "pnpm --dir packages/web-v3 --ignore-workspace dev" -> ["packages/web-v3"]
 *   "npm --prefix packages/web-v2 run dev"              -> ["packages/web-v2"]
 *   "cd apps/admin && vite"                             -> ["apps/admin"]
 */
export function extractScriptTargetDirs(scriptText) {
  const dirs = [];
  const seen = new Set();
  const text = String(scriptText || '');
  for (const regex of SCRIPT_DIR_PATTERNS) {
    regex.lastIndex = 0;
    for (const match of text.matchAll(regex)) {
      const normalized = normalizeEntryDir(match[1]);
      if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('-')) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      dirs.push(normalized);
    }
  }
  return dirs;
}

/**
 * Discover runnable sub-project / entry directories under `root` and identify
 * the active primary startup entry directory.
 */
export async function discoverProjectTargets(root) {
  const rootPkg = await readJson(path.join(root, 'package.json'));
  const scripts = rootPkg.scripts ?? {};
  const candidateMap = new Map();

  const registerDir = async (rawDir, meta = {}) => {
    const dir = normalizeEntryDir(rawDir);
    const abs = dir === '.' ? root : path.join(root, dir);
    if (!(await isDirectory(abs))) return null;
    if (!candidateMap.has(dir)) {
      candidateMap.set(dir, {
        dir,
        sources: new Set(),
        matchedScripts: new Set()
      });
    }
    const record = candidateMap.get(dir);
    if (meta.source) record.sources.add(meta.source);
    if (meta.scriptName) record.matchedScripts.add(meta.scriptName);
    return record;
  };

  // 1. Inspect root package.json scripts to identify active startup & secondary targets
  const scriptTargets = [];
  for (const [scriptName, scriptCmd] of Object.entries(scripts)) {
    const dirs = extractScriptTargetDirs(scriptCmd);
    for (const dir of dirs) {
      const rec = await registerDir(dir, { source: `script:${scriptName}`, scriptName });
      if (rec) scriptTargets.push({ scriptName, dir });
    }
  }

  // 2. Inspect declared workspaces (package.json#workspaces and pnpm-workspace.yaml)
  const workspacePatterns = await collectWorkspacePatterns(root, rootPkg);
  for (const pattern of workspacePatterns) {
    for (const dir of await expandWorkspacePattern(root, pattern)) {
      if (await isProjectDirectory(path.join(root, dir))) {
        await registerDir(dir, { source: 'workspace' });
      }
    }
  }

  // 3. Fallback scan of common monorepo containers (`packages/*`, `apps/*`)
  for (const container of WORKSPACE_CONTAINERS) {
    const containerAbs = path.join(root, container);
    if (!(await isDirectory(containerAbs))) continue;
    for (const dir of await listChildDirs(root, container)) {
      if (await isProjectDirectory(path.join(root, dir))) {
        await registerDir(dir, { source: `container:${container}` });
      }
    }
  }

  // 4. Include root itself if it directly owns a `src/` directory or no sub-projects exist
  const rootHasSrc = await isDirectory(path.join(root, 'src'));
  if (rootHasSrc || candidateMap.size === 0) {
    await registerDir('.', { source: rootHasSrc ? 'root-src' : 'root-fallback' });
  }

  // Enrich each candidate with package/build/framework metadata
  const candidates = [];
  for (const record of candidateMap.values()) {
    const abs = record.dir === '.' ? root : path.join(root, record.dir);
    const pkg = await readJson(path.join(abs, 'package.json'));
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const configFiles = await listConfigFiles(abs);
    const hasSrc = await isDirectory(path.join(abs, 'src'));
    const buildTool = detectBuildToolSimple(pkg, deps, configFiles);
    const frameworkHint = detectFrameworkSimple(deps, pkg, buildTool);
    candidates.push({
      dir: record.dir,
      name: pkg.name ?? (record.dir === '.' ? path.basename(root) : path.basename(record.dir)),
      version: pkg.version ?? null,
      hasSrc,
      hasPackageJson: Object.keys(pkg).length > 0,
      buildTool,
      frameworkHint,
      sources: [...record.sources].sort(),
      matchedScripts: [...record.matchedScripts].sort()
    });
  }

  const { primaryEntry, reason } = selectPrimaryEntry(candidates, scriptTargets);
  candidates.sort((a, b) => {
    if (a.dir === primaryEntry) return -1;
    if (b.dir === primaryEntry) return 1;
    return a.dir.localeCompare(b.dir);
  });

  return {
    isMultiEntry: candidates.length > 1,
    primaryEntry,
    primaryReason: reason,
    candidates: candidates.map((item) => ({
      ...item,
      isPrimary: item.dir === primaryEntry
    }))
  };
}

/**
 * Resolve which entry directories `aafe analyze` should inspect, and whether
 * the interactive CLI should prompt the user before proceeding.
 *
 * Default policy:
 * - Multiple detected project directories -> default to primary startup entry only.
 * - Interactive TTY without explicit CLI/config override -> prompt user (default: primary).
 * - Non-interactive (`--yes`, `--json`, non-TTY, or explicit flags) -> no prompt.
 */
export function resolveEntryScopeDecision(
  discovery,
  analyzeConfig = {},
  cliOptions = {},
  { isTTY = Boolean(process.stdin.isTTY) } = {}
) {
  const allDirs = (discovery?.candidates ?? []).map((item) => item.dir);
  const primaryEntry = discovery?.primaryEntry ?? allDirs[0] ?? '.';
  const isMultiEntry = allDirs.length > 1;
  const knownSet = new Set(allDirs);

  const normalizeRequestedList = (list) => {
    const out = [];
    const seen = new Set();
    for (const item of list ?? []) {
      const normalized = normalizeEntryDir(item);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
    return out;
  };

  // 1. Explicit CLI `--all-entries` or `--entry-scope=all`
  if (cliOptions.allEntries || cliOptions.entryScope === 'all') {
    return {
      scope: isMultiEntry ? 'all' : 'single',
      primaryEntry,
      selectedEntries: allDirs.length ? allDirs : ['.'],
      discoveredEntries: allDirs,
      isMultiEntry,
      shouldPrompt: false,
      reason: 'cli-all-entries'
    };
  }

  // 2. Explicit CLI `--entry=<dir>[,<dir2>]`
  if (Array.isArray(cliOptions.entries) && cliOptions.entries.length > 0) {
    const selected = normalizeRequestedList(cliOptions.entries);
    const scope = !isMultiEntry
      ? 'single'
      : selected.length === 1 && selected[0] === primaryEntry
        ? 'primary'
        : 'custom';
    return {
      scope,
      primaryEntry,
      selectedEntries: selected,
      discoveredEntries: allDirs,
      isMultiEntry,
      shouldPrompt: false,
      reason: 'cli-explicit-entry'
    };
  }

  // 3. Explicit CLI `--entry-scope=primary`
  if (cliOptions.entryScope === 'primary') {
    return {
      scope: isMultiEntry ? 'primary' : 'single',
      primaryEntry,
      selectedEntries: [primaryEntry],
      discoveredEntries: allDirs,
      isMultiEntry,
      shouldPrompt: false,
      reason: 'cli-primary-entry'
    };
  }

  // 4. Single project directory — no choice needed
  if (!isMultiEntry) {
    return {
      scope: 'single',
      primaryEntry,
      selectedEntries: [primaryEntry],
      discoveredEntries: allDirs,
      isMultiEntry: false,
      shouldPrompt: false,
      reason: 'single-entry'
    };
  }

  // 5. Saved config preference in `.aafe/config.json -> analyze`
  const configuredScope = analyzeConfig?.entryScope ?? null;
  const configuredEntries = normalizeRequestedList(analyzeConfig?.entries ?? []);
  const configuredPrimary = analyzeConfig?.primaryEntry ? normalizeEntryDir(analyzeConfig.primaryEntry) : null;

  if (configuredScope === 'all') {
    return {
      scope: 'all',
      primaryEntry: configuredPrimary && knownSet.has(configuredPrimary) ? configuredPrimary : primaryEntry,
      selectedEntries: allDirs,
      discoveredEntries: allDirs,
      isMultiEntry: true,
      shouldPrompt: false,
      reason: 'config-all-entries'
    };
  }

  if (configuredEntries.length > 0) {
    const resolvedPrimary = configuredPrimary && knownSet.has(configuredPrimary)
      ? configuredPrimary
      : primaryEntry;
    const scope = configuredScope === 'primary'
      || (configuredEntries.length === 1 && configuredEntries[0] === resolvedPrimary)
      ? 'primary'
      : 'custom';
    return {
      scope,
      primaryEntry: resolvedPrimary,
      selectedEntries: configuredEntries,
      discoveredEntries: allDirs,
      isMultiEntry: true,
      shouldPrompt: false,
      reason: 'config-entries'
    };
  }

  if (configuredScope === 'primary' || configuredPrimary) {
    const resolvedPrimary = configuredPrimary && knownSet.has(configuredPrimary)
      ? configuredPrimary
      : primaryEntry;
    return {
      scope: 'primary',
      primaryEntry: resolvedPrimary,
      selectedEntries: [resolvedPrimary],
      discoveredEntries: allDirs,
      isMultiEntry: true,
      shouldPrompt: false,
      reason: 'config-primary-entry'
    };
  }

  // 6. Multiple directories, no explicit CLI/config lock -> default to primary;
  //    prompt on interactive TTY unless non-interactive flags are passed.
  const nonInteractive = Boolean(
    cliOptions.yes
      || cliOptions.nonInteractive
      || cliOptions.json
      || cliOptions.quiet
      || cliOptions.dryRun
      || !isTTY
  );

  return {
    scope: 'primary',
    primaryEntry,
    selectedEntries: [primaryEntry],
    discoveredEntries: allDirs,
    isMultiEntry: true,
    shouldPrompt: !nonInteractive,
    reason: nonInteractive ? 'default-primary-non-interactive' : 'default-primary-prompt'
  };
}

function selectPrimaryEntry(candidates, scriptTargets) {
  if (candidates.length === 0) return { primaryEntry: '.', reason: 'root-fallback' };
  if (candidates.length === 1) return { primaryEntry: candidates[0].dir, reason: 'single-candidate' };

  const candidateDirs = new Set(candidates.map((item) => item.dir));
  const scriptPriority = [
    { match: (name) => name === 'dev', reason: 'root-dev-script' },
    { match: (name) => name === 'start', reason: 'root-start-script' },
    { match: (name) => name === 'serve', reason: 'root-serve-script' },
    { match: (name) => /^dev[:_-]/.test(name) || /^start[:_-]/.test(name), reason: 'root-dev-variant-script' },
    { match: (name) => name === 'build', reason: 'root-build-script' }
  ];

  for (const rule of scriptPriority) {
    const hit = scriptTargets.find((item) => rule.match(item.scriptName) && candidateDirs.has(item.dir));
    if (hit) return { primaryEntry: hit.dir, reason: rule.reason };
  }

  // Heuristic ranking when root scripts do not specify a single target
  const score = (item) => {
    let value = 0;
    if (item.hasSrc) value += 20;
    if (item.dir === '.') value += 10;
    if (['next', 'nuxt', 'vue3', 'react'].includes(item.frameworkHint)) value += 15;
    else if (item.frameworkHint === 'vue2') value += 5;
    if (item.buildTool === 'vite') value += 8;
    if (/(?:legacy|old|v1|deprecated)/i.test(item.dir)) value -= 15;
    return value;
  };

  const ranked = [...candidates].sort((a, b) => score(b) - score(a) || a.dir.localeCompare(b.dir));
  return { primaryEntry: ranked[0].dir, reason: 'heuristic-ranking' };
}

async function collectWorkspacePatterns(root, rootPkg) {
  const patterns = [];
  if (Array.isArray(rootPkg.workspaces)) {
    patterns.push(...rootPkg.workspaces);
  } else if (Array.isArray(rootPkg.workspaces?.packages)) {
    patterns.push(...rootPkg.workspaces.packages);
  }

  const pnpmWs = await safeRead(path.join(root, 'pnpm-workspace.yaml'));
  if (pnpmWs) {
    for (const match of pnpmWs.matchAll(/^\s*-\s*['"]?([^'"#\n]+)['"]?/gm)) {
      const val = match[1].trim();
      if (val && !val.startsWith('!')) patterns.push(val);
    }
  }
  return patterns.filter((item) => typeof item === 'string' && !item.startsWith('!'));
}

async function expandWorkspacePattern(root, pattern) {
  const cleaned = normalizeEntryDir(pattern);
  if (!cleaned || cleaned === '.') return [];
  if (!cleaned.includes('*')) {
    return (await isDirectory(path.join(root, cleaned))) ? [cleaned] : [];
  }
  const base = cleaned.replace(/\/\*+$/, '');
  if (!base || base.includes('*')) return [];
  return listChildDirs(root, base);
}

async function listChildDirs(root, containerRel) {
  const containerAbs = path.join(root, containerRel);
  let entries = [];
  try {
    entries = await readdir(containerAbs, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    dirs.push(normalizeEntryDir(path.posix.join(containerRel, entry.name)));
  }
  return dirs;
}

async function isProjectDirectory(absDir) {
  if (!(await isDirectory(absDir))) return false;
  if (await pathExists(path.join(absDir, 'package.json'))) return true;
  if (await isDirectory(path.join(absDir, 'src'))) return true;
  return false;
}

function detectBuildToolSimple(pkg, deps, configFiles) {
  const scripts = JSON.stringify(pkg.scripts ?? {});
  if (deps.next || configFiles.some((f) => f.startsWith('next.config'))) return 'next';
  if (deps.nuxt || configFiles.some((f) => f.startsWith('nuxt.config'))) return 'nuxt';
  if (deps.vite || configFiles.some((f) => f.startsWith('vite.config'))) return 'vite';
  if (deps['@vue/cli-service'] || configFiles.some((f) => f.startsWith('vue.config'))) return 'vue-cli';
  if (deps['react-scripts'] || /react-scripts/.test(scripts)) return 'cra';
  if (deps.webpack || configFiles.some((f) => f.startsWith('webpack'))) return 'webpack';
  if (pkg.bin || pkg.main || pkg.exports) return 'node-package';
  return 'unknown';
}

function detectFrameworkSimple(deps, pkg, buildTool) {
  if (deps.next || buildTool === 'next') return 'next';
  if (deps.nuxt || buildTool === 'nuxt') return 'nuxt';
  if (deps.vue) {
    const version = String(deps.vue);
    if (version.startsWith('2') || version.startsWith('^2') || version.startsWith('~2')) return 'vue2';
    return 'vue3';
  }
  if (deps.react || deps['react-dom']) return 'react';
  if (pkg.bin || (!deps.react && !deps.vue && !deps.next)) return 'node';
  return 'generic';
}

async function listConfigFiles(absDir) {
  try {
    const entries = await readdir(absDir);
    return entries.filter((name) => /^(vite|webpack|vue|next|nuxt)\.config\./.test(name) || name.startsWith('webpack.'));
  } catch {
    return [];
  }
}

async function isDirectory(absPath) {
  try {
    return (await stat(absPath)).isDirectory();
  } catch {
    return false;
  }
}

async function pathExists(absPath) {
  try {
    await access(absPath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return {};
  }
}

async function safeRead(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}
