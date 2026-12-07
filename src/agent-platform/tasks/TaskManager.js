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

import { TaskStore } from './TaskStore.js';
import { assertTaskStoreContract } from './TaskStoreContract.js';
import { TaskScheduler } from './TaskScheduler.js';
import { createTaskRuntime, normalizeTaskRuntimeProvider } from '../runtime/createTaskRuntime.js';
import { CLI_CAPABILITY_PREFACE, usesCursorCliBridge } from '../runtime/CursorCliBridgeRuntime.js';
import { asExecutorAdapter } from '../runtime/ExecutorAdapter.js';
import { createExecutionInput, normalizeRuntimeExecutionEvent } from '../protocol/execution.js';
import { assertCloudProjectReadiness } from '../runtime/CloudProjectReadiness.js';
import { isTerminalTaskStatus } from './TaskState.js';
import { buildTapdPromptSection, isPlatformTaskIdBranch, isTapdAssociatedBranch, parseTapdAssociation } from './tapdPolicy.js';
import { WorkspaceManager } from '../workspace/WorkspaceManager.js';
import { resolveCodexWorkflow, verifyCodexWorkflow } from '../runtime/CodexWorkflow.js';
import { estimateTokens } from '../../ide-bridge/context/tokens.js';
import { InvocationMetricStore, recordInvocationSafely } from '../../telemetry/index.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { botInteractionPolicy } from '../../cli/workflowMode.js';
import { AUTONOMOUS_EXECUTION_POLICY_PROMPT, createBlocker } from '../../policy/AutonomyPolicy.js';
import {
  buildRepoAuthPromptSection,
  resolveWorkspaceRepoEnv,
  workspaceConfigDirs
} from './workspaceRepoEnv.js';
import { existsSync, readFileSync } from 'node:fs';
import {
  MAX_COMPLETION_REPAIR_ROUNDS,
  assessTaskCompletion,
  buildCompletionGatePrompt,
  renderCompletionRepairFollowUp
} from './completionGate.js';
import {
  buildAcceptanceEnforcementPrompt,
  readCheckoutVerificationFingerprint,
  resolveWorkspaceAcceptanceGate
} from '../../cli/projectAcceptanceStandard.js';
import { LONG_TASK_RUNTIME_PROMPT, extractLongTaskCheckpoint, mergeLongTaskState } from './LongTaskRuntime.js';
import { buildCompressedTaskContext } from './TaskContextCompressor.js';
import { retrieveContextMemories } from './MemoryRetriever.js';
import { runProgressiveCompaction } from './ProgressiveCompactor.js';

/**
 * AAFE's business state owner. The selected runtime (Cursor, or the reserved
 * Codex entry) owns execution; this manager owns which execution belongs to
 * which isolated task and what the task means.
 */
export class TaskManager {
  constructor({
    root = process.cwd(),
    output = '.aafe',
    store = null,
    runtime = null,
    scheduler = null,
    maxConcurrentTasks = 4,
    runtimeOptions = {},
    enabledProvider = null,
    validateProjectRuntime = true,
    recoverOnStart = true,
    workspaces = null,
    workspaceOptions = {},
    projectWorkspaces = [],
    repoAuth = {},
    metricStore = null,
    onEvent = () => {}
  } = {}) {
    this.root = root;
    this.output = output;
    this.store = assertTaskStoreContract(store ?? new TaskStore({ root, output }));
    // One checkout per task. Without it two runs on the same repository share a
    // git index and overwrite each other's work.
    this.workspaces = workspaces ?? new WorkspaceManager(workspaceOptions);
    this.projectWorkspaces = projectWorkspaces;
    this.onEvent = onEvent;
    this.listeners = new Set();
    this.executionListeners = new Set();
    this.validateProjectRuntime = validateProjectRuntime;
    this.recoverOnStart = recoverOnStart;
    this.repoAuth = repoAuth ?? {};
    this.metricStore = metricStore === false ? null : (metricStore ?? new InvocationMetricStore({ root, output }));
    this.runtimeOptions = { ...runtimeOptions };
    this.enabledProvider = enabledProvider;
    const taskRuntime = runtime ?? createTaskRuntime(runtimeOptions.provider, {
      onEvent: (event) => {
        void this.#recordRuntimeEvent(event);
      }
    });
    this.runtime = asExecutorAdapter(taskRuntime, {
      id: taskRuntime.kind ?? normalizeTaskRuntimeProvider(runtimeOptions.provider)
    });
    this.runtimeByProvider = new Map([
      [this.runtime.kind ?? normalizeTaskRuntimeProvider(runtimeOptions.provider), this.runtime]
    ]);
    this.scheduler = scheduler ?? new TaskScheduler({
      maxConcurrentTasks,
      onEvent: (event) => this.#publish(event)
    });
    this.followUpChain = new Map();
    this.activeExecutionIds = new Map();
    this.executionSequences = new Map();
  }

  async create(input = {}) {
    const provider = input.provider ?? this.enabledProvider ?? 'cursor';
    this.#assertProvider(provider);
    const context = isolatedContext(input.context, input);
    const task = await this.store.create({
      id: input.id,
      kind: input.kind,
      goal: input.goal ?? input.requirement,
      requirement: input.requirement,
      source: input.source,
      provider,
      model: input.model,
      repository: normalizeRepository(input.repository ?? input.workspace?.repository, input.baseBranch ?? input.workspace?.baseBranch),
      workspace: input.workspace ?? null,
      baseBranch: input.baseBranch ?? input.workspace?.baseBranch,
      taskBranch: input.taskBranch,
      sdd: input.sdd
    }, context);
    this.#publish({ type: 'task.created', taskId: task.id, task });
    return task;
  }

  async initialize(options = {}) {
    await this.reclaimWorkspaces(options);
    if (options.recoverOnStart === false || this.recoverOnStart === false) return [];
    return this.recover(options);
  }

  /**
   * Give back the checkouts of tasks that are over and left nothing behind.
   * Without this the worktree directory grows by one checkout per task ever
   * run; with it, only the ones still holding uncommitted changes survive,
   * because for those the worktree is the single copy of that work.
   */
  async reclaimWorkspaces({ limit = 200 } = {}) {
    const reclaimed = [];
    try {
      const done = await this.store.list({
        statuses: ['completed', 'failed', 'cancelled'],
        limit
      });
      for (const task of done) {
        if (this.enabledProvider && task.provider !== this.enabledProvider) continue;
        if (task.execution?.mode !== 'worktree' || !task.execution.repoRoot) continue;
        const result = await this.workspaces.remove(task.id, { repoRoot: task.execution.repoRoot });
        if (!result?.removed) continue;
        reclaimed.push(task.id);
        await this.store.appendEvent(task.id, 'task.workspace.reclaimed', {
          path: result.path
        }).catch(() => {});
      }
    } catch {
      // Reclaiming disk is never worth failing a startup over.
    }
    return reclaimed;
  }

