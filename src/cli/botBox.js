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

import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { TaskManager } from '../agent-platform/tasks/TaskManager.js';
import {
  configPath,
  loadBotBoxConfig,
  publicConfig,
  saveBotBoxConfig,
  taskManagerOptions,
  templateConfig
} from '../bot-box/config.js';
import { BotBoxService, startSchedule } from '../bot-box/service.js';
import { startBotBoxServer } from '../bot-box/server.js';
import { BotBoxStore } from '../bot-box/store.js';

const USAGE = 'Usage: aafe bot-box <init|start|sync|status> [--root=<path>] [--config=<file>] [--port=<n>] [--host=<addr>]';

export async function runBotBoxCommand(root, args = []) {
  const options = parseBotBoxArgs(args);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const base = options.root ?? root;
  if (options.command === 'init') return initBotBox(base, options);
  if (options.command === 'status') return printStatus(base, options);
  if (options.command === 'sync') return syncOnce(base, options);
  return startBotBox(base, options);
}

export function parseBotBoxArgs(args = []) {
  const subcommand = args[0] ?? 'start';
  if (subcommand === 'help' || args.includes('--help') || args.includes('-h')) return { help: true };
  if (!['init', 'start', 'sync', 'status'].includes(subcommand)) throw new Error(USAGE);
  const options = { command: subcommand };
  for (const arg of args.slice(1)) {
    if (arg.startsWith('--root=')) options.root = arg.slice(7);
    else if (arg.startsWith('--config=')) options.config = arg.slice(9);
    else if (arg.startsWith('--port=')) options.port = Number(arg.slice(7));
    else if (arg.startsWith('--host=')) options.host = arg.slice(7);
    else if (arg === '--force') options.force = true;
    else throw new Error(`Unknown Bot-Box option: ${arg}. ${USAGE}`);
  }
  return options;
}

async function initBotBox(root, options) {
  const file = options.config ?? configPath(root);
  if (!options.force && await exists(file)) throw new Error(`bot-box-config-exists:${file}`);
  await saveBotBoxConfig(file, templateConfig());
  console.log(JSON.stringify({ status: 'pass', command: 'aafe bot-box init', file }));
  return { file };
}

async function printStatus(root, options) {
  const loaded = await loadBotBoxConfig({ root, file: options.config, env: process.env, repo: await readRepoTokens(root) });
  const store = await BotBoxStore.open({ root });
  try {
    const service = new BotBoxService({ config: loaded.config, store, credentials: loaded.credentials, file: loaded.file });
    const status = await service.status();
    console.log(JSON.stringify({ ...status, config: publicConfig(loaded.config).config }));
    return status;
  } finally {
    store.close();
  }
}

async function syncOnce(root, options) {
  const loaded = await loadBotBoxConfig({ root, file: options.config, env: process.env, repo: await readRepoTokens(root) });
  const store = await BotBoxStore.open({ root });
  try {
    const service = new BotBoxService({ config: loaded.config, store, credentials: loaded.credentials, file: loaded.file });
    const result = await service.sync();
    console.log(JSON.stringify(result));
    return result;
  } finally {
    store.close();
  }
}

export async function startBotBox(root, options = {}) {
  const loaded = await loadBotBoxConfig({ root, file: options.config, env: process.env, repo: await readRepoTokens(root) });
  const config = {
    ...loaded.config,
    host: options.host ?? loaded.config.host,
    port: options.port ?? loaded.config.port
  };
  const store = await BotBoxStore.open({ root });
  const manager = options.taskManager ?? new TaskManager({
    root,
    ...taskManagerOptions(config, { credentials: loaded.credentials })
  });
  const service = new BotBoxService({
    config,
    store,
    file: loaded.file,
    taskManager: manager,
    credentials: loaded.credentials
  });
  const schedule = startSchedule(service, config);
  const server = await startBotBoxServer({ service, host: config.host, port: config.port, token: loaded.token });
  const box = {
    config,
    service,
    server,
    url: server.url,
    async close() {
      schedule.stop();
      service.close();
      await server.close();
      await manager.close?.();
      store.close();
    }
  };
  if (options.command === 'start' || options.keepAlive) {
    console.log(`AAFE Bot-Box listening on ${server.url} executor=${config.executor}`);
    const shutdown = async () => { await box.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }
  return box;
}

async function readRepoTokens(root) {
  try {
    const raw = JSON.parse(await readFile(path.join(root, '.aafe', 'config.json'), 'utf8'));
    return {
      github: raw.repo?.githubAccessToken ?? null,
      gongfeng: raw.repo?.gongfengAccessToken ?? null
    };
  } catch {
    return { github: null, gongfeng: null };
  }
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
