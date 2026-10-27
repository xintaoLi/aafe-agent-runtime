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

const DEFAULT_PACKAGE_BUDGET = 4000;

export function buildCompressedTaskContext({
  task = {},
  context = {},
  snapshot = null,
  memories = [],
  memoryBudgetReport = null,
  tokenBudget = 12000
} = {}) {
  const packageBudget = Math.max(1200, Math.min(DEFAULT_PACKAGE_BUDGET, Math.floor(Number(tokenBudget || 12000) * 0.35)));
  const omittedMessages = Math.max(0, (context.conversation?.messages?.length ?? 0) - 8);
  let pkg = {
    version: 1,
    strategy: 'L1 stable summary + L2 current step context + L3 artifact references',
    budget: { packageBudget, estimatedTokens: 0 },
    L1: buildL1(task, context, snapshot),
    L2: buildL2(context, task),
    L3: buildL3(task, snapshot, memories, memoryBudgetReport),
    truncation: {
      omittedMessages,
      attachmentContentTruncated: false,
      degraded: []
    }
  };
  pkg = fitCompressedContext(pkg, packageBudget);
  pkg.budget.estimatedTokens = estimateTokens(pkg);
  return pkg;
}

export function fitCompressedContext(pkg, budget) {
  const next = structuredClone(pkg);
  const steps = [
    () => trimMessages(next, 6, 2400, 'L2.messages'),
    () => trimAttachments(next, 1000, 'L2.attachments'),
    () => trimSteps(next, 12, 'L1.longTask.steps'),
    () => trimMessages(next, 3, 1200, 'L2.messages:aggressive'),
    () => trimAttachments(next, 300, 'L2.attachments:aggressive'),
    () => trimLists(next.L1.snapshot, 20, 'L1.snapshot.lists'),
    () => trimMemories(next, 12, 1200, 'L3.memories'),
    () => trimArtifactRefs(next, 20, 'L3.artifacts'),
    () => trimMemories(next, 6, 800, 'L3.memories:aggressive'),
    () => deleteSection(next, 'L2.rawIntentPlan'),
    () => deleteSection(next, 'L3.previousConclusion')
  ];
  for (const step of steps) {
    if (estimateTokens(next) <= budget) break;
    step();
  }
  if (estimateTokens(next) > budget) {
    next.L2.messages = [];
    next.L2.attachments = next.L2.attachments.map((item) => ({ ...item, content: undefined, contentTruncated: true }));
    if (next.L1.snapshot?.lastResult) next.L1.snapshot.lastResult = text(next.L1.snapshot.lastResult, 500);
    if (next.L1.longTask?.steps) next.L1.longTask.steps = [];
    if (next.L1.longTask?.latestStep?.summary) next.L1.longTask.latestStep.summary = text(next.L1.longTask.latestStep.summary, 500);
    next.L1.requirement = text(next.L1.requirement, 1000);
    next.truncation.degraded.push('final:minimal-l2');
  }
  return next;
}

function buildL1(task, context, snapshot) {
  const latestStep = task.longTask?.latestStepId ? task.longTask.steps?.[task.longTask.latestStepId] : null;
  return {
    taskId: task.id ?? '',
    status: task.status ?? '',
    provider: task.provider ?? '',
    requirement: text(task.requirement ?? task.goal, 2000),
    constraints: unique([...(context.constraints ?? []), ...(snapshot?.constraints ?? [])], 40),
    acceptanceCriteria: unique([...(context.acceptanceCriteria ?? []), ...(snapshot?.acceptanceCriteria ?? [])], 40),
    snapshot: snapshot ? {
      version: snapshot.version,
      status: snapshot.status,
      completedSteps: unique(snapshot.completedSteps, 40),
      pendingSteps: unique(snapshot.pendingSteps, 40),
      blockers: unique(snapshot.blockers, 20),
      touchedFiles: unique(snapshot.touchedFiles, 80),
      relevantFiles: unique(snapshot.relevantFiles, 80),
      lastResult: text(snapshot.lastResult, 2000)
    } : null,
    longTask: task.longTask ? {
      latestStepId: task.longTask.latestStepId,
      nextStep: task.longTask.nextStep,
      remainingSteps: unique(task.longTask.remainingSteps, 40),
      latestStep,
      steps: Object.values(task.longTask.steps ?? {}).slice(-20)
    } : null
  };
}

