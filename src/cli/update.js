import { execFile, spawn } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { bootstrapProject } from './bootstrap.js';
import { detectProject } from './detect.js';
import { doctorProject } from './doctor.js';
import { syncKnowledgeArtifacts } from './knowledge.js';
import { runMigrations } from './migrate.js';
import { executeAnalyze } from './analyze.js';
import { runMergeUpgrade } from './mergeUpgrade.js';
import { prepareWorkspaceLayoutForCommand, prepareTapdConfigForCommand, prepareSubmitConfigForCommand, prepareWorkflowModeConfigForCommand, prepareAgentModeConfigForCommand, prepareForceAnalyzeForCommand } from './prompts.js';
import { resolveWorkspaceLayout } from './workspace.js';

const execFileAsync = promisify(execFile);
const packageJsonUrl = new URL('../../package.json', import.meta.url);
export const AGENTS_UPDATE_MAX_AGE_DAYS = 7;

export async function runUpdateCommand(args = []) {
  const options = parseUpdateOptions(args);
  const manifest = JSON.parse(await readFile(packageJsonUrl, 'utf8'));
  const packageName = options.packageName ?? manifest.name;
  const currentVersion = manifest.version;

  if (options.upgradePackage) {
    await runPackageUpgradeUpdate({ ...options, packageName, currentVersion });
    return;
  }

  const { _workspaceLayout, ...report } = await updateCurrentProjectFromInstalledRuntime({ ...options, packageName, currentVersion });
  if (report.status === 'pass' && !options.dryRun) {
    await updateConfigLastUpdateTime(process.cwd(), { currentVersion });
  }
  console.log(JSON.stringify(report, null, 2));
  if (report.status === 'fail') process.exitCode = 1;
}

export async function runUpdateAiCommand(args = []) {
  const options = parseUpdateAiOptions(args);
  const manifest = JSON.parse(await readFile(packageJsonUrl, 'utf8'));
  const packageName = options.packageName ?? manifest.name;
  const currentVersion = manifest.version;
  const installRoot = options.root ? path.resolve(options.root) : process.cwd();

  if (options.checkOnly) {
    const checkReport = await checkAgentsUpdateStatus(installRoot, {
      ...options,
      packageName,
      currentVersion
    });
    console.log(JSON.stringify(checkReport, null, 2));
    return;
  }

  const report = await updateCurrentProjectFromInstalledRuntime({
    ...options,
    root: installRoot,
    packageName,
    currentVersion,
    commandName: 'aafe update-ai'
  });

  const timestamp = options.timestamp ?? formatAgentsUpdateDate(new Date());
  const configUpdate = options.updateTimestamp === false || report.status === 'fail'
    ? { updated: false, skipped: true, reason: report.status === 'fail' ? 'update-failed' : 'disabled-by-flag', file: null, lastUpdateTime: null }
    : await updateConfigLastUpdateTime(installRoot, {
      timestamp,
      currentVersion,
      configFile: options.configFile,
      dryRun: options.dryRun
    });

  const moduleLabel = resolveAgentsModuleLabel(installRoot, report._workspaceLayout);
  const completionMessage = `${moduleLabel} 已经完成AGENTS更新`;
  const { _workspaceLayout, ...publicReport } = report;

  const finalReport = {
    ...publicReport,
    command: 'aafe update-ai',
    nonInteractiveDefaults: true,
    configUpdate,
    lastUpdateTime: configUpdate.lastUpdateTime ?? null,
    completionMessage
  };
  console.log(JSON.stringify(finalReport, null, 2));
  if (finalReport.status === 'fail') process.exitCode = 1;
}

