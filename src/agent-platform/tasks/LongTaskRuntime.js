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

export const LONG_TASK_RUNTIME_PROMPT = [
  'Long-running task runtime: keep the task lifecycle separate from a single model/CLI call.',
  'For simple one-file edits or direct answers, execute normally. For multi-module work, large refactors, UI migrations, E2E-heavy work, or parent tickets with child deliverables, split the work into steps.',
  'Each step must have goal, scope, doneCriteria, and recoveryPlan. Complete one verifiable step at a time; do not restart completed steps unless verification says they are stale.',
  'After every verifiable unit, include a `task-checkpoint` JSON block with stepId, status, summary, changedFiles, verification, nextStep, remainingSteps, and artifacts. The checkpoint is the durable recovery contract, not a prose summary.',
  'Use completion-check: needs-work when more autonomous steps remain; use completion-check: passed only after the latest checkpoint proves all acceptance units are done.'
].join(' ');

export function extractLongTaskCheckpoint(text) {
  const body = String(text ?? '');
  const marker = body.search(/task-checkpoint\s*:/i);
  if (marker < 0) return null;
  const after = body.slice(marker);
  const fenced = after.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : objectSlice(after);
  if (!raw) return null;
  let value;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const stepId = string(value.stepId ?? value.id);
  const status = string(value.status);
  if (!stepId || !['planned', 'running', 'completed', 'failed', 'blocked', 'skipped'].includes(status)) return null;
  return {
    stepId,
    status,
    summary: string(value.summary) ?? '',
    changedFiles: stringList(value.changedFiles),
    verification: normalizeObject(value.verification),
    nextStep: string(value.nextStep),
    remainingSteps: stringList(value.remainingSteps),
    artifacts: normalizeArtifacts(value.artifacts),
    recordedAt: new Date().toISOString()
  };
}

export function mergeLongTaskState(current = null, checkpoint = null) {
  if (!checkpoint) return current ?? null;
  const steps = { ...(current?.steps ?? {}) };
  steps[checkpoint.stepId] = checkpoint;
  return {
    version: 1,
    updatedAt: checkpoint.recordedAt,
    latestStepId: checkpoint.stepId,
    steps,
    remainingSteps: checkpoint.remainingSteps,
    nextStep: checkpoint.nextStep
  };
}

function objectSlice(text) {
  const start = text.indexOf('{');
  if (start < 0) return '';
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return '';
}

function string(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

function stringList(value) {
  return [...new Set((Array.isArray(value) ? value : []).map((item) => String(item ?? '').trim()).filter(Boolean))].slice(0, 100);
}

function normalizeObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, item]) => [String(key), typeof item === 'string' ? item : JSON.stringify(item).slice(0, 1000)]));
}

function normalizeArtifacts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).map((item) => {
    if (typeof item === 'string') return { path: item };
    if (!item || typeof item !== 'object') return null;
    return {
      type: string(item.type),
      path: string(item.path),
      checksum: string(item.checksum)
    };
  }).filter(Boolean);
}
