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

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  applyRefinementToBundle,
  BusinessBoundaryStore,
  computeCompletenessScore,
  detectRefinementGaps
} from './BusinessBoundaryStore.js';
import { enrichExternalE2eAssets, guardExternalE2eTarget } from './e2eAssetEnricher.js';

/**
 * Inspect existing analyze output and rank modules with incomplete business boundaries.
 */
export async function inspectBusinessBoundaryGaps(root, options = {}) {
  const output = options.output ?? '.aafe/analyze';
  const outAbs = path.isAbsolute(output) ? output : path.join(root, output);
  const modulesIndex = await safeReadJson(path.join(outAbs, 'modules/index.json'));
  if (!modulesIndex?.modules?.length) {
    return {
      status: 'empty',
      output,
      message: `No analyzed modules found under ${output}. Run \`aafe analyze\` first.`,
      modules: [],
      e2eTarget: guardExternalE2eTarget(root, options.env)
    };
  }

  const store = new BusinessBoundaryStore({ root, output });
  const refinements = await store.readAll();
  const filterModule = options.module ? String(options.module).trim() : null;
  const reports = [];

  for (const mod of modulesIndex.modules) {
    if (filterModule && mod.id !== filterModule) continue;
    const refined = refinements.get(mod.id) ?? null;
    const routesJson = await safeReadJson(path.join(outAbs, `modules/${mod.id}/json/routes.json`));
    const archJson = await safeReadJson(path.join(outAbs, `modules/${mod.id}/json/architecture.json`));

    const snapshot = {
      businessDomain: refined?.businessDomain || '',
      summary: refined?.summary || '',
      routes: refined?.routes?.length ? refined.routes : (routesJson?.routes ?? []),
      apis: refined?.apis ?? [],
      states: refined?.states ?? [],
      permissions: refined?.permissions ?? [],
      invariants: refined?.invariants ?? [],
      userFlows: refined?.userFlows ?? []
    };

    const gaps = detectRefinementGaps(snapshot);
    const score = computeCompletenessScore(snapshot);
    const fileCount = archJson?.architecture?.boundaries?.files?.length ?? 0;

    reports.push({
      module: mod.id,
      fileCount,
      refined: Boolean(refined),
      completenessScore: score,
      gaps,
      counts: {
        routes: snapshot.routes.length,
        apis: snapshot.apis.length,
        states: snapshot.states.length,
        permissions: snapshot.permissions.length,
        invariants: snapshot.invariants.length,
        userFlows: snapshot.userFlows.length
      },
      e2eCoverage: refined?.e2eCoverage ?? { cases: [], mocks: [], lastSyncedAt: null }
    });
  }

  reports.sort((a, b) => a.completenessScore - b.completenessScore || b.fileCount - a.fileCount);

  return {
    status: 'pass',
    output,
    moduleCount: reports.length,
    incompleteCount: reports.filter((r) => r.gaps.length > 0).length,
    e2eTarget: summarizeE2eGuard(guardExternalE2eTarget(root, options.env)),
    modules: reports
  };
}

/**
 * Extract detailed business boundary signals (routes, APIs, Pinia/Vuex stores,
 * permissions, user interactions) directly from module source files.
 */
