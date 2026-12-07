import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { bootstrapProject } from './bootstrap.js';
import { detectProject } from './detect.js';
import { doctorProject } from './doctor.js';
import { syncKnowledgeArtifacts } from './knowledge.js';
import { runMigrations } from './migrate.js';
import { executeAnalyze } from './analyze.js';
import { runMergeUpgrade } from './mergeUpgrade.js';
import { prepareWorkspaceLayoutForCommand, prepareTapdConfigForCommand, prepareSubmitConfigForCommand, prepareWorkflowModeConfigForCommand, prepareAgentModeConfigForCommand, prepareE2eConfigForCommand, prepareForceAnalyzeForCommand } from './prompts.js';
import { resolveWorkspaceLayout } from './workspace.js';

const execFileAsync = promisify(execFile);
const packageJsonUrl = new URL('../../package.json', import.meta.url);

export async function runUpdateCommand(args = []) {
  const options = parseUpdateOptions(args);
  const manifest = JSON.parse(await readFile(packageJsonUrl, 'utf8'));
  const packageName = options.packageName ?? manifest.name;
  const currentVersion = manifest.version;

  if (options.upgradePackage) {
    await runPackageUpgradeUpdate({ ...options, packageName, currentVersion });
    return;
  }

  await updateCurrentProjectFromInstalledRuntime({ ...options, packageName, currentVersion });
}