  async start(taskId, options = {}) {
    const task = await this.#require(taskId);
    this.#assertProvider(task.provider);
    if (['running', 'running_with_assumptions', 'partially_blocked'].includes(task.status) || this.scheduler.has(taskId)) {
      throw new Error(`task-already-active:${taskId}`);
    }
    if (task.sdd && !isSDDReadyForExecution(task.sdd)) {
      throw new Error(`task-sdd-not-ready:${taskId}:${task.sdd.status ?? 'unknown'}`);
    }
    if (!['created', 'ready', 'waiting', 'waiting_user', 'waiting_approval', 'partially_blocked', 'paused', 'failed', 'cancelled', 'blocked', 'completed'].includes(task.status)) {
      throw new Error(`task-not-runnable:${taskId}:${task.status}`);
    }

    if (task.provider !== 'codex' && this.validateProjectRuntime && options.validateProjectRuntime !== false) {
      try {
        const readiness = await assertCloudProjectReadiness(resolveTaskReadinessRoot(task, this.root));
        await this.store.appendEvent(taskId, 'task.runtime.ready', readiness);
      } catch (error) {
        await this.#markBlocked(task, error);
        throw error;
      }
    }

    await this.store.transition(taskId, 'queued');
    const execution = this.scheduler.schedule(taskId, () => this.#execute(taskId, options));
    options.onScheduled?.();
    return execution;
  }

  async continue(taskId, message, options = {}) {
    return this.#serializeFollowUp(taskId, (onScheduled) => this.#continue(taskId, message, { ...options, onScheduled }));
  }

  async cancel(taskId) {
    let task = await this.#require(taskId);
    const queued = this.scheduler.cancelQueued(taskId);
    let runtime = { cancelled: false, reason: 'not-running' };
    if (!queued && ['running', 'running_with_assumptions', 'partially_blocked'].includes(task.status)) {
      runtime = await this.#runtimeFor(task).cancel(task, {
        ...this.runtimeOptions,
        ...runtimeOptionsFromWorkspace(task)
      });
      if (runtime?.cancelled === false) throw new Error(`task-cancel-not-confirmed:${runtime.reason ?? taskId}`);
    }
    task = await this.#require(taskId);
    if (!isTerminalTaskStatus(task.status)) {
      task = await this.store.transition(taskId, 'cancelled', {
        event: { queued, runtime }
      });
    }
    await this.#closeRuntime(taskId, task);
    this.#publish({ type: 'task.cancelled', taskId, queued, runtime });
    return task;
  }

  /**
   * Restore persisted work after an AAFE process restart.
   */
  async recover(options = {}) {
    const candidates = await this.store.list({
      statuses: ['created', 'queued', 'planning', 'ready', 'running', 'running_with_assumptions', 'partially_blocked', 'waiting'],
      limit: options.limit ?? 1000
    });
    const recovered = [];
    for (const task of candidates) {
      if (this.enabledProvider && task.provider !== this.enabledProvider) continue;
      if (task.status === 'created' && task.source?.type !== 'wecom') continue;
      if (this.scheduler.has(task.id)) continue;
      if (task.status === 'waiting' || task.status === 'partially_blocked') {
        recovered.push({
          taskId: task.id,
          promise: this.#serializeFollowUp(task.id, (onScheduled) => this.#drainPendingFollowUp(task.id, { ...options, onScheduled }))
        });
        continue;
      }
      if (['running', 'running_with_assumptions'].includes(task.status) && (task.provider === 'codex' || (task.cursor?.agentId && task.cursor?.activeRunId))) {
        recovered.push({
          taskId: task.id,
          promise: this.scheduler.schedule(task.id, () => this.#recoverRunning(task, options))
        });
        continue;
      }
      if (task.provider !== 'codex' && this.validateProjectRuntime && options.validateProjectRuntime !== false) {
        try {
          await assertCloudProjectReadiness(resolveTaskReadinessRoot(task, this.root));
        } catch (error) {
          await this.#markBlocked(task, error);
          continue;
        }
      }
      const reset = task.status === 'queued'
        ? task
        : await this.store.transition(task.id, 'queued', {
            event: { recovery: true, from: task.status }
          });
      recovered.push({
        taskId: reset.id,
        promise: this.scheduler.schedule(reset.id, () => this.#execute(reset.id, options))
      });
    }
    return recovered;
  }

  get(taskId) {
    return this.store.get(taskId);
  }

  getContext(taskId) {
    return this.store.getContext(taskId);
  }

  getSnapshot(taskId) {
    return this.store.getSnapshot(taskId);
  }

  patchSnapshot(taskId, patch) {
    return this.store.patchSnapshot(taskId, patch);
  }

  events(taskId) {
    return this.store.events(taskId);
  }

  list(options) {
    return this.store.list(options);
  }

  stats() {
    return this.scheduler.stats();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeExecution(listener) {
    this.executionListeners.add(listener);
    return () => this.executionListeners.delete(listener);
  }

  async close() {
    const seen = new Set();
    for (const runtime of this.runtimeByProvider.values()) {
      if (seen.has(runtime)) continue;
      seen.add(runtime);
      await runtime.closeAll();
    }
  }

  #assertProvider(provider) {
    if (this.enabledProvider && provider !== this.enabledProvider) {
      throw new Error(`task-provider-disabled:${provider};active=${this.enabledProvider}`);
    }
  }

  #runtimeFor(task = null) {
    const requested = normalizeTaskRuntimeProvider(
      task?.provider ?? this.runtimeOptions.provider ?? this.runtime?.kind
    );
    this.#assertProvider(requested);
    if (!this.runtimeByProvider.has(requested)) {
      this.runtimeByProvider.set(requested, asExecutorAdapter(createTaskRuntime(requested, {
        onEvent: (event) => {
          void this.#recordRuntimeEvent(event);
        }
      })));
    }
    return this.runtimeByProvider.get(requested);
  }

  async #closeRuntime(taskId, task = null) {
    await this.#runtimeFor(task).close(taskId);
  }

  async #continue(taskId, message, options = {}) {
    const task = await this.#require(taskId);
    this.#assertProvider(task.provider);
    const context = await this.store.getContext(taskId);
    context.conversation ??= { messages: [] };
    context.conversation.messages ??= [];
    const text = String(message);
    // A task can be added to by more than one person in a group chat, so the
    // record keeps who said what: the agent has to weigh the owner's words
    // above a bystander's, and cannot do that from merged text alone.
    const author = normalizeAuthor(options.author, task);
    if (options.messageId && context.conversation.messages.some((item) => item.messageId === options.messageId)) {
      return { ...task, duplicateFollowUp: true };
    }
    if (author?.role === 'owner' && ['code', 'analysis', 'question', 'agent'].includes(options.intent?.kind)) {
      context.intent = structuredClone(options.intent);
      if (options.model) await this.store.update(taskId, { model: options.model });
    }
    context.conversation.messages.push({
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
      ...(options.messageId ? { messageId: options.messageId } : {}),
      ...(author ? { author } : {})
    });
    if (author) context.participants = mergeParticipant(context.participants, author);
    // Explicitly resuming a cancelled task must not replay additions queued
    // before the cancellation. Automatic drains still leave it cancelled.
    context.pendingFollowUps = [...(task.status === 'cancelled' ? [] : context.pendingFollowUps ?? []), { text, author }];
    await this.store.replaceContext(taskId, context);

    if (['running', 'running_with_assumptions', 'partially_blocked'].includes(task.status) || this.scheduler.has(taskId)) {
      await this.store.appendEvent(taskId, 'task.followup.queued', {
        preview: text.slice(0, 200)
      });
      this.#publish({ type: 'task.followup.queued', taskId });
      return { ...task, followUpQueued: true };
    }
    return this.#drainPendingFollowUp(taskId, { ...options, resumeCancelled: true });
  }

  async #drainPendingFollowUp(taskId, options = {}) {
    const context = await this.store.getContext(taskId);
    const pending = context.pendingFollowUps ?? [];
    if (!pending.length) return this.#require(taskId);
    if (this.scheduler.has(taskId)) {
      return { ...(await this.#require(taskId)), followUpQueued: true };
    }
    const task = await this.#require(taskId);
    if (['running', 'running_with_assumptions', 'partially_blocked'].includes(task.status)) {
      return { ...task, followUpQueued: true };
    }
    if (task.status === 'cancelled' && options.resumeCancelled !== true) return task;
    const prompt = pending.map((item) => renderFollowUp(item, task)).join('\n\n');
    context.pendingFollowUps = [];
    await this.store.replaceContext(taskId, context);
    try {
      return await this.start(task.id, { ...options, prompt, followUp: true });
    } catch (error) {
      const latest = await this.store.getContext(taskId).catch(() => context);
      latest.pendingFollowUps = [...(latest.pendingFollowUps ?? []), ...pending];
      await this.store.replaceContext(taskId, latest).catch(() => {});
      throw error;
    }
  }

  #serializeFollowUp(taskId, work) {
    const previous = this.followUpChain.get(taskId) ?? Promise.resolve();
    let release;
    const scheduled = new Promise((resolve) => { release = resolve; });
    const next = previous.then(() => work(release), () => work(release));
    // Serialize the context update and scheduling, not the whole remote Run.
    const barrier = Promise.race([next, scheduled]).then(() => {}, () => {});
    this.followUpChain.set(taskId, barrier);
    void barrier.then(() => {
      if (this.followUpChain.get(taskId) === barrier) this.followUpChain.delete(taskId);
    });
    return next;
  }

  async #execute(taskId, options) {
    let task = await this.#require(taskId);
    let invocationStartedAt = null;
    let invocationEstimate = null;
    let invocationRecorded = false;
    // Claimed before `running`: a task waiting for another task's checkout is
    // still queued, and calling that running makes the wait look like a hung
    // agent.
    let lease;
    try {
      lease = await this.workspaces.acquire(resolveConfiguredTaskWorkspace(task, this.projectWorkspaces));
      const context = await this.store.getContext(taskId);
      const snapshot = await this.store.getSnapshot(taskId);
      const rawMemories = this.store.listMemories
        ? await this.store.listMemories(taskId, { limit: 24 }).catch(() => [])
        : [];
      if (task.provider === 'codex' && this.runtimeOptions.codex?.delivery?.enabled === false
        && context.intent?.source !== 'agent-direct'
        && !['analysis', 'question'].includes(context.intent?.kind ?? task.kind)) {
        lease = await this.workspaces.prepareCodexBranch(task, lease,
          context.tapd?.association ?? parseTapdAssociation(task.requirement ?? task.goal));
        if (lease.branch) task = await this.store.update(taskId, { taskBranch: lease.branch });
      }
      task = await this.#applyLease(taskId, lease);
      // A new attempt owns the outcome, so the previous attempt's error must not
      // survive into the next result.
      task = await this.store.transition(taskId, 'running', { error: null });
      const runOptions = await this.#runtimeRunOptions(task, lease, options);
      runOptions.executionMode = ['analysis', 'question'].includes(context.intent?.kind ?? task.kind)
        ? 'plan' : 'agent';
      if (task.provider === 'codex') {
        runOptions.aafeWorkflow = await resolveCodexWorkflow(task, context, lease, {
          enabled: runOptions.codex?.delivery?.enabled !== false,
          workflowOverride: runOptions.workflowOverride
        });
      }
      const memorySelection = retrieveContextMemories({
        memories: rawMemories,
        task,
        context,
        snapshot,
        tokenBudget: Math.max(400, Math.floor(Number(runOptions.tokenBudget ?? 12000) * 0.12)),
        currentStepId: task.longTask?.nextStep ?? task.longTask?.latestStepId ?? null
      });
      const workflowPrefix = runOptions.workflowOverride && task.provider !== 'codex'
        ? `AAFE Bot workflow override: ${JSON.stringify(runOptions.workflowOverride)}. auto means autonomous: judge proceed/skip/ask using the project's AAFE workflow skills, not unconditional execution. project means inherit mode.workflow; unknown values mean ask. Explicit owner instructions and prohibitions override this default; participants cannot authorize changes. Unclear intent or Hard Ask must ask the user and wait. Analysis-only requests must not modify or submit code.\n`
        : '';
      const acceptanceGate = await this.#resolveAcceptanceGate(task, lease, runOptions);
      await this.store.appendEvent(taskId, 'task.acceptance.gate', {
        effectiveStandard: acceptanceGate.effectiveStandard,
        precedence: acceptanceGate.precedence,
        dedupeVerification: acceptanceGate.dedupeVerification,
        projectActive: acceptanceGate.projectActive,
        skillRel: acceptanceGate.skillRel,
        skillSha256: acceptanceGate.skillSha256
      });
      const fullPrompt = workflowPrefix + buildTaskPrompt(task, context, lease, {
        envVars: runOptions.envVars,
        snapshot,
        tokenBudget: runOptions.tokenBudget,
        memories: memorySelection.memories,
        memoryBudgetReport: memorySelection.budgetReport,
        acceptanceGate
      });
      const e2eInstructions = buildE2ePromptSection(task, runOptions, this.root, lease, this.projectWorkspaces);
      const interactionPolicy = task.source?.type === 'wecom' && task.provider !== 'codex'
        ? botInteractionPolicy(runOptions.workflowOverride) : '';
      const interactionInstructions = interactionPolicy ? '\n' + interactionPolicy : '';
      const acceptanceInstructions = runOptions.executionMode === 'plan' || !acceptanceGate.projectActive
        ? ''
        : buildAcceptanceEnforcementPrompt(acceptanceGate);
      const prompt = composeExecutionPrompt({
        task,
        followUp: options.prompt,
        fullPrompt,
        workflowPrefix,
        workspaceSection: buildWorkspacePromptSection(lease).join('\n'),
        e2eInstructions,
        interactionInstructions,
        acceptanceInstructions,
        cursorCli: usesCursorCliBridge(task, runOptions)
      });
      const estimatedContextTokens = estimateTokens(prompt);
      invocationEstimate = estimatedContextTokens;
      const tokenBudget = runOptions.tokenBudget ?? 12000;
      if (!Number.isFinite(tokenBudget) || tokenBudget <= 0 || estimatedContextTokens > tokenBudget) {
        throw new Error(`task-context-budget-exceeded:${estimatedContextTokens}/${tokenBudget}`);
      }
      await this.store.appendEvent(taskId, 'task.prompt.budget', {
        estimatedContextTokens,
        tokenBudget,
        memoryBudgetReport: memorySelection.budgetReport
      });
      invocationStartedAt = new Date();
      const executionInput = createExecutionInput({
        taskId: task.id, instruction: prompt, taskSnapshot: snapshot, workspace: lease,
        capabilities: ['file-read', ...(runOptions.executionMode === 'plan' ? [] : ['file-write', 'shell', 'git'])],
        limits: { maxInputTokens: tokenBudget, maxOutputTokens: runOptions.maxOutputTokens,
          maxIterations: runOptions.maxIterations,
          timeoutMs: runOptions.timeoutMs ?? runOptions[task.provider]?.timeoutMs,
          maxCost: runOptions.maxCost }
      });
      this.activeExecutionIds.set(task.id, executionInput.executionId);
      const result = await this.#runtimeFor(task).execute(executionInput, {
        task,
        ...runOptions,
        fallbackPrompt: fullPrompt + e2eInstructions + interactionInstructions,
        idempotencyKey: options.idempotencyKey ?? `aafe-run-${task.id}-${task[task.provider ?? 'cursor']?.runs?.length ?? 0}`,
        onReceipt: async (receipt) => {
          const latest = await this.#require(taskId);
          const receipts = [...(latest.delivery?.receipts ?? []).filter((item) => item.id !== receipt.id), receipt].slice(-256);
          await this.store.update(taskId, { delivery: { ...latest.delivery, receipts } }, {
            eventType: 'task.delivery.receipt', eventPayload: receipt
          });
        },
        onBinding: async ({ agentId, runId, transport }) => {
          const latest = await this.#require(taskId);
          const provider = task.provider ?? 'cursor';
          const runs = [...(latest[provider]?.runs ?? [])];
          if (!runs.some((item) => item.runId === runId)) {
            runs.push({ runId, status: 'running', startedAt: new Date().toISOString() });
          }
          await this.store.update(taskId, {
            [provider]: {
              ...latest[provider],
              agentId,
              activeRunId: runId,
              runs,
              ...(transport ? { transport } : {})
            }
          }, {
            eventType: `task.${provider}.bound`,
            eventPayload: { agentId, runId }
          });
        }
      });
      await this.#recordInvocation(task, result, {
        startedAt: invocationStartedAt,
        estimatedInputTokens: invocationEstimate,
        success: !['error', 'missing'].includes(result.status),
        errorCode: ['error', 'missing'].includes(result.status) ? result.text : null
      });
      invocationRecorded = true;
      return await this.#finish(taskId, result, { ...options, aafeWorkflow: runOptions.aafeWorkflow });
    } catch (error) {
      if (invocationStartedAt && !invocationRecorded) {
        await this.#recordInvocation(task, null, {
          startedAt: invocationStartedAt,
          estimatedInputTokens: invocationEstimate,
          success: false,
          errorCode: error instanceof Error ? error.message : String(error)
        });
      }
      const latest = await this.#require(taskId);
      if (latest.status === 'cancelled') {
        await this.#closeRuntime(taskId, latest);
        return latest;
      }
      const status = latest.status === 'queued' || String(error?.message).startsWith('codex-git-blocked:')
        ? 'blocked' : /cancel/i.test(error instanceof Error ? error.message : String(error))
        ? 'cancelled'
        : 'failed';
      const failed = await this.store.transition(taskId, status, {
        error: error instanceof Error ? error.message : String(error)
      });
      await this.#closeRuntime(taskId, failed);
      this.#publish({ type: 'task.failed', taskId, status, task: failed, error: failed.error });
      return failed;
    } finally {
      this.activeExecutionIds.delete(taskId);
      this.executionSequences.delete(taskId);
      this.workspaces.release(taskId);
    }
  }

  /**
   * The lease is written onto the task before the run starts, so every later
   * address of this work — recovery, cancellation, the next follow-up — reaches
   * the same checkout instead of the workspace it was configured from.
   */
  async #applyLease(taskId, lease) {
    const execution = {
      mode: lease.mode,
      cwd: lease.cwd,
      repoRoot: lease.repoRoot,
      baseRef: lease.baseRef,
      branch: lease.branch ?? null,
      port: lease.port,
      acquiredAt: lease.acquiredAt
    };
    return this.store.update(taskId, { execution }, {
      eventType: 'task.workspace.leased',
      eventPayload: execution
    });
  }

  async #runtimeRunOptions(task, lease, options = {}) {
    return runtimeRunOptions(this, task, lease, options);
  }

  async #resolveAcceptanceGate(task, lease = null, options = {}) {
    const dirs = workspaceConfigDirs(task, lease);
    if (!dirs.length && this.root) dirs.push(this.root);
    return resolveWorkspaceAcceptanceGate(dirs, {
      config: options.acceptanceConfig ?? this.runtimeOptions?.acceptance
    });
  }

  async #recoverRunning(task, options) {
    const lease = await this.workspaces.acquire(resolveConfiguredTaskWorkspace(task, this.projectWorkspaces));
    try {
      const result = await this.#runtimeFor(task).recover(task, {
        ...await this.#runtimeRunOptions(task, lease, options)
      });
      return await this.#finish(task.id, result, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/(?:cursor|codex)-run-stale/.test(message)) {
        // Interrupted, not broken. Re-running it unasked would restart work the
        // user may no longer want, so pause it and let them resume it by name;
        // leaving it `running` makes it shadow every later message that looks
        // like a follow-up. Cancel the leftover Cursor run first, or the next
        // 继续 hits "already has active run".
        try {
          await this.#runtimeFor(task).cancel(task, {
            ...await this.#runtimeRunOptions(task, lease, options)
          });
        } catch { /* parking still has to happen */ }
        await this.#closeRuntime(task.id, task);
        const parked = await this.store.transition(task.id, 'paused', {
          error: 'task-paused:process-restart',
          result: { status: 'paused', text: 'task-paused:process-restart\n运行进程已中断，任务现场和检查点已保留。发送“继续 <TaskID>”可在同一任务上续跑。' },
          event: { recovery: true, stale: true }
        });
        this.#publish({ type: 'task.blocked', taskId: task.id, status: 'paused', error: parked.error, task: parked });
        return parked;
      }
      if (/cursor-run-recover-failed/.test(message)) {
        // The previous Run is gone but the task and its context survived, so
        // reattaching fails while re-running the task is still correct.
        await this.store.appendEvent(task.id, 'task.run.reattach.failed', { error: message });
        await this.#closeRuntime(task.id, task);
        return this.#execute(task.id, options);
      }
      const failed = await this.store.transition(task.id, 'failed', {
        error: message,
        event: { recovery: true }
      });
      this.#publish({ type: 'task.failed', taskId: task.id, error: failed.error, task: failed });
      await this.#closeRuntime(task.id, task);
      return failed;
    } finally {
      this.workspaces.release(task.id);
    }
  }

  async #finish(taskId, result, options) {
    let task = await this.#require(taskId);
    if (task.status === 'cancelled') {
      await this.#closeRuntime(taskId, task);
      return task;
    }
    if (task.provider === 'codex' && options.aafeWorkflow?.enabled && result.outcome) {
      const verification = await verifyCodexWorkflow(task, result, options.aafeWorkflow);
      result = { ...result, deliveryVerification: verification };
      if (result.status === 'completed' && verification.blocking) {
        result.status = 'blocked';
        result.text += `\n待处理：${verification.error}`;
      } else if (result.status === 'completed' && verification.warning) {
        result.text += `\n待确认项：${verification.warning}`;
      }
      const commit = verification.verified?.find((item) => item.gate === 'commit');
      const pr = verification.verified?.find((item) => item.gate === 'pr');
      result.git = { branches: commit ? [{ branch: commit.branch }] : [], prs: pr ? [{ url: pr.receipt }] : [] };
      const gates = Array.isArray(result.outcome.delivery) ? result.outcome.delivery : [];
      task = await this.store.update(taskId, { delivery: { ...task.delivery, gates,
        pendingGate: verification.blocking ? (gates.find((gate) => gate.decision === 'ask')?.gate ?? null) : null,
        policyHash: options.aafeWorkflow.policyHash, verification } });
    }
    const provider = task.provider ?? 'cursor';
    const longTaskCheckpoint = extractLongTaskCheckpoint(result.text);
    if (longTaskCheckpoint) result = { ...result, longTaskCheckpoint };
    const runs = (task[provider]?.runs ?? []).map((run) => run.runId === result.runId
      ? { ...run, status: result.status, usage: result.usage ?? null, finishedAt: new Date().toISOString() }
      : run);
    const branch = result.git?.branches?.find((entry) => entry.branch)?.branch ?? task.taskBranch;
    task = await this.store.update(taskId, {
      [provider]: { ...task[provider], activeRunId: null, runs },
      checkpoint: {
        runId: result.runId,
        status: result.status,
        conclusion: String(result.text ?? '').slice(0, 6000),
        truncated: String(result.text ?? '').length > 6000,
        resultRef: `${this.output}/tasks/${taskId}/events.jsonl`,
        git: result.git ?? null,
        recordedAt: new Date().toISOString()
      },
      taskBranch: branch,
      pullRequest: extractPullRequest(result) ?? task.pullRequest ?? null,
      ...(longTaskCheckpoint ? { longTask: mergeLongTaskState(task.longTask, longTaskCheckpoint) } : {})
    }, {
      eventType: `task.${provider}.result`,
      eventPayload: result
    });
    if (longTaskCheckpoint) {
      await this.store.appendEvent(taskId, 'task.step.checkpoint', longTaskCheckpoint);
      await this.store.recordCheckpoint?.(taskId, longTaskCheckpoint).catch(() => {});
      await this.store.recordMemory?.(taskId, {
        stepId: longTaskCheckpoint.stepId,
        memoryType: 'step_summary',
        content: [
          longTaskCheckpoint.summary,
          longTaskCheckpoint.nextStep ? `下一步：${longTaskCheckpoint.nextStep}` : null,
          Array.isArray(longTaskCheckpoint.remainingSteps) && longTaskCheckpoint.remainingSteps.length
            ? `剩余步骤：${longTaskCheckpoint.remainingSteps.join('; ')}` : null
        ].filter(Boolean).join('\n'),
        sourceVersion: result.runId ?? null,
        tokenEstimate: estimateTokens(longTaskCheckpoint),
        importance: longTaskCheckpoint.status === 'completed' ? 0.72 : 0.86,
        freshness: 1,
        status: 'active'
      }).catch(() => {});
    }
    const compactionContext = await this.store.getContext(taskId).catch(() => ({}));
    const snapshot = await this.store.getSnapshot(taskId).catch(() => null);
    const checkpoints = this.store.checkpoints ? await this.store.checkpoints(taskId, { limit: 20 }).catch(() => []) : [];
    void runProgressiveCompaction({
      store: this.store,
      task,
      context: compactionContext,
      snapshot,
      checkpoints,
      result,
      artifactPath: `${this.output}/tasks/${taskId}/events.jsonl`
    }).catch(() => {});

    const context = await this.store.getContext(taskId);
    const acceptanceGate = await this.#resolveAcceptanceGate(task, null, options);
    const runtimeCwd = resolveTaskRuntimeCwd(task, null);
    const checkoutFingerprint = await readCheckoutVerificationFingerprint(runtimeCwd);
    const completion = assessTaskCompletion(result.text, {
      projectAcceptance: acceptanceGate,
      previousGate: task.completionGate,
      verificationGate: task.verificationGate,
      checkoutFingerprint,
      dedupeVerification: acceptanceGate.dedupeVerification
    });
    const repairRounds = Number(task.completionGate?.rounds ?? task.visualAlign?.rounds ?? 0);
    const maxRepairRounds = acceptanceGate.projectActive
      ? Number(acceptanceGate.maxRepairRounds ?? 0)
      : MAX_COMPLETION_REPAIR_ROUNDS;
    if (['finished', 'completed'].includes(result.status) && completion.applies) {
      if (completion.action === 'deduped') {
        await this.store.appendEvent(taskId, 'task.verification.deduped', {
          source: 'completion-gate',
          standard: acceptanceGate.effectiveStandard,
          reason: completion.dedupeReason,
          kind: completion.kind,
          signature: completion.signature,
          fingerprint: checkoutFingerprint
        });
        task = await this.store.update(taskId, {
          completionGate: {
            ...(task.completionGate ?? {}),
            rounds: repairRounds,
            deduped: true,
            dedupeReason: completion.dedupeReason,
            standard: acceptanceGate.effectiveStandard
          }
        });
        if (!acceptanceGate.projectActive) {
          result = {
            ...result,
            status: 'blocked',
            text: `任务完成判定未通过且触发重复校验锁（${completion.dedupeReason}），本轮不记为成功。${completion.reason}${completion.gaps.length ? `\n${completion.gaps.join('\n')}` : ''}\n\n${result.text}`
          };
        }
      } else if (completion.action === 'continue' && repairRounds < maxRepairRounds) {
        context.pendingFollowUps = [...(context.pendingFollowUps ?? []), {
          text: renderCompletionRepairFollowUp(completion),
          automatic: true
        }];
        await this.store.replaceContext(taskId, context);
        const signatures = [...new Set([...(task.completionGate?.signatures ?? []), completion.signature].filter(Boolean))];
        task = await this.store.update(taskId, {
          completionGate: {
            rounds: repairRounds + 1,
            kind: completion.kind,
            reason: completion.reason,
            gaps: completion.gaps,
            signatures,
            standard: acceptanceGate.effectiveStandard
          }
        });
      } else if (completion.action === 'blocked' || completion.action === 'continue') {
        if (!(acceptanceGate.projectActive && completion.kind === 'ui-comparison')) {
          result = {
            ...result,
            status: 'blocked',
            text: `任务完成判定未通过，本轮不记为成功。${completion.reason}${completion.gaps.length ? `\n${completion.gaps.join('\n')}` : ''}\n\n${result.text}`
          };
        }
      }
    }
    const pending = context.pendingFollowUps ?? [];
    const canFollow = pending.length > 0
      && result.status !== 'cancelled'
      && result.status !== 'error'
      && result.status !== 'missing';
    if (canFollow) {
      task = await this.store.transition(taskId, 'waiting', {
        result,
        event: { followUpQueued: true, pending: pending.length }
      });
      this.#publish({ type: 'task.followup.pending', taskId, pending: pending.length });
      return task;
    }

    if (result.status === 'blocked') {
      const autonomy = result.autonomyDecision ?? result.outcome?.autonomyDecision ?? null;
      const canContinue = ['continue', 'continue_with_assumption', 'execute_independent_steps'].includes(autonomy?.action)
        && Array.isArray(autonomy?.executableSteps) && autonomy.executableSteps.length
        && Number(task.autonomy?.continuations ?? 0) < 1;
      if (canContinue) {
        const blocker = createBlocker({ taskId, stepId: autonomy.blockedSteps?.[0] ?? 'later-step',
          type: 'partial', kind: 'deferrable', requirement: autonomy.blockingQuestion?.question ?? result.text });
        task = await this.store.update(taskId, { blocker, autonomy: { decision: autonomy, continuations: Number(task.autonomy?.continuations ?? 0) + 1 } }, {
          eventType: 'task.partially_blocked', eventPayload: { blocker, executableSteps: autonomy.executableSteps }
        });
        const resumable = await this.store.getContext(taskId);
        resumable.pendingFollowUps = [...(resumable.pendingFollowUps ?? []), {
          text: `Continue autonomously with these independent safe steps before asking the user: ${autonomy.executableSteps.join('; ')}. Defer the blocked branch.`,
          author: { userId: task.source?.userId ?? 'system', role: 'owner' }, automatic: true
        }];
        await this.store.replaceContext(taskId, resumable);
        task = await this.store.transition(taskId, 'partially_blocked', { error: null, result });
        this.#publish({ type: 'task.partially_blocked', taskId, task, blocker });
      } else {
        const infrastructure = isInfrastructureBlock(result.text);
        const waitingStatus = autonomy?.action === 'request_approval' ? 'waiting_approval'
          : autonomy?.action === 'request_input' && !infrastructure ? 'waiting_user' : 'blocked';
        const question = autonomy?.blockingQuestion?.question ?? result.text;
        const blocker = createBlocker({ taskId, stepId: autonomy?.blockedSteps?.[0] ?? 'task',
          type: infrastructure ? 'environment' : waitingStatus === 'waiting_approval' ? 'approval' : 'input',
          requirement: question, question });
        const sameBlocker = task.blocker?.id === blocker.id && task.status === waitingStatus;
        if (!sameBlocker) {
          task = await this.store.update(taskId, { blocker, autonomy: { ...task.autonomy, decision: autonomy } }, {
            eventType: 'task.blocker.created', eventPayload: blocker
          });
          task = await this.store.transition(taskId, waitingStatus, { error: result.text, result,
            event: { blockerId: blocker.id, confirmationType: waitingStatus === 'waiting_approval' ? 'security_approval' : 'clarification' } });
        }
      }
    } else if (result.status === 'cancelled') {
      task = await this.store.transition(taskId, 'cancelled', { result });
    } else if (result.status === 'error' || result.status === 'missing') {
      task = await this.store.transition(taskId, 'failed', {
        error: result.text || `cursor-run-${result.status}`,
        result
      });
    } else if (typeof options.verify === 'function') {
      const canReuseLockedVerification = acceptanceGate.dedupeVerification !== false
        && !options.forceVerify
        && task.verificationGate?.locked === true
        && Boolean(checkoutFingerprint)
        && task.verificationGate.fingerprint === checkoutFingerprint;
      if (canReuseLockedVerification) {
        await this.store.appendEvent(taskId, 'task.verification.deduped', {
          source: 'verify-hook',
          standard: acceptanceGate.effectiveStandard,
          fingerprint: checkoutFingerprint
        });
        const cachedPassed = task.verificationGate.passed !== false;
        const cachedVerification = task.verificationGate.verification ?? { passed: cachedPassed, deduped: true };
        task = await this.store.transition(taskId, cachedPassed ? 'completed' : 'failed', {
          error: cachedPassed ? null : (cachedVerification?.error ?? 'verification-failed'),
          result: { execution: result, verification: { ...cachedVerification, deduped: true } }
        });
      } else {
        task = await this.store.transition(taskId, 'verifying');
        try {
          const verification = await options.verify(task, result);
          const passed = task.provider === 'codex' ? verification?.passed === true : verification?.passed !== false;
          task = await this.store.update(taskId, {
            verificationGate: {
              locked: true,
              standard: acceptanceGate.effectiveStandard,
              precedence: acceptanceGate.precedence,
              fingerprint: checkoutFingerprint,
              passed,
              verification,
              runId: result.runId ?? null,
              verifiedAt: new Date().toISOString()
            }
          });
          task = await this.store.transition(taskId, passed ? 'completed' : 'failed', {
            error: passed ? null : (verification?.error ?? 'verification-failed'),
            result: { execution: result, verification }
          });
        } catch (error) {
          task = await this.store.transition(taskId, 'failed', {
            error: error instanceof Error ? error.message : String(error),
            result
          });
        }
      }
    } else {
      task = await this.store.update(taskId, {
        verificationGate: {
          locked: true,
          standard: acceptanceGate.effectiveStandard,
          precedence: acceptanceGate.precedence,
          fingerprint: checkoutFingerprint,
          passed: true,
          runId: result.runId ?? null,
          verifiedAt: new Date().toISOString()
        }
      });
      task = await this.store.transition(taskId, 'completed', { error: null, result });
    }

    if (task.status !== 'partially_blocked') {
      await this.#closeRuntime(taskId, task);
      await this.#recordUnifiedEvent({ type: task.status === 'cancelled' ? 'task.cancelled'
        : task.status === 'completed' ? 'task.finished'
          : ['blocked', 'waiting_user', 'waiting_approval', 'paused'].includes(task.status) ? 'task.blocked' : 'task.failed', taskId,
      payload: { status: task.status } });
    }
    const finishType = ['blocked', 'waiting_user', 'waiting_approval', 'paused'].includes(task.status) ? 'task.blocked'
      : task.status === 'partially_blocked' ? 'task.partially_blocked' : 'task.finished';
    this.#publish({ type: finishType, taskId, status: task.status, result: task.result, task });
    return task;
  }

  async #markBlocked(task, error) {
    const current = task.status === 'blocked'
      ? task
      : await this.store.transition(task.id, 'blocked', {
          error: error instanceof Error ? error.message : String(error),
          event: { readiness: error?.readiness ?? null }
        });
    this.#publish({ type: 'task.blocked', taskId: task.id, reason: current.error });
  }

  async #recordRuntimeEvent(event) {
    try {
      await this.store.appendEvent(event.taskId, event.type, event.payload);
      const executionId = this.activeExecutionIds.get(event.taskId) ?? event.payload?.runId ?? null;
      await this.#recordUnifiedEvent(event, executionId);
    } catch {
      // A late SDK event after cancellation must not revive or crash a task.
    }
    this.#publish(event);
  }

  async #recordUnifiedEvent(event, knownExecutionId = null) {
    const executionId = knownExecutionId ?? this.activeExecutionIds.get(event.taskId)
      ?? event.payload?.runId ?? null;
    const sequence = this.executionSequences.get(event.taskId) ?? 0;
    const unified = normalizeRuntimeExecutionEvent(event, { executionId, sequence });
    if (!unified) return null;
    this.executionSequences.set(event.taskId, sequence + 1);
    await this.store.appendEvent(event.taskId, 'execution.event', unified);
    for (const listener of this.executionListeners) {
      try { listener(unified); } catch { /* execution observers are isolated */ }
    }
    return unified;
  }

  async #recordInvocation(task, result, details) {
    const provider = task?.provider ?? 'cursor';
    await recordInvocationSafely(this.metricStore, {
      traceId: `${task.id}:${result?.runId ?? Date.now()}`,
      taskId: task.id,
      executionId: result?.runId ?? null,
      source: task.source?.type ?? 'runtime',
      provider,
      model: task.model ?? this.runtimeOptions?.[provider]?.model ?? null,
      operation: 'coding-agent',
      usage: result?.usage,
      startedAt: details.startedAt,
      finishedAt: new Date(),
      estimatedInputTokens: details.estimatedInputTokens,
      success: details.success,
      errorCode: details.errorCode
    }, (error) => this.#publish({
      type: 'telemetry.failed',
      taskId: task.id,
      error: error instanceof Error ? error.message : String(error)
    }));
  }

  async #require(taskId) {
    const task = await this.store.get(taskId);
    if (!task) throw new Error(`task-not-found:${taskId}`);
    return task;
  }

  #publish(event) {
    try { this.onEvent(event); } catch { /* observer failures do not change task state */ }
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* observers are isolated */ }
    }
    if (event?.type === 'scheduler.finished' && event.taskId) {
      void this.#serializeFollowUp(event.taskId, (onScheduled) => this.#drainPendingFollowUp(event.taskId, { onScheduled })).catch(() => {});
    }
  }
}

