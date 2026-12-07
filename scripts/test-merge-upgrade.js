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

import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  inspectActiveStackProfile,
  mapLegacyModuleToActive,
  runMergeUpgrade
} from '../src/cli/mergeUpgrade.js';
import { runMigrations } from '../src/cli/migrate.js';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'aafe-merge-upgrade-'));

try {
  // Build a synthetic V2 -> V3 upgraded workspace
  const v3Dir = path.join(tmp, 'packages', 'web-v3');
  const v2Dir = path.join(tmp, 'packages', 'web-v2');
  await mkdir(path.join(v3Dir, 'src', 'app'), { recursive: true });
  await mkdir(path.join(v3Dir, 'src', 'features', 'retrieval'), { recursive: true });
  await mkdir(path.join(v3Dir, 'src', 'platform', 'http'), { recursive: true });
  await mkdir(path.join(v3Dir, 'src', 'shared'), { recursive: true });
  await mkdir(path.join(v3Dir, 'ai-native', 'skills', 'design-system'), { recursive: true });
  await mkdir(path.join(v2Dir, 'src'), { recursive: true });

  await writeFile(path.join(tmp, 'package.json'), JSON.stringify({
    name: 'synthetic-web',
    scripts: {
      dev: 'pnpm --dir packages/web-v3 dev',
      'dev:v2': 'npm --prefix packages/web-v2 run dev',
      test: 'pnpm --dir packages/web-v3 test',
      verify: 'pnpm --dir packages/web-v3 verify'
    }
  }, null, 2));
  await writeFile(path.join(v3Dir, 'package.json'), JSON.stringify({
    name: 'web-v3',
    dependencies: {
      vue: '^3.5.0',
      pinia: '^2.2.0',
      'vue-router': '^4.4.0',
      'tdesign-vue-next': '^1.10.0'
    },
    devDependencies: {
      vite: '^6.0.0'
    }
  }, null, 2));
  await writeFile(path.join(v3Dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  await writeFile(path.join(v3Dir, 'src', 'main.ts'), 'export const boot = () => {};\n');
  await writeFile(path.join(v3Dir, 'src', 'features', 'retrieval', 'index.tsx'), 'export const Retrieval = () => null;\n');
  await writeFile(path.join(v3Dir, 'ai-native', 'design-tokens-standard.json'), '{}\n');
  await writeFile(path.join(v3Dir, 'ai-native', 'skills', 'design-system', 'SKILL.md'), '# Design System\n');
  await writeFile(path.join(v2Dir, 'package.json'), JSON.stringify({ name: 'web-v2', dependencies: { vue: '^2.7.0', vuex: '^3.6.0' } }, null, 2));

  // Seed legacy V2 AAFE state
  await mkdir(path.join(tmp, '.aafe', 'docs', 'aafe-generated', 'knowledge-web'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'docs', 'knowledge-web'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', '.docs'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'memory'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'architecture'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'components'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'api-services'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'coding-patterns'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'analyze', 'modules'), { recursive: true });
  await mkdir(path.join(tmp, '.aafe', 'analyze', 'refinements', 'modules'), { recursive: true });

  await writeFile(path.join(tmp, '.aafe', 'config.json'), JSON.stringify({
    framework: 'vue',
    analyze: { output: '.aafe/analyze' },
    e2e: { devServer: { buildTool: 'vite', webpackConfig: 'webpack.config.js' } },
    mode: { workflow: 'ask' }
  }, null, 2));

  // Stale root-level generated V2 docs vs user custom doc
  await writeFile(path.join(tmp, '.aafe', 'docs', '组件关系.md'), '# 组件关系\n\nGenerated by aafe knowledge sync.\n- route-retrieve-v2\n');
  await writeFile(path.join(tmp, '.aafe', 'docs', '业务关系与数据流.md'), '# 业务关系与数据流\n\nGenerated by aafe knowledge sync。\n- /retrieve -> src/views/retrieve-v2/index.vue\n');
  await writeFile(path.join(tmp, '.aafe', 'docs', 'README.md'), '# Knowledge Center Generated Index\n\nGenerated by aafe knowledge sync。\n');
  await writeFile(path.join(tmp, '.aafe', 'docs', 'custom-adr.md'), '# Hand-written ADR\n\nMust be preserved.\n');
  await writeFile(path.join(tmp, '.aafe', '.docs', 'README.txt'), 'legacy placeholder\n');

  // Project-owned knowledge files with user custom text
  await writeFile(path.join(tmp, '.aafe', 'runtime', 'project.md'), '# Project Knowledge\n\nCustom project note.\n');
  await writeFile(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'architecture', 'SKILL.md'), '# Architecture\n\nKeep my custom arch note.\n');
  await writeFile(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'components', 'SKILL.md'), '# Components\n\nKeep my custom component note.\n');
  await writeFile(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'api-services', 'SKILL.md'), '# API Services\n');
  await writeFile(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'coding-patterns', 'SKILL.md'), '# Coding Patterns\n');

  // Memory artifacts with obsolete V2 paths & legacy Vuex/Webpack note
  await writeFile(path.join(tmp, '.aafe', 'memory', 'file-license-ok.jsonl'), [
    JSON.stringify({ path: 'src/views/retrieve-v3/deleted-legacy.tsx', ok: true, fp: 'v1' }),
    JSON.stringify({ path: 'packages/web-v3/src/main.ts', ok: true, fp: 'v1' })
  ].join('\n') + '\n');
  await writeFile(path.join(tmp, '.aafe', 'memory', 'decisions.md'), '# Architecture Decisions\n\nLegacy decision: store retrieval state in Vuex and bundle via webpack.config.js.\n');

  // Active V3 analyze modules + legacy V2 refinement to migrate
  await writeFile(path.join(tmp, '.aafe', 'analyze', 'modules', 'index.json'), JSON.stringify({
    modules: [
      { id: 'features-retrieval', files: 10 },
      { id: 'features-management', files: 5 }
    ]
  }, null, 2));
  await writeFile(path.join(tmp, '.aafe', 'analyze', 'refinements', 'modules', 'route-retrieve-v2.json'), JSON.stringify({
    module: 'route-retrieve-v2',
    businessDomain: '日志检索',
    summary: '日志检索与时间范围过滤主链路',
    entryFiles: ['src/views/retrieve-v2/index.vue'],
    invariants: ['切换索引集必须重置分页'],
    userFlows: ['选择索引集 -> 输入查询语句 -> 检索日志'],
    permissions: ['search_log_v2']
  }, null, 2));

  // 1. Inspect active stack profile
  const profile = await inspectActiveStackProfile(tmp);
  assert.equal(profile.primaryEntry, 'packages/web-v3');
  assert.deepEqual(profile.secondaryEntries, ['packages/web-v2']);
  assert.equal(profile.framework, 'vue3');
  assert.equal(profile.buildTool, 'vite');
  assert.equal(profile.stateManagement, 'pinia');
  assert.equal(profile.uiLibrary, 'tdesign-vue-next');
  assert.equal(profile.packageManager, 'pnpm');
  assert.equal(profile.aiNative.designTokens, 'packages/web-v3/ai-native/design-tokens-standard.json');
  assert.equal(mapLegacyModuleToActive('route-retrieve-v2', ['features-retrieval', 'features-management']), 'features-retrieval');

  // 1b. External E2E overlay `.aafe.config.json` is preserved while legacy internal E2E artifacts are cleaned
  await writeFile(path.join(tmp, '.aafe.config.json'), JSON.stringify({
    e2e: { repoRoot: '/tmp/external-e2e-repo', localMock: { dataRoot: '/tmp/external-e2e-repo/data' } }
  }, null, 2));
  await writeFile(path.join(tmp, 'aafe.e2e.vite.mjs'), '// obsolete vite e2e wrapper\n');
  await writeFile(path.join(tmp, 'local.settings.e2e.aafe.cjs'), '// obsolete e2e proxy\n');
  await mkdir(path.join(tmp, '.aafe', 'e2e', 'reports'), { recursive: true });
  await writeFile(path.join(tmp, '.aafe', 'e2e', 'project-init.json'), '{}\n');
  await mkdir(path.join(tmp, '.aafe', 'runtime', 'skills'), { recursive: true });
  await writeFile(path.join(tmp, '.aafe', 'runtime', 'skills', 'aafe-test-from-pr.md'), '# legacy\n');
  await mkdir(path.join(tmp, '.cursor', 'rules'), { recursive: true });
  await writeFile(path.join(tmp, '.cursor', 'rules', 'aafe-test-from-pr.mdc'), '# legacy\n');
  await mkdir(path.join(tmp, '.cursor', 'skills', 'aafe-test-from-pr'), { recursive: true });
  await writeFile(path.join(tmp, '.cursor', 'skills', 'aafe-test-from-pr', 'SKILL.md'), '# legacy\n');

  const migReport = await runMigrations(tmp, { dryRun: false });
  assert.equal(migReport.migrations.some((m) => m.id === 'single-aafe-directory-layout'), false);
  assert.equal(migReport.migrations.some((m) => m.id === 'retire-internal-e2e-artifacts'), true);
  await access(path.join(tmp, '.aafe.config.json'));
  await assert.rejects(() => access(path.join(tmp, 'aafe.e2e.vite.mjs')));
  await assert.rejects(() => access(path.join(tmp, 'local.settings.e2e.aafe.cjs')));
  await assert.rejects(() => access(path.join(tmp, '.aafe', 'e2e')));
  await assert.rejects(() => access(path.join(tmp, '.aafe', 'runtime', 'skills', 'aafe-test-from-pr.md')));
  await assert.rejects(() => access(path.join(tmp, '.cursor', 'rules', 'aafe-test-from-pr.mdc')));
  await assert.rejects(() => access(path.join(tmp, '.cursor', 'skills', 'aafe-test-from-pr')));

  // 2. Dry-run plans changes without mutating files
  const plan = await runMergeUpgrade(tmp, { dryRun: true });
  assert.equal(plan.status, 'pass');
  assert.ok(plan.changedCount >= 8);
  await access(path.join(tmp, '.aafe', 'docs', '组件关系.md'));

  // 3. Apply merge upgrade
  const applied = await runMergeUpgrade(tmp, { dryRun: false });
  assert.equal(applied.status, 'pass');
  assert.ok(applied.changedCount >= 8);
  assert.ok(applied.backupDir);

  // Stale root docs archived, custom ADR preserved
  await assert.rejects(() => access(path.join(tmp, '.aafe', 'docs', '组件关系.md')));
  await assert.rejects(() => access(path.join(tmp, '.aafe', 'docs', '业务关系与数据流.md')));
  await assert.rejects(() => access(path.join(tmp, '.aafe', '.docs')));
  const customAdr = await readFile(path.join(tmp, '.aafe', 'docs', 'custom-adr.md'), 'utf8');
  assert.ok(customAdr.includes('Must be preserved.'));

  // Config upgraded while preserving user settings and removing legacy internal e2e block
  const upgradedConfig = JSON.parse(await readFile(path.join(tmp, '.aafe', 'config.json'), 'utf8'));
  assert.equal(upgradedConfig.analyze.primaryEntry, 'packages/web-v3');
  assert.equal(upgradedConfig.e2e, undefined);
  assert.equal(upgradedConfig.mode.workflow, 'ask');
  assert.equal(upgradedConfig.upgrade.activeStack.framework, 'vue3');

  // Project knowledge merged without losing custom text
  const projectMd = await readFile(path.join(tmp, '.aafe', 'runtime', 'project.md'), 'utf8');
  assert.ok(projectMd.includes('Custom project note.'));
  assert.ok(projectMd.includes('packages/web-v3'));
  assert.ok(projectMd.includes('tdesign-vue-next'));

  const compSkill = await readFile(path.join(tmp, '.aafe', 'runtime', 'project-skills', 'components', 'SKILL.md'), 'utf8');
  assert.ok(compSkill.includes('Keep my custom component note.'));
  assert.ok(compSkill.includes('packages/web-v3/ai-native/design-tokens-standard.json'));

  // Stale license records pruned, valid ones kept
  const licenseLines = (await readFile(path.join(tmp, '.aafe', 'memory', 'file-license-ok.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(licenseLines.length, 1);
  assert.ok(licenseLines[0].includes('packages/web-v3/src/main.ts'));

  // Memory decision annotated without deleting user text
  const decisions = await readFile(path.join(tmp, '.aafe', 'memory', 'decisions.md'), 'utf8');
  assert.ok(decisions.includes('Legacy decision: store retrieval state in Vuex'));
  assert.ok(decisions.includes('AAFE:MERGE-UPGRADE-NOTICE:start'));

  // Legacy V2 refinement migrated semantically to V3 module
  await assert.rejects(() => access(path.join(tmp, '.aafe', 'analyze', 'refinements', 'modules', 'route-retrieve-v2.json')));
  const migratedRefine = JSON.parse(
    await readFile(path.join(tmp, '.aafe', 'analyze', 'refinements', 'modules', 'features-retrieval.json'), 'utf8')
  );
  assert.equal(migratedRefine.businessDomain, '日志检索');
  assert.ok(migratedRefine.summary.includes('迁移自 route-retrieve-v2'));
  assert.ok(migratedRefine.invariants.includes('切换索引集必须重置分页'));
  assert.deepEqual(migratedRefine.entryFiles, []);

  // 4. Second run is completely idempotent
  const secondRun = await runMergeUpgrade(tmp, { dryRun: false });
  assert.equal(secondRun.status, 'pass');
  assert.equal(secondRun.changedCount, 0);

  console.log('test-merge-upgrade: ok');
} finally {
  await rm(tmp, { recursive: true, force: true });
}
