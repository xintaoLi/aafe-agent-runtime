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

export const EXECUTORS = Object.freeze(['cursor-cli', 'codex-cli', 'openai']);
export const SOURCE_TYPES = Object.freeze(['tapd', 'github', 'gitcode']);
export const EXECUTOR_NOTES = Object.freeze({
  'cursor-cli': '本机 Cursor CLI，保留 CLI 的文件、命令和项目工具。',
  'codex-cli': '本机 Codex CLI，保留 CLI 的文件、命令和项目工具。',
  openai: 'OpenAI SDK 只提供有界工具循环：列目录、读文件、应用补丁、运行已允许的命令。它没有 Cursor CLI 或 Codex CLI 的完整工具面。'
});

const SECRET_KEY = /token|apiKey|secret|password/i;

export function configPath(root) {
  return path.join(root, '.aafe', 'bot-box.json');
}

export function defaultBotBoxConfig() {
  return {
    host: '127.0.0.1',
    port: 4320,
    tokenEnv: 'AAFE_BOT_BOX_TOKEN',
    token: null,
    executor: 'cursor-cli',
    schedule: { enabled: true, intervalSec: 300 },
    maxConcurrentTasks: 2,
    summary: { enabled: false, model: null, apiKeyEnv: 'OPENAI_API_KEY' },
    openai: {
      model: 'gpt-4.1',
      apiKeyEnv: 'OPENAI_API_KEY',
      baseURL: null,
      maxTurns: 8,
      maxCost: null,
      usdPer1kTokens: 0.01
    },
    projects: [],
    sources: []
  };
}

export function templateConfig() {
  return {
    ...defaultBotBoxConfig(),
    projects: [{ id: 'app', name: 'App', cwd: '/absolute/project/path', baseBranch: 'master' }],
    sources: [{
      id: 'github-main',
      type: 'github',
      projectId: 'app',
      repo: 'owner/name',
      tokenEnv: 'GITHUB_TOKEN',
      enabled: true
    }]
  };
}

