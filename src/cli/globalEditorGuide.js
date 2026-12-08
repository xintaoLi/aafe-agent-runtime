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

import { realpathSync } from 'node:fs';
import { access, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkspaceLayout } from './workspace.js';

/**
 * Detect global Cursor (~/.cursor or CURSOR_HOME) and Codex (~/.codex or CODEX_HOME)
 * configuration directories without creating missing directories.
 */
export async function detectGlobalEditorConfigs(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : os.homedir();

  const cursorHome = options.cursorHome
    ? path.resolve(options.cursorHome)
    : (env.CURSOR_HOME ? path.resolve(env.CURSOR_HOME) : path.join(homeDir, '.cursor'));

  const codexHome = options.codexHome
    ? path.resolve(options.codexHome)
    : (env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(homeDir, '.codex'));

  const [cursorExists, codexExists] = await Promise.all([
    isDirectory(cursorHome),
    isDirectory(codexHome)
  ]);

  const cursorSkillsDir = path.join(cursorHome, 'skills');
  const cursorRulesDir = path.join(cursorHome, 'rules');
  const codexAgentsMd = path.join(codexHome, 'AGENTS.md');
  const codexSkillsDir = path.join(codexHome, 'skills');
  const codexConfigToml = path.join(codexHome, 'config.toml');

  const [
    cursorHasSkills,
    cursorHasRules,
    codexHasAgentsMd,
    codexHasSkills,
    codexHasConfig
  ] = await Promise.all([
    cursorExists ? isDirectory(cursorSkillsDir) : false,
    cursorExists ? isDirectory(cursorRulesDir) : false,
    codexExists ? isFile(codexAgentsMd) : false,
    codexExists ? isDirectory(codexSkillsDir) : false,
    codexExists ? isFile(codexConfigToml) : false
  ]);

  return {
    homeDir,
    cursor: {
      detected: cursorExists,
      home: cursorHome,
      skillsDir: cursorSkillsDir,
      rulesDir: cursorRulesDir,
      hasSkillsDir: cursorHasSkills,
      hasRulesDir: cursorHasRules
    },
    codex: {
      detected: codexExists,
      home: codexHome,
      agentsMd: codexAgentsMd,
      skillsDir: codexSkillsDir,
      configToml: codexConfigToml,
      hasAgentsMd: codexHasAgentsMd,
      hasSkillsDir: codexHasSkills,
      hasConfigToml: codexHasConfig
    },
    anyDetected: cursorExists || codexExists
  };
}

/**
 * Collect safe, non-sensitive project entrypoints & SKILL entrypoints for global guides.
 */
