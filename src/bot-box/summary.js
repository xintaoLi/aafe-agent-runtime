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

export function groupItems(items) {
  const groups = new Map();
  for (const item of items) {
    const key = [item.projectId ?? '', item.iteration ?? '', item.priority ?? ''].join('|');
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        projectId: item.projectId ?? null,
        iteration: item.iteration ?? null,
        priority: item.priority ?? null,
        items: []
      });
    }
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}

export function describeGroup(items) {
  const projects = unique(items.map((item) => item.projectId).filter(Boolean));
  const iterations = unique(items.map((item) => item.iteration).filter(Boolean));
  const priorities = unique(items.map((item) => item.priority).filter(Boolean));
  const head = [
    projects.length ? `项目 ${projects.join(', ')}` : null,
    iterations.length ? `迭代 ${iterations.join(', ')}` : null,
    priorities.length ? `优先级 ${priorities.join(', ')}` : null,
    `${items.length} 项`
  ].filter(Boolean).join(' / ');
  const lines = items.map((item) => `- ${item.title}`).join('\n');
  return `${head}\n${lines}`;
}

export function defaultBatchTitle(items) {
  const groups = groupItems(items);
  if (groups.length !== 1) return '手动汇总';
  const group = groups[0];
  return [group.projectId, group.iteration, group.priority].filter(Boolean).join(' / ') || '手动汇总';
}

export async function maybeSummarize(items, summarizer) {
  const fallback = describeGroup(items);
  if (typeof summarizer !== 'function') return fallback;
  try {
    const text = String(await summarizer(items) ?? '').trim();
    return text || fallback;
  } catch {
    return fallback;
  }
}

export function formatRequirement(item) {
  return [
    item.title,
    item.url ? `来源：${item.url}` : null,
    item.priority ? `优先级：${item.priority}` : null,
    item.iteration ? `迭代：${item.iteration}` : null,
    '',
    item.body || ''
  ].filter((line) => line != null).join('\n');
}

function unique(values) {
  return [...new Set(values)];
}
