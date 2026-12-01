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

import { applyConfigPatch, executorRuntime, publicConfig, saveBotBoxConfig } from './config.js';
import { createSourceAdapter } from './sources.js';
import { createOpenAiClient } from '../agent-platform/runtime/OpenAiTaskRuntime.js';
import { defaultBatchTitle, formatRequirement, groupItems, maybeSummarize } from './summary.js';

const EXECUTABLE = new Set(['new', 'triaged', 'batched']);

export class BotBoxService {
  constructor({
    config,
    store,
    file = null,
    taskManager = null,
    credentials = { sources: {} },
    fetchImpl = globalThis.fetch,
    summarizer = undefined,
    summaryClient = null,
    env = process.env
  } = {}) {
    if (!config || !store) throw new Error('bot-box-service-required');
    this.config = config;
    this.store = store;
    this.file = file;
    this.taskManager = taskManager;
    this.credentials = credentials;
    this.fetchImpl = fetchImpl;
    this.summarizer = summarizer;
    this.summaryClient = summaryClient;
    this.env = env;
    this.listeners = new Set();
    this.unsubscribe = this.taskManager?.subscribe?.((event) => {
      void this.#onTaskEvent(event);
    }) ?? null;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async status() {
    return {
      executor: this.config.executor,
      executorNote: publicConfig(this.config).executorNote,
      counts: this.store.counts(),
      lastSync: this.store.latestSync(),
      syncs: this.store.recentSyncs()
    };
  }

  configView() {
    return publicConfig(this.config);
  }

  async updateConfig(patch) {
    const next = applyConfigPatch(this.config, patch);
    if (this.file) await saveBotBoxConfig(this.file, next);
    this.config = next;
    this.#emit({ type: 'config.updated' });
    return publicConfig(next);
  }

  async sync() {
    const runs = [];
    for (const source of this.config.sources ?? []) {
      const startedAt = new Date().toISOString();
      if (source.enabled === false) continue;
      try {
        this.#project(source.projectId);
        const adapter = this.#adapter(source);
        const items = await adapter.listUpdatedSince(this.store.latestCursor(source.id));
        let created = 0;
        let updated = 0;
        for (const item of items) {
          if (!item?.externalId || !item.title) continue;
          const result = this.store.upsertInbox({
            ...item,
            source: source.type,
            sourceId: source.id,
            projectId: source.projectId
          });
          if (result.action === 'created') created += 1;
          if (result.action === 'updated') updated += 1;
        }
        runs.push(this.store.recordSync({
          sourceId: source.id, startedAt, fetched: items.length, created, updated, error: null
        }));
      } catch (error) {
        runs.push(this.store.recordSync({
          sourceId: source.id,
          startedAt,
          fetched: 0,
          created: 0,
          updated: 0,
          error: error instanceof Error ? error.message : String(error)
        }));
      }
    }
    this.#emit({ type: 'sync.finished', runs });
    return { runs };
  }

  items(filter) {
    return this.store.listItems(filter);
  }

  async detail(id) {
    const item = this.store.getItem(id);
    const task = item.taskId && this.taskManager?.get ? await this.taskManager.get(item.taskId) : null;
    return { item, task: task ? publicTask(task) : null };
  }

  ignore(id) {
    const item = this.store.getItem(id);
    if (item.status === 'developing') throw new Error('bot-box-item-developing');
    return this.store.updateItem(id, { status: 'ignored' });
  }

  note(id, body) {
    return this.store.updateItem(id, { note: String(body ?? '') });
  }

  async comment(id, body) {
    const text = String(body ?? '').trim();
    if (!text) throw new Error('bot-box-comment-required');
    const item = this.store.getItem(id);
    const source = this.#sourceConfig(item.sourceId);
    await this.#adapter(source).comment(item, text);
    return this.store.updateItem(id, {
      comments: [...item.comments, { body: text, at: new Date().toISOString() }]
    });
  }

  groups() {
    return groupItems(this.store.listItems().filter((item) => EXECUTABLE.has(item.status)));
  }

  async createBatch({ itemIds = [], title = null, merge = false } = {}) {
    if (!itemIds.length) throw new Error('bot-box-batch-empty');
    const items = itemIds.map((id) => this.store.getItem(id));
    for (const item of items) {
      if (!EXECUTABLE.has(item.status)) throw new Error(`bot-box-item-not-batchable:${item.id}`);
    }
    const summary = await maybeSummarize(items, this.summarizer === undefined ? this.#summaryFn() : this.summarizer);
    const batch = this.store.createBatch({
      title: title || defaultBatchTitle(items),
      summary,
      itemIds: items.map((item) => item.id),
      merge
    });
    for (const item of items) this.store.updateItem(item.id, { status: 'batched', batchId: batch.id });
    return this.store.getBatch(batch.id);
  }

  async executeItem(id) {
    const item = this.store.getItem(id);
    this.#assertExecutable(item);
    const task = await this.#createTask([item], item.title);
    this.store.updateItem(item.id, { status: 'developing', taskId: task.id, result: { ...item.result, error: null } });
    if (item.batchId) this.#refreshBatch(item.batchId);
    this.#start(task.id);
    return { item: this.store.getItem(id), task: publicTask(task) };
  }

  async executeBatch(id, { merge = false } = {}) {
    const batch = this.store.getBatch(id);
    const items = batch.itemIds.map((itemId) => this.store.getItem(itemId)).filter((item) => EXECUTABLE.has(item.status));
    if (!items.length) throw new Error('bot-box-batch-empty');
    const taskIds = [];
    if (merge || batch.merge) {
      const task = await this.#createTask(items, batch.title);
      taskIds.push(task.id);
      for (const item of items) {
        this.store.updateItem(item.id, { status: 'developing', taskId: task.id });
      }
      this.#start(task.id);
    } else {
      for (const item of items) {
        const started = await this.executeItem(item.id);
        taskIds.push(started.task.id);
      }
    }
    const next = this.store.updateBatch(id, { status: 'running', taskIds: [...batch.taskIds, ...taskIds], merge: merge || batch.merge });
    return { batch: next, taskIds };
  }

  async continueTask(taskId, message) {
    const text = String(message ?? '').trim();
    if (!text) throw new Error('bot-box-message-required');
    if (!this.taskManager?.continue) throw new Error('bot-box-executor-missing');
    return this.taskManager.continue(taskId, text, this.#startOptions());
  }

  async cancelTask(taskId) {
    if (!this.taskManager?.cancel) throw new Error('bot-box-executor-missing');
    const task = await this.taskManager.cancel(taskId);
    await this.#onTaskEvent({ type: 'task.finished', taskId, status: task?.status ?? 'cancelled', task });
    return publicTask(task);
  }

  close() {
    this.unsubscribe?.();
  }

  async #createTask(items, title) {
    if (!this.taskManager?.create) throw new Error('bot-box-executor-missing');
    const project = this.#project(items[0].projectId);
    const runtime = executorRuntime(this.config.executor, this.config);
    const requirement = items.length === 1
      ? formatRequirement(items[0])
      : items.map((item) => formatRequirement(item)).join('\n\n---\n\n');
    return this.taskManager.create({
      goal: title,
      requirement,
      provider: runtime.provider,
      model: runtime.model,
      source: {
        type: 'bot-box',
        boxSource: items[0].source,
        externalId: items.map((item) => item.externalId).join(','),
        itemId: items[0].id,
        url: items[0].url ?? null
      },
      workspace: { cwd: project.cwd },
      baseBranch: project.baseBranch
    });
  }

  #start(taskId) {
    void Promise.resolve(this.taskManager.start(taskId, this.#startOptions())).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      for (const item of this.store.listItems({ taskId })) {
        this.store.updateItem(item.id, { result: { ...item.result, error: message } });
      }
      this.#emit({ type: 'task.start-failed', taskId, error: message });
    });
  }