export async function collectProjectGuideContext(installRoot, options = {}) {
  const resolvedRoot = await safeRealpath(path.resolve(installRoot));
  const layout = await resolveWorkspaceLayout(resolvedRoot);
  const projectConfig = await readJsonSafe(path.join(resolvedRoot, '.aafe/config.json'));
  const pkg = await readJsonSafe(path.join(resolvedRoot, 'package.json'));

  const moduleRelativePath = layout.layeredEditors ? layout.moduleRelativePath : '.';
  const displayLabel = options.label
    ?? (layout.layeredEditors && moduleRelativePath !== '.' ? moduleRelativePath : path.basename(resolvedRoot));
  const slug = normalizeGuideSlug(options.slug ?? displayLabel);
  const skillName = `${slug}-guide`;

  const analyzeOutput = projectConfig.analyze?.output ?? projectConfig.analyze?.docsOut ?? '.aafe/analyze';
  const primaryEntry = projectConfig.analyze?.primaryEntry
    ?? (Array.isArray(projectConfig.analyze?.entries) ? projectConfig.analyze.entries[0] : null)
    ?? null;
  const selectedEntries = Array.isArray(projectConfig.analyze?.entries) && projectConfig.analyze.entries.length > 0
    ? projectConfig.analyze.entries
    : (primaryEntry ? [primaryEntry] : []);

  const manifest = await readJsonSafe(path.join(resolvedRoot, analyzeOutput, 'manifest.json'));
  const analyzeIndex = await readJsonSafe(path.join(resolvedRoot, analyzeOutput, 'index.json'));
  const rawEntrypoints = Array.isArray(analyzeIndex.entrypoints) && analyzeIndex.entrypoints.length > 0
    ? analyzeIndex.entrypoints
    : (Array.isArray(manifest.entrypoints) ? manifest.entrypoints : []);
  const analyzeEntrypoints = rawEntrypoints
    .slice(0, 6)
    .map((item) => (typeof item === 'string' ? item : item?.path))
    .filter(Boolean);

  // Probe project entry documents & indexes
  const entryDocs = [];
  if (await isFile(path.join(resolvedRoot, 'AGENTS.md'))) {
    entryDocs.push({
      label: '项目 AGENTS 入口与架构规范',
      relPath: 'AGENTS.md',
      absPath: path.join(resolvedRoot, 'AGENTS.md')
    });
  }
  if (layout.layeredEditors && await isFile(path.join(layout.workspaceRoot, 'AGENTS.md'))) {
    entryDocs.push({
      label: '仓库根目录 AGENTS 红线',
      relPath: path.relative(resolvedRoot, path.join(layout.workspaceRoot, 'AGENTS.md')).split(path.sep).join('/'),
      absPath: path.join(layout.workspaceRoot, 'AGENTS.md')
    });
  }
  if (await isFile(path.join(resolvedRoot, '.aafe/runtime/project.md'))) {
    entryDocs.push({
      label: 'AAFE 项目知识路由',
      relPath: '.aafe/runtime/project.md',
      absPath: path.join(resolvedRoot, '.aafe/runtime/project.md')
    });
  }
  if (await isFile(path.join(resolvedRoot, analyzeOutput, 'manifest.json'))) {
    entryDocs.push({
      label: '静态分析总清单（manifest）',
      relPath: `${analyzeOutput}/manifest.json`,
      absPath: path.join(resolvedRoot, analyzeOutput, 'manifest.json')
    });
  }
  if (await isFile(path.join(resolvedRoot, analyzeOutput, 'modules/index.json'))) {
    entryDocs.push({
      label: '模块切片总索引',
      relPath: `${analyzeOutput}/modules/index.json`,
      absPath: path.join(resolvedRoot, analyzeOutput, 'modules/index.json')
    });
  }
  if (primaryEntry && await isFile(path.join(resolvedRoot, primaryEntry, 'ai-native/README.md'))) {
    entryDocs.push({
      label: 'AI-Native 索引与工具说明',
      relPath: `${primaryEntry}/ai-native/README.md`,
      absPath: path.join(resolvedRoot, primaryEntry, 'ai-native/README.md')
    });
  }

  // Probe SKILL entrypoints
  const skillEntries = [];
  if (await isFile(path.join(resolvedRoot, '.aafe/runtime/skill-index.md'))) {
    skillEntries.push({
      kind: 'router',
      label: 'AAFE Skill 总路由入口（首读）',
      relPath: '.aafe/runtime/skill-index.md',
      absPath: path.join(resolvedRoot, '.aafe/runtime/skill-index.md')
    });
  }
  for (const [rel, label] of [
    ['.aafe/runtime/skills/project-architecture-locator.md', '项目架构与模块快速定位 Skill'],
    ['.aafe/runtime/skills/architecture-on-demand.md', '按需架构分析 Skill'],
    ['.aafe/runtime/skills/dataflow-on-demand.md', '按需数据流分析 Skill']
  ]) {
    if (await isFile(path.join(resolvedRoot, rel))) {
      skillEntries.push({
        kind: 'runtime-skill',
        label,
        relPath: rel,
        absPath: path.join(resolvedRoot, rel)
      });
    }
  }

  // Project-owned domain skills under .aafe/runtime/project-skills/*/SKILL.md
  const domainSkills = await discoverSkillsInDir(
    path.join(resolvedRoot, '.aafe/runtime/project-skills'),
    resolvedRoot,
    'project-skill'
  );
  skillEntries.push(...domainSkills);

  // Local AI-Native skills inside primary entry or project root
  const nativeSkillDirs = new Set([
    path.join(resolvedRoot, 'ai-native/skills'),
    path.join(resolvedRoot, '.ai/skills')
  ]);
  if (primaryEntry) {
    nativeSkillDirs.add(path.join(resolvedRoot, primaryEntry, 'ai-native/skills'));
  }
  for (const dir of nativeSkillDirs) {
    const discovered = await discoverSkillsInDir(dir, resolvedRoot, 'native-skill');
    skillEntries.push(...discovered);
  }

  // Workspace-level editor pointer entrypoints (e.g. .cursor/skills/web/aafe-runtime/SKILL.md)
  const moduleName = projectConfig.workspace?.moduleName ?? layout.suggestedModuleName;
  const workspaceCursorSkill = layout.layeredEditors
    ? path.join(layout.workspaceRoot, '.cursor', 'skills', moduleName, 'aafe-runtime', 'SKILL.md')
    : path.join(resolvedRoot, '.cursor', 'skills', 'aafe-runtime', 'SKILL.md');
  if (await isFile(workspaceCursorSkill)) {
    skillEntries.push({
      kind: 'workspace-adapter',
      label: '工作区 Cursor AAFE Runtime 适配入口',
      relPath: path.relative(layout.workspaceRoot, workspaceCursorSkill).split(path.sep).join('/'),
      absPath: workspaceCursorSkill
    });
  }

  return {
    displayLabel,
    slug,
    skillName,
    packageName: pkg.name ?? path.basename(resolvedRoot),
    framework: projectConfig.framework ?? null,
    installRoot: resolvedRoot,
    workspaceRoot: layout.workspaceRoot,
    layeredEditors: layout.layeredEditors,
    moduleName,
    moduleRelativePath,
    analyzeOutput,
    primaryEntry,
    selectedEntries,
    analyzeEntrypoints,
    entryDocs,
    skillEntries
  };
}

