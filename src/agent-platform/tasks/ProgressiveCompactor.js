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

import { estimateTokens } from '../../ide-bridge/context/tokens.js';
import { compressDeterministic } from './DeterministicCompressor.js';
import { compileTaskMemory, taskMemoryToRecords } from './TaskStateCompiler.js';

export async function runProgressiveCompaction({
  store,
  task,
  context = {},
  snapshot = null,
  checkpoints = [],
  result = null,
  artifactPath = null
} = {}) {
  if (!store?.recordMemory || !task?.id) return { written: 0, skipped: true };
  const taskMemory = compileTaskMemory({ task, context, snapshot, checkpoints, result });
  const records = taskMemoryToRecords(taskMemory);
  if (result?.text) {
    const compressed = compressDeterministic({
      type: 'text',
      content: result.text,
      artifactPath
    });
    records.push({
      memoryType: result.status === 'blocked' ? 'failure_lesson' : 'execution_result',
      content: compressed.content,
      sourceVersion: result.runId ?? result.status ?? null,
      tokenEstimate: compressed.compressedTokenEstimate,
      importance: result.status === 'blocked' ? 0.9 : 0.66,
      freshness: 1
    });
  }
  let written = 0;
  for (const record of records.filter((item) => item.content)) {
    await store.recordMemory(task.id, {
      ...record,
      tokenEstimate: Number(record.tokenEstimate ?? estimateTokens(record.content)),
      status: 'active'
    });
    written += 1;
  }
  await store.appendEvent?.(task.id, 'context.progressive_compaction.completed', {
    written,
    taskMemoryUpdatedAt: taskMemory.updatedAt
  }).catch(() => {});
  return { written, taskMemory };
}