async function updateCurrentProjectFromInstalledRuntime(options) {
  const installRoot = options.root ? path.resolve(options.root) : process.cwd();
  const updateOptions = {
    yes: true,
    sync: true,
    force: true,
    preserveMemory: true,
    restoreMemory: options.restoreMemory,
    autoUpdate: options.autoUpdate,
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
    const configured = await readProjectConfig(installRoot);
    const detection = await detectProject(installRoot);
    const workspaceLayout = await resolveWorkspaceLayout(installRoot, resolveEditors(options, configured, detection));
    return {
      status: 'pass',
      updated: false,
      dryRun: true,
      mode: 'project-runtime',
      migration: await runMigrations(installRoot, { dryRun: true }),
      mergeUpgrade: options.mergeUpgrade === false
        ? { status: 'skipped', reason: 'disabled-by-flag', changedCount: 0, actions: [] }
        : await runMergeUpgrade(installRoot, { phase: 'all', dryRun: true }),
      package: options.packageName,
      currentVersion: options.currentVersion,
      command: options.commandName ?? 'aafe update',
      planned: {
        refreshGeneratedRuntime: true,
        refreshSkillIndex: true,
        refreshEditorAdapters: true,
        refreshProjectKnowledgeConfig: true,
        refreshSubmitCliConfig: true,
        cleanupLegacyE2e: true,
        forceGeneratedFiles: true,
        preserveProjectKnowledge: true,
        preserveMemory: true,
        restoreMemory: Boolean(options.restoreMemory),
        autoUpdate: options.autoUpdate ?? configured.upgrade?.autoUpdate ?? false,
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
        forceAnalyze
      },
      preserved: ['.aafe/runtime/project.md', '.aafe/runtime/project-skills/**', '.aafe/runtime/rules/**', '.aafe/memory/**'],
      summary: forceAnalyze
        ? 'Would refresh generated .aafe/runtime runtime, migrate leftover files, and force-run analyze (overwrite facts and migrate older analyze output). Project-owned knowledge would be preserved.'
        : 'Would refresh generated .aafe/runtime runtime, Skill Index On-Demand router, editor adapters and projectKnowledge config from the currently installed aafe package without reinstalling the package. Project-owned knowledge would be preserved.',
      _workspaceLayout: workspaceLayout
    };
  }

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

  return {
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
      : 'Refreshed generated .aafe/runtime runtime, Skill Index On-Demand router, editor adapters and projectKnowledge config from the currently installed aafe package. Project-owned knowledge was preserved.',
    _workspaceLayout: workspaceLayout
  };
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
    if (arg === '--project-acceptance') options.acceptanceEnabled = true;
    if (arg === '--no-project-acceptance') options.acceptanceEnabled = false;
    if (arg.startsWith('--acceptance-precedence=')) options.acceptancePrecedence = arg.slice('--acceptance-precedence='.length);
    if (arg === '--dedupe-verification') options.dedupeVerification = true;
    if (arg === '--no-dedupe-verification') options.dedupeVerification = false;
    if (arg.startsWith('--cursor-api-key-env=')) options.cursorApiKeyEnv = arg.slice('--cursor-api-key-env='.length);
    if (arg.startsWith('--cursor-model=')) options.cursorModel = arg.slice('--cursor-model='.length);
    if (arg.startsWith('--cursor-runtime=')) options.cursorRuntime = arg.slice('--cursor-runtime='.length);
    if (arg.startsWith('--cursor-repository=')) options.cursorRepository = arg.slice('--cursor-repository='.length);
    if (arg.startsWith('--mcp-config=')) options.mcpConfig = arg.slice('--mcp-config='.length);
    if (arg.startsWith('--mcp-setting-sources=')) options.mcpSettingSources = arg.slice('--mcp-setting-sources='.length);
    if (arg === '--no-mcp') options.mcpEnabled = false;
    if (arg === '--interactive') options.interactive = true;
    if (arg === '--auto-update') options.autoUpdate = true;
    if (arg === '--no-auto-update') options.autoUpdate = false;
    if (arg === '--restore-memory') options.restoreMemory = true;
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

export function parseUpdateAiOptions(args = []) {
  const base = parseUpdateOptions(args);
  const options = {
    ...base,
    yes: true,
    nonInteractive: true,
    interactive: false,
    upgradePackage: false,
    updateTimestamp: !args.includes('--no-timestamp') && !args.includes('--no-agents-timestamp'),
    checkOnly: args.includes('--check'),
    configFile: '.aafe/config.json',
    maxAgeDays: AGENTS_UPDATE_MAX_AGE_DAYS
  };

  for (const arg of args) {
    if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length);
    if (arg.startsWith('--config-file=')) options.configFile = arg.slice('--config-file='.length);
    if (arg.startsWith('--timestamp=')) options.timestamp = arg.slice('--timestamp='.length);
    if (arg.startsWith('--max-age-days=')) {
      const parsed = Number.parseInt(arg.slice('--max-age-days='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) options.maxAgeDays = parsed;
    }
  }

  return options;
}

export function formatAgentsUpdateDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isAgentsUpdateDue(lastUpdateTime, { now = new Date(), maxAgeDays = AGENTS_UPDATE_MAX_AGE_DAYS } = {}) {
  if (!lastUpdateTime || /^never|none|uninitialized|待更新|未初始化$/i.test(String(lastUpdateTime).trim())) {
    return { due: true, reason: 'missing', ageDays: null };
  }
  const parsedMs = Date.parse(String(lastUpdateTime).trim());
  if (!Number.isFinite(parsedMs)) {
    return { due: true, reason: 'invalid-date', ageDays: null };
  }
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const ageDays = Math.max(0, Math.floor((nowMs - parsedMs) / 86_400_000));
  return {
    due: ageDays >= maxAgeDays,
    reason: ageDays >= maxAgeDays ? 'expired' : 'fresh',
    ageDays
  };
}

export async function readConfigLastUpdateTime(root, options = {}) {
  const configFile = options.configFile || '.aafe/config.json';
  const candidates = [configFile];
  if (configFile === '.aafe/config.json') candidates.push('.aafe.config.json');

  for (const rel of candidates) {
    const targetPath = path.resolve(root, rel);
    try {
      const parsed = JSON.parse(await readFile(targetPath, 'utf8'));
      const value = parsed?.['last-update-time'] ?? parsed?.lastUpdateTime ?? null;
      if (typeof value === 'string' && value.trim()) {
        return { file: rel, lastUpdateTime: value.trim() };
      }
    } catch {
      // try next candidate
    }
  }
  return { file: null, lastUpdateTime: null };
}

export async function updateConfigLastUpdateTime(root, options = {}) {
  const configFile = options.configFile || '.aafe/config.json';
  const targetPath = path.resolve(root, configFile);
  const timestamp = options.timestamp ?? formatAgentsUpdateDate(new Date());

  let existing = {};
  let existed = false;
  try {
    existing = JSON.parse(await readFile(targetPath, 'utf8'));
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) existing = {};
    existed = true;
  } catch {
    existing = {};
    existed = false;
  }

  const previous = existing['last-update-time'] ?? null;
  const previousVersion = existing['last-runtime-version'] ?? null;
  const nextVersion = typeof options.currentVersion === 'string' && options.currentVersion.trim()
    ? options.currentVersion.trim()
    : previousVersion;
  const changed = previous !== timestamp || previousVersion !== nextVersion || !existed;
  const next = {
    ...existing,
    'last-update-time': timestamp,
    ...(nextVersion ? { 'last-runtime-version': nextVersion } : {})
  };

  if (!options.dryRun && changed) {
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  }

  return {
    updated: true,
    changed,
    dryRun: Boolean(options.dryRun),
    file: configFile,
    lastUpdateTime: timestamp
  };
}