/**
 * Sync project entry & SKILL guidance into global Cursor (~/.cursor) and
 * Codex (~/.codex) configurations when those directories are detected.
 */
export async function syncGlobalEditorGuides(installRoot, options = {}) {
  const env = options.env ?? process.env;
  if (options.skipGlobalGuide === true || env.AAFE_SKIP_GLOBAL_GUIDE === '1') {
    return {
      status: 'skipped',
      reason: 'disabled-by-option',
      detected: { cursor: false, codex: false },
      targets: []
    };
  }

  const resolvedRoot = await safeRealpath(path.resolve(installRoot));
  const explicitGlobalOverride = Boolean(options.cursorHome || options.codexHome || options.homeDir || options.forceGlobalGuide);
  if (!explicitGlobalOverride && isTemporaryProjectPath(resolvedRoot)) {
    return {
      status: 'skipped',
      reason: 'temp-project-root',
      projectRoot: resolvedRoot,
      detected: { cursor: false, codex: false },
      targets: []
    };
  }

  const globalConfigs = await detectGlobalEditorConfigs(options);
  if (!globalConfigs.anyDetected) {
    return {
      status: 'skipped',
      reason: 'no-global-editor-config-detected',
      projectRoot: resolvedRoot,
      detected: { cursor: false, codex: false },
      targets: []
    };
  }

  const ctx = await collectProjectGuideContext(resolvedRoot, options);
  const dryRun = Boolean(options.dryRun);
  const targets = [];

  if (globalConfigs.cursor.detected) {
    const cursorSkillPath = path.join(globalConfigs.cursor.skillsDir, ctx.skillName, 'SKILL.md');
    const cursorSkillContent = renderGlobalSkillMarkdown(ctx, 'Cursor');
    const skillAction = await writeIdempotentFile(cursorSkillPath, cursorSkillContent, { dryRun });
    targets.push({
      editor: 'cursor',
      kind: 'global-skill',
      file: cursorSkillPath,
      action: skillAction
    });

    const cursorRulePath = path.join(globalConfigs.cursor.rulesDir, `aafe-${ctx.slug}-guide.mdc`);
    const cursorRuleContent = renderCursorGlobalRuleMdc(ctx);
    const ruleAction = await writeIdempotentFile(cursorRulePath, cursorRuleContent, { dryRun });
    targets.push({
      editor: 'cursor',
      kind: 'global-rule',
      file: cursorRulePath,
      action: ruleAction
    });
  }

  if (globalConfigs.codex.detected) {
    const codexAgentsPath = globalConfigs.codex.agentsMd;
    const codexBlock = renderCodexAgentsBlock(ctx);
    const agentsAction = await upsertMarkedBlockFile(
      codexAgentsPath,
      markerStart(ctx.slug),
      markerEnd(ctx.slug),
      codexBlock,
      { dryRun }
    );
    targets.push({
      editor: 'codex',
      kind: 'global-agents-md',
      file: codexAgentsPath,
      action: agentsAction
    });

    const codexSkillPath = path.join(globalConfigs.codex.skillsDir, ctx.skillName, 'SKILL.md');
    const codexSkillContent = renderGlobalSkillMarkdown(ctx, 'Codex');
    const skillAction = await writeIdempotentFile(codexSkillPath, codexSkillContent, { dryRun });
    targets.push({
      editor: 'codex',
      kind: 'global-skill',
      file: codexSkillPath,
      action: skillAction
    });
  }

  return {
    status: 'pass',
    dryRun,
    slug: ctx.slug,
    displayLabel: ctx.displayLabel,
    skillName: ctx.skillName,
    projectRoot: ctx.installRoot,
    detected: {
      cursor: globalConfigs.cursor.detected,
      codex: globalConfigs.codex.detected
    },
    targets
  };
}

