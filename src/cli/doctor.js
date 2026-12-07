import { access, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveEditorPathsFromConfig } from './editorLayer.js';
import { getEditorAdapter } from './editorRegistry.js';
import { AGENTS_CONFIG_FILE, loadAgentsConfig } from '../agent-platform/config/agentsConfig.js';
import { createRegistryFromConfig } from '../agent-platform/registry/AgentRegistry.js';
import { dddRuntimePaths } from './dddRuntimeFiles.js';
import { patternRuntimePaths } from './patternRuntimeFiles.js';
import { sddRuntimePaths } from './sddRuntimeFiles.js';
import { memoryDiagnosisRuntimePaths } from './memoryDiagnosisRuntimeFiles.js';
import { collectUitestAdapterChanges } from './migrate.js';
import { inspectCloudProjectReadiness } from '../agent-platform/runtime/CloudProjectReadiness.js';

/** Capabilities the default planner sequences depend on. */
const REQUIRED_CAPABILITIES = [
  'project-analysis',
  'requirement-impact',
  'change-impact',
  'knowledge-validation',
  'context-packaging'
];

const requiredFiles = [
  '.aafe/runtime/skill-index.md',
  '.aafe/runtime/runtime/engine.md',
  '.aafe/runtime/runtime/router.yaml',
  '.aafe/runtime/runtime/gates.yaml',
  '.aafe/runtime/runtime/memory.md',
  '.aafe/runtime/pipelines/feature.yaml',
  '.aafe/runtime/pipelines/domain-feature.yaml',
  '.aafe/runtime/pipelines/pattern-feature.yaml',
  '.aafe/runtime/pipelines/memory-diagnosis.yaml',
  '.aafe/runtime/skills/architect.md',
  ...dddRuntimePaths('.aafe/runtime'),
  ...patternRuntimePaths('.aafe/runtime'),
  ...memoryDiagnosisRuntimePaths('.aafe/runtime'),
  '.aafe/runtime/skills/pattern-interviewer.md',
  '.aafe/runtime/skills/pattern-selector.md',
  '.aafe/runtime/skills/module-pattern-selector.md',
  '.aafe/runtime/skills/pattern-implementation-planner.md',
  '.aafe/runtime/scenarios/complex.md',
  '.aafe/runtime/scenarios/ddd.md',
  '.aafe/runtime/scenarios/patterns.md',
  '.aafe/runtime/skills/memory-recaller.md',
  '.aafe/runtime/skills/memory-writer.md',
  '.aafe/runtime/skills/experience-recorder.md',
  '.aafe/runtime/skills/project-architecture-analyzer.md',
  '.aafe/runtime/skills/architecture-on-demand.md',
  '.aafe/runtime/skills/dataflow-on-demand.md',
  '.aafe/runtime/skills/downloadable-skills-installer.md',
  '.aafe/runtime/skills/architecture-impact-test-forecast.md',
  '.aafe/runtime/skills/minimal-convergent-self-test.md',
  '.aafe/runtime/skills/tapd-submit-backfill.md',
  '.aafe/runtime/skills/repo-submit.md',
  '.aafe/runtime/skills/requirement-intake-analysis.md',
  '.aafe/runtime/skills/workflow-mode.md',
  '.aafe/runtime/rules/task-completion-impact.mdc',
  '.aafe/runtime/rules/requirement-intake-analysis.mdc',
  '.aafe/runtime/rules/tapd-submit-backfill.mdc',
  '.aafe/runtime/rules/workflow-mode.mdc',
  '.aafe/runtime/rules/new-file-license.mdc',
  '.aafe/runtime/skills/knowledge-center-updater.md',
  '.aafe/config.json'
];