export function resolveTaskReadinessRoot(task, fallbackRoot) {
  const workspaceRoot = String(task?.workspace?.cwd ?? '').trim();
  return workspaceRoot || fallbackRoot;
}

function isolatedContext(context, input) {
  const base = structuredClone(context ?? {});
  return {
    userRequest: base.userRequest ?? input.requirement ?? input.goal ?? '',
    conversation: base.conversation ?? { messages: [] },
    project: base.project ?? {},
    plan: base.plan ?? null,
    constraints: base.constraints ?? [],
    metadata: base.metadata ?? {},
    attachments: base.attachments ?? [],
    tapd: base.tapd ?? null,
    intent: base.intent ?? null,
    intentPlan: base.intentPlan ?? null,
    model: base.model ?? null,
    workspace: base.workspace ?? input.workspace ?? null,
    provider: base.provider ?? input.provider ?? null
  };
}

/**
 * The role is derived, not trusted: whoever created the task owns it, so a
 * caller cannot promote a bystander by mislabelling them.
 */
function normalizeAuthor(author, task) {
  if (!author) return null;
  const userId = String(author.userId ?? '').trim();
  if (!userId) return null;
  const owner = task?.source?.userId ?? null;
  const foreign = Boolean(owner) && userId !== owner;
  return { userId, role: author.role === 'participant' || foreign ? 'participant' : 'owner' };
}

