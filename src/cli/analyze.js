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

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveAnalyzeConfig } from '../static-analysis/types/config.js';
import { createAnalyzeContext } from '../static-analysis/types/context.js';
import { AnalyzeOrchestrator } from '../static-analysis/orchestrator.js';
import { discoverProjectTargets, resolveEntryScopeDecision } from '../static-analysis/entryScope.js';
import {
  inspectBusinessBoundaryGaps,
  refineBusinessBoundaries
} from '../static-analysis/refinement/refineEngine.js';
import { prepareAnalyzeEntryScope } from './prompts.js';
import {
  renderArchitectureOnDemandSkill,
  renderDataflowOnDemandSkill
} from '../static-analysis/renderSkills.js';
import { resolveMemoryConfig } from '../memory/config.js';
import { syncGlobalEditorGuides } from './globalEditorGuide.js';

/**
 * CLI shell for the static Analyze Pipeline.
 * Facts are persisted under configurable `analyze.output` (default `.aafe`).
 */
export async function runAnalyzeCommand(root, args = []) {
  const subcommand = args[0];
  if (subcommand === 'refine' || subcommand === 'enrich') {
    return runAnalyzeRefineCommand(root, args.slice(1));
  }
  if (subcommand === 'gaps' || subcommand === 'audit') {
    return runAnalyzeGapsCommand(root, args.slice(1));
  }
  const payload = await executeAnalyze(root, args);
  console.log(JSON.stringify(payload, null, 2));
  return payload;
}

/**
 * CLI entry for `aafe analyze refine` / `aafe refine`:
 * Incrementally self-refine module business boundaries after initial analyze,
 * and optionally enrich E2E cases & synthetic mocks in the external E2E repo.
 */
export async function runAnalyzeRefineCommand(root, args = []) {
  const projectConfig = await readProjectConfig(root);
  const options = parseRefineCliOptions(args, projectConfig);
  const payload = await refineBusinessBoundaries(root, options);

  if (!options.json && !options.quiet && payload.e2eStatus?.status === 'blocked' && payload.e2eStatus.prompt) {
    console.error(`\n[aafe analyze refine] ${payload.e2eStatus.prompt}\n`);
  }
  if (payload.status === 'fail') process.exitCode = 1;
  console.log(JSON.stringify(payload, null, 2));
  return payload;
}

/**
 * CLI entry for `aafe analyze gaps`:
 * Inspect module business boundary completeness & missing routes/APIs/flows/E2E coverage.
 */
export async function runAnalyzeGapsCommand(root, args = []) {
  const projectConfig = await readProjectConfig(root);
  const options = parseRefineCliOptions(args, projectConfig);
  const payload = await inspectBusinessBoundaryGaps(root, {
    output: options.output,
    module: options.module
  });
  console.log(JSON.stringify(payload, null, 2));
  return payload;
}

/**
 * Run the analyze pipeline and return the report without printing JSON.
 * `--force` overwrites facts and migrates leftover files from older layouts.
 */