/**
 * Remove a project's global guide entries from global Cursor & Codex configs.
 */
export async function removeGlobalEditorGuides(installRoot, options = {}) {
  const globalConfigs = await detectGlobalEditorConfigs(options);
  const ctx = await collectProjectGuideContext(installRoot, options);
  const dryRun = Boolean(options.dryRun);
  const removed = [];

  if (globalConfigs.cursor.detected) {
    const cursorSkillDir = path.join(globalConfigs.cursor.skillsDir, ctx.skillName);
    if (await isDirectory(cursorSkillDir)) {
      if (!dryRun) await rm(cursorSkillDir, { recursive: true, force: true });
      removed.push({ editor: 'cursor', kind: 'global-skill', file: cursorSkillDir, action: dryRun ? 'planned-remove' : 'removed' });
    }
    const cursorRulePath = path.join(globalConfigs.cursor.rulesDir, `aafe-${ctx.slug}-guide.mdc`);
    if (await isFile(cursorRulePath)) {
      if (!dryRun) await rm(cursorRulePath, { force: true });
      removed.push({ editor: 'cursor', kind: 'global-rule', file: cursorRulePath, action: dryRun ? 'planned-remove' : 'removed' });
    }
  }

  if (globalConfigs.codex.detected) {
    const codexAgentsPath = globalConfigs.codex.agentsMd;
    if (await isFile(codexAgentsPath)) {
      const action = await removeMarkedBlockFile(codexAgentsPath, markerStart(ctx.slug), markerEnd(ctx.slug), { dryRun });
      if (action !== 'unchanged') {
        removed.push({ editor: 'codex', kind: 'global-agents-md', file: codexAgentsPath, action });
      }
    }
    const codexSkillDir = path.join(globalConfigs.codex.skillsDir, ctx.skillName);
    if (await isDirectory(codexSkillDir)) {
      if (!dryRun) await rm(codexSkillDir, { recursive: true, force: true });
      removed.push({ editor: 'codex', kind: 'global-skill', file: codexSkillDir, action: dryRun ? 'planned-remove' : 'removed' });
    }
  }

  return {
    status: 'pass',
    dryRun,
    slug: ctx.slug,
    displayLabel: ctx.displayLabel,
    removed
  };
}

/**
 * CLI handler for `aafe global-guide [sync|status|remove]`.
 */
export async function runGlobalGuideCommand(root, args = []) {
  const subcommand = (!args[0] || args[0].startsWith('--')) ? 'sync' : args[0];
  const flagArgs = (!args[0] || args[0].startsWith('--')) ? args : args.slice(1);
  const options = parseGlobalGuideOptions(flagArgs);

  if (subcommand === 'status') {
    const detected = await detectGlobalEditorConfigs(options);
    const ctx = await collectProjectGuideContext(root, options);
    const existing = {
      cursorSkill: detected.cursor.detected
        ? await isFile(path.join(detected.cursor.skillsDir, ctx.skillName, 'SKILL.md'))
        : false,
      cursorRule: detected.cursor.detected
        ? await isFile(path.join(detected.cursor.rulesDir, `aafe-${ctx.slug}-guide.mdc`))
        : false,
      codexAgentsBlock: detected.codex.detected
        ? (await safeRead(detected.codex.agentsMd)).includes(markerStart(ctx.slug))
        : false,
      codexSkill: detected.codex.detected
        ? await isFile(path.join(detected.codex.skillsDir, ctx.skillName, 'SKILL.md'))
        : false
    };
    const payload = {
      status: 'pass',
      command: 'aafe global-guide status',
      slug: ctx.slug,
      displayLabel: ctx.displayLabel,
      skillName: ctx.skillName,
      projectRoot: ctx.installRoot,
      primaryEntry: ctx.primaryEntry,
      detected,
      installed: existing
    };
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }

  if (subcommand === 'remove' || subcommand === 'clean') {
    const payload = await removeGlobalEditorGuides(root, options);
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }

  const payload = await syncGlobalEditorGuides(root, {
    ...options,
    forceGlobalGuide: options.force || Boolean(options.cursorHome || options.codexHome)
  });
  console.log(JSON.stringify(payload, null, 2));
  return payload;
}

