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

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const OPEN_STATUSES = ['ignored', 'developing', 'done'];

export class BotBoxStore {
  static async open({ root = process.cwd(), file = null, DatabaseSync = null } = {}) {
    const filename = file ?? path.join(root, '.aafe', 'bot-box', 'box.sqlite');
    await mkdir(path.dirname(filename), { recursive: true });
    let Driver = DatabaseSync;
    if (!Driver) ({ DatabaseSync: Driver } = await import('node:sqlite'));
    const store = new BotBoxStore(new Driver(filename), filename);
    store.#migrate();
    return store;
  }

  constructor(db, file) {
    if (!db?.prepare || !db?.exec) throw new Error('bot-box-sqlite-invalid');
    this.db = db;
    this.file = file;
  }

  #migrate() {
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS inbox_items (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        source_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        project_id TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        url TEXT,
        priority TEXT,
        iteration TEXT,
        source_updated_at TEXT,
        status TEXT NOT NULL,
        task_id TEXT,
        batch_id TEXT,
        note TEXT NOT NULL DEFAULT '',
        comments_json TEXT NOT NULL DEFAULT '[]',
        result_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source, external_id)
      );
      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        item_ids_json TEXT NOT NULL,
        merge INTEGER NOT NULL DEFAULT 0,
        task_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        fetched INTEGER NOT NULL DEFAULT 0,
        created_count INTEGER NOT NULL DEFAULT 0,
        updated_count INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
    `);
  }

  upsertInbox(input) {
    const now = new Date().toISOString();
    const existing = this.db.prepare(
      'SELECT * FROM inbox_items WHERE source = ? AND external_id = ?'
    ).get(input.source, input.externalId);
    if (!existing) {
      const item = {
        id: `item-${randomUUID()}`,
        source: input.source,
        sourceId: input.sourceId,
        externalId: input.externalId,
        projectId: input.projectId ?? null,
        title: input.title,
        body: input.body ?? '',
        url: input.url ?? null,
        priority: input.priority ?? null,
        iteration: input.iteration ?? null,
        sourceUpdatedAt: input.sourceUpdatedAt ?? null,
        status: 'new',
        taskId: null,
        batchId: null,
        note: '',
        comments: [],
        result: {},
        createdAt: now,
        updatedAt: now
      };
      this.#insertItem(item);
      return { action: 'created', item };
    }
    const current = mapItem(existing);
    const incomingAt = input.sourceUpdatedAt ?? current.sourceUpdatedAt;
    const contentChanged = current.title !== input.title
      || current.body !== (input.body ?? '')
      || current.url !== (input.url ?? null)
      || current.priority !== (input.priority ?? null)
      || current.iteration !== (input.iteration ?? null)
      || current.sourceUpdatedAt !== incomingAt;
    if (!contentChanged) return { action: 'unchanged', item: current };
    const next = {
      ...current,
      title: input.title,
      body: input.body ?? '',
      url: input.url ?? null,
      priority: input.priority ?? null,
      iteration: input.iteration ?? null,
      sourceUpdatedAt: incomingAt,
      projectId: input.projectId ?? current.projectId,
      sourceId: input.sourceId ?? current.sourceId,
      updatedAt: now
    };
    if (!OPEN_STATUSES.includes(current.status)) next.status = current.status;
    this.#writeItem(next);
    return { action: 'updated', item: next };
  }

  getItem(id) {
    const row = this.db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id);
    if (!row) throw new Error(`bot-box-item-not-found:${id}`);
    return mapItem(row);
  }

  listItems({ status = null, projectId = null, source = null, taskId = null, limit = 200 } = {}) {
    const clauses = [];
    const params = [];
    if (status) { clauses.push('status = ?'); params.push(status); }
    if (projectId) { clauses.push('project_id = ?'); params.push(projectId); }
    if (source) { clauses.push('source = ?'); params.push(source); }
    if (taskId) { clauses.push('task_id = ?'); params.push(taskId); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(
      `SELECT * FROM inbox_items ${where} ORDER BY updated_at DESC LIMIT ?`
    ).all(...params, Math.min(Number(limit) || 200, 500));
    return rows.map(mapItem);
  }

  updateItem(id, patch) {
    const current = this.getItem(id);
    const next = {
      ...current,
      ...patch,
      comments: patch.comments ?? current.comments,
      result: patch.result ?? current.result,
      updatedAt: new Date().toISOString()
    };
    this.#writeItem(next);
    return next;
  }

  latestCursor(sourceId) {
    const row = this.db.prepare(
      'SELECT MAX(source_updated_at) AS cursor FROM inbox_items WHERE source_id = ?'
    ).get(sourceId);
    return row?.cursor ?? null;
  }

  counts() {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS count FROM inbox_items GROUP BY status').all();
    const counts = { new: 0, triaged: 0, batched: 0, developing: 0, done: 0, ignored: 0 };
    for (const row of rows) counts[row.status] = row.count;
    return counts;
  }

  createBatch({ title, summary = '', itemIds, merge = false }) {
    const now = new Date().toISOString();
    const batch = {
      id: `batch-${randomUUID()}`,
      title,
      summary,
      status: 'draft',
      itemIds: [...itemIds],
      merge: Boolean(merge),
      taskIds: [],
      createdAt: now,
      updatedAt: now
    };
    this.db.prepare(`
      INSERT INTO batches (id, title, summary, status, item_ids_json, merge, task_ids_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(batch.id, batch.title, batch.summary, batch.status, JSON.stringify(batch.itemIds), batch.merge ? 1 : 0, '[]', now, now);
    return batch;
  }

  getBatch(id) {
    const row = this.db.prepare('SELECT * FROM batches WHERE id = ?').get(id);
    if (!row) throw new Error(`bot-box-batch-not-found:${id}`);
    return mapBatch(row);
  }

  listBatches({ limit = 100 } = {}) {
    return this.db.prepare('SELECT * FROM batches ORDER BY updated_at DESC LIMIT ?')
      .all(Math.min(Number(limit) || 100, 200))
      .map(mapBatch);
  }

  updateBatch(id, patch) {
    const current = this.getBatch(id);
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.db.prepare(`
      UPDATE batches SET title = ?, summary = ?, status = ?, item_ids_json = ?, merge = ?, task_ids_json = ?, updated_at = ?
      WHERE id = ?
    `).run(next.title, next.summary, next.status, JSON.stringify(next.itemIds), next.merge ? 1 : 0, JSON.stringify(next.taskIds), next.updatedAt, id);
    return next;
  }

  recordSync(run) {
    const finished = run.finishedAt ?? new Date().toISOString();
    const result = this.db.prepare(`
      INSERT INTO sync_runs (source_id, started_at, finished_at, fetched, created_count, updated_count, error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(run.sourceId ?? null, run.startedAt, finished, run.fetched ?? 0, run.created ?? 0, run.updated ?? 0, run.error ?? null);
    return {
      id: Number(result.lastInsertRowid),
      sourceId: run.sourceId ?? null,
      startedAt: run.startedAt,
      finishedAt: finished,
      fetched: run.fetched ?? 0,
      created: run.created ?? 0,
      updated: run.updated ?? 0,
      error: run.error ?? null
    };
  }

  latestSync() {
    const row = this.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get();
    if (!row) return null;
    return {
      id: row.id,
      sourceId: row.source_id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      fetched: row.fetched,
      created: row.created_count,
      updated: row.updated_count,
      error: row.error
    };
  }

  recentSyncs({ limit = 20 } = {}) {
    return this.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?').all(limit).map((row) => ({
      id: row.id,
      sourceId: row.source_id,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      fetched: row.fetched,
      created: row.created_count,
      updated: row.updated_count,
      error: row.error
    }));
  }

  close() {
    this.db.close?.();
  }

  #insertItem(item) {
    this.db.prepare(`
      INSERT INTO inbox_items (
        id, source, source_id, external_id, project_id, title, body, url, priority, iteration,
        source_updated_at, status, task_id, batch_id, note, comments_json, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id, item.source, item.sourceId, item.externalId, item.projectId, item.title, item.body, item.url,
      item.priority, item.iteration, item.sourceUpdatedAt, item.status, item.taskId, item.batchId, item.note,
      JSON.stringify(item.comments), JSON.stringify(item.result), item.createdAt, item.updatedAt
    );
  }

  #writeItem(item) {
    this.db.prepare(`
      UPDATE inbox_items SET
        source_id = ?, project_id = ?, title = ?, body = ?, url = ?, priority = ?, iteration = ?,
        source_updated_at = ?, status = ?, task_id = ?, batch_id = ?, note = ?, comments_json = ?,
        result_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      item.sourceId, item.projectId, item.title, item.body, item.url, item.priority, item.iteration,
      item.sourceUpdatedAt, item.status, item.taskId, item.batchId, item.note, JSON.stringify(item.comments),
      JSON.stringify(item.result), item.updatedAt, item.id
    );
  }
}

function mapItem(row) {
  return {
    id: row.id,
    source: row.source,
    sourceId: row.source_id,
    externalId: row.external_id,
    projectId: row.project_id,
    title: row.title,
    body: row.body,
    url: row.url,
    priority: row.priority,
    iteration: row.iteration,
    sourceUpdatedAt: row.source_updated_at,
    status: row.status,
    taskId: row.task_id,
    batchId: row.batch_id,
    note: row.note,
    comments: parseJson(row.comments_json, []),
    result: parseJson(row.result_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapBatch(row) {
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    status: row.status,
    itemIds: parseJson(row.item_ids_json, []),
    merge: row.merge === 1,
    taskIds: parseJson(row.task_ids_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}