export async function executeAnalyze(root, args = []) {
  const cliOptions = parseAnalyzeCliOptions(args);
  const projectConfig = await readProjectConfig(root);
  const targetDiscovery = await discoverProjectTargets(root);
  const entryDecision = await prepareAnalyzeEntryScope(
    targetDiscovery,
    projectConfig.analyze ?? {},
    cliOptions
  );

  const shouldPersistEntryChoice = !cliOptions.dryRun
    && cliOptions.write !== false
    && targetDiscovery.isMultiEntry
    && (
      entryDecision.prompted
      || Boolean(cliOptions.allEntries || cliOptions.entryScope || (cliOptions.entries?.length > 0))
    );
  if (shouldPersistEntryChoice) {
    await persistEntryScopeToConfig(root, entryDecision);
  }

  const config = resolveAnalyzeConfig(root, projectConfig, {
    ...cliOptions,
    entryScope: entryDecision.scope,
    primaryEntry: entryDecision.primaryEntry,
    entries: entryDecision.selectedEntries,
    entryRoots: entryDecision.selectedEntries,
    discoveredEntries: entryDecision.discoveredEntries
  });
  const packageInfo = await readPackageInfo(root);

  if (!cliOptions.json && !config.quiet) {
    console.error('AAFE Analyze\n');
    if (targetDiscovery.isMultiEntry) {
      console.error(`Entry scope               ${entryDecision.scope} (${entryDecision.selectedEntries.join(', ')})`);
      console.error(`Primary entry             ${entryDecision.primaryEntry} (${targetDiscovery.primaryReason})`);
      console.error(`Detected entries          ${entryDecision.discoveredEntries.join(', ')}\n`);
    }
  }

  const context = createAnalyzeContext({
    root,
    config,
    project: {
      name: packageInfo.name ?? path.basename(root),
      root,
      version: packageInfo.version ?? null
    },
    commit: await readGitHead(root)
  });

  const phaseRows = [];
  const orchestrator = new AnalyzeOrchestrator({
    onPhase: (phase) => {
      phaseRows.push(phase);
      if (!cliOptions.json && !config.quiet) {
        const seconds = (phase.durationMs / 1000).toFixed(1);
        console.error(`✓ ${phase.label.padEnd(24)} ${seconds}s`);
      }
    }
  });

  const resultContext = await orchestrator.run(context);

  let globalGuide = null;
  if (config.write !== false && !config.dryRun) {
    await writeAgentSkillPointers(root, resultContext);
    globalGuide = await syncGlobalEditorGuides(root, {
      skipGlobalGuide: cliOptions.globalGuide === false,
      cursorHome: cliOptions.cursorHome,
      codexHome: cliOptions.codexHome
    });
  }

  const report = toCompatReport(resultContext, packageInfo);

  if (!cliOptions.json && !config.quiet) {
    printHumanSummary(resultContext);
  }

  return {
    status: 'pass',
    command: 'aafe analyze',
    dryRun: Boolean(config.dryRun),
    summary: report.summary,
    output: config.output,
    formats: config.formats,
    entryScope: entryDecision.scope,
    primaryEntry: entryDecision.primaryEntry,
    selectedEntries: entryDecision.selectedEntries,
    discoveredEntries: entryDecision.discoveredEntries,
    counts: report.counts,
    phases: phaseRows,
    llm: {
      enabled: Boolean(config.llm?.enabled),
      status: config.llm?.enabled ? 'reserved' : 'disabled'
    },
    persist: resultContext.persistResult,
    cache: resultContext.cacheSummary ?? null,
    searchIndex: resultContext.searchIndex ?? null,
    globalGuide,
    outputs: report.outputs
  };
}

/**
 * Compatibility entry used by knowledge / knowledge-web.
 * Runs the same pipeline and returns a locator-friendly report.
 */
export async function analyzeProjectArchitecture(root, options = {}) {
  const projectConfig = await readProjectConfig(root);
  const targetDiscovery = await discoverProjectTargets(root);
  const entryDecision = resolveEntryScopeDecision(
    targetDiscovery,
    projectConfig.analyze ?? {},
    options,
    { isTTY: false }
  );
  const config = resolveAnalyzeConfig(root, projectConfig, {
    ...options,
    entryScope: entryDecision.scope,
    primaryEntry: entryDecision.primaryEntry,
    entries: entryDecision.selectedEntries,
    entryRoots: entryDecision.selectedEntries,
    discoveredEntries: entryDecision.discoveredEntries,
    write: options.write ?? false,
    quiet: true,
    dryRun: options.dryRun ?? true
  });
  // Knowledge consumers need architectureSources from project .aafe/docs — keep lightweight scan
  const packageInfo = await readPackageInfo(root);
  const context = createAnalyzeContext({
    root,
    config: { ...config, write: false, dryRun: true, quiet: true },
    project: {
      name: packageInfo.name ?? path.basename(root),
      root,
      version: packageInfo.version ?? null
    }
  });
  const orchestrator = new AnalyzeOrchestrator({ onPhase: () => {} });
  const resultContext = await orchestrator.run(context);
  const report = toCompatReport(resultContext, packageInfo);
  report.architectureSources = await findArchitectureSources(root, options.architectureDocs ?? config.architectureDocs ?? '.aafe/docs');
  report.components = [];
  report.designDocs = [];
  report.modules = (resultContext.architecture?.modules ?? []).map((mod) => ({
    name: mod.name,
    fileCount: mod.files
  }));
  report.routes = resultContext.graph?.routes ?? [];
  report.packageInfo = packageInfo;
  report.generatedAt = new Date().toISOString();
  report.root = root;
  report.projectName = packageInfo.name ?? path.basename(root);
  report.counts.architectureSources = report.architectureSources.length;
  report.counts.designDocs = 0;
  report.counts.components = 0;
  return report;
}