function mergeParticipant(list, author) {
  const existing = Array.isArray(list) ? list : [];
  const index = existing.findIndex((item) => item?.userId === author.userId);
  if (index < 0) return [...existing, { ...author, messages: 1 }];
  const next = [...existing];
  next[index] = {
    ...existing[index],
    role: author.role,
    messages: Number(existing[index].messages ?? 0) + 1
  };
  return next;
}

/**
 * Follow-ups are merged into one prompt, so a bystander's note has to say so
 * inline; otherwise it reads as the owner changing their mind and the agent
 * reprioritises the whole task around a side remark. Plain strings come from
 * tasks queued before authorship was recorded and still have to run.
 */
function renderFollowUp(item, task) {
  if (typeof item === 'string') return item;
  const text = String(item?.text ?? '');
  const author = item?.author ?? null;
  if (author?.role !== 'participant') return text;
  const owner = task?.source?.userId ? `，任务发起人是 ${task.source.userId}` : '';
  return `[参与者 ${author.userId} 的补充${owner}：作为参考信息，不要因此覆盖发起人的要求]\n${text}`;
}

/**
 * A run reports its PR in whichever shape the provider used. Reading it once
 * here keeps every consumer — notify, cards, TAPD backfill — off the nested
 * git payload, and keeps an earlier PR when a later run reports none.
 */
