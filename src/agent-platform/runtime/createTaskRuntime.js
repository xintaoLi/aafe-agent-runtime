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

import { CodexTaskRuntime } from './CodexTaskRuntime.js';
import { CursorCliBridgeRuntime, usesCursorCliBridge } from './CursorCliBridgeRuntime.js';
import { CursorTaskRuntime } from './CursorTaskRuntime.js';
import { OpenAiTaskRuntime } from './OpenAiTaskRuntime.js';

export const TASK_RUNTIME_PROVIDERS = Object.freeze(['cursor', 'codex', 'openai']);

export function normalizeTaskRuntimeProvider(value, fallback = 'cursor') {
  const raw = String(value ?? '').trim().toLowerCase();
  return TASK_RUNTIME_PROVIDERS.includes(raw) ? raw : fallback;
}

/**
 * Local Cursor uses the CLI session. Cloud Cursor stays on the API SDK.
 * The choice is per run, because one provider can serve both workspaces.
 */
export class CursorRuntime {
  static kind = 'cursor';

  constructor(options = {}) {
    this.sdk = new CursorTaskRuntime(options);
    this.cli = new CursorCliBridgeRuntime(options);
  }

  get kind() {
    return 'cursor';
  }

  run(task, prompt, options = {}) {
    return this.#select(task, options).run(task, prompt, options);
  }

  continue(task, prompt, options = {}) {
    return this.run(task, prompt, options);
  }

  recover(task, options = {}) {
    return this.#select(task, options).recover(task, options);
  }

  cancel(task, options = {}) {
    return this.#select(task, options).cancel(task, options);
  }

  async close(taskId) {
    await Promise.all([this.sdk.close(taskId), this.cli.close(taskId)]);
  }

  async closeAll() {
    await Promise.all([this.sdk.closeAll(), this.cli.closeAll()]);
  }

  #select(task, options) {
    return usesCursorCliBridge(task, options) ? this.cli : this.sdk;
  }
}

/**
 * Durable task execution backend: local Cursor CLI, Cursor cloud SDK, Codex CLI, or OpenAI SDK.
 */
export function createTaskRuntime(provider, options = {}) {
  const kind = normalizeTaskRuntimeProvider(provider);
  if (kind === 'codex') return new CodexTaskRuntime(options);
  if (kind === 'openai') return new OpenAiTaskRuntime(options);
  return new CursorRuntime(options);
}