function buildL2(context, task) {
  const messages = Array.isArray(context.conversation?.messages) ? context.conversation.messages : [];
  return {
    rawIntentPlan: text(context.intentPlan, 3000),
    intent: context.intent ?? null,
    messages: messages.slice(-8).map((message) => ({
      role: message.role,
      createdAt: message.createdAt,
      author: message.author,
      content: text(message.content, 4000)
    })),
    attachments: (Array.isArray(context.attachments) ? context.attachments : []).map((item) => ({
      filename: item?.filename ?? item?.name ?? null,
      type: item?.type ?? item?.mimeType ?? null,
      path: item?.path ?? null,
      content: typeof item?.content === 'string' ? text(item.content, 2000) : undefined,
      contentTruncated: typeof item?.content === 'string' && item.content.length > 2000
    })),
    currentCheckpoint: task.checkpoint ? {
      runId: task.checkpoint.runId,
      status: task.checkpoint.status,
      git: task.checkpoint.git ?? null,
      recordedAt: task.checkpoint.recordedAt
    } : null
  };
}

function buildL3(task, snapshot, memories, memoryBudgetReport) {
  const longArtifacts = Object.values(task.longTask?.steps ?? {}).flatMap((step) => step.artifacts ?? []);
  return {
    resultRef: task.checkpoint?.resultRef ?? null,
    previousConclusion: text(task.checkpoint?.conclusion ?? task.result?.text ?? task.result?.execution?.text, 4000),
    pullRequest: task.pullRequest ?? null,
    artifacts: longArtifacts.slice(-50),
    memories: normalizeMemories(memories),
    memoryBudgetReport,
    fileRefs: unique([
      ...(snapshot?.touchedFiles ?? []),
      ...(snapshot?.relevantFiles ?? []),
      ...Object.values(task.longTask?.steps ?? {}).flatMap((step) => step.changedFiles ?? [])
    ], 120)
  };
}

function trimMessages(pkg, count, chars, reason) {
  pkg.L2.messages = pkg.L2.messages.slice(-count).map((message) => ({ ...message, content: text(message.content, chars) }));
  pkg.truncation.degraded.push(reason);
}

function trimAttachments(pkg, chars, reason) {
  pkg.L2.attachments = pkg.L2.attachments.map((item) => {
    if (!item.content) return item;
    const content = text(item.content, chars);
    return { ...item, content, contentTruncated: item.contentTruncated || content.length < String(item.content).length };
  });
  pkg.truncation.attachmentContentTruncated = true;
  pkg.truncation.degraded.push(reason);
}

function trimSteps(pkg, count, reason) {
  if (pkg.L1.longTask?.steps) pkg.L1.longTask.steps = pkg.L1.longTask.steps.slice(-count);
  pkg.truncation.degraded.push(reason);
}

function trimLists(value, count, reason) {
  if (!value) return;
  for (const key of ['completedSteps', 'pendingSteps', 'blockers', 'touchedFiles', 'relevantFiles']) {
    if (Array.isArray(value[key])) value[key] = value[key].slice(-count);
  }
  value._trimmed = reason;
}

function trimArtifactRefs(pkg, count, reason) {
  pkg.L3.artifacts = pkg.L3.artifacts.slice(-count);
  pkg.L3.fileRefs = pkg.L3.fileRefs.slice(-count * 2);
  pkg.truncation.degraded.push(reason);
}

function trimMemories(pkg, count, chars, reason) {
  if (!Array.isArray(pkg.L3.memories)) return;
  pkg.L3.memories = pkg.L3.memories.slice(0, count).map((item) => ({
    ...item,
    content: text(item.content, chars),
    truncated: String(item.content ?? '').length > chars
  }));
  pkg.truncation.degraded.push(reason);
}

function deleteSection(pkg, key) {
  const [scope, field] = key.split('.');
  if (pkg[scope]) delete pkg[scope][field];
  pkg.truncation.degraded.push(`drop:${key}`);
}

function unique(value, limit = 100) {
  return [...new Set((Array.isArray(value) ? value : [value]).map((item) => String(item ?? '').trim()).filter(Boolean))].slice(-limit);
}

function normalizeMemories(memories) {
  return (Array.isArray(memories) ? memories : [])
    .filter((item) => item?.content)
    .sort((a, b) => (Number(b.importance ?? 0) - Number(a.importance ?? 0)) || String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, 24)
    .map((item) => ({
      id: item.id,
      type: item.memoryType ?? item.type,
      stepId: item.stepId ?? null,
      content: text(item.content, 2000),
      sourceVersion: item.sourceVersion ?? null,
      importance: item.importance ?? null,
      freshness: item.freshness ?? null,
      tokenEstimate: item.tokenEstimate ?? null
    }));
}

function text(value, max = 1000) {
  const body = String(value ?? '').trim();
  return body.length > max ? body.slice(0, max) : body;
}