async function updateCurrentProjectFromInstalledRuntime(options) {
  const updateOptions = {
    yes: true,
    sync: true,
    force: true,
    preserveMemory: true,
    editors: options.editors,
    sddEnabled: options.sddEnabled,
    sddRoot: options.sddRoot,
    sddSchema: options.sddSchema,
    sddApprovalRequired: options.sddApprovalRequired
  };
  const forceAnalyze = await prepareForceAnalyzeForCommand({
    analyze: options.analyze,
    yes: options.yes,
    dryRun: options.dryRun
  });

  if (options.dryRun) {
    console.log(JSON.stringify({
      status: 'pass',
      updated: false,
      dryRun: true,
      mode: 'project-runtime',
      migration: await runMigrations(process.cwd(), { dryRun: true }),
      mergeUpgrade: options.mergeUpgrade === false
        ? { status: 'skipped', reason: 'disabled-by-flag', changedCount: 0, actions: [] }
        : await runMergeUpgrade(process.cwd(), { phase: 'all', dryRun: true }),
      package: options.packageName,
      currentVersion: options.currentVersion,
      command: 'aafe update',
      planned: {
        refreshGeneratedRuntime: true,
        refreshSkillIndex: true,
        refreshEditorAdapters: true,
        refreshProjectKnowledgeConfig: true,
        refreshSubmitCliConfig: true,
        initializeE2eDev: true,
        forceGeneratedFiles: true,
        preserveProjectKnowledge: true,
        preserveMemory: true,
        idempotentWrites: true,
        submitCli: options.submitCli ?? null,
        workflowMode: options.workflowMode ?? null,
        agentMode: options.agentMode ?? null,
        agentManager: options.agentManager ?? null,
        maxConcurrentTasks: options.maxConcurrentTasks ?? null,
        taskOutput: options.taskOutput ?? null,
        sddEnabled: options.sddEnabled ?? null,
        sddRoot: options.sddRoot ?? null,
        sddSchema: options.sddSchema ?? null,
        cursorRuntime: options.cursorRuntime ?? null,
        cursorModel: options.cursorModel ?? null,
        cursorApiKeyEnv: options.cursorApiKeyEnv ?? null,
        mcpConfig: options.mcpConfig ?? null,
        mcpSettingSources: options.mcpSettingSources ?? null,
        mcpEnabled: options.mcpEnabled ?? null,
        e2e: options.e2e ?? null,
        forceAnalyze
      },
      preserved: ['.aafe/runtime/project.md', '.aafe/runtime/project-skills/**', '.aafe/runtime/rules/**', '.aafe/memory/**'],
      summary: forceAnalyze
        ? 'Would refresh generated .aafe/runtime runtime, migrate leftover files, and force-run analyze (overwrite facts and migrate older analyze output). Project-owned knowledge would be preserved.'
        : 'Would refresh generated .aafe/runtime runtime, Skill Index On-Demand router, editor adapters and projectKnowledge config from the currently installed aafe package without reinstalling the package. Project-owned knowledge would be preserved.'
    }, null, 2));
    return;
  }

  const installRoot = process.cwd();
  const configured = await readProjectConfig(installRoot);
  const detection = await detectProject(installRoot);
  // update defaults to non-interactive; --submit-cli= can still patch submit config
  const nonInteractiveOptions = {
    ...options,
    yes: options.interactive ? false : true,
    nonInteractive: options.interactive ? false : true
  };
  const workspaceLayout = await prepareWorkspaceLayoutForCommand(
    await resolveWorkspaceLayout(installRoot, resolveEditors(options, configured, detection)),
    nonInteractiveOptions,
    configured
  );
  const tapdConfig = await prepareTapdConfigForCommand(nonInteractiveOptions, configured);
  const submitConfig = await prepareSubmitConfigForCommand(nonInteractiveOptions, configured);
  const workflowModeConfig = await prepareWorkflowModeConfigForCommand(nonInteractiveOptions, configured);
  const agentModeConfig = await prepareAgentModeConfigForCommand(nonInteractiveOptions, configured);
  const e2eConfig = await prepareE2eConfigForCommand({
    ...nonInteractiveOptions,
    promptE2e: options.interactive === true
      || (process.stdin.isTTY && configured.e2e?.enabled == null && options.e2e == null)
  }, configured, { root: installRoot });
  const effectiveDetection = {
    ...detection,
    editors: resolveEditors(options, configured, detection)
  };
  const { migration, globalGuide } = await bootstrapProject(installRoot, effectiveDetection, {
    ...updateOptions,
    workspaceLayout,
    tapdConfig,
    submitConfig,
    workflowModeConfig,
    agentModeConfig,
    e2eConfig,
    globalGuide: options.globalGuide
  });
  const preMergeUpgrade = options.mergeUpgrade === false
    ? null
    : await runMergeUpgrade(installRoot, { phase: 'pre-analyze', dryRun: false });
  const analyze = forceAnalyze
    ? await executeAnalyze(installRoot, [
      '--force',
      ...(options.yes ? ['--yes'] : []),
      ...(options.globalGuide === false ? ['--no-global-guide'] : [])
    ])
    : { ran: false, force: false };
  const postMergeUpgrade = options.mergeUpgrade === false
    ? null
    : await runMergeUpgrade(installRoot, { phase: 'post-analyze', dryRun: false });
  const mergeUpgrade = options.mergeUpgrade === false
    ? { status: 'skipped', reason: 'disabled-by-flag', changedCount: 0, actions: [], warnings: [] }
    : combineMergeUpgradeReports(preMergeUpgrade, postMergeUpgrade);
  const knowledge = options.knowledge === false ? null : await syncKnowledgeArtifacts(installRoot, {
    architectureDocs: options.architectureDocs,
    knowledgeDocs: options.knowledgeDocs
  });
  const doctor = await doctorProject(installRoot);

  console.log(JSON.stringify({
    status: doctor.status === 'fail' ? 'fail' : 'pass',
    updated: true,
    mode: 'project-runtime',
    package: options.packageName,
    currentVersion: options.currentVersion,
    preserved: ['.aafe/runtime/project.md', '.aafe/runtime/project-skills/**', '.aafe/runtime/rules/**', '.aafe/memory/**'],
    migration,
    mergeUpgrade,
    globalGuide,
    analyze: forceAnalyze
      ? {
        ran: true,
        force: true,
        output: analyze.output,
        persist: summarizeAnalyzePersist(analyze.persist),
        summary: analyze.summary
      }
      : analyze,
    knowledge,
    doctor,
    summary: forceAnalyze
      ? 'Refreshed generated .aafe/runtime runtime, force-ran analyze (overwrite facts and migrate older analyze output), and preserved project-owned knowledge.'
      : 'Refreshed generated .aafe/runtime runtime, Skill Index On-Demand router, editor adapters and projectKnowledge config from the currently installed aafe package. Project-owned knowledge was preserved.'
  }, null, 2));

  if (doctor.status === 'fail') process.exitCode = 1;
}

async function runPackageUpgradeUpdate(options) {
  const latestVersion = options.latestVersion ?? await fetchLatestVersion(options.packageName, options);
  const installTarget = `${options.packageName}@${latestVersion}`;
  const needsUpdate = compareVersions(latestVersion, options.currentVersion) > 0;
  const syncCommand = buildSyncCommand(options);

  if (!needsUpdate && !options.force) {
    const synced = options.dryRun ? false : await syncCurrentProject(options);
    console.log(JSON.stringify({
      status: 'pass',
      updated: false,
      dryRun: options.dryRun,
      synced,
      package: options.packageName,
      currentVersion: options.currentVersion,
      latestVersion,
      syncCommand,
      summary: 'Already on the latest version'
    }, null, 2));
    return;
  }

  const installCommand = buildInstallCommand(installTarget, options);
  if (options.dryRun) {
    console.log(JSON.stringify({
      status: 'pass',
      updated: false,
      dryRun: true,
      mode: 'package-upgrade',
      package: options.packageName,
      currentVersion: options.currentVersion,
      latestVersion,
      command: [installCommand.bin, ...installCommand.args].join(' '),
      syncCommand
    }, null, 2));
    return;
  }

  await runCommand(installCommand.bin, installCommand.args);
  const synced = await syncCurrentProject(options, { useInstalledCli: true });
  console.log(JSON.stringify({
    status: 'pass',
    updated: true,
    synced,
    mode: 'package-upgrade',
    package: options.packageName,
    previousVersion: options.currentVersion,
    latestVersion,
    summary: `Installed ${installTarget}`
  }, null, 2));
}

