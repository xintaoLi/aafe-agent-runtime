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
  collectProjectGuideContext,
  detectGlobalEditorConfigs,
  removeGlobalEditorGuides,
  syncGlobalEditorGuides
} from '../src/cli/globalEditorGuide.js';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'aafe-global-guide-'));

try {
  // Build a synthetic multi-module repo layout: <repo>/bklog/web
  const repoRoot = path.join(tmp, 'sample-monorepo');
  const projectRoot = path.join(repoRoot, 'bklog', 'web');
  await mkdir(path.join(repoRoot, '.git'), { recursive: true });
  await writeFile(path.join(repoRoot, 'AGENTS.md'), '# Repo Root Rules\n');
  await mkdir(path.join(projectRoot, '.aafe', 'runtime', 'skills'), { recursive: true });
  await mkdir(path.join(projectRoot, '.aafe', 'runtime', 'project-skills', 'architecture'), { recursive: true });
  await mkdir(path.join(projectRoot, '.aafe', 'analyze', 'modules'), { recursive: true });
  await mkdir(path.join(projectRoot, 'packages', 'web-v3', 'ai-native', 'skills', 'design-system'), { recursive: true });
  await mkdir(path.join(repoRoot, '.cursor', 'skills', 'web', 'aafe-runtime'), { recursive: true });

  await writeFile(path.join(projectRoot, 'package.json'), JSON.stringify({ name: 'bklog-web-synthetic', version: '1.0.0' }, null, 2));
  await writeFile(path.join(projectRoot, 'AGENTS.md'), '# bklog/web AGENTS\n');
  await writeFile(path.join(projectRoot, '.aafe', 'runtime', 'project.md'), '# Project Knowledge\n');
  await writeFile(path.join(projectRoot, '.aafe', 'runtime', 'skill-index.md'), '# Skill Index\n');
  await writeFile(path.join(projectRoot, '.aafe', 'runtime', 'skills', 'project-architecture-locator.md'), '# Locator\n');
  await writeFile(path.join(projectRoot, '.aafe', 'runtime', 'project-skills', 'architecture', 'SKILL.md'), '# Architecture Skill\n');
  await writeFile(path.join(projectRoot, 'packages', 'web-v3', 'ai-native', 'skills', 'design-system', 'SKILL.md'), '# Design System Skill\n');
  await writeFile(path.join(projectRoot, 'packages', 'web-v3', 'ai-native', 'README.md'), '# AI Native\n');
  await writeFile(path.join(repoRoot, '.cursor', 'skills', 'web', 'aafe-runtime', 'SKILL.md'), '# Workspace Cursor Adapter\n');
  await writeFile(path.join(projectRoot, '.aafe', 'analyze', 'manifest.json'), JSON.stringify({
    version: '1.0',
    entrypoints: [{ path: 'packages/web-v3/src/main.ts', source: 'vite' }]
  }, null, 2));
  await writeFile(path.join(projectRoot, '.aafe', 'analyze', 'modules', 'index.json'), JSON.stringify({ modules: [] }, null, 2));
  await writeFile(path.join(projectRoot, '.aafe', 'config.json'), JSON.stringify({
    framework: 'vue',
    analyze: {
      output: '.aafe/analyze',
      primaryEntry: 'packages/web-v3',
      entries: ['packages/web-v3']
    },
    repo: {
      githubAccessToken: 'SYNTHETIC_SECRET_SHOULD_NEVER_LEAK'
    },
    workspace: {
      layeredEditors: true,
      moduleName: 'web',
      moduleRelativePath: 'bklog/web'
    }
  }, null, 2));

  // 1. Default safety: temp project root skips real host home when no explicit home override is supplied
  const tempGuard = await syncGlobalEditorGuides(projectRoot);
  assert.equal(tempGuard.status, 'skipped');
  assert.equal(tempGuard.reason, 'temp-project-root');

  // 2. No global ~/.cursor or ~/.codex present -> skipped cleanly without creating them
  const emptyHome = path.join(tmp, 'home-empty');
  await mkdir(emptyHome, { recursive: true });
  const noneDetected = await detectGlobalEditorConfigs({ homeDir: emptyHome, env: {} });
  assert.equal(noneDetected.anyDetected, false);
  const skipNone = await syncGlobalEditorGuides(projectRoot, { homeDir: emptyHome, env: {} });
  assert.equal(skipNone.status, 'skipped');
  assert.equal(skipNone.reason, 'no-global-editor-config-detected');
  await assert.rejects(() => access(path.join(emptyHome, '.cursor')));
  await assert.rejects(() => access(path.join(emptyHome, '.codex')));

  // 3. Cursor-only global config -> writes only ~/.cursor, never creates ~/.codex
  const cursorOnlyHome = path.join(tmp, 'home-cursor-only');
  await mkdir(path.join(cursorOnlyHome, '.cursor', 'skills'), { recursive: true });
  const cursorOnlyResult = await syncGlobalEditorGuides(projectRoot, { homeDir: cursorOnlyHome, env: {} });
  assert.equal(cursorOnlyResult.status, 'pass');
  assert.equal(cursorOnlyResult.detected.cursor, true);
  assert.equal(cursorOnlyResult.detected.codex, false);
  assert.equal(cursorOnlyResult.displayLabel, 'bklog/web');
  assert.equal(cursorOnlyResult.slug, 'bklog-web');
  await access(path.join(cursorOnlyHome, '.cursor', 'skills', 'bklog-web-guide', 'SKILL.md'));
  await access(path.join(cursorOnlyHome, '.cursor', 'rules', 'aafe-bklog-web-guide.mdc'));
  await assert.rejects(() => access(path.join(cursorOnlyHome, '.codex')));

  // 4. Both Cursor & Codex present -> syncs both, preserves user AGENTS.md content, and stays idempotent
  const fullHome = path.join(tmp, 'home-both');
  await mkdir(path.join(fullHome, '.cursor', 'skills'), { recursive: true });
  await mkdir(path.join(fullHome, '.codex', 'skills'), { recursive: true });
  await writeFile(path.join(fullHome, '.codex', 'AGENTS.md'), '# My Existing Codex Instructions\n\nKeep this untouched.\n');

  const ctx = await collectProjectGuideContext(projectRoot);
  assert.equal(ctx.displayLabel, 'bklog/web');
  assert.equal(ctx.slug, 'bklog-web');
  assert.equal(ctx.primaryEntry, 'packages/web-v3');
  assert.ok(ctx.skillEntries.some((s) => s.relPath === '.aafe/runtime/skill-index.md'));
  assert.ok(ctx.skillEntries.some((s) => s.relPath === 'packages/web-v3/ai-native/skills/design-system/SKILL.md'));

  const firstSync = await syncGlobalEditorGuides(projectRoot, { homeDir: fullHome, env: {} });
  assert.equal(firstSync.status, 'pass');
  assert.equal(firstSync.detected.cursor, true);
  assert.equal(firstSync.detected.codex, true);
  assert.equal(firstSync.targets.length, 4);

  const cursorSkill = await readFile(path.join(fullHome, '.cursor', 'skills', 'bklog-web-guide', 'SKILL.md'), 'utf8');
  const cursorRule = await readFile(path.join(fullHome, '.cursor', 'rules', 'aafe-bklog-web-guide.mdc'), 'utf8');
  const codexAgents = await readFile(path.join(fullHome, '.codex', 'AGENTS.md'), 'utf8');
  const codexSkill = await readFile(path.join(fullHome, '.codex', 'skills', 'bklog-web-guide', 'SKILL.md'), 'utf8');

  assert.ok(cursorSkill.includes('bklog/web'));
  assert.ok(cursorSkill.includes('packages/web-v3'));
  assert.ok(cursorSkill.includes('.aafe/runtime/skill-index.md'));
  assert.ok(cursorSkill.includes('design-system/SKILL.md'));
  assert.ok(cursorRule.includes('alwaysApply: false'));
  assert.ok(codexAgents.includes('# My Existing Codex Instructions'));
  assert.ok(codexAgents.includes('Keep this untouched.'));
  assert.ok(codexAgents.includes('<!-- AAFE:GLOBAL-GUIDE:bklog-web:start -->'));
  assert.ok(codexAgents.includes('bklog/web'));
  assert.ok(codexSkill.includes('bklog/web'));

  // Never leak secrets from .aafe/config.json
  for (const content of [cursorSkill, cursorRule, codexAgents, codexSkill]) {
    assert.equal(content.includes('SYNTHETIC_SECRET_SHOULD_NEVER_LEAK'), false);
  }

  // Idempotent second run
  const secondSync = await syncGlobalEditorGuides(projectRoot, { homeDir: fullHome, env: {} });
  assert.equal(secondSync.status, 'pass');
  assert.ok(secondSync.targets.every((t) => t.action === 'unchanged'));

  // Remove cleanly restores user AGENTS.md content without deleting custom lines
  const removed = await removeGlobalEditorGuides(projectRoot, { homeDir: fullHome, env: {} });
  assert.equal(removed.status, 'pass');
  assert.equal(removed.removed.length, 4);
  const agentsAfterRemove = await readFile(path.join(fullHome, '.codex', 'AGENTS.md'), 'utf8');
  assert.ok(agentsAfterRemove.includes('Keep this untouched.'));
  assert.equal(agentsAfterRemove.includes('AAFE:GLOBAL-GUIDE:bklog-web'), false);
  await assert.rejects(() => access(path.join(fullHome, '.cursor', 'skills', 'bklog-web-guide', 'SKILL.md')));
  await assert.rejects(() => access(path.join(fullHome, '.codex', 'skills', 'bklog-web-guide', 'SKILL.md')));

  console.log('test-global-editor-guide: ok');
} finally {
  await rm(tmp, { recursive: true, force: true });
}
