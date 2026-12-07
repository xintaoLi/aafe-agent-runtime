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

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { localMockDocsStatus } from '../../testing/e2e/localMock.js';

export const EXTERNAL_E2E_NOT_CONFIGURED_PROMPT = [
  '未检测到仓库外 E2E 目录配置，已跳过写入（严禁将 E2E Case 或 Mock 写入产品项目仓库内）。',
  '请先在项目本地 gitignored 的 `.aafe.config.json` 中配置仓库外目录，例如：',
  '  { "e2e": { "localMock": { "dataRoot": "/path/to/external-e2e-repo/data", "casesRel": "cases", "mockRel": "mock" } } }',
  '或通过外部独立 E2E 仓库执行初始化绑定（如 `bklog-e2e init`），或设置环境变量 `AAFE_E2E_DOCS_ROOT` 指向仓库外目录后重试。'
].join('\n');

export const EXTERNAL_E2E_INSIDE_PROJECT_PROMPT = [
  '检测到 E2E 数据目录指向当前产品项目仓库内部，已拒绝写入！',
  '请将 `.aafe.config.json` 中的 `e2e.localMock.dataRoot`（或 `AAFE_E2E_DOCS_ROOT`）修改为仓库外绝对路径后再执行 E2E Case 与 Mock 完善。'
].join('\n');

/**
 * Hard security guard: ensures E2E cases and mock data are ONLY ever written
 * to an explicitly configured directory OUTSIDE the product repository.
 */
export function guardExternalE2eTarget(root, env = process.env) {
  const projectRoot = resolveCanonical(root);
  const status = localMockDocsStatus(root, env);

  if (!status.configured || !status.docsRoot) {
    return {
      allowed: false,
      reason: 'e2e-dir-not-configured',
      prompt: EXTERNAL_E2E_NOT_CONFIGURED_PROMPT,
      status
    };
  }

  const canonicalDocsRoot = resolveCanonical(status.docsRoot);
  const canonicalCasesDir = status.casesDir ? resolveCanonical(status.casesDir) : null;
  const canonicalMockDir = status.mockDir ? resolveCanonical(status.mockDir) : null;

  const isInside = (target) => {
    if (!target) return false;
    return target === projectRoot || target.startsWith(`${projectRoot}${path.sep}`);
  };

  if (!status.outsideProject || isInside(canonicalDocsRoot) || isInside(canonicalCasesDir) || isInside(canonicalMockDir)) {
    return {
      allowed: false,
      reason: 'e2e-dir-inside-project',
      prompt: EXTERNAL_E2E_INSIDE_PROJECT_PROMPT,
      status
    };
  }

  return {
    allowed: true,
    reason: 'external-e2e-ready',
    docsRoot: canonicalDocsRoot,
    casesDir: canonicalCasesDir,
    mockDir: canonicalMockDir,
    status
  };
}

/**
 * Incrementally enrich external E2E Case YAML and synthetic Mock JSON templates
 * for a refined module boundary. Never writes inside the product project root.
 */
export function enrichExternalE2eAssets(root, refinement, { dryRun = false, env = process.env } = {}) {
  const guard = guardExternalE2eTarget(root, env);
  if (!guard.allowed) {
    return {
      status: 'blocked',
      reason: guard.reason,
      prompt: guard.prompt,
      written: [],
      cases: [],
      mocks: []
    };
  }

  const moduleId = sanitizeFileSlug(refinement.module);
  const caseFileName = `${moduleId}.boundary.yaml`;
  const mockFileName = `${moduleId}.boundary.mock.json`;
  const casePath = path.join(guard.casesDir, caseFileName);
  const mockPath = path.join(guard.mockDir, mockFileName);

  const existingCaseText = existsSync(casePath) ? readFileSync(casePath, 'utf8') : '';
  const existingMockJson = existsSync(mockPath) ? safeParseJson(readFileSync(mockPath, 'utf8')) : null;

  const nextCaseText = buildOrMergeBoundaryCaseYaml(refinement, existingCaseText);
  const nextMockPayload = buildOrMergeBoundaryMockJson(refinement, existingMockJson);
  const nextMockText = `${JSON.stringify(nextMockPayload, null, 2)}\n`;

  const written = [];
  if (!dryRun) {
    mkdirSync(guard.casesDir, { recursive: true });
    mkdirSync(guard.mockDir, { recursive: true });

    if (nextCaseText !== existingCaseText) {
      writeFileSync(casePath, nextCaseText, 'utf8');
      written.push({ kind: 'case', file: casePath, action: existingCaseText ? 'updated' : 'created' });
    }
    const prevMockText = existingMockJson ? `${JSON.stringify(existingMockJson, null, 2)}\n` : '';
    if (nextMockText !== prevMockText) {
      writeFileSync(mockPath, nextMockText, 'utf8');
      written.push({ kind: 'mock', file: mockPath, action: existingMockJson ? 'updated' : 'created' });
    }
  } else {
    written.push({ kind: 'case', file: casePath, action: 'planned' });
    written.push({ kind: 'mock', file: mockPath, action: 'planned' });
  }

  return {
    status: 'pass',
    reason: 'external-e2e-enriched',
    docsRoot: guard.docsRoot,
    casesDir: guard.casesDir,
    mockDir: guard.mockDir,
    written,
    cases: [caseFileName],
    mocks: [mockFileName]
  };
}

