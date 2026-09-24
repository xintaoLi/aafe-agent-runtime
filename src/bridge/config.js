import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { resolveAgentModeConfig } from '../cli/agentMode.js';

export async function loadBridgeConfig(root, overrides = {}) {
  const project = await readJson(path.join(root, '.aafe.config.json'));
  const raw = project.bridge && typeof project.bridge === 'object' ? project.bridge : {};
  const provider = normalizeProvider(overrides.provider ?? raw.provider ?? project.agent?.provider);
  const allowedProviders = normalizeProviders(overrides.allowedProviders ?? raw.providers ?? raw.allowedProviders, provider);
  const agent = resolveAgentModeConfig(project, { provider, model: overrides.model ?? raw.model,
    repository: overrides.repository ?? raw.repository });
  const cursorAgent = resolveAgentModeConfig(project, { provider: 'cursor', model: raw.cursor?.model });
  const codexAgent = resolveAgentModeConfig(project, { provider: 'codex', model: raw.codex?.model });
  const host = String(overrides.host ?? raw.host ?? '127.0.0.1').trim();
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && overrides.allowRemote !== true && raw.allowRemote !== true) {
    throw new Error('bridge-remote-listen-requires-allowRemote');
  }
  return {
    root: path.resolve(overrides.root ?? root), host, port: validPort(overrides.port ?? raw.port ?? 4317), provider, allowedProviders,
    model: overrides.model ?? raw.model ?? agent.model,
    repository: overrides.repository ?? raw.repository ?? agent.repository ?? null,
    baseBranch: String(overrides.baseBranch ?? raw.baseBranch ?? 'main'),
    token: nonEmpty(overrides.token ?? raw.token ?? process.env.AAFE_BRIDGE_TOKEN),
    prompt: nonEmpty(overrides.prompt ?? raw.prompt),
    recoverOnStart: overrides.recoverOnStart ?? raw.recoverOnStart ?? agent.manager.recoverOnStart,
    maxConcurrentTasks: positiveInteger(raw.maxConcurrentTasks ?? agent.manager.maxConcurrentTasks, 4),
    output: String(raw.output ?? agent.manager.output ?? '.aafe'),
    // Bridge only resolves an allow-listed target and launches the Agent in that
    // workspace. Project context, Rules and Skills belong to the target project;
    // do not inherit AAFE Runtime's own project-readiness policy implicitly.
    validateProjectRuntime: raw.validateProjectRuntime ?? false,
    allowedOrigins: normalizeOrigins(overrides.allowedOrigins ?? raw.allowedOrigins), agent, cursorAgent, codexAgent,
    projects: normalizeProjects(raw.projects, path.resolve(overrides.root ?? root), provider, allowedProviders),
    cursor: { ...(project.cursor ?? {}), ...(project.agent?.cursor ?? {}), ...(raw.cursor ?? {}) },
    codex: { ...(project.codex ?? {}), ...(project.agent?.codex ?? {}), ...(raw.codex ?? {}) }, project
  };
}

function normalizeProvider(value) {
  const provider = String(value ?? 'cursor').trim().toLowerCase();
  if (!['cursor', 'codex'].includes(provider)) throw new Error(`bridge-provider-unsupported:${provider}`);
  return provider;
}
function normalizeProviders(value, fallback) {
  const values = Array.isArray(value) ? value : value ? String(value).split(',') : [fallback];
  const providers = [...new Set(values.map(normalizeProvider))];
  if (!providers.includes(fallback)) providers.unshift(fallback);
  return providers;
}
function validPort(value) {
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bridge-port-invalid');
  return port;
}
function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10); return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function normalizeOrigins(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.map((item) => String(item).trim()).filter(Boolean);
}
function normalizeProjects(value, root, defaultProvider, bridgeProviders) {
  const entries = Array.isArray(value) ? value : value && typeof value === 'object'
    ? Object.entries(value).map(([id, item]) => ({ id, ...(typeof item === 'string' ? { cwd: item } : item) })) : [];
  const seen = new Set();
  return entries.map((item) => {
    const id = String(item?.id ?? '').trim();
    if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id) || seen.has(id)) throw new Error(`bridge-project-invalid:${id || 'missing-id'}`);
    seen.add(id);
    const provider = normalizeProvider(item.provider ?? defaultProvider);
    const providers = normalizeProviders(item.providers, provider);
    for (const candidate of providers) {
      if (!bridgeProviders.includes(candidate)) throw new Error(`bridge-project-provider-denied:${id}:${candidate}`);
    }
    const cwdValue = String(item.cwd ?? '').trim();
    if (!cwdValue) throw new Error(`bridge-project-cwd-required:${id}`);
    return {
      id, name: String(item.name ?? id), cwd: path.resolve(root, cwdValue), provider, providers,
      model: nonEmpty(item.model), repository: nonEmpty(item.repository),
      baseBranch: String(item.baseBranch ?? 'main'), sharedPaths: normalizeSharedPaths(item.sharedPaths ?? item.share)
    };
  });
}
function normalizeSharedPaths(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const raw = typeof entry === 'string' ? { path: entry } : entry;
    const itemPath = String(raw?.path ?? '').trim();
    if (!itemPath || path.isAbsolute(itemPath)) throw new Error(`bridge-project-shared-path-invalid:${itemPath || 'missing-path'}`);
    const normalized = path.normalize(itemPath);
    if (normalized === '..' || normalized.startsWith(`..${path.sep}`)) throw new Error(`bridge-project-shared-path-invalid:${itemPath}`);
    const shadow = Array.isArray(raw.shadow)
      ? raw.shadow.map((name) => String(name).trim()).filter((name) => name && !name.includes('/') && !name.includes('\\'))
      : [];
    return { path: normalized, shadow };
  });
}
function nonEmpty(value) { const text = String(value ?? '').trim(); return text || null; }
async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new Error(`bridge-config-invalid:${error.message}`); }
}