export function parseUpdateOptions(args) {
  const options = {
    packageManager: 'npm',
    force: args.includes('--force'),
    dryRun: args.includes('--dry-run'),
    yes: args.includes('--yes') || args.includes('-y'),
    sync: !args.includes('--no-sync'),
    syncForce: args.includes('--sync-force'),
    upgradePackage: args.includes('--upgrade-package') || args.includes('--global')
  };

  for (const arg of args) {
    if (arg.startsWith('--package=')) options.packageName = arg.slice('--package='.length);
    if (arg.startsWith('--latest=')) options.latestVersion = arg.slice('--latest='.length);
    if (arg.startsWith('--package-manager=')) options.packageManager = arg.slice('--package-manager='.length);
    if (arg.startsWith('--registry=')) options.registry = arg.slice('--registry='.length);
    if (arg.startsWith('--editors=')) options.editors = arg.slice('--editors='.length);
    if (arg.startsWith('--architecture-docs=')) options.architectureDocs = arg.slice('--architecture-docs='.length);
    if (arg.startsWith('--knowledge-docs=')) options.knowledgeDocs = arg.slice('--knowledge-docs='.length);
    if (arg === '--no-knowledge') options.knowledge = false;
    if (arg.startsWith('--module-name=')) options.moduleName = arg.slice('--module-name='.length);
    if (arg === '--migrate-cursor' || arg === '--migrate-editors') options.migrateInstallEditors = true;
    if (arg === '--no-migrate-cursor' || arg === '--no-migrate-editors') options.migrateInstallEditors = false;
    if (arg.startsWith('--submit-cli=')) options.submitCli = arg.slice('--submit-cli='.length);
    if (arg.startsWith('--workflow-mode=')) options.workflowMode = arg.slice('--workflow-mode='.length);
    if (arg.startsWith('--agent-mode=')) options.agentMode = arg.slice('--agent-mode='.length);
    if (arg === '--agent-mode') options.agentMode = true;
    if (arg === '--no-agent-mode') options.agentMode = false;
    if (arg.startsWith('--agent-manager=')) options.agentManager = arg.slice('--agent-manager='.length);
    if (arg === '--agent-manager') options.agentManager = true;
    if (arg === '--no-agent-manager') options.agentManager = false;
    if (arg.startsWith('--max-concurrent-tasks=')) options.maxConcurrentTasks = Number.parseInt(arg.slice('--max-concurrent-tasks='.length), 10);
    if (arg.startsWith('--task-output=')) options.taskOutput = arg.slice('--task-output='.length);
    if (arg === '--no-agent-readiness-check') options.validateProjectRuntime = false;
    if (arg === '--no-agent-recovery') options.recoverOnStart = false;
    if (arg === '--sdd') options.sddEnabled = true;
    if (arg === '--no-sdd') options.sddEnabled = false;
    if (arg.startsWith('--sdd-root=')) options.sddRoot = arg.slice('--sdd-root='.length);
    if (arg.startsWith('--sdd-schema=')) options.sddSchema = arg.slice('--sdd-schema='.length);
    if (arg === '--no-sdd-approval') options.sddApprovalRequired = false;
    if (arg.startsWith('--cursor-api-key-env=')) options.cursorApiKeyEnv = arg.slice('--cursor-api-key-env='.length);
    if (arg.startsWith('--cursor-model=')) options.cursorModel = arg.slice('--cursor-model='.length);
    if (arg.startsWith('--cursor-runtime=')) options.cursorRuntime = arg.slice('--cursor-runtime='.length);
    if (arg.startsWith('--cursor-repository=')) options.cursorRepository = arg.slice('--cursor-repository='.length);
    if (arg.startsWith('--mcp-config=')) options.mcpConfig = arg.slice('--mcp-config='.length);
    if (arg.startsWith('--mcp-setting-sources=')) options.mcpSettingSources = arg.slice('--mcp-setting-sources='.length);
    if (arg === '--no-mcp') options.mcpEnabled = false;
    if (arg === '--interactive') options.interactive = true;
    if (arg === '--e2e') options.e2e = true;
    if (arg === '--no-e2e') options.e2e = false;
    if (arg === '--install-playwright') options.installPlaywright = true;
    if (arg === '--analyze' || arg === '--force-analyze') options.analyze = true;
    if (arg === '--no-analyze') options.analyze = false;
    if (arg === '--no-global-guide') options.globalGuide = false;
    if (arg === '--no-merge-upgrade') options.mergeUpgrade = false;
    if (arg === '--merge-upgrade') options.mergeUpgrade = true;
  }

  return options;
}