export async function extractBoundaryPatchFromFiles(root, moduleId, filePaths = []) {
  const routes = [];
  const apis = [];
  const states = [];
  const permissions = [];
  const entryFiles = [];

  const uniqueFiles = [...new Set(filePaths)].slice(0, 120);
  for (const rel of uniqueFiles) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue;
    const text = await safeReadText(abs);
    if (!text) continue;

    if (/(?:index|main|router)\.(?:[jt]sx?|vue)$/i.test(rel)) {
      entryFiles.push(rel);
    }

    // 1. Service / HTTP API actions: http.request('ns/action'), ServicesInstance.ns.action, REST endpoints
    for (const match of text.matchAll(/http\.request\s*\(\s*['"`]([a-zA-Z0-9_/-]+)['"`]/g)) {
      apis.push({ method: 'ANY', endpoint: '', action: match[1], file: rel });
    }
    for (const match of text.matchAll(/ServicesInstance\.([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\s*\(/g)) {
      apis.push({ method: 'ANY', endpoint: '', action: `${match[1]}/${match[2]}`, file: rel });
    }
    for (const match of text.matchAll(/\b(?:axios|request|fetch)\.(get|post|put|patch|delete)\s*\(\s*['"`](\/[a-zA-Z0-9_/:.-]+)['"`]/gi)) {
      apis.push({ method: match[1].toUpperCase(), endpoint: match[2], action: '', file: rel });
    }
    for (const match of text.matchAll(/\burl\s*:\s*['"`](\/(?:api|search|meta|collect|databus|es|iam|manage)[a-zA-Z0-9_/:${}.-]+)['"`]/g)) {
      apis.push({ method: 'ANY', endpoint: match[1], action: '', file: rel });
    }

    // 2. Pinia / Vuex stores
    for (const match of text.matchAll(/\b(use[A-Z][a-zA-Z0-9]*Store)\s*\(/g)) {
      states.push(match[1]);
    }
    for (const match of text.matchAll(/defineStore\s*\(\s*['"`]([^'"`]+)['"`]/g)) {
      states.push(`store:${match[1]}`);
    }

    // 3. Authority / permission keys
    for (const match of text.matchAll(/authorityMap\.([A-Z0-9_]+)/g)) {
      permissions.push(match[1]);
    }
    for (const match of text.matchAll(/action_ids?\s*:\s*\[\s*['"`]([a-zA-Z0-9_:-]+)['"`]/g)) {
      permissions.push(match[1]);
    }

    // 4. Route paths declared in router modules or navigated via router.push
    if (/(?:router|routes)\//i.test(rel)) {
      for (const match of text.matchAll(/\bpath\s*:\s*['"`](\/[a-zA-Z0-9_/:.-]*)['"`]/g)) {
        routes.push({ path: match[1], name: '', file: rel, component: '', source: 'refined-ast' });
      }
    }
    for (const match of text.matchAll(/\$?router\.(?:push|replace)\s*\(\s*\{\s*name\s*:\s*['"`]([a-zA-Z0-9_-]+)['"`]/g)) {
      routes.push({ path: `route-name:${match[1]}`, name: match[1], file: rel, component: '', source: 'refined-nav' });
    }
  }

  return {
    module: moduleId,
    sources: ['auto-source-refine'],
    entryFiles,
    routes: routes.filter((r) => r.path.startsWith('/')),
    apis,
    states,
    permissions
  };
}

/**
 * Self-refine module business boundaries after initial `aafe analyze` (from
 * git diff, explicit module target, or structured patch), sync back into the
 * analyzed module slice, and optionally enrich external E2E cases & mocks.
 */
export async function refineBusinessBoundaries(root, options = {}) {
  const output = options.output ?? '.aafe/analyze';
  const outAbs = path.isAbsolute(output) ? output : path.join(root, output);
  const modulesIndex = await safeReadJson(path.join(outAbs, 'modules/index.json'));
  if (!modulesIndex?.modules?.length) {
    return {
      status: 'fail',
      reason: 'missing-analyze-output',
      message: `No analyze output found under ${output}. Run \`aafe analyze\` first.`
    };
  }

  const store = new BusinessBoundaryStore({ root, output });
  const moduleFilesMap = await loadModuleFilesMap(outAbs, modulesIndex.modules);
  const targets = await resolveTargetModules(root, options, modulesIndex.modules, moduleFilesMap);

  if (targets.length === 0) {
    return {
      status: 'empty',
      reason: 'no-target-modules',
      message: options.diff
        ? 'No changed files matched analyzed modules.'
        : 'No target modules matched the refine criteria.',
      refinedModules: [],
      e2e: null
    };
  }

  const manualPatch = await loadManualPatch(root, options);
  const refinedResults = [];
  let e2eBlockedNotice = null;

  for (const target of targets) {
    const extracted = await extractBoundaryPatchFromFiles(root, target.moduleId, target.files);
    const combinedPatch = combinePatches(extracted, manualPatch, {
      sources: [
        options.diff ? 'git-diff' : null,
        options.auto ? 'auto-gap-fill' : null,
        hasManualFields(manualPatch) ? 'manual-patch' : null
      ].filter(Boolean)
    });

    let refined = options.dryRun
      ? await previewUpsert(store, target.moduleId, combinedPatch)
      : await store.upsertModule(target.moduleId, combinedPatch);

    let e2eResult = null;
    if (options.withE2e) {
      e2eResult = enrichExternalE2eAssets(root, refined, { dryRun: Boolean(options.dryRun), env: options.env });
      if (e2eResult.status === 'blocked') {
        e2eBlockedNotice = {
          reason: e2eResult.reason,
          prompt: e2eResult.prompt
        };
      } else if (e2eResult.status === 'pass' && !options.dryRun) {
        refined = await store.upsertModule(target.moduleId, {
          e2eCoverage: {
            cases: e2eResult.cases,
            mocks: e2eResult.mocks,
            lastSyncedAt: new Date().toISOString()
          }
        });
      }
    }

    if (!options.dryRun) {
      await syncRefinementIntoModuleSlice(outAbs, target.moduleId, refined);
    }

    refinedResults.push({
      module: target.moduleId,
      inspectedFiles: target.files.length,
      completenessScore: computeCompletenessScore(refined),
      counts: {
        routes: refined.routes.length,
        apis: refined.apis.length,
        states: refined.states.length,
        permissions: refined.permissions.length,
        invariants: refined.invariants.length,
        userFlows: refined.userFlows.length
      },
      boundaryGaps: refined.boundaryGaps,
      e2e: e2eResult
    });
  }

  return {
    status: 'pass',
    command: 'aafe analyze refine',
    dryRun: Boolean(options.dryRun),
    output,
    refinedCount: refinedResults.length,
    refinedModules: refinedResults,
    e2eStatus: options.withE2e
      ? (e2eBlockedNotice ? { status: 'blocked', ...e2eBlockedNotice } : { status: 'enriched' })
      : { status: 'skipped' }
  };
}

async function resolveTargetModules(root, options, modules, moduleFilesMap) {
  // 1. Explicit `--module=<id>`
  if (options.module) {
    const id = String(options.module).trim();
    const files = options.files?.length ? options.files : (moduleFilesMap.get(id) ?? []);
    return [{ moduleId: id, files }];
  }

  // 2. Explicit `--files=a,b` or `--diff`
  if (options.diff || options.files?.length) {
    const changedFiles = options.files?.length
      ? options.files
      : collectGitChangedFiles(root, options.base);
    if (!changedFiles.length) return [];

    const byModule = new Map();
    for (const file of changedFiles) {
      const matched = findOwnerModule(file, moduleFilesMap);
      if (!matched) continue;
      if (!byModule.has(matched)) byModule.set(matched, []);
      byModule.get(matched).push(file);
    }
    return [...byModule.entries()].map(([moduleId, files]) => ({ moduleId, files }));
  }

  // 3. `--auto` / `--all`: refine modules with largest boundary gaps
  const limit = Number.isFinite(options.limit) ? options.limit : (options.all ? modules.length : 10);
  const gapsReport = await inspectBusinessBoundaryGaps(root, { output: options.output, env: options.env });
  return (gapsReport.modules ?? [])
    .filter((item) => item.gaps.length > 0 || options.all)
    .slice(0, limit)
    .map((item) => ({
      moduleId: item.module,
      files: moduleFilesMap.get(item.module) ?? []
    }));
}

async function syncRefinementIntoModuleSlice(outAbs, moduleId, refinement) {
  const modRoot = path.join(outAbs, `modules/${moduleId}`);
  const jsonDir = path.join(modRoot, 'json');
  await mkdir(jsonDir, { recursive: true });

  const modIndexPath = path.join(modRoot, 'index.json');
  const routesPath = path.join(jsonDir, 'routes.json');
  const archPath = path.join(jsonDir, 'architecture.json');
  const boundaryPath = path.join(jsonDir, 'business-boundary.json');

  const existingIndex = (await safeReadJson(modIndexPath)) ?? { id: moduleId, summary: {}, paths: {}, routes: [], components: [], dependencies: [] };
  const existingRoutes = (await safeReadJson(routesPath)) ?? { module: moduleId, routes: [] };
  const existingArch = (await safeReadJson(archPath)) ?? { module: moduleId, architecture: { kind: 'module', boundaries: {} } };

  const overlaid = applyRefinementToBundle(
    {
      name: moduleId,
      routes: existingRoutes.routes ?? [],
      filePaths: existingArch.architecture?.boundaries?.files ?? [],
      architecture: existingArch.architecture ?? {},
      summary: existingIndex.summary ?? {}
    },
    refinement
  );

  await writeFile(boundaryPath, `${JSON.stringify(overlaid.businessBoundary, null, 2)}\n`, 'utf8');
  await writeFile(routesPath, `${JSON.stringify({
    module: moduleId,
    routes: overlaid.routes,
    summary: `Module ${moduleId} owns ${overlaid.routes.length} routes`
  }, null, 2)}\n`, 'utf8');
  await writeFile(archPath, `${JSON.stringify({
    ...existingArch,
    architecture: overlaid.architecture
  }, null, 2)}\n`, 'utf8');
  await writeFile(modIndexPath, `${JSON.stringify({
    ...existingIndex,
    summary: overlaid.summary,
    paths: {
      ...(existingIndex.paths ?? {}),
      businessBoundary: 'json/business-boundary.json'
    },
    routes: overlaid.routes.map((r) => r.path)
  }, null, 2)}\n`, 'utf8');
}

async function loadModuleFilesMap(outAbs, modules) {
  const map = new Map();
  for (const mod of modules) {
    const arch = await safeReadJson(path.join(outAbs, `modules/${mod.id}/json/architecture.json`));
    const files = arch?.architecture?.boundaries?.files ?? [];
    map.set(mod.id, files);
  }
  return map;
}

function findOwnerModule(relFile, moduleFilesMap) {
  const normalized = String(relFile).replace(/\\/g, '/').replace(/^\.\//, '');
  // 1. Exact file membership hit
  for (const [modId, files] of moduleFilesMap.entries()) {
    if (files.some((f) => f === normalized || normalized.endsWith(`/${f}`))) {
      return modId;
    }
  }
  // 2. Longest shared directory prefix hit
  let bestMod = null;
  let bestDepth = 0;
  for (const [modId, files] of moduleFilesMap.entries()) {
    for (const f of files) {
      const dir = path.posix.dirname(f);
      if (dir && dir !== '.' && normalized.startsWith(`${dir}/`)) {
        const depth = dir.split('/').length;
        if (depth > bestDepth) {
          bestDepth = depth;
          bestMod = modId;
        }
      }
    }
  }
  return bestMod;
}

function collectGitChangedFiles(root, baseRef) {
  const files = new Set();
  const run = (args) => {
    try {
      const out = execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed.replace(/\\/g, '/'));
      }
    } catch {
      // ignore if not a git repo
    }
  };

  if (baseRef) {
    run(['diff', '--name-only', '--relative', baseRef]);
  } else {
    run(['diff', '--name-only', '--relative']);
    run(['diff', '--cached', '--name-only', '--relative']);
    run(['ls-files', '--others', '--exclude-standard']);
  }
  return [...files];
}

async function loadManualPatch(root, options) {
  let fromFile = {};
  if (options.patchFile) {
    const abs = path.isAbsolute(options.patchFile) ? options.patchFile : path.join(root, options.patchFile);
    fromFile = (await safeReadJson(abs)) ?? {};
  }
  return {
    ...fromFile,
    ...(options.patch ?? {}),
    businessDomain: options.businessDomain ?? options.patch?.businessDomain ?? fromFile.businessDomain,
    summary: options.summary ?? options.patch?.summary ?? fromFile.summary,
    routes: [...(fromFile.routes ?? []), ...(options.patch?.routes ?? []), ...(options.routes ?? [])],
    apis: [...(fromFile.apis ?? []), ...(options.patch?.apis ?? []), ...(options.apis ?? [])],
    states: [...(fromFile.states ?? []), ...(options.patch?.states ?? []), ...(options.states ?? [])],
    permissions: [...(fromFile.permissions ?? []), ...(options.patch?.permissions ?? []), ...(options.permissions ?? [])],
    invariants: [...(fromFile.invariants ?? []), ...(options.patch?.invariants ?? []), ...(options.invariants ?? [])],
    userFlows: [...(fromFile.userFlows ?? []), ...(options.patch?.userFlows ?? []), ...(options.userFlows ?? [])]
  };
}

function combinePatches(extracted, manual, extra = {}) {
  return {
    sources: [...(extracted.sources ?? []), ...(manual.sources ?? []), ...(extra.sources ?? [])],
    businessDomain: manual.businessDomain || '',
    summary: manual.summary || '',
    entryFiles: [...(extracted.entryFiles ?? []), ...(manual.entryFiles ?? [])],
    routes: [...(extracted.routes ?? []), ...(manual.routes ?? [])],
    apis: [...(extracted.apis ?? []), ...(manual.apis ?? [])],
    states: [...(extracted.states ?? []), ...(manual.states ?? [])],
    permissions: [...(extracted.permissions ?? []), ...(manual.permissions ?? [])],
    invariants: [...(manual.invariants ?? []), ...(manual.invariants ?? [])],
    userFlows: [...(manual.userFlows ?? [])]
  };
}

function hasManualFields(patch) {
  return Boolean(
    patch.businessDomain
      || patch.summary
      || patch.routes?.length
      || patch.apis?.length
      || patch.states?.length
      || patch.permissions?.length
      || patch.invariants?.length
      || patch.userFlows?.length
  );
}

async function previewUpsert(store, moduleId, patch) {
  const { mergeModuleRefinement, createEmptyRefinement } = await import('./BusinessBoundaryStore.js');
  const existing = (await store.readModule(moduleId)) ?? createEmptyRefinement(moduleId);
  return mergeModuleRefinement(existing, patch);
}

function summarizeE2eGuard(guard) {
  return {
    allowed: guard.allowed,
    reason: guard.reason,
    docsRoot: guard.docsRoot ?? null,
    casesDir: guard.casesDir ?? null,
    mockDir: guard.mockDir ?? null,
    prompt: guard.prompt ?? null
  };
}

async function safeReadJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function safeReadText(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}