function toCompatReport(context, packageInfo) {
  const output = context.config.output;
  const modules = context.architecture?.modules ?? [];
  const routes = context.graph?.routes ?? [];
  const features = context.features?.candidates ?? [];
  const business = context.business?.candidates ?? [];
  return {
    summary: `Static analyze for ${context.project.name}: ${context.runtime.stats.files} files, ${modules.length} modules, ${routes.length} routes, ${features.length} feature candidates, ${business.length} business candidates → ${output}`,
    counts: {
      files: context.runtime.stats.files,
      modules: modules.length,
      routes: routes.length,
      components: 0,
      designDocs: 0,
      architectureSources: 0,
      symbols: context.runtime.stats.symbols,
      dependencies: context.runtime.stats.dependencies,
      flows: context.runtime.stats.flows,
      features: features.length,
      businessCandidates: business.length,
      entries: context.repository?.entrypoints?.length ?? 0,
      astVisited: context.graph?.visited?.length ?? 0
    },
    entryDiscovery: context.repository?.entryDiscovery,
    analyzedModules: modules,
    modules: modules.map((mod) => ({ name: mod.name, fileCount: mod.files })),
    routes,
    docsOut: output,
    outputs: {
      output,
      docsOut: output,
      skill: '.aafe/runtime/skills/project-architecture-locator.md',
      architectureOnDemand: '.aafe/runtime/skills/architecture-on-demand.md',
      dataflowOnDemand: '.aafe/runtime/skills/dataflow-on-demand.md',
      memory: '.aafe/memory/project-architecture.md'
    },
    packageInfo
  };
}

async function writeAgentSkillPointers(root, context) {
  const output = context.config.output;
  const skillsOut = context.config.skillsOut ?? '.aafe/runtime/skills';
  const generatedAt = new Date().toISOString();
  const modules = (context.architecture?.modules ?? []).map((mod) => ({
    id: mod.name,
    fileCount: mod.files,
    dataHints: mod.signals ?? []
  }));

  const locator = `# Skill: Project Architecture Locator

Generated: ${generatedAt}
Project: ${context.project.name}

## Purpose

Locate routes/modules quickly, then deep-dive via on-demand skills against \`${output}\`.

## Analysis output (configurable)

Outer Agent entry (read first):
- \`${output}/manifest.json\`
- \`${output}/index.json\`
- \`${output}/modules/index.json\`

Then one module:
- \`${output}/modules/<id>/index.json\`
- Agent: \`${output}/modules/<id>/json/\`
- Human: \`${output}/modules/<id>/mmd/\`

Global knowledge (on demand only): \`${output}/knowledge/\`

## Entry Scope

- Scope: \`${context.repository?.entryScope ?? 'single'}\`
- Primary entry: \`${context.repository?.primaryEntry ?? '.'}\`
- Analyzed directories: ${(context.repository?.selectedEntries ?? ['.']).map((dir) => `\`${dir}\``).join(', ')}
- Discovered directories: ${(context.repository?.discoveredEntries ?? ['.']).map((dir) => `\`${dir}\``).join(', ')}

## Entries

${(context.repository?.entrypoints ?? []).map((entry) => `- \`${entry.path}\` (${entry.source})`).join('\n') || '- none'}

## Modules

${(context.moduleAnalysis?.bundles ?? modules).slice(0, 40).map((mod) => {
    const id = mod.name || mod.id;
    const fileCount = mod.files ?? mod.fileCount ?? 0;
    const routes = mod.summary?.routes ?? 0;
    return `- \`${id}\` (${fileCount} files, ${routes} routes) → \`modules/${id}/index.json\``;
  }).join('\n') || '- none'}

## Context rules

