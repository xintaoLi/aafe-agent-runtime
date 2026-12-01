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

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTaskRuntime } from '../src/agent-platform/runtime/createTaskRuntime.js';
import { OpenAiTaskRuntime } from '../src/agent-platform/runtime/OpenAiTaskRuntime.js';
import { applyConfigPatch, normalizeBotBoxConfig, publicConfig } from '../src/bot-box/config.js';
import { renderBotBoxPage } from '../src/bot-box/page.js';
import { startBotBoxServer } from '../src/bot-box/server.js';
import { BotBoxService } from '../src/bot-box/service.js';
import { BotBoxStore } from '../src/bot-box/store.js';
import { groupItems } from '../src/bot-box/summary.js';
import { parseBotBoxArgs, runBotBoxCommand } from '../src/cli/botBox.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'aafe-bot-box-'));
const project = path.join(root, 'app');
const secret = 'super-secret-token';
const gate = 'gate-secret';
let githubBody = 'first';
const requests = [];

try {
  assert.equal(parseBotBoxArgs(['--help']).help, true);
  assert.throws(() => parseBotBoxArgs(['nope']), /Usage/);
  await runBotBoxCommand(root, ['init', `--config=${path.join(root, '.aafe', 'bot-box.json')}`]);
  const template = JSON.parse(await readFile(path.join(root, '.aafe', 'bot-box.json'), 'utf8'));
  assert.equal(template.executor, 'cursor-cli');
  await assert.rejects(() => runBotBoxCommand(root, ['init']), /bot-box-config-exists/);

  const config = normalizeBotBoxConfig({
    token: gate,
    executor: 'cursor-cli',
    projects: [{ id: 'app', name: 'App', cwd: project, baseBranch: 'master' }],
    sources: [
      { id: 'gh', type: 'github', projectId: 'app', repo: 'owner/name', token: secret },
      { id: 'tp', type: 'tapd', projectId: 'app', workspaceId: '123', entityTypes: ['story'], token: secret },
      { id: 'gc', type: 'gitcode', projectId: 'app', project: 'group/repo', host: 'https://git.woa.com', token: secret },
      { id: 'missing', type: 'github', projectId: 'app', repo: 'owner/other' }
    ]
  }, root);
  const view = publicConfig(config);
  const viewText = JSON.stringify(view);
  assert.equal(viewText.includes(secret), false);
  assert.equal(viewText.includes(gate), false);
  assert.equal(view.secrets.token, true);
  assert.equal(view.secrets['sources.0.token'], true);
  assert.throws(() => applyConfigPatch(config, {
    projects: [{ id: 'app', cwd: path.join(root, 'elsewhere') }]
  }), /bot-box-cwd-denied/);

  const store = await BotBoxStore.open({ root });
  const tasks = fakeTasks();
  const service = new BotBoxService({
    config,
    store,
    file: path.join(root, '.aafe', 'bot-box.json'),
    taskManager: tasks,
    fetchImpl,
    credentials: { sources: { gh: secret, tp: secret, gc: secret } },
    summarizer: async () => { throw new Error('summary-down'); }
  });
  const synced = await service.sync();
  assert.equal(synced.runs.length, 4);
  assert.equal(synced.runs.find((run) => run.sourceId === 'missing').error, 'github-token-missing');
  assert.equal(store.listItems().length, 3);
  const again = await service.sync();
  assert.equal(store.listItems().length, 3);
  assert.equal(again.runs.find((run) => run.sourceId === 'gh').created, 0);

  githubBody = 'updated body';
  const github = store.listItems({ source: 'github' })[0];
  service.ignore(github.id);
  await service.sync();
  const ignored = store.getItem(github.id);
  assert.equal(ignored.status, 'ignored');
  assert.equal(ignored.body, 'updated body');
  assert.equal(store.listItems({ source: 'github' }).length, 1);

  const tapd = store.listItems({ source: 'tapd' })[0];
  assert.equal(tapd.externalId, '123:story:100');
  assert.equal(tapd.priority, 'High');
  assert.equal(tapd.iteration, '9');
  const gitcode = store.listItems({ source: 'gitcode' })[0];
  assert.equal(gitcode.priority, 'P2');
  assert.equal(gitcode.iteration, 'm1');
  await service.comment(gitcode.id, '跟进一下');
  const note = requests.find((request) => request.href.includes('/notes'));
  assert.equal(note.body.body, '跟进一下');
  assert.equal(store.getItem(gitcode.id).comments.at(-1).body, '跟进一下');

  const groups = groupItems(store.listItems().filter((item) => item.status !== 'ignored'));
  assert.ok(groups.length >= 1);
  const batch = await service.createBatch({ itemIds: [tapd.id, gitcode.id] });
  assert.match(batch.summary, /2 项/);
  assert.doesNotMatch(batch.summary, /summary-down/);
  assert.equal(store.getItem(tapd.id).status, 'batched');

  const started = await service.executeItem(tapd.id);
  assert.equal(started.item.status, 'developing');
  assert.equal(started.task.provider, 'cursor');
  assert.equal(tasks.calls[0][0], 'create');
  assert.equal(tasks.calls[0][1].provider, 'cursor');
  assert.equal(tasks.calls[0][1].workspace.cwd, path.resolve(project));
  assert.equal(tasks.calls[0][1].repository, undefined);
  assert.equal(tasks.calls[1][2].cursorTransport, 'cli');
  assert.equal(tasks.calls[1][2].validateProjectRuntime, false);
  await service.continueTask(started.task.id, '补测试');
  assert.equal(tasks.calls.at(-1)[0], 'continue');
  const cancelled = await service.cancelTask(started.task.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(store.getItem(tapd.id).status, 'triaged');

  service.config = { ...config, executor: 'codex-cli' };
  const codex = await service.executeItem(gitcode.id);
  assert.equal(codex.task.provider, 'codex');
  service.config = { ...config, executor: 'openai' };
  const fresh = store.listItems({ source: 'github' })[0];
  store.updateItem(fresh.id, { status: 'new' });
  const openai = await service.executeItem(fresh.id);
  assert.equal(openai.task.provider, 'openai');
  assert.equal(openai.task.id.startsWith('task-'), true);

  const merged = await service.createBatch({ itemIds: [store.getItem(tapd.id).id], title: '单条' });
  await service.executeBatch(merged.id, { merge: true });
  assert.equal(store.getBatch(merged.id).status, 'running');
  assert.equal(store.getBatch(merged.id).taskIds.length, 1);

  const server = await startBotBoxServer({ service, host: '127.0.0.1', port: 0, token: gate });
  const denied = await fetch(`${server.url}/api/config`);
  assert.equal(denied.status, 401);
  const configResponse = await fetch(`${server.url}/api/config`, { headers: { authorization: `Bearer ${gate}` } });
  const configBody = await configResponse.text();
  assert.equal(configResponse.status, 200);
  assert.equal(configBody.includes(secret), false);
  assert.equal(configBody.includes(gate), false);
  const page = await fetch(`${server.url}/?token=${gate}`);
  assert.match(await page.text(), /Bot-Box/);
  assert.match(renderBotBoxPage(null), /OpenAI SDK/);
  const saved = JSON.parse(await readFile(path.join(root, '.aafe', 'bot-box.json'), 'utf8'));
  assert.equal(saved.executor, 'cursor-cli');
  await server.close();
  service.close();
  store.close();

  const workspace = await mkdtemp(path.join(os.tmpdir(), 'aafe-openai-'));
  await writeFile(path.join(workspace, 'a.txt'), 'hello');
  const runtime = new OpenAiTaskRuntime();
  let step = 0;
  const result = await runtime.run({ id: 'openai-1' }, '修复文件', {
    cwd: workspace,
    openai: {
      model: 'gpt-4.1',
      maxTurns: 6,
      client: fakeClient(() => {
        step += 1;
        if (step === 1) return toolCall('c1', 'run_command', { command: 'rm -rf /tmp' });
        if (step === 2) return toolCall('c2', 'apply_patch', { path: 'a.txt', oldText: 'hello', newText: 'world' });
        if (step === 3) return toolCall('c3', 'read_file', { path: '../outside.txt' });
        return { id: 'done', usage: { total_tokens: 4 }, choices: [{ message: { role: 'assistant', content: '完成', tool_calls: [] } }] };
      })
    }
  });
  assert.equal(result.status, 'finished');
  assert.equal(await readFile(path.join(workspace, 'a.txt'), 'utf8'), 'world');
  const limited = await runtime.run({ id: 'openai-2' }, '循环', {
    cwd: workspace,
    openai: { maxTurns: 2, client: fakeClient(() => toolCall('loop', 'list_dir', { path: '.' })) }
  });
  assert.equal(limited.status, 'blocked');
  assert.match(limited.text, /openai-max-turns-exceeded/);
  const priced = await runtime.run({ id: 'openai-3' }, '费用', {
    cwd: workspace,
    openai: {
      maxCost: 0.001,
      usdPer1kTokens: 0.01,
      client: fakeClient(() => ({ id: 'cost', usage: { total_tokens: 1000 }, choices: [{ message: { role: 'assistant', content: '停', tool_calls: [] } }] }))
    }
  });
  assert.equal(priced.status, 'blocked');
  assert.match(priced.text, /openai-max-cost-exceeded/);
  const missing = await new OpenAiTaskRuntime().run({ id: 'openai-4' }, '缺密钥', { cwd: workspace, openai: {} });
  assert.equal(missing.status, 'blocked');
  assert.equal(createTaskRuntime('openai').kind, 'openai');
  await rm(workspace, { recursive: true, force: true });
  console.log('bot-box tests passed');
} finally {
  await rm(root, { recursive: true, force: true });
}

function fetchImpl(url, options = {}) {
  const href = String(url);
  const body = options.body ? JSON.parse(options.body) : null;
  requests.push({ href, method: options.method ?? 'GET', body });
  if (href.includes('api.github.com') && href.includes('/comments')) return jsonResponse({ id: 1 });
  if (href.includes('api.github.com')) {
    return jsonResponse([
      { number: 7, title: 'Fix login', body: githubBody, html_url: 'https://github.com/owner/name/issues/7', updated_at: '2026-01-02T00:00:00Z', labels: [{ name: 'P1' }], milestone: { title: 'sprint' } },
      { number: 8, title: 'PR', pull_request: { url: 'x' }, updated_at: '2026-01-02T00:00:00Z' }
    ]);
  }
  if (href.includes('api.tapd.cn/comments')) return jsonResponse({ status: 1, data: {} });
  if (href.includes('api.tapd.cn/stories')) {
    return jsonResponse({ status: 1, data: [{ Story: { id: '100', name: 'Story', description: 'story body', priority: 'High', iteration_id: '9', modified: '2026-01-03 00:00:00' } }] });
  }
  if (href.includes('git.woa.com') && (options.method === 'POST')) return jsonResponse({ id: 1 });
  if (href.includes('git.woa.com')) {
    return jsonResponse([{ iid: 3, title: 'Git issue', description: 'git body', updated_at: '2026-01-04T00:00:00Z', labels: ['P2'], milestone: { title: 'm1' }, web_url: 'https://git.woa.com/group/repo/issues/3' }]);
  }
  throw new Error(`unexpected-url:${href}`);
}

function jsonResponse(payload, status = 200) {
  return Promise.resolve({ ok: status < 300, status, json: async () => payload });
}

function fakeTasks() {
  const tasks = new Map();
  const calls = [];
  let seq = 0;
  const listeners = new Set();
  return {
    calls,
    async create(input) {
      seq += 1;
      const task = { id: `task-${seq}`, status: 'created', provider: input.provider, goal: input.goal };
      tasks.set(task.id, task);
      calls.push(['create', input]);
      return task;
    },
    async start(id, options) {
      calls.push(['start', id, options]);
      tasks.get(id).status = 'running';
      return tasks.get(id);
    },
    async continue(id, message, options) {
      calls.push(['continue', id, message, options]);
      return tasks.get(id);
    },
    async cancel(id) {
      const task = tasks.get(id);
      task.status = 'cancelled';
      for (const listener of listeners) listener({ type: 'task.finished', taskId: id, status: 'cancelled', task });
      return task;
    },
    async get(id) { return tasks.get(id) ?? null; },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}

function fakeClient(next) {
  return { chat: { completions: { async create() { return next(); } } } };
}

function toolCall(id, name, args) {
  return {
    id: `run-${id}`,
    usage: { total_tokens: 5 },
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }]
  };
}