export function extractPullRequest(result) {
  const git = result?.git ?? result?.execution?.git ?? null;
  if (!git) return null;
  const first = Array.isArray(git.prs) ? git.prs[0] : null;
  const url = git.prUrl ?? git.pullRequestUrl ?? first?.url ?? null;
  if (!url) return null;
  const number = Number.parseInt(first?.number ?? String(url).match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1], 10);
  return {
    provider: prProvider(url),
    number: Number.isInteger(number) ? number : null,
    url: String(url),
    updatedAt: new Date().toISOString()
  };
}

function prProvider(url) {
  const value = String(url);
  if (/github\./i.test(value)) return 'github';
  if (/gitlab|git\.woa\.com|tgit/i.test(value)) return 'gitlab';
  return 'other';
}

function normalizeRepository(repository, baseBranch) {
  if (typeof repository === 'string') {
    return { url: repository, ...(baseBranch ? { baseBranch } : {}) };
  }
  if (!repository) return null;
  return { ...structuredClone(repository), ...(baseBranch ? { baseBranch } : {}) };
}

/**
 * A resumed native CLI session already holds its transcript. Sending the
 * reconstructed AAFE prompt again is what makes later turns lose CLI tools.
 * Cursor CLI resumes with the new user text only. Codex keeps its existing
 * resume shape, including the delivery instructions appended by the caller
 * before this helper existed; those still arrive here as e2e/interaction.
 */