1. Read outer entry files first (\`manifest\` / \`index\`).
2. Load only one matched \`modules/<id>/index.json\` then its \`json/\` slice (including \`json/business-boundary.json\` when present).
3. Prefer JSON/JSONL for Agent; open \`mmd/\` only for humans.
4. Never eagerly read \`knowledge/graph/jsonl/\`.
5. Re-run \`aafe analyze\` after major structure changes.

## Continuous Boundary Self-Refinement & External E2E Enrichment

Initial static \`aafe analyze\` may miss dynamic routes, business invariants, or deep service boundaries. During daily feature/bugfix tasks:
- Inspect incomplete modules: \`aafe analyze gaps [--module=<id>]\`
- Auto-refine touched modules from git diff: \`aafe analyze refine --diff\`
- Refine a specific module with domain facts: \`aafe analyze refine --module=<id> --domain="..." --summary="..." --route="/..." --api="POST /..." --invariant="..."\`
- Also enrich external E2E cases & synthetic mocks: append \`--with-e2e\` (writes **only** to the external E2E directory configured via \`.aafe.config.json\` / \`AAFE_E2E_DOCS_ROOT\`; if unconfigured or inside the repo, refuses to write and prompts).
- Refinements persist under \`${output}/refinements/\` and survive future \`aafe analyze --force\` runs.
`;

  const archSkill = renderArchitectureOnDemandSkill({
    generatedAt,
    projectName: context.project.name,
    docsOut: output,
    modules
  }).replaceAll('.aafe/docs', output);

  const dataflowSkill = renderDataflowOnDemandSkill({
    generatedAt,
    projectName: context.project.name,
    docsOut: output,
    modules
  }).replaceAll('.aafe/docs', output);

  const memory = `# Project Architecture Index

Generated: ${generatedAt}
Project: ${context.project.name}

Primary knowledge: \`${output}/\`
Formats: ${(context.config.formats ?? []).join(', ')}

Agent entry:
- \`${output}/manifest.json\`
- \`${output}/index.json\`
- \`${output}/modules/<id>/index.json\` → \`json/\`

Human diagrams: \`modules/<id>/mmd/\`
Global: \`knowledge/\` (on demand)

Use on-demand skills; load one module slice only.
`;

  const targets = [
    [path.join(root, skillsOut, 'project-architecture-locator.md'), locator],
    [path.join(root, skillsOut, 'architecture-on-demand.md'), archSkill],
    [path.join(root, skillsOut, 'dataflow-on-demand.md'), dataflowSkill],
    [path.join(resolveMemoryConfig(root, await readProjectConfig(root)).memoryDir, 'project-architecture.md'), memory]
  ];

  for (const [filePath, content] of targets) {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  }
}

function printHumanSummary(context) {
  const stats = context.runtime.stats;
  console.error('\n────────────────────────────────────\n');
  console.error(`Files                     ${stats.files}`);
  console.error(`Symbols                   ${stats.symbols}`);
  console.error(`Modules                   ${stats.modules}`);
  console.error(`Dependencies              ${stats.dependencies}`);
  console.error(`Data flows                ${stats.flows}`);
  console.error(`Features                  ${stats.features}`);
  console.error(`Business candidates       ${stats.businessCandidates}`);
  console.error(`Formats                   ${(context.config.formats ?? []).join(',')}`);
  console.error(`\nLLM                       ${context.config.llm?.enabled ? 'enabled' : 'disabled'}`);
  console.error('\nAnalysis completed.\n');
  console.error(`Output:\n${context.config.output}/\n`);
}

function parseAnalyzeCliOptions(args) {
  const options = {
    dryRun: args.includes('--dry-run'),
    write: !args.includes('--no-write'),
    force: args.includes('--force'),
    skipExisting: args.includes('--skip-existing'),
    quiet: args.includes('--quiet'),
    json: args.includes('--json'),
    llm: args.includes('--llm'),
    yes: args.includes('--yes') || args.includes('-y'),
    nonInteractive: args.includes('--non-interactive'),
    allEntries: args.includes('--all-entries'),
    globalGuide: args.includes('--no-global-guide') ? false : true,
    entries: []
  };
  for (const arg of args) {
    if (arg.startsWith('--output=')) options.output = arg.slice('--output='.length);
    if (arg.startsWith('--cursor-home=')) options.cursorHome = arg.slice('--cursor-home='.length).trim();
    if (arg.startsWith('--codex-home=')) options.codexHome = arg.slice('--codex-home='.length).trim();
    if (arg.startsWith('--docs-out=')) options.docsOut = arg.slice('--docs-out='.length);
    if (arg.startsWith('--max-depth=')) options.maxDepth = Number.parseInt(arg.slice('--max-depth='.length), 10);
    if (arg.startsWith('--max-files=')) options.maxFiles = Number.parseInt(arg.slice('--max-files='.length), 10);
    if (arg.startsWith('--max-ast-files=')) options.maxAstFiles = Number.parseInt(arg.slice('--max-ast-files='.length), 10);
    if (arg.startsWith('--architecture-docs=')) options.architectureDocs = arg.slice('--architecture-docs='.length);
    if (arg.startsWith('--entry-scope=')) options.entryScope = arg.slice('--entry-scope='.length).trim();
    if (arg.startsWith('--entry=')) {
      const list = arg.slice('--entry='.length).split(/[,+\s]+/).filter(Boolean);
      options.entries.push(...list);
    }
    if (arg.startsWith('--formats=')) {
      options.formats = arg.slice('--formats='.length).split(/[,+\s]+/).filter(Boolean);
    }
  }
  if (args.includes('--mmd')) {
    options.formats = [...new Set([...(options.formats ?? ['json', 'jsonl', 'md', 'mmd']), 'mmd'])];
  }
  if (options.llm) {
    options._llmRequested = true;
  }
  return options;
}