function combineMergeUpgradeReports(pre, post) {
  const actions = [...(pre?.actions ?? []), ...(post?.actions ?? [])];
  const warnings = [...(pre?.warnings ?? []), ...(post?.warnings ?? [])];
  return {
    status: 'pass',
    activeStack: post?.activeStack ?? pre?.activeStack ?? null,
    backupDir: pre?.backupDir ?? post?.backupDir ?? null,
    changedCount: actions.length,
    actions,
    warnings,
    summary: actions.length === 0
      ? '当前项目 AAFE 知识与配置已与最新技术栈和主入口对齐，无需合并升级。'
      : `已完成 ${actions.length} 项合并升级调整。`
  };
}

function summarizeAnalyzePersist(persist) {
  if (!persist || persist.skipped) return persist ?? null;
  return {
    mode: persist.mode,
    output: persist.output,
    forceMigration: persist.forceMigration ?? null
  };
}

async function readProjectConfig(root) {
  try {
    return JSON.parse(await readFile(pathToFileURL(`${root.endsWith('/') ? root : `${root}/`}.aafe/config.json`), 'utf8'));
  } catch {
    return {};
  }
}

function resolveEditors(options, config, detection) {
  let editors;
  if (options.editors) {
    editors = String(options.editors).split(',').map((item) => item.trim()).filter(Boolean);
  } else if (Array.isArray(config.editors) && config.editors.length) {
    editors = [...config.editors];
  } else {
    editors = detection.editors;
  }
  // Always merge auto-detected agent environments (Hermes/OpenClaw) into the
  // resolved editor list, regardless of config. This ensures AAFE adapters for
  // agent runtimes are generated even when .aafe/config.json pins a specific
  // editor (e.g. cursor). Detection is additive — it never removes editors.
  if (Array.isArray(detection.editors)) {
    for (const e of detection.editors) {
      if (!editors.includes(e)) editors.push(e);
    }
  }
  return editors;
}

async function syncCurrentProject(options, syncOptions = {}) {
  if (!options.sync) return false;
  if (syncOptions.useInstalledCli) {
    const args = ['update'];
    if (options.analyze === false) args.push('--no-analyze');
    if (options.analyze === true) args.push('--analyze');
    if (options.yes) args.push('--yes');
    await runCommand(process.platform === 'win32' ? 'aafe.cmd' : 'aafe', args);
    return true;
  }
  const detection = await detectProject(process.cwd());
  await bootstrapProject(process.cwd(), detection, {
    yes: true,
    sync: true,
    force: true,
    preserveMemory: true
  });
  return true;
}

function buildSyncCommand(options) {
  if (!options.sync) return '';
  return options.syncForce ? 'aafe update --force' : 'aafe update';
}

async function fetchLatestVersion(packageName, options) {
  const args = ['view', packageName, 'version', '--json'];
  if (options.registry) args.push('--registry', options.registry);
  const { stdout } = await execFileAsync(options.packageManager, args);
  const value = stdout.trim();
  if (!value) throw new Error(`Unable to resolve latest version for ${packageName}`);
  try {
    return JSON.parse(value);
  } catch {
    return value.replace(/^[']|[']$/g, '').replace(/^["]|["]$/g, '');
  }
}

function buildInstallCommand(installTarget, options) {
  if (options.packageManager === 'pnpm') {
    const args = ['add', '-g', installTarget];
    if (options.registry) args.push('--registry', options.registry);
    return { bin: 'pnpm', args };
  }
  if (options.packageManager === 'yarn') {
    const args = ['global', 'add', installTarget];
    if (options.registry) args.push('--registry', options.registry);
    return { bin: 'yarn', args };
  }
  if (options.packageManager === 'bun') {
    const args = ['add', '-g', installTarget];
    if (options.registry) args.push('--registry', options.registry);
    return { bin: 'bun', args };
  }
  const args = ['install', '-g', installTarget];
  if (options.registry) args.push('--registry', options.registry);
  return { bin: 'npm', args };
}

function runCommand(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${bin} ${args.join(' ')} failed with exit code ${code}`));
    });
  });
}

function compareVersions(a, b) {
  const left = normalizeVersion(a);
  const right = normalizeVersion(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] > right[index]) return 1;
    if (left[index] < right[index]) return -1;
  }
  return 0;
}

function normalizeVersion(version) {
  const [major = 0, minor = 0, patch = 0] = String(version)
    .replace(/^v/, '')
    .split('-')[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  return [major, minor, patch];
}
