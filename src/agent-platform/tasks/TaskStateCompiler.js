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

export function compileTaskMemory({ task = {}, context = {}, snapshot = null, checkpoints = [], result = null } = {}) {
  const longSteps = Object.values(task.longTask?.steps ?? {});
  const checkpointSteps = checkpoints.map((item) => item.checkpoint ?? item).filter(Boolean);
  const steps = mergeSteps([...longSteps, ...checkpointSteps]);
  const completedSteps = steps.filter((step) => ['completed', 'done', 'passed'].includes(String(step.status ?? '').toLowerCase()));
  const pendingSteps = pendingFrom(task, snapshot, steps);
  const blockers = unique([...(snapshot?.blockers ?? []), task.error].filter(Boolean), 40);
  const failures = failureSummaries(result, task, checkpoints);
  const nextAction = {
    stepId: task.longTask?.nextStep ?? pendingSteps[0]?.stepId ?? null,
    summary: task.longTask?.nextStep ?? (pendingSteps[0]?.summary || pendingSteps[0]?.goal) ?? null,
    source: task.longTask?.nextStep ? 'long-task-checkpoint' : pendingSteps.length ? 'pending-step' : 'status'
  };
  return {
    taskId: task.id ?? '',
    goal: String(task.requirement ?? task.goal ?? ''),
    acceptanceCriteria: unique(context.acceptanceCriteria ?? snapshot?.acceptanceCriteria ?? [], 80),
    constraints: unique(context.constraints ?? snapshot?.constraints ?? [], 80).map((content) => ({
      type: 'constraint',
      content,
      source: 'task-context',
      priority: 'critical',
      status: 'active'
    })),
    decisions: [],
    completedSteps: completedSteps.map(stepSummary),
    pendingSteps: pendingSteps.map(stepSummary),
    blockers: blockers.map((content) => ({ content, status: 'active' })),
    failures,
    nextAction,
    workspaceVersion: task.execution?.branch ?? task.taskBranch ?? task.baseBranch ?? '',
    updatedAt: new Date().toISOString()
  };
}

export function taskMemoryToRecords(taskMemory) {
  const summary = [
    `目标：${taskMemory.goal}`,
    taskMemory.acceptanceCriteria.length ? `验收：${taskMemory.acceptanceCriteria.join('; ')}` : null,
    taskMemory.completedSteps.length ? `已完成：${taskMemory.completedSteps.map((step) => step.stepId || step.summary).join('; ')}` : null,
    taskMemory.pendingSteps.length ? `待完成：${taskMemory.pendingSteps.map((step) => step.stepId || step.summary).join('; ')}` : null,
    taskMemory.blockers.length ? `阻塞：${taskMemory.blockers.map((item) => item.content).join('; ')}` : null,
    taskMemory.nextAction?.summary ? `下一步：${taskMemory.nextAction.summary}` : null
  ].filter(Boolean).join('\n');
  return [
    {
      memoryType: 'task_summary',
      content: summary,
      sourceVersion: taskMemory.updatedAt,
      tokenEstimate: estimateTokens(summary),
      importance: 0.94,
      freshness: 1
    },
    ...taskMemory.constraints.map((constraint) => ({
      memoryType: 'constraint',
      content: constraint.content,
      sourceVersion: taskMemory.updatedAt,
      tokenEstimate: estimateTokens(constraint.content),
      importance: 1,
      freshness: 1
    }))
  ];
}

function mergeSteps(steps) {
  const byId = new Map();
  for (const step of steps) {
    const id = step.stepId ?? step.id ?? step.goal ?? step.summary;
    if (!id) continue;
    byId.set(String(id), { ...(byId.get(String(id)) ?? {}), ...step, stepId: String(id) });
  }
  return [...byId.values()];
}

function pendingFrom(task, snapshot, steps) {
  const explicit = unique([...(task.longTask?.remainingSteps ?? []), ...(snapshot?.pendingSteps ?? [])], 80);
  const byId = new Map(steps.map((step) => [String(step.stepId ?? step.id), step]));
  return explicit.map((id) => byId.get(String(id)) ?? { stepId: String(id), status: 'pending', summary: String(id) });
}

function failureSummaries(result, task, checkpoints) {
  const items = [];
  if (task.error) items.push({ content: task.error, source: 'task-error' });
  if (result?.status && !['completed', 'finished'].includes(result.status)) {
    items.push({ content: String(result.text ?? result.status).slice(0, 1000), source: 'latest-result' });
  }
  for (const checkpoint of checkpoints) {
    const cp = checkpoint.checkpoint ?? checkpoint;
    if (['failed', 'blocked'].includes(String(cp.status ?? '').toLowerCase())) {
      items.push({ content: String(cp.summary ?? cp.error ?? cp.status), source: cp.stepId ?? 'checkpoint' });
    }
  }
  return items.slice(-20);
}

function stepSummary(step) {
  return {
    stepId: step.stepId ?? step.id ?? null,
    status: step.status ?? null,
    summary: step.summary ?? step.goal ?? null,
    changedFiles: unique(step.changedFiles ?? [], 80),
    verification: step.verification ?? null
  };
}

function unique(value, limit = 100) {
  return [...new Set((Array.isArray(value) ? value : [value]).map((item) => String(item ?? '').trim()).filter(Boolean))].slice(-limit);
}