async function persistEntryScopeToConfig(root, entryDecision) {
  const configPath = path.join(root, '.aafe/config.json');
  try {
    const existing = JSON.parse(await readFile(configPath, 'utf8'));
    const next = {
      ...existing,
      analyze: {
        ...(existing.analyze ?? {}),
        entryScope: entryDecision.scope,
        primaryEntry: entryDecision.primaryEntry,
        entries: entryDecision.selectedEntries
      }
    };
    await writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    // Project has not been initialized with `.aafe/config.json`; skip config persistence.
  }
}

function parseRefineCliOptions(args, projectConfig = {}) {
  const defaultOutput = projectConfig.analyze?.output ?? projectConfig.analyze?.docsOut ?? '.aafe/analyze';
  const options = {
    output: defaultOutput,
    diff: args.includes('--diff'),
    auto: args.includes('--auto'),
    all: args.includes('--all'),
    withE2e: args.includes('--with-e2e') || args.includes('--e2e'),
    dryRun: args.includes('--dry-run'),
    quiet: args.includes('--quiet'),
    json: args.includes('--json'),
    module: null,
    base: null,
    limit: undefined,
    patchFile: null,
    businessDomain: undefined,
    summary: undefined,
    files: [],
    routes: [],
    apis: [],
    states: [],
    permissions: [],
    invariants: [],
    userFlows: []
  };

  for (const arg of args) {
    if (arg.startsWith('--output=')) options.output = arg.slice('--output='.length);
    else if (arg.startsWith('--module=')) options.module = arg.slice('--module='.length).trim();
    else if (arg.startsWith('--base=')) options.base = arg.slice('--base='.length).trim();
    else if (arg.startsWith('--limit=')) options.limit = Number.parseInt(arg.slice('--limit='.length), 10);
    else if (arg.startsWith('--patch=')) options.patchFile = arg.slice('--patch='.length).trim();
    else if (arg.startsWith('--domain=')) options.businessDomain = arg.slice('--domain='.length).trim();
    else if (arg.startsWith('--summary=')) options.summary = arg.slice('--summary='.length).trim();
    else if (arg.startsWith('--files=')) {
      options.files.push(...arg.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--route=')) {
      options.routes.push(arg.slice('--route='.length).trim());
    } else if (arg.startsWith('--api=')) {
      options.apis.push(arg.slice('--api='.length).trim());
    } else if (arg.startsWith('--state=')) {
      options.states.push(arg.slice('--state='.length).trim());
    } else if (arg.startsWith('--permission=')) {
      options.permissions.push(arg.slice('--permission='.length).trim());
    } else if (arg.startsWith('--invariant=')) {
      options.invariants.push(arg.slice('--invariant='.length).trim());
    } else if (arg.startsWith('--flow=')) {
      options.userFlows.push(arg.slice('--flow='.length).trim());
    }
  }
  return options;
}

async function findArchitectureSources(root, configured = '.aafe/docs') {
  const directory = path.isAbsolute(configured) ? configured : path.join(root, configured);
  const sources = [];
  async function walk(current) {
    let entries = [];
    try {
      const { readdir } = await import('node:fs/promises');
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'aafe-generated' || entry.name === 'knowledge-web') continue;
        await walk(full);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (!['.md', '.mdx', '.mmd'].includes(ext)) continue;
      const rel = path.relative(root, full).split(path.sep).join('/');
      const content = await safeRead(full);
      sources.push({
        file: rel,
        kind: ext === '.mmd' ? 'diagram' : 'architecture-doc',
        title: content.match(/^#\s+(.+)$/m)?.[1] ?? path.basename(rel),
        headings: [...content.matchAll(/^#{2,3}\s+(.+)$/gm)].map((match) => match[1].trim()).slice(0, 12),
        size: content.length
      });
    }
  }
  await walk(directory);
  return sources.sort((a, b) => a.file.localeCompare(b.file));
}

async function readProjectConfig(root) {
  try {
    return JSON.parse(await readFile(path.join(root, '.aafe/config.json'), 'utf8'));
  } catch {
    return {};
  }
}

async function readPackageInfo(root) {
  try {
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    return { name: pkg.name, version: pkg.version };
  } catch {
    return {};
  }
}

async function readGitHead(root) {
  try {
    const head = (await readFile(path.join(root, '.git/HEAD'), 'utf8')).trim();
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim();
      return (await readFile(path.join(root, '.git', ref), 'utf8')).trim().slice(0, 12);
    }
    return head.slice(0, 12);
  } catch {
    return null;
  }
}

async function safeRead(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}