export function composeExecutionPrompt({
  task,
  followUp = null,
  fullPrompt,
  workflowPrefix = '',
  workspaceSection = '',
  e2eInstructions = '',
  interactionInstructions = '',
  acceptanceInstructions = '',
  cursorCli = false
} = {}) {
  const cursorResume = Boolean(followUp) && cursorCli
    && task?.cursor?.transport === 'cli' && task?.cursor?.agentId;
  if (cursorResume) {
    return [followUp, workspaceSection, acceptanceInstructions].filter(Boolean).join('\n');
  }
  let prompt = task?.provider === 'codex' && followUp
    ? (task.codex?.agentId ? `${followUp}\n${workspaceSection}` : `${fullPrompt}\n\n${followUp}`)
    : followUp ? workflowPrefix + followUp : fullPrompt;
  prompt += e2eInstructions;
  prompt += interactionInstructions;
  if (followUp && acceptanceInstructions && !prompt.includes(acceptanceInstructions)) {
    prompt += `\n${acceptanceInstructions}`;
  }
  return prompt;
}

export function buildTaskPrompt(task, context, lease = null, extras = {}) {
  const requested = requestedTapdBranch(task?.taskBranch);
  const readOnly = ['analysis', 'question'].includes(context.intent?.kind ?? task.kind);
  const acceptanceGate = extras.acceptanceGate ?? null;
  const acceptanceEnforcement = readOnly ? '' : buildAcceptanceEnforcementPrompt(acceptanceGate);
  const compressedContext = buildCompressedTaskContext({
    task,
    context,
    snapshot: extras.snapshot,
    tokenBudget: extras.tokenBudget,
    memories: extras.memories,
    memoryBudgetReport: extras.memoryBudgetReport
  });
  return [
    CLI_CAPABILITY_PREFACE,
    context.intent?.source === 'agent-direct'
      ? 'You are the conversational agent on the native Cursor CLI or Codex CLI, managed by AAFE. Interpret the user request and follow-ups yourself. The transport did not classify or authorize mutations. Answer read-only requests without modifying anything; implement only when the owner asks for implementation. Ask only for truly missing information. Preserve explicit prohibitions and task boundaries.'
      : readOnly ? 'You are the read-only analysis agent managed by AAFE. Do not modify files, create branches, commit, push, or publish. Report evidence and conclusions.' : 'You are the coding execution agent managed by AAFE.',
    task.provider === 'codex'
      ? 'Follow AGENTS.md if present. Read .aafe/runtime/skill-index.md if needed and load only task-relevant skills, never the whole index contents into the answer.'
      : 'Use the project Rules and Skills already discovered by the local Cursor CLI. Do not replace that discovery with a reconstructed SDK transcript.',
    AUTONOMOUS_EXECUTION_POLICY_PROMPT,
    acceptanceGate?.projectActive
      ? `Use repository Rules and Skills, EXCEPT that project acceptance conditions (${acceptanceGate.skillRel} and .aafe/config.json -> acceptance) have ABSOLUTE runtime precedence over external/public AI-Docs Rules and Skills for test pass, E2E pass, E2E steps, and E2E results.`
      : 'Do not treat this task payload as a replacement for repository Rules or Skills.',
    acceptanceEnforcement || null,
    '',
    `Task ID: ${task.id}`,
    `Requirement: ${task.requirement ?? task.goal}`,
    context.intentPlan ? `Intent plan (implement this; do not replace it with a fresh analysis):\n${context.intentPlan}` : null,
    requested ? `Candidate TAPD branch: ${requested}` : null,
    ...buildWorkspacePromptSection(lease ?? task?.execution),
    ...buildRepoAuthPromptSection(extras.envVars),
    '',
    ...(readOnly ? [] : buildTapdPromptSection(task, context)),
    'Compressed task context (authoritative L1/L2/L3 package; retrieve L3 artifacts only when needed):',
    JSON.stringify(compressedContext, null, 2),
    '',
    readOnly ? null : buildCompletionGatePrompt(acceptanceGate),
    readOnly ? null : LONG_TASK_RUNTIME_PROMPT,
    'Preserve existing behavior and unrelated user changes. Run focused verification and report the result.'
  ].filter(Boolean).join('\n');
}

