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

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const REFINEMENTS_DIR_NAME = 'refinements';

/**
 * Persistent store for incrementally refined per-module business boundaries.
 * Stored under `<analyze.output>/refinements/` which is preserved across
 * `aafe analyze --force` runs and overlaid automatically into module bundles.
 */
export class BusinessBoundaryStore {
  constructor({ root, output = '.aafe/analyze' }) {
    this.root = path.resolve(root);
    this.output = output;
    this.outputAbs = path.isAbsolute(output) ? output : path.join(this.root, output);
    this.baseDir = path.join(this.outputAbs, REFINEMENTS_DIR_NAME);
    this.modulesDir = path.join(this.baseDir, 'modules');
    this.indexPath = path.join(this.baseDir, 'index.json');
  }

  modulePath(moduleId) {
    return path.join(this.modulesDir, `${sanitizeModuleId(moduleId)}.json`);
  }

  async readModule(moduleId) {
    return safeReadJson(this.modulePath(moduleId));
  }

  async readAll() {
    let entries = [];
    try {
      entries = await readdir(this.modulesDir, { withFileTypes: true });
    } catch {
      return new Map();
    }
    const map = new Map();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const data = await safeReadJson(path.join(this.modulesDir, entry.name));
      if (data?.module) map.set(data.module, data);
    }
    return map;
  }

  async upsertModule(moduleId, patch = {}) {
    const existing = (await this.readModule(moduleId)) ?? createEmptyRefinement(moduleId);
    const merged = mergeModuleRefinement(existing, patch);
    await mkdir(this.modulesDir, { recursive: true });
    await writeFile(this.modulePath(moduleId), `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    await this.rebuildIndex();
    return merged;
  }

  async rebuildIndex() {
    const all = await this.readAll();
    const modules = [...all.values()]
      .sort((a, b) => a.module.localeCompare(b.module))
      .map((item) => ({
        module: item.module,
        businessDomain: item.businessDomain || '',
        updatedAt: item.updatedAt,
        counts: {
          routes: item.routes.length,
          apis: item.apis.length,
          states: item.states.length,
          permissions: item.permissions.length,
          invariants: item.invariants.length,
          userFlows: item.userFlows.length
        },
        completenessScore: computeCompletenessScore(item),
        boundaryGaps: item.boundaryGaps,
        e2eCoverage: item.e2eCoverage
      }));

    await mkdir(this.baseDir, { recursive: true });
    const indexPayload = {
      version: '1',
      updatedAt: new Date().toISOString(),
      moduleCount: modules.length,
      modules
    };
    await writeFile(this.indexPath, `${JSON.stringify(indexPayload, null, 2)}\n`, 'utf8');
    return indexPayload;
  }
}

export function createEmptyRefinement(moduleId) {
  return {
    version: '1',
    module: moduleId,
    updatedAt: null,
    sources: [],
    businessDomain: '',
    summary: '',
    routes: [],
    entryFiles: [],
    apis: [],
    states: [],
    permissions: [],
    invariants: [],
    userFlows: [],
    boundaryGaps: [],
    e2eCoverage: {
      cases: [],
      mocks: [],
      lastSyncedAt: null
    }
  };
}

export function mergeModuleRefinement(existing, patch = {}) {
  const base = { ...createEmptyRefinement(existing?.module ?? patch.module ?? 'unknown'), ...(existing ?? {}) };

  const routes = mergeByKey(
    base.routes,
    (patch.routes ?? []).map(normalizeRoutePatch).filter(Boolean),
    (item) => `${item.path}|${item.name || ''}|${item.file || ''}`
  );
  const apis = mergeByKey(
    base.apis,
    (patch.apis ?? []).map(normalizeApiPatch).filter(Boolean),
    (item) => `${(item.method || 'ANY').toUpperCase()}|${item.endpoint || item.action || ''}`
  );
  const userFlows = mergeByKey(
    base.userFlows,
    (patch.userFlows ?? []).map(normalizeFlowPatch).filter(Boolean),
    (item) => item.id || `${item.route || ''}|${item.title || ''}`
  );

  const merged = {
    version: '1',
    module: base.module,
    updatedAt: new Date().toISOString(),
    sources: uniqueStrings([...(base.sources ?? []), ...(patch.sources ?? [])]),
    businessDomain: patch.businessDomain ? String(patch.businessDomain).trim() : (base.businessDomain || ''),
    summary: patch.summary ? String(patch.summary).trim() : (base.summary || ''),
    routes,
    entryFiles: uniqueStrings([...(base.entryFiles ?? []), ...(patch.entryFiles ?? [])]),
    apis,
    states: uniqueStrings([...(base.states ?? []), ...(patch.states ?? [])]),
    permissions: uniqueStrings([...(base.permissions ?? []), ...(patch.permissions ?? [])]),
    invariants: uniqueStrings([...(base.invariants ?? []), ...(patch.invariants ?? [])]),
    userFlows,
    boundaryGaps: [],
    e2eCoverage: {
      cases: uniqueStrings([...(base.e2eCoverage?.cases ?? []), ...(patch.e2eCoverage?.cases ?? [])]),
      mocks: uniqueStrings([...(base.e2eCoverage?.mocks ?? []), ...(patch.e2eCoverage?.mocks ?? [])]),
      lastSyncedAt: patch.e2eCoverage?.lastSyncedAt ?? base.e2eCoverage?.lastSyncedAt ?? null
    }
  };

  merged.boundaryGaps = detectRefinementGaps(merged);
  return merged;
}

/**
 * Overlay persisted business boundary refinements onto a statically analyzed module bundle.
 */
export function applyRefinementToBundle(bundle, refinement) {
  if (!refinement) return bundle;

  const mergedRoutes = mergeByKey(
    bundle.routes ?? [],
    (refinement.routes ?? []).map((route) => ({
      path: route.path,
      name: route.name || '',
      file: route.file || '',
      component: route.component || '',
      source: route.source || 'refined',
      evidence: route.file ? [{ type: 'refined', file: route.file, reason: route.path }] : []
    })),
    (item) => `${item.path}|${item.file || ''}`
  );

  const mergedFilePaths = uniqueStrings([...(bundle.filePaths ?? []), ...(refinement.entryFiles ?? [])]);
  const businessBoundary = {
    version: refinement.version || '1',
    updatedAt: refinement.updatedAt,
    sources: refinement.sources ?? [],
    businessDomain: refinement.businessDomain || '',
    summary: refinement.summary || '',
    routes: mergedRoutes.map((r) => ({ path: r.path, name: r.name || '', file: r.file || '', component: r.component || '' })),
    entryFiles: refinement.entryFiles ?? [],
    apis: refinement.apis ?? [],
    states: refinement.states ?? [],
    permissions: refinement.permissions ?? [],
    invariants: refinement.invariants ?? [],
    userFlows: refinement.userFlows ?? [],
    boundaryGaps: detectRefinementGaps({
      ...refinement,
      routes: mergedRoutes
    }),
    e2eCoverage: refinement.e2eCoverage ?? { cases: [], mocks: [], lastSyncedAt: null }
  };

  return {
    ...bundle,
    routes: mergedRoutes,
    filePaths: mergedFilePaths,
    businessBoundary,
    architecture: {
      ...(bundle.architecture ?? {}),
      boundaries: {
        ...(bundle.architecture?.boundaries ?? {}),
        files: mergedFilePaths,
        routes: mergedRoutes.map((r) => r.path),
        apis: businessBoundary.apis.map((a) => a.endpoint || a.action).filter(Boolean),
        states: businessBoundary.states,
        permissions: businessBoundary.permissions
      }
    },
    summary: {
      ...(bundle.summary ?? {}),
      routes: mergedRoutes.length,
      apis: businessBoundary.apis.length,
      userFlows: businessBoundary.userFlows.length,
      refined: true
    }
  };
}

export function detectRefinementGaps(record) {
  const gaps = [];
  if (!record.businessDomain && !record.summary) gaps.push('missing-business-summary');
  if ((record.routes?.length ?? 0) === 0) gaps.push('missing-routes');
  if ((record.apis?.length ?? 0) === 0) gaps.push('missing-apis');
  if ((record.userFlows?.length ?? 0) === 0) gaps.push('missing-user-flows');
  if ((record.invariants?.length ?? 0) === 0) gaps.push('missing-invariants');
  return gaps;
}

export function computeCompletenessScore(record) {
  let score = 0;
  if (record.businessDomain || record.summary) score += 20;
  if ((record.routes?.length ?? 0) > 0) score += 20;
  if ((record.apis?.length ?? 0) > 0) score += 20;
  if ((record.states?.length ?? 0) > 0 || (record.permissions?.length ?? 0) > 0) score += 10;
  if ((record.userFlows?.length ?? 0) > 0) score += 20;
  if ((record.invariants?.length ?? 0) > 0) score += 10;
  return score;
}

function normalizeRoutePatch(item) {
  if (!item) return null;
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed ? { path: trimmed, name: '', file: '', component: '', source: 'refined' } : null;
  }
  if (!item.path) return null;
  return {
    path: String(item.path).trim(),
    name: String(item.name || '').trim(),
    file: String(item.file || '').trim(),
    component: String(item.component || '').trim(),
    source: String(item.source || 'refined').trim()
  };
}

function normalizeApiPatch(item) {
  if (!item) return null;
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!trimmed) return null;
    const match = trimmed.match(/^(GET|POST|PUT|PATCH|DELETE)\s+(.+)$/i);
    if (match) {
      return { method: match[1].toUpperCase(), endpoint: match[2].trim(), action: '', file: '' };
    }
    return {
      method: 'ANY',
      endpoint: trimmed.startsWith('/') ? trimmed : '',
      action: trimmed.startsWith('/') ? '' : trimmed,
      file: ''
    };
  }
  const endpoint = String(item.endpoint || '').trim();
  const action = String(item.action || '').trim();
  if (!endpoint && !action) return null;
  return {
    method: String(item.method || 'ANY').toUpperCase(),
    endpoint,
    action,
    file: String(item.file || '').trim()
  };
}

function normalizeFlowPatch(item) {
  if (!item) return null;
  if (typeof item === 'string') {
    const title = item.trim();
    if (!title) return null;
    return {
      id: slugify(title),
      title,
      route: '',
      preconditions: [],
      steps: [],
      assertions: [],
      apis: []
    };
  }
  const title = String(item.title || item.id || '').trim();
  if (!title) return null;
  return {
    id: String(item.id || slugify(title)).trim(),
    title,
    route: String(item.route || '').trim(),
    preconditions: uniqueStrings(item.preconditions ?? []),
    steps: uniqueStrings(item.steps ?? []),
    assertions: uniqueStrings(item.assertions ?? []),
    apis: uniqueStrings(item.apis ?? [])
  };
}

function mergeByKey(baseList = [], incomingList = [], keyFn) {
  const map = new Map();
  for (const item of baseList) {
    const key = keyFn(item);
    if (!key) continue;
    map.set(key, item);
  }
  for (const item of incomingList) {
    const key = keyFn(item);
    if (!key) continue;
    const prev = map.get(key);
    map.set(key, prev ? mergeObjectFields(prev, item) : item);
  }
  return [...map.values()];
}

function mergeObjectFields(prev, next) {
  const out = { ...prev };
  for (const [key, value] of Object.entries(next)) {
    if (Array.isArray(value)) {
      out[key] = uniqueStrings([...(Array.isArray(prev[key]) ? prev[key] : []), ...value]);
    } else if (value !== '' && value != null) {
      out[key] = value;
    }
  }
  return out;
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of list ?? []) {
    const value = String(item ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function sanitizeModuleId(id) {
  return String(id || 'module').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'module';
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-|-$/g, '') || 'flow';
}

async function safeReadJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}