export async function doctorProject(root) {
  const missing = [];
  const config = await safeRead(path.join(root, '.aafe/config.json'));
  const projectConfig = parseJson(config);
  const layered = Boolean(projectConfig.workspace?.layeredEditors ?? projectConfig.workspace?.layeredCursor);
  const cursorLayout = resolveEditorPathsFromConfig(root, projectConfig, 'cursor');
  const files = [...requiredFiles];
  if (projectConfig.sdd?.enabled === true) {
    files.push(...sddRuntimePaths('.aafe/runtime'));
  }
  if (projectConfig.editors?.includes('cursor')) {
    if (cursorLayout.layered) {
      const { paths, moduleName } = cursorLayout;
      files.push(
        path.join('.cursor', 'rules', moduleName, 'aafe-skill-router.mdc'),
        path.join('.cursor', 'rules', moduleName, 'aafe-architecture-runtime.mdc'),
        path.join('.cursor', 'rules', moduleName, 'aafe-requirement-intake-analysis.mdc'),
        path.join('.cursor', 'rules', moduleName, 'aafe-task-completion-impact.mdc'),
        path.join('.cursor', 'rules', moduleName, 'aafe-tapd-submit-backfill.mdc'),
        path.join('.cursor', 'rules', moduleName, 'aafe-workflow-mode.mdc'),
        path.join('.cursor', 'rules', moduleName, 'aafe-new-file-license.mdc'),
        ...(projectConfig.sdd?.enabled === true
          ? [path.join('.cursor', 'rules', moduleName, 'aafe-sdd-gate.mdc')]
          : []),
        path.join('.cursor', 'skills', moduleName, 'aafe-runtime', 'SKILL.md'),
        path.join('.cursor', 'hooks.json'),
        path.join('.cursor', 'hooks', moduleName, 'run-hook.cmd'),
        path.join('.cursor', 'hooks', moduleName, 'aafe-session-start'),
        path.join('.cursor', 'context', moduleName, 'module.json')
      );
      if (projectConfig.taskCompletion?.enabled) {
        files.push(path.join('.cursor', 'hooks', moduleName, 'aafe-task-completion'));
      }
    } else {
      files.push('.cursor/rules/aafe-skill-router.mdc', '.cursor/rules/aafe-architecture-runtime.mdc', '.cursor/rules/aafe-requirement-intake-analysis.mdc', '.cursor/rules/aafe-task-completion-impact.mdc', '.cursor/rules/aafe-tapd-submit-backfill.mdc', '.cursor/rules/aafe-workflow-mode.mdc', '.cursor/rules/aafe-new-file-license.mdc', '.cursor/skills/aafe-runtime/SKILL.md', '.cursor/hooks.json', '.cursor/hooks/run-hook.cmd', '.cursor/hooks/aafe-session-start');
      if (projectConfig.sdd?.enabled === true) files.push('.cursor/rules/aafe-sdd-gate.mdc');
      if (projectConfig.taskCompletion?.enabled) files.push('.cursor/hooks/aafe-task-completion');
    }
  }
  if (projectConfig.editors?.includes('codebuddy')) {
    if (layered && projectConfig.workspace?.moduleName) {
      const moduleName = projectConfig.workspace.moduleName;
      files.push(
        path.join('.codebuddy', moduleName, 'aafe.md'),
        path.join('.codebuddy', moduleName, 'module.json'),
        path.join('.codebuddy', moduleName, 'skills', 'aafe-runtime', 'SKILL.md'),
        path.join('.codebuddy', moduleName, 'hooks', 'aafe-session-start'),
        path.join('.codebuddy', moduleName, 'hooks', 'run-hook.cmd'),
        path.join('.codebuddy', moduleName, 'settings.json'),
        path.join('.codebuddy', 'rules', `aafe-${moduleName}`, 'RULE.mdc'),
        path.join('.codebuddy', 'skills', 'aafe-runtime', 'SKILL.md'),
        path.join('.codebuddy', 'settings.json')
      );
    } else {
      files.push(
        '.codebuddy/aafe.md',
        '.codebuddy/skills/aafe-runtime/SKILL.md',
        '.codebuddy/rules/aafe/RULE.mdc',
        '.codebuddy/hooks/aafe-session-start',
        '.codebuddy/settings.json'
      );
    }
  }
  for (const editorId of ['codex', 'trace', 'vscode']) {
    if (!projectConfig.editors?.includes(editorId)) continue;
    const adapter = getEditorAdapter(editorId);
    if (layered && projectConfig.workspace?.moduleName && adapter?.moduleFiles?.[0]) {
      files.push(path.join(adapter.dirName, projectConfig.workspace.moduleName, adapter.moduleFiles[0]));
    }
  }

  for (const rel of files) {
    const absolute = layered && isWorkspaceRootEditorPath(rel)
      ? path.join(cursorLayout.workspaceRoot, rel)
      : path.join(root, rel);
    if (!(await exists(absolute))) missing.push(rel);
  }

  const warnings = [];
  const gates = await safeRead(path.join(root, '.aafe/runtime/runtime/gates.yaml'));
  const router = await safeRead(path.join(root, '.aafe/runtime/runtime/router.yaml'));
  const featurePipeline = await safeRead(path.join(root, '.aafe/runtime/pipelines/feature.yaml'));
  const domainPipeline = await safeRead(path.join(root, '.aafe/runtime/pipelines/domain-feature.yaml'));
  const patternPipeline = await safeRead(path.join(root, '.aafe/runtime/pipelines/pattern-feature.yaml'));
  const skillIndex = await safeRead(path.join(root, '.aafe/runtime/skill-index.md'));
  const cursorSkillRouter = await safeRead(cursorLayout.layered
    ? path.join(cursorLayout.paths.rulesDir, 'aafe-skill-router.mdc')
    : path.join(root, '.cursor/rules/aafe-skill-router.mdc'));
  const sessionStartHook = await safeRead(cursorLayout.layered
    ? path.join(cursorLayout.paths.hooksDir, 'aafe-session-start')
    : path.join(root, '.cursor/hooks/aafe-session-start'));
  const hasProjectSkills = await isDirectory(path.join(root, '.aafe/runtime/project-skills'));
  const cursorSkillCopies = await listCursorSkillCopies(cursorLayout.layered ? cursorLayout.workspaceRoot : root, cursorLayout.layered ? cursorLayout.moduleName : null);


  if (gates && !gates.includes('ddd_gate')) warnings.push('ddd_gate is not configured');
  if (gates && !gates.includes('ddd_enablement_gate')) warnings.push('ddd_enablement_gate is not configured; DDD skills can run without explicit user intent');
  if (gates && !gates.includes('architecture_gate')) warnings.push('architecture_gate is not configured');
  if (gates && !gates.includes('pattern_gate')) warnings.push('pattern_gate is not configured');
  if (gates && !gates.includes('pattern_enablement_gate')) warnings.push('pattern_enablement_gate is not configured; pattern skills can run without explicit user intent');
  if (gates && /pattern_selection/.test(gates.split('architecture_gate')[1]?.split('gate:')[0] ?? '')) {
    warnings.push('architecture_gate still requires pattern_selection; architecture soundness must not depend on naming a design pattern');
  }
  if (gates && !gates.includes('merge_gate')) warnings.push('merge_gate is not configured');
  if (router && !router.includes('domainFeature')) warnings.push('domainFeature route is not configured');
  // The inverse of the old check. DDD in the generic feature pipeline means
  // every ordinary feature gets domain-modelled whether or not it was asked for.
  if (featurePipeline && /\bddd[-_]/.test(featurePipeline)) warnings.push('feature pipeline runs DDD skills unconditionally; DDD must be opt-in via the domain-feature pipeline');
  if (featurePipeline && !featurePipeline.includes('memory-recaller')) warnings.push('feature pipeline does not recall project memory');
  if (config && !config.includes('project-architecture')) warnings.push('project architecture index is not documented in generated memory config');
  if (config && !config.includes('"skills"')) warnings.push('downloadable skills config is not documented in .aafe/config.json');
  // Also inverted. Pattern skills in the generic feature pipeline mean every
  // ordinary feature gets a design-pattern analysis nobody asked for.
  if (featurePipeline && /\bpattern[-_]/.test(featurePipeline)) warnings.push('feature pipeline runs design-pattern skills unconditionally; patterns must be opt-in via the pattern-feature pipeline');
  if (featurePipeline && !featurePipeline.includes('memory-writer')) warnings.push('feature pipeline does not write project memory');
  if (domainPipeline && !domainPipeline.includes('ddd-gate')) warnings.push('domain pipeline does not start with the DDD enablement gate');
  if (domainPipeline && !domainPipeline.includes('ddd-scope')) warnings.push('domain pipeline does not resolve DDD scope; it will run every DDD skill');
  if (domainPipeline && !domainPipeline.includes('ddd-bounded-context')) warnings.push('domain pipeline does not map bounded contexts');
  if (domainPipeline && !domainPipeline.includes('ddd-aggregate')) warnings.push('domain pipeline does not design aggregates');
  if (patternPipeline && !patternPipeline.includes('pattern-gate')) warnings.push('pattern pipeline does not start with the pattern enablement gate');
  if (patternPipeline && !patternPipeline.includes('pattern-discovery')) warnings.push('pattern pipeline selects patterns without identifying problems first');
  if (patternPipeline && !patternPipeline.includes('pattern-composer')) warnings.push('pattern pipeline does not compose patterns; it will produce single-pattern answers');
  if (patternPipeline && !patternPipeline.includes('pattern-anti-pattern-audit')) warnings.push('pattern pipeline does not audit its own composition for anti-patterns');
  if (config && !config.includes('"memory"')) warnings.push('memory config is not enabled');
  if (projectConfig.editors?.includes('cursor') && !projectConfig.hooks?.enabled) warnings.push('Cursor hooks are not enabled in .aafe/config.json');
  if (hasProjectSkills && !skillIndex) warnings.push('project-skills/ exists but .aafe/runtime/skill-index.md is missing; project knowledge has no generated router');
  const projectKnowledgeEnabled = projectConfig.projectKnowledge?.enabled !== false;
  const projectEntry = projectConfig.projectKnowledge?.entry ?? '.aafe/runtime/project.md';
  const projectSkillsPath = projectConfig.projectKnowledge?.skillsPath ?? '.aafe/runtime/project-skills';
  if (projectKnowledgeEnabled && !(await exists(path.join(root, projectEntry)))) {
    warnings.push(`${projectEntry} is missing; run aafe init or aafe update to seed project-owned knowledge entry`);
  }
  if (projectKnowledgeEnabled && !(await isDirectory(path.join(root, projectSkillsPath)))) {
    warnings.push(`${projectSkillsPath}/ is missing; run aafe init or aafe update to seed project-skills`);
  }
  const acceptanceSkillFile = projectConfig.acceptance?.skill ?? '.aafe/runtime/project-skills/acceptance/SKILL.md';
  const hasAcceptanceSkill = await exists(path.join(root, acceptanceSkillFile));
  if (config && !projectConfig.acceptance) {
    warnings.push('acceptance gate config is missing in .aafe/config.json; run aafe update to enable project-over-public precedence and dedupeVerification');
  }
  if (hasAcceptanceSkill && projectConfig.acceptance?.precedence === 'public') {
    warnings.push(`${acceptanceSkillFile} exists but acceptance.precedence is "public"; set acceptance.precedence to "project-over-public" so project conditions override public rules`);
  }
  if (projectConfig.acceptance?.dedupeVerification === false) {
    warnings.push('acceptance.dedupeVerification is disabled; duplicate verification runs may occur');
  }
  if (skillIndex && !skillIndex.includes('On-demand project skill loading')) warnings.push('.aafe/runtime/skill-index.md does not look like the index-on-demand router');
  const cursorNativeSkill = await safeRead(cursorLayout.layered
    ? path.join(cursorLayout.paths.skillsDir, 'aafe-runtime', 'SKILL.md')
    : path.join(root, '.cursor/skills/aafe-runtime/SKILL.md'));
  if (projectConfig.editors?.includes('cursor') && !cursorSkillRouter) warnings.push('Cursor skill router rule is missing; Cursor may not automatically enter project skill index');
  if (projectConfig.editors?.includes('cursor') && cursorNativeSkill && !cursorNativeSkill.startsWith('---\nname:')) warnings.push('Cursor native skill entry lacks standard SKILL.md frontmatter');
  if (projectConfig.editors?.includes('cursor') && cursorSkillRouter && !cursorSkillRouter.includes('alwaysApply: true')) warnings.push('Cursor skill router is not alwaysApply; project skill index may not auto-load');
  if (cursorSkillCopies.length) warnings.push('.cursor/skills contains non-ENTRY skill copies (' + cursorSkillCopies.join(', ') + '); keep project knowledge only in .aafe/runtime');
  if (cursorLayout.layered && (await exists(path.join(root, '.cursor')))) {
    warnings.push('install-dir .cursor still exists; editor adapters should live at workspace root. Run aafe update --migrate-editors.');
  }
  if (cursorLayout.layered && (await exists(path.join(root, '.codebuddy')))) {
    warnings.push('install-dir .codebuddy still exists; migrate/merge it to workspace root layered config.');
  }
  if (cursorLayout.layered && projectConfig.workspace?.hasWorkspaceRootAiAgent !== false) {
    const workspaceRoot = cursorLayout.workspaceRoot;
    if (await isDirectory(path.join(workspaceRoot, '.aafe/runtime'))) {
      warnings.push('workspace root contains .aafe/runtime; keep runtime knowledge in install dir to avoid monorepo pollution.');
    }
    if (await isDirectory(path.join(workspaceRoot, '.aafe/docs'))) {
      warnings.push('workspace root contains .aafe/docs; keep module docs in install dir unless this repo intentionally shares root docs.');
    }
  }
  if (projectConfig.workspace?.layeredEditors && !cursorLayout.layered) {
    warnings.push('workspace.layeredEditors is configured but moduleName is missing; rerun aafe update with --module-name');
  }
  if (sessionStartHook && (sessionStartHook.includes('<AAFE_RUNTIME>') || sessionStartHook.includes('runtime/engine.md') || sessionStartHook.includes('runtime/router.yaml') || sessionStartHook.includes('runtime/gates.yaml'))) warnings.push('sessionStart hook still injects runtime file contents; use short AAFE_SKILL_ROUTER context instead');
  if (projectConfig.projectKnowledge && projectConfig.projectKnowledge.loadMode !== 'index-on-demand') warnings.push('projectKnowledge.loadMode should be index-on-demand');
  if ((projectConfig.editors?.length ?? 0) > 1 && projectConfig.projectKnowledge?.loadMode !== 'index-on-demand') warnings.push('multiple editors are enabled but projectKnowledge.loadMode is not index-on-demand');
  if (config && !config.includes('"analyze"')) warnings.push('analyze config block is missing in .aafe/config.json; run aafe update to add output/llm defaults');
  if (projectConfig.e2e) {
    warnings.push('legacy internal e2e block still exists in .aafe/config.json; run `aafe update` to clean up (all E2E lives in standalone bklog-e2e via .aafe.config.json)');
  }
  if (skillIndex && !skillIndex.includes('architecture-on-demand')) warnings.push('.aafe/runtime/skill-index.md does not mention architecture-on-demand loading');
  if (skillIndex && !skillIndex.includes('workflow-mode')) warnings.push('.aafe/runtime/skill-index.md does not mention workflow-mode; run aafe update');
  if (projectConfig.sdd?.enabled === true) {
    if (projectConfig.sdd.schema && projectConfig.sdd.schema !== 'spec-driven') {
      warnings.push(`sdd.schema "${projectConfig.sdd.schema}" is not supported by the core runtime; use "spec-driven"`);
    }
    const sddRoot = path.resolve(root, projectConfig.sdd.root ?? '.aafe/sdd');
    if (sddRoot !== root && !sddRoot.startsWith(`${path.resolve(root)}${path.sep}`)) {
      warnings.push('sdd.root must stay inside the project root');
    }
    if (skillIndex && !skillIndex.includes('.aafe/runtime/sdd/SKILL.md')) {
      warnings.push('.aafe/runtime/skill-index.md does not mention the SDD source of truth; run aafe update');
    }
  }
  if (skillIndex && /npx uitest|@aafe\/ai-test/.test(skillIndex) && !skillIndex.includes('Do not install or run')) {
    warnings.push('.aafe/runtime/skill-index.md still points at uitest; run aafe update so PR E2E uses aafe test --pr');
  }
  const uitestLeftovers = await collectUitestAdapterChanges(root);
  if (uitestLeftovers.length) {
    warnings.push(`leftover uitest Cursor adapters (${uitestLeftovers.map((item) => item.from).join(', ')}); run aafe migrate. Do not install uitest — use aafe test --pr`);
  }
  const analyzeOutput = projectConfig.analyze?.output ?? projectConfig.analyze?.docsOut ?? '.aafe/analyze';
  const analyzeAbs = path.join(root, analyzeOutput);
  if (await exists(analyzeAbs) && !(await exists(path.join(analyzeAbs, 'manifest.json')))) {
    warnings.push(`${analyzeOutput} exists but manifest.json is missing; re-run aafe analyze`);
  }
  if (await exists(path.join(analyzeAbs, 'modules', 'index.json'))) {
    try {
      const modulesIndex = JSON.parse(await readFile(path.join(analyzeAbs, 'modules', 'index.json'), 'utf8'));
      const moduleCount = Array.isArray(modulesIndex?.modules) ? modulesIndex.modules.length : 0;
      if (moduleCount === 0) {
        warnings.push(
          `${analyzeOutput}/modules/index.json has 0 modules; aafe test --diff cannot map changes. Re-run aafe analyze --force after fixing excludes (e.g. ignore .babelcache).`
        );
      }
    } catch {
      warnings.push(`${analyzeOutput}/modules/index.json is unreadable; re-run aafe analyze`);
    }
  }
  if (await exists(path.join(analyzeAbs, 'knowledge', 'repository', 'json', 'files.json'))) {
    try {
      const filesDoc = JSON.parse(await readFile(path.join(analyzeAbs, 'knowledge', 'repository', 'json', 'files.json'), 'utf8'));
      const files = Array.isArray(filesDoc?.files) ? filesDoc.files : [];
      const babelcache = files.filter((file) => typeof file?.path === 'string' && file.path.includes('.babelcache')).length;
      if (files.length > 0 && babelcache / files.length > 0.5) {
        warnings.push(
          `${analyzeOutput} repository files look polluted (${babelcache}/${files.length} under .babelcache); re-run aafe analyze --force with updated excludes`
        );
      }
    } catch {
      // ignore unreadable files index
    }
  }

  warnings.push(...await checkAgentPlatform(root, projectConfig));

  return {
    status: missing.length ? 'fail' : warnings.length ? 'warn' : 'pass',
    missing,
    warnings
  };
}