  #startOptions() {
    return { validateProjectRuntime: false, mode: 'local', cursorTransport: 'cli', executionMode: 'agent' };
  }

  #assertExecutable(item) {
    if (item.status === 'ignored') throw new Error('bot-box-item-ignored');
    if (item.status === 'developing') throw new Error('bot-box-item-developing');
    if (!EXECUTABLE.has(item.status)) throw new Error(`bot-box-item-not-executable:${item.status}`);
  }

  #project(projectId) {
    const project = this.config.projects.find((item) => item.id === projectId);
    if (!project) throw new Error('bot-box-project-not-found');
    return project;
  }

  #sourceConfig(sourceId) {
    const source = this.config.sources.find((item) => item.id === sourceId);
    if (!source) throw new Error('bot-box-source-not-found');
    return source;
  }

  #adapter(source) {
    return createSourceAdapter(source, {
      fetchImpl: this.fetchImpl,
      token: this.credentials.sources?.[source.id] ?? source.token ?? null
    });
  }

  #summaryFn() {
    if (this.config.summary?.enabled !== true) return null;
    const apiKey = this.credentials.summary || this.credentials.openai;
    if (!apiKey && !this.summaryClient) return null;
    return async (items) => {
      const client = this.summaryClient ?? await createOpenAiClient({
        apiKey,
        baseURL: this.config.openai?.baseURL
      });
      const completion = await client.chat.completions.create({
        model: this.config.summary.model || this.config.openai?.model || 'gpt-4.1',
        temperature: 0,
        messages: [{
          role: 'user',
          content: `用三句话中文汇总这些待开发任务，不要执行任何操作。\n${items.map((item) => item.title).join('\n')}`
        }]
      });
      return completion.choices?.[0]?.message?.content ?? '';
    };
  }

  async #onTaskEvent(event) {
    const taskId = event?.taskId;
    if (!taskId) return;
    const status = event.task?.status ?? event.status ?? null;
    for (const item of this.store.listItems({ taskId })) {
      const patch = {
        result: {
          ...item.result,
          taskStatus: status,
          branch: event.task?.taskBranch ?? item.result.branch ?? null,
          pullRequest: event.task?.pullRequest ?? item.result.pullRequest ?? null,
          error: event.error ?? event.task?.error ?? null
        }
      };
      if (status === 'completed') patch.status = 'done';
      if (status === 'cancelled') patch.status = 'triaged';
      this.store.updateItem(item.id, patch);
      this.#refreshBatch(item.batchId);
    }
    this.#emit({ type: 'task.event', event });
  }

  #refreshBatch(batchId) {
    if (!batchId) return;
    let batch;
    try { batch = this.store.getBatch(batchId); } catch { return; }
    const items = batch.itemIds.map((id) => {
      try { return this.store.getItem(id); } catch { return null; }
    }).filter(Boolean);
    let status = batch.status;
    if (items.length && items.every((item) => item.status === 'done' || item.status === 'ignored')) status = 'done';
    else if (items.some((item) => item.status === 'developing')) status = 'running';
    if (status !== batch.status) this.store.updateBatch(batchId, { status });
  }

  #emit(event) {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* listeners cannot stop the box */ }
    }
  }
}

export function startSchedule(service, config) {
  if (config.schedule?.enabled === false) return { stop() {} };
  const timer = setInterval(() => {
    void service.sync().catch((error) => {
      service.store.recordSync({
        sourceId: null,
        startedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error)
      });
    });
  }, config.schedule.intervalSec * 1000);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}

function publicTask(task) {
  if (!task) return null;
  return {
    id: task.id,
    status: task.status ?? null,
    provider: task.provider ?? null,
    goal: task.goal ?? null,
    taskBranch: task.taskBranch ?? null,
    pullRequest: task.pullRequest ?? null,
    error: task.error ?? null
  };
}
