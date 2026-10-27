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

const MANDATORY_TYPES = new Set(['requirement', 'constraint', 'task_summary']);

export function retrieveContextMemories({
  memories = [],
  task = {},
  context = {},
  snapshot = null,
  tokenBudget = 1600,
  currentStepId = null
} = {}) {
  const query = queryTerms({ task, context, snapshot, currentStepId });
  const candidates = (Array.isArray(memories) ? memories : [])
    .filter((item) => item?.content && item.status !== 'invalid')
    .map((item) => scoreMemory(item, { query, currentStepId }));
  const mandatory = candidates.filter((item) => MANDATORY_TYPES.has(item.memoryType));
  const optional = candidates.filter((item) => !MANDATORY_TYPES.has(item.memoryType))
    .sort((a, b) => b.score - a.score);
  const selected = [];
  let used = 0;
  for (const item of [...mandatory, ...optional]) {
    const cost = Number(item.tokenEstimate ?? estimateTokens(item.content));
    if (!MANDATORY_TYPES.has(item.memoryType) && used + cost > tokenBudget) continue;
    selected.push({ ...item, tokenEstimate: cost });
    used += cost;
  }
  return {
    memories: selected.sort((a, b) => b.score - a.score),
    budgetReport: {
      tokenBudget,
      usedTokens: used,
      selected: selected.length,
      omitted: Math.max(0, candidates.length - selected.length)
    }
  };
}

export function scoreMemory(memory, { query = [], currentStepId = null } = {}) {
  const content = String(memory.content ?? '').toLowerCase();
  const terms = query.map((term) => term.toLowerCase()).filter(Boolean);
  const relevance = terms.length ? terms.filter((term) => content.includes(term)).length / terms.length : 0;
  const dependency = currentStepId && memory.stepId === currentStepId ? 1 : 0;
  const impact = Number(memory.importance ?? 0.5);
  const freshness = Number(memory.freshness ?? 1);
  const cost = Math.max(1, Number(memory.tokenEstimate ?? estimateTokens(memory.content)));
  const mandatoryBoost = MANDATORY_TYPES.has(memory.memoryType) ? 2 : 0;
  const score = mandatoryBoost + relevance * 1.8 + dependency * 1.2 + impact * 1.4 + freshness * 0.6 - cost / 4000;
  return { ...memory, score };
}

function queryTerms({ task, context, snapshot, currentStepId }) {
  return unique([
    task.id,
    currentStepId,
    task.longTask?.nextStep,
    task.requirement,
    task.goal,
    context.intent?.kind,
    ...(snapshot?.pendingSteps ?? []),
    ...(snapshot?.touchedFiles ?? []),
    ...(snapshot?.relevantFiles ?? [])
  ], 60).flatMap((item) => splitTerms(item)).slice(0, 120);
}

function splitTerms(value) {
  return String(value ?? '').split(/[^\p{L}\p{N}._/-]+/u).map((item) => item.trim()).filter((item) => item.length >= 2);
}

function unique(value, limit = 100) {
  return [...new Set((Array.isArray(value) ? value : [value]).map((item) => String(item ?? '').trim()).filter(Boolean))].slice(-limit);
}