/**
 * The agent platform is only usable when every capability the planner can ask
 * for resolves to an enabled agent with a known provider, so check that rather
 * than just the file's presence.
 */
async function checkAgentPlatform(root, projectConfig) {
  const warnings = [];
  if (!(await exists(path.join(root, AGENTS_CONFIG_FILE)))) {
    warnings.push(`${AGENTS_CONFIG_FILE} is missing; run aafe init or aafe update to seed agent wiring`);
  }

  const { config, warnings: configWarnings } = await loadAgentsConfig(root, projectConfig);
  warnings.push(...configWarnings.map((warning) => `${AGENTS_CONFIG_FILE}: ${warning}`));

  // Resolve without the IDE fallback: it can serve anything, so leaving it on
  // here would mask a capability the project meant to wire up itself.
  const registry = createRegistryFromConfig(config.agents);
  const knownProviders = new Set(['local', 'http', 'cli', 'mcp', 'ide', 'cursor']);
  for (const agent of registry.list()) {
    if (!knownProviders.has(agent.provider)) {
      warnings.push(`agent "${agent.id}" uses unknown provider "${agent.provider}"`);
    }
    if (agent.provider === 'http' && !config.policies.allowNetwork) {
      warnings.push(`agent "${agent.id}" is an http agent but policies.allowNetwork is false`);
    }
  }

  for (const capability of REQUIRED_CAPABILITIES) {
    const { agent, reason } = registry.resolveCapability(capability);
    if (agent) continue;
    warnings.push(config.ideAgent?.enabled
      ? `capability "${capability}" has no configured agent (${reason}); it will be handed to the IDE agent`
      : `capability "${capability}" cannot be resolved (${reason}) and ideAgent.enabled is false`);
  }

  if (config.agent?.manager?.enabled === true) {
    if (config.agent.mode !== 'cloud') {
      warnings.push('agent.manager.enabled requires agent.mode "cloud"; managed tasks never share a local workspace');
    }
    if (!config.agent.repository) {
      warnings.push('agent.manager.enabled requires agent.repository for Cursor Cloud');
    }
    if (config.agent.manager.validateProjectRuntime !== false) {
      const readiness = await inspectCloudProjectReadiness(root, { projectConfig });
      if (!readiness.ready) {
        warnings.push(`Cursor Cloud cannot directly load project Rules/Skills: ${readiness.reason}`);
      }
    }
  }
  return warnings;
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function safeRead(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

async function isDirectory(filePath) {
  try {
    return (await stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

async function listCursorSkillCopies(root, moduleName = null) {
  const skillsDir = moduleName
    ? path.join(root, '.cursor', 'skills', moduleName)
    : path.join(root, '.cursor/skills');
  try {
    const entries = await readdir(skillsDir, { withFileTypes: true });
    return entries
      .map((entry) => entry.name)
      .filter((name) => !['ENTRY.md', 'aafe-runtime', 'aafe-test-from-pr', '.DS_Store'].includes(name));
  } catch {
    return [];
  }
}

function parseJson(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function isWorkspaceRootEditorPath(rel) {
  return rel.startsWith('.cursor')
    || rel.startsWith('.codebuddy')
    || rel.startsWith('.codex')
    || rel.startsWith('.trace')
    || rel.startsWith('.vscode');
}