export async function checkAgentsUpdateStatus(root, options = {}) {
  const configFile = options.configFile || '.aafe/config.json';
  const maxAgeDays = options.maxAgeDays ?? AGENTS_UPDATE_MAX_AGE_DAYS;
  const packageName = options.packageName ?? '@bkagents/agent-runtime';
  const currentVersion = options.currentVersion ?? '0.0.0';
  const runtimeDir = path.join(root, '.aafe', 'runtime');

  let initialized = false;
  try {
    await access(runtimeDir);
    initialized = true;
  } catch {
    initialized = false;
  }

  const recorded = await readConfigLastUpdateTime(root, { configFile });
  const lastUpdateTime = recorded.lastUpdateTime;
  const dueStatus = isAgentsUpdateDue(lastUpdateTime, { now: options.now, maxAgeDays });

  let latestVersion = options.latestVersion ?? null;
  let latestVersionError = null;
  if (!latestVersion && (dueStatus.due || !initialized)) {
    try {
      latestVersion = await fetchLatestVersion(packageName, options);
    } catch (error) {
      latestVersionError = error?.message ?? String(error);
    }
  }

  const packageOutdated = Boolean(latestVersion && compareVersions(latestVersion, currentVersion) > 0);
  const shouldUpgradePackage = Boolean((dueStatus.due || !initialized) && packageOutdated);
  const shouldRunUpdateAi = !initialized || dueStatus.due || packageOutdated;

  return {
    status: 'pass',
    command: 'aafe update-ai --check',
    package: packageName,
    currentVersion,
    latestVersion,
    latestVersionError,
    initialized,
    configFile: recorded.file ?? configFile,
    lastUpdateTime,
    maxAgeDays,
    ageDays: dueStatus.ageDays,
    checkDue: dueStatus.due,
    dueReason: dueStatus.reason,
    packageOutdated,
    shouldUpgradePackage,
    shouldRunUpdateAi,
    recommendedAction: !initialized
      ? 'run-update-ai'
      : shouldUpgradePackage
        ? 'upgrade-package-and-run-update-ai'
        : dueStatus.due
          ? 'run-update-ai'
          : 'none'
  };
}

export function resolveAgentsModuleLabel(installRoot, workspaceLayout = null) {
  const rel = workspaceLayout?.moduleRelativePath;
  if (typeof rel === 'string' && rel && rel !== '.') {
    return rel.split(path.sep).join('/');
  }
  return path.basename(path.resolve(installRoot));
}
