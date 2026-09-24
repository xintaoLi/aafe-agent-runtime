import { createTaskManager, createTaskId } from '../agent-platform/tasks/index.js';
import { resolveCodexMcpForRun, resolveCursorMcpForRun, toCursorMcpServers } from '../cli/agentMcp.js';
import { buildBridgePrompt, selectBridgeProvider } from './prompt.js';
import { stat } from 'node:fs/promises';

export async function createBridgeTaskManager(config, options = {}) {
  if (options.manager) return options.manager;
  const [cursorMcp, codexMcp] = await Promise.all([
    config.allowedProviders.includes('cursor')
      ? resolveCursorMcpForRun(config.cursorAgent.mcp, { root: config.root, env: options.env ?? process.env })
      : { servers: {} },
    config.allowedProviders.includes('codex')
      ? resolveCodexMcpForRun(config.codexAgent.mcp, { root: config.root, env: options.env ?? process.env })
      : { servers: {} }
  ]);
  return createTaskManager({
    root: config.root, output: config.output, maxConcurrentTasks: config.maxConcurrentTasks,
    validateProjectRuntime: config.validateProjectRuntime, recoverOnStart: config.recoverOnStart,
    projectWorkspaces: config.projects,
    enabledProvider: config.allowedProviders.length === 1 ? config.provider : null,
    runtimeOptions: {
      provider: config.provider, mode: config.cursorAgent.mode,
      apiKey: config.cursor?.apiKey ?? (config.agent.provider === 'cursor' ? config.agent.apiKey : null),
      apiKeyEnv: config.cursor?.apiKeyEnv ?? config.cursorAgent.apiKeyEnv,
      model: config.cursor?.model ?? config.model, repository: config.repository,
      autoCreatePR: config.agent.autoCreatePR, skipReviewerRequest: config.agent.skipReviewerRequest,
      mcpServers: toCursorMcpServers(cursorMcp.servers),
      codex: { ...config.codex, model: config.codex?.model ?? config.model,
        apiKey: config.codex?.apiKey ?? (config.agent.provider === 'codex' ? config.agent.apiKey : null),
        mcpServers: codexMcp.servers }
    }
  });
}

export async function createBridgeTask(manager, config, input = {}) {
  const project = await resolveBridgeProject(input, config);
  const provider = selectBridgeProvider(input, config, project);
  const prompt = buildBridgePrompt({ ...input, context: {
    project: { id: project.id, name: project.name }, ...(input.context && typeof input.context === 'object' ? input.context : { details: input.context })
  } });
  return manager.create({
    id: createTaskId(), kind: 'requirement', goal: prompt, requirement: prompt,
    provider, model: project.model ?? (provider === 'codex'
      ? (config.codex?.model ?? config.model)
      : (config.cursor?.model ?? config.model)),
    repository: project.repository, baseBranch: project.baseBranch,
    workspace: { id: project.id, name: project.name, cwd: project.cwd,
      repository: project.repository, baseBranch: project.baseBranch, sharedPaths: project.sharedPaths },
    source: { type: 'bridge', clientId: input.clientId ?? null },
    context: { userRequest: prompt, bridge: { provider, projectId: project.id, request: safeRequest(input) } }
  });
}
export async function resolveBridgeProject(input, config) {
  const id = String(input.project ?? input.projectId ?? '').trim();
  let project;
  if (id) {
    project = (config.projects ?? []).find((item) => item.id === id);
    if (!project) throw new Error(`bridge-project-not-found:${id}`);
  } else {
    project = { id: 'bridge-local', name: 'AAFE Bridge', cwd: config.root, provider: config.provider,
      providers: config.allowedProviders, model: config.model, repository: config.repository, baseBranch: config.baseBranch };
  }
  try {
    const info = await stat(project.cwd);
    if (!info.isDirectory()) throw new Error('not-directory');
  } catch { throw new Error(`bridge-project-cwd-unavailable:${project.id}`); }
  return project;
}
function safeRequest(input) {
  return {
    title: input.title ?? input.task?.title ?? null,
    parameters: input.parameters ?? null,
    acceptanceCriteria: input.acceptanceCriteria ?? input.acceptance_criteria ?? null
  };
}