export async function loadBotBoxConfig({ root, file = null, env = process.env, repo = {} } = {}) {
  const target = file ?? configPath(root);
  let raw = {};
  try {
    raw = JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const config = normalizeBotBoxConfig(raw, root);
  const token = env[config.tokenEnv] || config.token || null;
  const credentials = {
    openai: env[config.openai.apiKeyEnv] || config.openai.apiKey || null,
    summary: env[config.summary.apiKeyEnv] || config.summary.apiKey || null,
    sources: {}
  };
  for (const source of config.sources) {
    credentials.sources[source.id] = resolveSourceToken(source, env, repo);
  }
  return { file: target, config, token, credentials };
}

export function normalizeBotBoxConfig(raw = {}, root = process.cwd()) {
  const base = defaultBotBoxConfig();
  const executor = EXECUTORS.includes(raw.executor) ? raw.executor : base.executor;
  const projects = (Array.isArray(raw.projects) ? raw.projects : []).map((project, index) => ({
    id: text(project.id, `project-${index + 1}`),
    name: text(project.name, text(project.id, `project-${index + 1}`)),
    cwd: path.resolve(root, text(project.cwd, '.')),
    baseBranch: text(project.baseBranch, 'master')
  }));
  const sources = (Array.isArray(raw.sources) ? raw.sources : []).map((source, index) => normalizeSource(source, index));
  return {
    host: text(raw.host, base.host),
    port: positive(raw.port, base.port),
    tokenEnv: text(raw.tokenEnv, base.tokenEnv),
    token: raw.token ?? null,
    executor,
    schedule: {
      enabled: raw.schedule?.enabled !== false,
      intervalSec: clampInterval(raw.schedule?.intervalSec ?? base.schedule.intervalSec)
    },
    maxConcurrentTasks: positive(raw.maxConcurrentTasks, base.maxConcurrentTasks),
    summary: {
      enabled: raw.summary?.enabled === true,
      model: raw.summary?.model ?? null,
      apiKeyEnv: text(raw.summary?.apiKeyEnv, base.summary.apiKeyEnv),
      apiKey: raw.summary?.apiKey ?? null
    },
    openai: {
      model: text(raw.openai?.model, base.openai.model),
      apiKeyEnv: text(raw.openai?.apiKeyEnv, base.openai.apiKeyEnv),
      apiKey: raw.openai?.apiKey ?? null,
      baseURL: raw.openai?.baseURL ?? null,
      maxTurns: positive(raw.openai?.maxTurns, base.openai.maxTurns),
      maxCost: raw.openai?.maxCost ?? null,
      usdPer1kTokens: Number(raw.openai?.usdPer1kTokens ?? base.openai.usdPer1kTokens)
    },
    projects,
    sources
  };
}

export function applyConfigPatch(current, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('bot-box-config-invalid');
  const next = structuredClone(current);
  if (patch.executor != null) {
    if (!EXECUTORS.includes(patch.executor)) throw new Error('bot-box-executor-invalid');
    next.executor = patch.executor;
  }
  if (patch.schedule) {
    next.schedule = {
      enabled: patch.schedule.enabled !== false,
      intervalSec: clampInterval(patch.schedule.intervalSec ?? next.schedule.intervalSec)
    };
  }
  if (patch.maxConcurrentTasks != null) next.maxConcurrentTasks = positive(patch.maxConcurrentTasks, next.maxConcurrentTasks);
  if (patch.summary) {
    next.summary = {
      ...next.summary,
      enabled: patch.summary.enabled === true,
      model: patch.summary.model ?? next.summary.model,
      apiKeyEnv: text(patch.summary.apiKeyEnv, next.summary.apiKeyEnv)
    };
  }
  if (patch.openai) {
    next.openai = {
      ...next.openai,
      model: text(patch.openai.model, next.openai.model),
      apiKeyEnv: text(patch.openai.apiKeyEnv, next.openai.apiKeyEnv),
      baseURL: patch.openai.baseURL ?? next.openai.baseURL,
      maxTurns: positive(patch.openai.maxTurns, next.openai.maxTurns),
      maxCost: patch.openai.maxCost ?? next.openai.maxCost
    };
  }
  if (Array.isArray(patch.projects)) {
    for (const incoming of patch.projects) {
      const found = next.projects.find((project) => project.id === incoming?.id);
      if (!found) throw new Error('bot-box-project-denied');
      if (incoming.cwd && path.resolve(incoming.cwd) !== path.resolve(found.cwd)) throw new Error('bot-box-cwd-denied');
      if (incoming.name) found.name = String(incoming.name);
      if (incoming.baseBranch) found.baseBranch = String(incoming.baseBranch);
    }
  }
  if (Array.isArray(patch.sources)) {
    for (const incoming of patch.sources ?? []) {
      const found = next.sources.find((source) => source.id === incoming?.id);
      if (!found) {
        if (!next.projects.some((project) => project.id === incoming?.projectId)) throw new Error('bot-box-project-denied');
        next.sources.push(normalizeSource(withoutSecrets(incoming), next.sources.length));
        continue;
      }
      if (incoming.projectId && !next.projects.some((project) => project.id === incoming.projectId)) {
        throw new Error('bot-box-project-denied');
      }
      const editable = withoutSecrets(incoming);
      delete editable.id;
      Object.assign(found, normalizeSource({ ...found, ...editable }, 0));
      found.id = incoming.id;
    }
  }
  return next;
}

export function publicConfig(config) {
  const clone = structuredClone(config);
  const secrets = {};
  redact(clone, '', secrets);
  return { config: clone, secrets, executorNote: EXECUTOR_NOTES[clone.executor] ?? EXECUTOR_NOTES['cursor-cli'] };
}

export function executorRuntime(executor, config = {}) {
  if (executor === 'codex-cli') return { provider: 'codex', model: config.codex?.model ?? null };
  if (executor === 'openai') return { provider: 'openai', model: config.openai?.model ?? 'gpt-4.1' };
  return { provider: 'cursor', model: null };
}

export function taskManagerOptions(config, { credentials = {} } = {}) {
  const runtime = executorRuntime(config.executor, config);
  return {
    validateProjectRuntime: false,
    recoverOnStart: false,
    maxConcurrentTasks: config.maxConcurrentTasks ?? 2,
    runtimeOptions: {
      provider: runtime.provider,
      mode: 'local',
      cursorTransport: 'cli',
      openai: {
        apiKey: credentials.openai ?? null,
        model: config.openai?.model ?? 'gpt-4.1',
        baseURL: config.openai?.baseURL ?? null,
        maxTurns: config.openai?.maxTurns ?? 8,
        maxCost: config.openai?.maxCost ?? null,
        usdPer1kTokens: config.openai?.usdPer1kTokens ?? 0.01
      }
    }
  };
}

export async function saveBotBoxConfig(file, config) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

export function resolveSourceToken(source, env = process.env, repo = {}) {
  if (source?.token) return source.token;
  if (source?.tokenEnv && env[source.tokenEnv]) return env[source.tokenEnv];
  if (source?.type === 'github') return repo.github || env.GITHUB_TOKEN || env.GH_TOKEN || null;
  if (source?.type === 'gitcode') return repo.gongfeng || env.GIT_PRIVATE_TOKEN || env.PRIVATE_TOKEN || null;
  if (source?.type === 'tapd') return env.TAPD_ACCESS_TOKEN || env.TAPD_TOKEN || null;
  return null;
}

function normalizeSource(source = {}, index = 0) {
  const type = SOURCE_TYPES.includes(source.type) ? source.type : 'github';
  return {
    id: text(source.id, `source-${index + 1}`),
    type,
    projectId: text(source.projectId, ''),
    enabled: source.enabled !== false,
    repo: source.repo ?? null,
    workspaceId: source.workspaceId ?? null,
    entityTypes: Array.isArray(source.entityTypes) && source.entityTypes.length ? source.entityTypes : ['story', 'bug'],
    host: source.host ?? 'https://git.woa.com',
    project: source.project ?? null,
    apiUser: source.apiUser ?? null,
    tokenEnv: source.tokenEnv ?? null,
    token: source.token ?? null
  };
}

function withoutSecrets(value) {
  const copy = { ...value };
  for (const key of Object.keys(copy)) {
    if (isSecretKey(key)) delete copy[key];
  }
  return copy;
}

function redact(node, prefix, secrets) {
  if (!node || typeof node !== 'object') return;
  for (const key of Object.keys(node)) {
    const childPath = prefix ? `${prefix}.${key}` : key;
    if (isSecretKey(key)) {
      if (node[key]) secrets[childPath] = true;
      node[key] = null;
      continue;
    }
    if (node[key] && typeof node[key] === 'object') redact(node[key], childPath, secrets);
  }
}

function isSecretKey(key) {
  if (/Env$/.test(key)) return false;
  return SECRET_KEY.test(key);
}

function text(value, fallback) {
  const raw = String(value ?? '').trim();
  return raw || fallback;
}

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function clampInterval(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 300;
  return Math.min(86400, Math.max(30, Math.trunc(number)));
}