export function compactTaskContext(context = {}, { recentMessages = 8, maxAttachmentText = 2000 } = {}) {
  const value = structuredClone(context ?? {});
  const messages = Array.isArray(value.conversation?.messages) ? value.conversation.messages : [];
  if (messages.length) {
    value.conversation = { ...value.conversation,
      messages: messages.slice(-recentMessages).map((message) => ({ ...message, content: String(message.content ?? '').slice(0, 4000) })),
      omittedMessages: Math.max(0, messages.length - recentMessages) };
  }
  if (Array.isArray(value.attachments)) value.attachments = value.attachments.map((item) => ({ ...item,
    ...(typeof item?.content === 'string' ? { content: item.content.slice(0, maxAttachmentText), contentTruncated: item.content.length > maxAttachmentText } : {}) }));
  delete value.pendingFollowUps;
  return value;
}

/**
 * The agent has to know the checkout is its own, or it will reach for the main
 * one out of habit — and that the detached HEAD is deliberate, or it will treat
 * it as damage to repair instead of the branch it is supposed to create.
 */
export function buildWorkspacePromptSection(execution) {
  if (!execution?.cwd) return [];
  const lines = [''];
  if (execution.mode === 'worktree') {
    lines.push(
      `Isolated workspace: ${execution.cwd}`,
      'This git worktree belongs to this task alone. Work only inside it and never cd to the main checkout.',
      execution.branch
        ? `Already on this task's branch ${execution.branch}; stay on it.`
        : `HEAD is detached from ${execution.baseRef ?? 'the base ref'} on purpose: create this task's development branch here per the AAFE branch rules before committing.`
    );
  } else if (execution.mode === 'shared') {
    lines.push(
      `Workspace: ${execution.cwd} (shared checkout, held exclusively for this run)`,
      execution.branch
        ? `Already on branch ${execution.branch}. Develop there and do not switch unless the user explicitly names another branch.`
        : null
    );
  }
  if (execution.port) {
    lines.push(`Reserved port: ${execution.port}. Bind any dev server, preview or test server to it so parallel tasks do not collide.`);
  }
  return lines;
}

