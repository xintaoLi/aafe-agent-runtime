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

import { createHash } from 'node:crypto';
import { estimateTokens } from '../../ide-bridge/context/tokens.js';

const ERROR_LINE = /error|failed|failure|exception|traceback|assert|timeout|timed out|cannot|无法|错误|失败|异常|超时/i;

export function compressDeterministic({
  content = '',
  type = 'text',
  command = null,
  exitCode = null,
  artifactPath = null,
  maxLines = 120
} = {}) {
  const raw = String(content ?? '');
  const originalTokenEstimate = estimateTokens(raw);
  const warnings = [];
  let strategy = 'text-tail';
  let compressed = '';

  const parsed = tryJson(raw);
  if (parsed.ok) {
    strategy = 'json-structure';
    compressed = summarizeJson(parsed.value);
  } else if (type === 'terminal' || /\n/.test(raw)) {
    strategy = 'terminal-errors-and-tail';
    compressed = summarizeTerminal(raw, { command, exitCode, artifactPath, maxLines });
  } else {
    compressed = raw.slice(0, 4000);
    if (raw.length > 4000) warnings.push('text-truncated');
  }

  const duplicate = duplicateLines(raw);
  if (duplicate.length) {
    compressed += `\n\n重复内容聚合：\n${duplicate.map((item) => `- ${item.count}x ${item.line}`).join('\n')}`;
    warnings.push('duplicate-lines-aggregated');
  }

  return {
    content: compressed.trim(),
    originalTokenEstimate,
    compressedTokenEstimate: estimateTokens(compressed),
    strategy,
    sourceArtifactIds: artifactPath ? [artifactPath] : [],
    checksum: sha256(raw),
    warnings
  };
}

function summarizeTerminal(raw, { command, exitCode, artifactPath, maxLines }) {
  const lines = raw.split(/\r?\n/);
  const picked = new Map();
  for (let index = 0; index < lines.length; index += 1) {
    if (!ERROR_LINE.test(lines[index])) continue;
    for (let cursor = Math.max(0, index - 2); cursor <= Math.min(lines.length - 1, index + 4); cursor += 1) {
      picked.set(cursor, lines[cursor]);
    }
  }
  const important = [...picked.entries()].sort((a, b) => a[0] - b[0]).map(([index, line]) => `${index + 1}: ${line}`);
  const tail = lines.slice(-Math.min(40, maxLines)).map((line, offset) => `${lines.length - Math.min(40, maxLines) + offset + 1}: ${line}`);
  return [
    command ? `命令：${command}` : null,
    exitCode !== null && exitCode !== undefined ? `退出码：${exitCode}` : null,
    artifactPath ? `原始日志：${artifactPath}` : null,
    `原始行数：${lines.length}`,
    important.length ? `关键错误片段：\n${important.slice(0, maxLines).join('\n')}` : null,
    `尾部片段：\n${tail.join('\n')}`
  ].filter(Boolean).join('\n');
}

function summarizeJson(value) {
  if (Array.isArray(value)) {
    return JSON.stringify({
      type: 'array',
      length: value.length,
      sample: value.slice(0, 5)
    }, null, 2);
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    const selected = {};
    for (const key of keys) {
      if (/error|status|summary|result|exit|code|message|failed|passed|id|url|path/i.test(key)) selected[key] = value[key];
    }
    return JSON.stringify({
      type: 'object',
      keys: keys.slice(0, 80),
      selected
    }, null, 2);
  }
  return JSON.stringify(value);
}

function duplicateLines(raw) {
  const counts = new Map();
  for (const line of raw.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    if (line.length > 300) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 5)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([line, count]) => ({ line, count }));
}

function tryJson(raw) {
  try { return { ok: true, value: JSON.parse(raw) }; } catch { return { ok: false, value: null }; }
}

function sha256(raw) {
  return createHash('sha256').update(raw).digest('hex');
}
