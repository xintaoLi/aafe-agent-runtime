import { readFile, access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { normalizeWorkspace } from './workspace.js';

/**
 * Inspect whether a local workspace has bound external standalone `bklog-e2e`
 * via gitignored `.aafe.config.json`. Internal E2E scaffolding has been retired.
 */
export async function isExternalE2eBound(projectRoot) {
  try {
    const raw = JSON.parse(await readFile(path.join(projectRoot, '.aafe.config.json'), 'utf8'));
    const e2e = raw?.e2e;
    return Boolean(e2e && (e2e.repoRoot || e2e.localMock?.dataRoot || e2e.runnerCommand));
  } catch {
    return false;
  }
}

export async function initializeWeComProject(root, args = [], { expectedCwd = null } = {}) {
  const values = {};
  for (const arg of args) {
    if (arg === '--dry-run') { values.dryRun = true; continue; }
    const match = /^--(root|config|workspace|tool|build-config)=(.+)$/.exec(arg);
    if (!match || Object.hasOwn(values, match[1])) throw new Error('Invalid project init option: ' + arg.split('=')[0]);
    values[match[1]] = match[2];
  }
  const botRoot = path.resolve(root, values.root ?? '.');
  if (!values.workspace) throw new Error('project-init-requires-workspace: --workspace=<id>');
  let configPath;
  if (values.config) configPath = path.resolve(botRoot, values.config);
  else {
    for (const candidate of ['ai-bots/wecom/wecom.local.json', 'wecom.local.json', '.aafe/wecom.local.json']) {
      try { await access(path.join(botRoot, candidate)); configPath = path.join(botRoot, candidate); break; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  if (!configPath) throw new Error('wecom-project-config-not-found: pass --config');
  const botConfig = JSON.parse(await readFile(configPath, 'utf8'));
  const matches = (botConfig.workspaces ?? []).map((raw, index) => ({
    raw, workspace: normalizeWorkspace(raw, { root: botRoot, index })
  })).filter(({ workspace }) => workspace?.id === values.workspace);
  if (matches.length !== 1) throw new Error('wecom-project-not-unique-or-not-found');
  const { workspace } = matches[0];
  if (workspace.repository || !workspace.cwd) throw new Error('wecom-project-init-requires-local-checkout');
  if (expectedCwd && await realpath(workspace.cwd) !== expectedCwd) throw new Error('wecom-project-changed-since-confirmation');
  await access(path.join(workspace.cwd, 'package.json'));

  const bound = await isExternalE2eBound(workspace.cwd);
  return {
    workspace: workspace.id,
    projectRoot: workspace.cwd,
    delegatedTo: 'bklog-e2e',
    initialized: bound,
    next: bound
      ? 'External bklog-e2e is already bound via .aafe.config.json.'
      : 'All E2E capabilities are consolidated into standalone bklog-e2e. Run `bklog-e2e init` inside the target project.'
  };
}

export async function runWeComProjectCommand(root, args) {
  const result = await initializeWeComProject(root, args);
  console.log(JSON.stringify(result, null, 2));
  return result;
}