function parseGlobalGuideOptions(args = []) {
  const options = {
    dryRun: args.includes('--dry-run'),
    force: args.includes('--force')
  };
  for (const arg of args) {
    if (arg.startsWith('--cursor-home=')) options.cursorHome = arg.slice('--cursor-home='.length).trim();
    if (arg.startsWith('--codex-home=')) options.codexHome = arg.slice('--codex-home='.length).trim();
    if (arg.startsWith('--home=')) options.homeDir = arg.slice('--home='.length).trim();
    if (arg.startsWith('--slug=')) options.slug = arg.slice('--slug='.length).trim();
    if (arg.startsWith('--label=')) options.label = arg.slice('--label='.length).trim();
  }
  return options;
}

export function renderGlobalSkillMarkdown(ctx, editorLabel = 'Cursor') {
  const lines = [
    '---',
    `name: ${ctx.skillName}`,
    `description: ${ctx.displayLabel} 项目全局入口与 SKILL 路由指引（${editorLabel}）。处理 ${ctx.displayLabel} 业务开发、模块架构定位、设计系统规范或按需加载项目 Skills 时先读取本入口。`,
    '---',
    '',
    `# ${ctx.displayLabel} 全局入口与 SKILL 指引`,
    '',
    '本文件由 `@bkagents/agent-runtime` 自动生成并幂等维护，仅作为全局薄指针索引，不复制项目业务知识。',
    '',
    '## 1. 项目基础定位',
    '',
    `- **模块标识**：\`${ctx.displayLabel}\``,
    `- **项目目录**：\`${ctx.installRoot}\``,
    ...(ctx.layeredEditors ? [`- **所属仓库根目录**：\`${ctx.workspaceRoot}\``] : []),
    ...(ctx.primaryEntry ? [`- **默认主开发入口**：\`${ctx.primaryEntry}\`（\`${path.join(ctx.installRoot, ctx.primaryEntry)}\`）`] : []),
    ...(ctx.analyzeEntrypoints.length > 0 ? [`- **主应用启动入口**：${ctx.analyzeEntrypoints.map((ep) => `\`${ep}\``).join('、')}`] : []),
    `- **静态分析产物目录**：\`${ctx.analyzeOutput}/\`（先读 \`manifest.json\` 与 \`modules/index.json\`，按模块按需读取切片）`,
    '',
    '## 2. 项目入口清单',
    ''
  ];

  if (ctx.entryDocs.length > 0) {
    for (const item of ctx.entryDocs) {
      lines.push(`- **${item.label}**：\`${item.absPath}\`（相对路径 \`${item.relPath}\`）`);
    }
  } else {
    lines.push(`- **项目根目录**：\`${ctx.installRoot}\``);
  }

  lines.push('', '## 3. SKILL 入口清单（按需加载）', '');

  if (ctx.skillEntries.length > 0) {
    for (const item of ctx.skillEntries) {
      lines.push(`- **${item.label}**：\`${item.absPath}\``);
    }
  } else {
    lines.push(`- **AAFE Skill 总路由**：\`${path.join(ctx.installRoot, '.aafe/runtime/skill-index.md')}\``);
  }

  lines.push(
    '',
    '## 4. 推荐阅读与维护顺序',
    '',
    `1. 进入 \`${ctx.displayLabel}\` 任务时，先读 \`${path.join(ctx.installRoot, '.aafe/runtime/skill-index.md')}\` 与 \`${path.join(ctx.installRoot, 'AGENTS.md')}\`（若存在）。`,
    `2. 定位模块/路由/组件优先读 \`${path.join(ctx.installRoot, '.aafe/runtime/skills/project-architecture-locator.md')}\`，再按需加载单个 \`${ctx.analyzeOutput}/modules/<id>/index.json\` 与 \`json/business-boundary.json\`。`,
    '3. 日常改动后可用 `aafe analyze gaps` / `aafe analyze refine --diff` 持续完善模块业务边界；E2E 用例与 Mock 统一通过独立外部工具 `bklog-e2e enrich-boundary` 维护，绝不写入产品仓库。',
    ''
  );

  return `${lines.join('\n')}`;
}