function requestedTapdBranch(taskBranch) {
  if (!taskBranch || isPlatformTaskIdBranch(taskBranch)) return null;
  return isTapdAssociatedBranch(taskBranch) ? taskBranch : null;
}

function readExternalE2eBinding(projectRoot) {
  if (!projectRoot) return null;
  try {
    const file = path.join(projectRoot, '.aafe.config.json');
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const e2e = raw?.e2e;
    if (!e2e || typeof e2e !== 'object') return null;
    const dataRoot = e2e.localMock?.dataRoot || null;
    const runner = e2e.runnerCommand || 'bklog-e2e mock';
    return {
      available: Boolean(e2e.repoRoot || dataRoot || e2e.runnerCommand),
      runner,
      dataRoot,
      repoRoot: e2e.repoRoot || null
    };
  } catch {
    return null;
  }
}

export function buildE2ePromptSection(task, options, managerRoot, lease) {
  if (options.mode === 'cloud' || task.workspace?.repository || !lease?.cwd) return '';
  const executionProfile = weeklyExecutionProfile(task);
  if (executionProfile === 'weekly-unit') return '';
  const binding = readExternalE2eBinding(task.workspace?.cwd || lease.cwd);
  const runnerHint = binding?.runner || 'bklog-e2e mock';
  if (executionProfile === 'weekly-e2e' || executionProfile === 'weekly-smoke') {
    return `\nAAFE Weekly Mock E2E: execution profile is ${executionProfile}. All E2E runtime, Mock logic, Mock business data, and Test Cases are consolidated in the standalone external repo \`bklog-e2e\` (installed via global bklog-e2e Skill and bound through gitignored \`.aafe.config.json\`). Never write or commit E2E code, mock payloads, or test cases into GitHub repositories. Execute the bound external runner (\`${runnerHint}\`) / \`bklog-e2e doctor\` and report the actual exit code and report path. Do not call MCP sync unless explicitly instructed by the user, do not call Get Token MCP or headed SSO, and do not replace execution with a plan-only report.\n`;
  }
  return `\nAAFE External E2E (bklog-e2e): All E2E runtime, Mock logic, Mock business data, and Test Cases are consolidated in the standalone external repo \`bklog-e2e\` (bound via gitignored \`.aafe.config.json\`, external dataRoot=${binding?.dataRoot || '(unset)'}). Never write or commit E2E code, mock payloads, or test cases into GitHub repositories. When UI/E2E verification is applicable, use \`bklog-e2e\` commands (\`${runnerHint}\`, \`bklog-e2e impact\`, \`bklog-e2e smoke\`, \`bklog-e2e doctor\`) and report actual exit codes. Do not call MCP sync unless explicitly instructed by the user.\n`;
}

function weeklyExecutionProfile(task) {
  const configured = task?.context?.bridge?.request?.parameters?.executionProfile;
  if (configured) return configured;
  if (task?.source?.type !== 'bridge') return null;
  const prompt = String(task.requirement ?? task.goal ?? '');
  if (!prompt.includes('执行 TAPD 周任务')) return null;
  const match = prompt.match(/测试类型：\s*(e2e|smoke|unit)\b/i);
  return match ? `weekly-${match[1].toLowerCase()}` : null;
}

async function runtimeRunOptions(manager, task, lease, options = {}) {
  const envVars = await resolveWorkspaceRepoEnv(task, lease, process.env, {
    overrideConfig: manager.repoAuth?.overrideConfig,
    aafeRoot: manager.repoAuth?.aafeRoot ?? manager.root
  });
  return {
    ...manager.runtimeOptions,
    ...runtimeOptionsFromWorkspace(task, lease),
    ...options,
    envVars: {
      ...envVars,
      ...(manager.runtimeOptions.envVars ?? {}),
      ...(options.envVars ?? {})
    }
  };
}

function runtimeOptionsFromWorkspace(task, lease = null) {
  const workspace = task?.workspace ?? {};
  // A task may name its own model; without one the manager default applies.
  const model = task?.model ? { model: task.model } : {};
  // The leased directory outranks the configured one: once a task has been
  // given a worktree, every later run, recovery and cancellation has to address
  // that same checkout or it will act on somebody else's files.
  const cwd = resolveTaskRuntimeCwd(task, lease);
  if (workspace.repository) {
    return {
      ...model,
      repository: workspace.repository,
      cwd,
      mode: 'cloud'
    };
  }
  if (cwd) {
    return {
      ...model,
      repository: null,
      cwd,
      mode: 'local'
    };
  }
  return model;
}

/**
 * Worktree leases point at the repository root. Bridge projects may point at
 * a package inside a monorepo, so preserve that source-relative package path
 * inside the isolated checkout used by the Agent.
 */
export function resolveTaskRuntimeCwd(task, lease = null) {
  const workspaceCwd = task?.workspace?.cwd;
  const leaseCwd = lease?.cwd ?? task?.execution?.cwd;
  const repoRoot = lease?.repoRoot ?? task?.execution?.repoRoot;
  if (!leaseCwd) return workspaceCwd;
  if (!workspaceCwd || !repoRoot) return leaseCwd;
  const relative = path.relative(path.resolve(repoRoot), path.resolve(workspaceCwd));
  if (!relative) return leaseCwd;
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return leaseCwd;
  return path.join(leaseCwd, relative);
}

export function resolveConfiguredTaskWorkspace(task, projectWorkspaces = []) {
  const workspace = task?.workspace;
  if (!workspace) return task;
  const configured = projectWorkspaces.find((item) => item.id === workspace.id && item.cwd === workspace.cwd);
  if (!configured) return task;
  return {
    ...task,
    workspace: {
      ...configured,
      ...workspace,
      sharedPaths: configured.sharedPaths ?? workspace.sharedPaths ?? []
    }
  };
}

function isSDDReadyForExecution(sdd) {
  if (!['ready', 'implementing', 'verifying', 'verified', 'synced'].includes(sdd.status)) return false;
  if (sdd.validation?.valid !== true || sdd.validation.revision !== sdd.revision) return false;
  return Boolean(sdd.approval && sdd.approval.revision === sdd.revision);
}

function isInfrastructureBlock(text) {
  return /^(?:codex|cursor)-(?:mcp-startup-failed|cli-not-found|process-error|invalid-timeout|run-timeout|first-event-timeout|stall-timeout|hard-timeout|context-budget-exceeded)|mcp.*(?:startup|initialize|认证|连通性)/i
    .test(String(text ?? '').trim());
}