function buildOrMergeBoundaryCaseYaml(refinement, existingText = '') {
  const routes = (refinement.routes ?? []).map((r) => r.path).filter(Boolean);
  const defaultRoute = routes[0] || `/${refinement.module}`;
  const flows = (refinement.userFlows?.length ?? 0) > 0
    ? refinement.userFlows
    : [
      {
        id: `${sanitizeFileSlug(refinement.module)}-smoke`,
        title: `${refinement.businessDomain || refinement.module} 核心入口可用性`,
        route: defaultRoute,
        preconditions: ['使用纯合成 Mock 响应启动本地测试环境'],
        steps: [`访问路由 ${defaultRoute}`, '等待主容器渲染完成并核对无未捕获异常'],
        assertions: ['主视图可见', '关键交互控件可响应'],
        apis: (refinement.apis ?? []).map((a) => a.endpoint || a.action).filter(Boolean).slice(0, 5)
      }
    ];

  // If user already maintains a boundary yaml, preserve existing content and append only missing scenarios
  if (existingText && existingText.trim()) {
    const missing = flows.filter((flow) => !existingText.includes(`id: ${flow.id}`));
    if (missing.length === 0) return existingText;
    const appended = missing.map((flow) => renderScenarioYaml(flow, defaultRoute)).join('\n');
    return `${existingText.trimEnd()}\n${appended}\n`;
  }

  const lines = [
    '# Auto-enriched synthetic E2E boundary cases (stored outside product repo)',
    `module: ${refinement.module}`,
    `businessDomain: ${yamlQuote(refinement.businessDomain || refinement.module)}`,
    `mockFile: ${sanitizeFileSlug(refinement.module)}.boundary.mock.json`,
    'routes:',
    ...(routes.length ? routes.map((r) => `  - ${yamlQuote(r)}`) : [`  - ${yamlQuote(defaultRoute)}`]),
    'invariants:',
    ...((refinement.invariants?.length ?? 0) > 0
      ? refinement.invariants.map((inv) => `  - ${yamlQuote(inv)}`)
      : ['  - "页面无未捕获运行时异常"']),
    'scenarios:',
    ...flows.map((flow) => renderScenarioYaml(flow, defaultRoute))
  ];
  return `${lines.join('\n')}\n`;
}

function renderScenarioYaml(flow, fallbackRoute) {
  const route = flow.route || fallbackRoute;
  const steps = flow.steps?.length ? flow.steps : [`打开 ${route}`];
  const assertions = flow.assertions?.length ? flow.assertions : ['页面正常渲染'];
  const lines = [
    `  - id: ${flow.id}`,
    `    title: ${yamlQuote(flow.title || flow.id)}`,
    `    route: ${yamlQuote(route)}`,
    '    steps:',
    ...steps.map((step) => `      - ${yamlQuote(step)}`),
    '    assertions:',
    ...assertions.map((item) => `      - ${yamlQuote(item)}`)
  ];
  if (flow.apis?.length) {
    lines.push('    apis:');
    for (const api of flow.apis) lines.push(`      - ${yamlQuote(api)}`);
  }
  return lines.join('\n');
}

function buildOrMergeBoundaryMockJson(refinement, existingJson = null) {
  const base = existingJson && typeof existingJson === 'object'
    ? structuredClone(existingJson)
    : {
      schemaVersion: '1',
      module: refinement.module,
      syntheticOnly: true,
      note: 'Synthetic mock templates only; never store real production data or credentials.',
      endpoints: {}
    };

  if (!base.endpoints || typeof base.endpoints !== 'object') {
    base.endpoints = {};
  }

  const apis = refinement.apis ?? [];
  for (const api of apis) {
    const key = `${(api.method || 'ANY').toUpperCase()} ${api.endpoint || api.action}`;
    if (base.endpoints[key]) continue;
    base.endpoints[key] = {
      method: (api.method || 'ANY').toUpperCase(),
      endpoint: api.endpoint || '',
      action: api.action || '',
      scenarios: {
        success: { status: 200, body: { result: true, code: 0, data: { list: [], total: 0 }, message: 'ok' } },
        empty: { status: 200, body: { result: true, code: 0, data: { list: [], total: 0 }, message: 'empty' } },
        error: { status: 500, body: { result: false, code: 500, data: null, message: 'synthetic_error' } }
      }
    };
  }

  return base;
}

function resolveCanonical(targetPath) {
  const abs = path.resolve(String(targetPath || ''));
  try {
    return realpathSync(abs);
  } catch {
    // Target may not exist yet; resolve nearest existing parent to prevent symlink bypass
    const parent = path.dirname(abs);
    if (parent !== abs) {
      try {
        return path.join(realpathSync(parent), path.basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

function sanitizeFileSlug(value) {
  return String(value || 'module').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'module';
}

function yamlQuote(value) {
  return JSON.stringify(String(value ?? ''));
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