export function renderCursorGlobalRuleMdc(ctx) {
  const agentsPath = path.join(ctx.installRoot, 'AGENTS.md');
  return [
    '---',
    `description: ${ctx.displayLabel} 全局必读约束与 SKILL 指引（处理 ${ctx.displayLabel} / ${ctx.slug} 相关任务时强制触发）`,
    'alwaysApply: true',
    '---',
    '',
    `# ${ctx.displayLabel} 全局触发约束与 SKILL 指针`,
    '',
    `凡涉及 \`${ctx.displayLabel}\`（\`${ctx.installRoot}\`）的任何开发、排查、评审或提交任务，**必须先读取并严格遵守** \`${agentsPath}\` 中的全部约束：`,
    ...(ctx.primaryEntry ? [`- 默认主开发入口：\`${ctx.primaryEntry}\``] : []),
    `- **必读模块约束入口**：\`${agentsPath}\`（含多包边界、架构分层、设计系统、数据保护红线与外部 E2E 边界）`,
    `- **AAFE 项目知识路由**：\`${path.join(ctx.installRoot, '.aafe/runtime/project.md')}\``,
    `- **首读 SKILL 入口**：\`${path.join(ctx.installRoot, '.aafe/runtime/skill-index.md')}\``,
    `- **架构定位与模块边界**：\`${path.join(ctx.installRoot, '.aafe/runtime/skills/project-architecture-locator.md')}\`（产物 \`${ctx.analyzeOutput}/\`）`,
    `- **完整全局 Skill 指引**：\`~/.cursor/skills/${ctx.skillName}/SKILL.md\``,
    ''
  ].join('\n');
}

export function renderCodexAgentsBlock(ctx) {
  const priorityOrder = { router: 0, 'runtime-skill': 1, 'native-skill': 2, 'project-skill': 3, 'workspace-adapter': 4 };
  const topSkills = [...ctx.skillEntries]
    .sort((a, b) => (priorityOrder[a.kind] ?? 9) - (priorityOrder[b.kind] ?? 9))
    .slice(0, 12);
  const agentsPath = path.join(ctx.installRoot, 'AGENTS.md');
  const lines = [
    markerStart(ctx.slug),
    `## ${ctx.displayLabel} 全局必读约束与 SKILL 指引`,
    '',
    `> 由 \`@bkagents/agent-runtime\` 自动维护；凡在全局会话中涉及 \`${ctx.displayLabel}\`（\`${ctx.installRoot}\`）的任务，**必须先读取并严格遵守 \`${agentsPath}\`** 中的全部约束（多包边界、架构分层、设计系统、数据保护红线与外部 E2E 边界），再按需加载以下 Skills。`,
    '',
    `- **必读模块 AGENTS.md**：\`${agentsPath}\``,
    `- **项目路径**：\`${ctx.installRoot}\``,
    ...(ctx.primaryEntry ? [`- **默认主入口**：\`${ctx.primaryEntry}\`${ctx.analyzeEntrypoints.length ? `（启动入口：${ctx.analyzeEntrypoints.slice(0, 3).map((ep) => `\`${ep}\``).join('、')}）` : ''}`] : []),
    `- **项目入口文档**：${ctx.entryDocs.slice(0, 4).map((d) => `\`${d.absPath}\``).join('；') || `\`${ctx.installRoot}\``}`,
    `- **AAFE SKILL 总入口**：\`${path.join(ctx.installRoot, '.aafe/runtime/skill-index.md')}\``,
    `- **全局 Skill 入口**：\`~/.codex/skills/${ctx.skillName}/SKILL.md\``
  ];

  if (topSkills.length > 0) {
    lines.push('- **常用项目 SKILL 入口**：');
    for (const item of topSkills) {
      lines.push(`  - ${item.label}：\`${item.absPath}\``);
    }
  }

  lines.push(
    '- **业务边界持续完善**：日常开发可通过 `aafe analyze gaps` / `aafe analyze refine --diff` 增量完善模块业务边界；E2E 用例与 Mock 统一通过外部 `bklog-e2e enrich-boundary` 维护，严禁写入产品仓库。',
    markerEnd(ctx.slug),
    ''
  );
  return lines.join('\n');
}

function markerStart(slug) {
  return `<!-- AAFE:GLOBAL-GUIDE:${slug}:start -->`;
}

function markerEnd(slug) {
  return `<!-- AAFE:GLOBAL-GUIDE:${slug}:end -->`;
}

export function normalizeGuideSlug(value, fallback = 'project') {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || fallback;
}

async function discoverSkillsInDir(baseDir, projectRoot, kind) {
  if (!(await isDirectory(baseDir))) return [];
  const results = [];
  let entries = [];
  try {
    entries = await readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(baseDir, entry.name, 'SKILL.md');
    if (!(await isFile(skillPath))) continue;
    const relPath = path.relative(projectRoot, skillPath).split(path.sep).join('/');
    results.push({
      kind,
      label: kind === 'native-skill'
        ? `项目 AI-Native Skill (${entry.name})`
        : `项目领域 Skill (${entry.name})`,
      relPath,
      absPath: skillPath
    });
  }
  return results;
}

async function writeIdempotentFile(filePath, content, { dryRun = false } = {}) {
  const existed = await isFile(filePath);
  const previous = existed ? await safeRead(filePath) : '';
  if (existed && previous === content) return 'unchanged';
  if (dryRun) return existed ? 'planned-update' : 'planned-create';
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
  return existed ? 'updated' : 'created';
}

async function upsertMarkedBlockFile(filePath, startMarker, endMarker, block, { dryRun = false } = {}) {
  const existed = await isFile(filePath);
  const previous = existed ? await safeRead(filePath) : '';
  const next = mergeMarkedBlock(previous, startMarker, endMarker, block);
  if (existed && previous === next) return 'unchanged';
  if (dryRun) return existed ? 'planned-update' : 'planned-create';
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, next, 'utf8');
  return existed ? 'updated' : 'created';
}

async function removeMarkedBlockFile(filePath, startMarker, endMarker, { dryRun = false } = {}) {
  const previous = await safeRead(filePath);
  if (!previous.includes(startMarker) || !previous.includes(endMarker)) return 'unchanged';
  const start = previous.indexOf(startMarker);
  const end = previous.indexOf(endMarker) + endMarker.length;
  const before = previous.slice(0, start).trimEnd();
  const after = previous.slice(end).trimStart();
  const next = [before, after].filter(Boolean).join('\n\n');
  const finalContent = next ? `${next}\n` : '';
  if (dryRun) return 'planned-remove';
  await writeFile(filePath, finalContent, 'utf8');
  return 'removed';
}

export function mergeMarkedBlock(previous, startMarker, endMarker, block) {
  const trimmedBlock = block.trim();
  if (previous.includes(startMarker) && previous.includes(endMarker)) {
    const start = previous.indexOf(startMarker);
    const end = previous.indexOf(endMarker) + endMarker.length;
    const before = previous.slice(0, start).trimEnd();
    const after = previous.slice(end).trimStart();
    return `${[before, trimmedBlock, after].filter(Boolean).join('\n\n')}\n`;
  }
  const base = previous.trimEnd();
  return base ? `${base}\n\n${trimmedBlock}\n` : `${trimmedBlock}\n`;
}

function isTemporaryProjectPath(resolvedPath) {
  const candidates = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].filter(Boolean);
  const tmpRoots = new Set();
  for (const dir of candidates) {
    tmpRoots.add(path.resolve(dir));
    try {
      tmpRoots.add(realpathSync(dir));
    } catch {
      // ignore missing dirs
    }
  }
  for (const normalizedTmp of tmpRoots) {
    const rel = path.relative(normalizedTmp, resolvedPath);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

async function safeRealpath(target) {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

async function readJsonSafe(filePath) {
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

async function isDirectory(target) {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(target) {
  try {
    await access(target);
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}
