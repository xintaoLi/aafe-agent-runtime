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

import { createTaskId } from '../../../src/agent-platform/tasks/TaskStore.js';
import { createHash } from 'node:crypto';
import { parseTapdAssociation } from '../../../src/agent-platform/tasks/tapdPolicy.js';
import { leadingCandidate } from './candidates.js';
import { isExplicitAnchor, isWarmCompleted, ownedBy, resolveTaskAnchor, WARM_COMPLETED_MS } from './context.js';
import { isNewWork } from './intent.js';
import { renderIntentPlan } from './taskIntent.js';
import { isTerminalStatus } from './session.js';
import { pickSmalltalkReply } from './smalltalk.js';
import { fastIntent } from './understand.js';
import {
  classifyWorkspaceTarget,
  extractWorkspaceTargets,
  formatWorkspaceList,
  formatWorkspacePrompt,
  selectDevelopmentBranch,
  toTaskWorkspace
} from './workspace.js';

export async function resolveWeComAction(command, context, manager) {
  const { source } = context;
  const resolved = await bindImplicitCommand(command, context, manager);
  command = resolved;
  if (command.type === 'error') return command;

  if (command.type === 'create') {
    return createRequirementTask(referencedRequirement(command.requirement, context.quote), context, manager, command.intent, command.provider, command.plan);
  }

  if (command.type === 'need-workspace') {
    return {
      type: 'need-workspace',
      requirement: command.requirement,
      provider: command.provider ?? null,
      message: formatWorkspacePrompt(context.botRoot ?? process.cwd(), context.workspaces ?? [])
    };
  }

  if (command.type === 'workspace-choice') {
    return chooseWorkspaceAndCreate(command, context, manager);
  }

  if (command.type === 'workspace-list') {
    const current = context.workspace?.id ?? context.currentWorkspace ?? null;
    return { type: 'workspace-list', message: formatWorkspaceList(context.workspaces ?? [], current) };
  }

  if (command.type === 'workspace-pick') {
    return {
      type: 'workspace-pick',
      message: formatWorkspaceList(context.workspaces ?? [], context.workspace?.id ?? null)
    };
  }

  if (command.type === 'workspace-switch') {
    const workspace = context.switchWorkspace?.(command.target, source.conversationId);
    if (workspace) return { type: 'workspace-switched', workspace };
    // The picker card's 当前目录 button and raw paths are not store entries.
    const selected = resolveChoice(command, context);
    if (selected.type === 'error') {
      return { type: 'error', message: `找不到仓库 ${command.target}。发送「仓库」查看列表。` };
    }
    context.rememberWorkspace?.(source.conversationId, selected.workspace);
    return { type: 'workspace-switched', workspace: selected.workspace };
  }

  if (command.type === 'continue') {
    const task = await requireTask(manager, command.taskId);
    if (!task || !canAccessTask(task, source)) {
      return { type: 'error', message: `找不到任务 ${command.taskId}` };
    }
    const targets = extractWorkspaceTargets(command.message);
    if (targets.length > 1) return { type: 'error', message: '本条补充指定了多个目标仓库，请明确本次使用哪个仓库。' };
    if (targets.length) {
      const selected = resolveChoice({ target: targets[0] }, context);
      if (selected.type === 'error') return selected;
      const requested = toTaskWorkspace(selected.workspace, context.botRoot ?? process.cwd());
      if (!task.workspace || requested.cwd !== task.workspace.cwd || requested.repository !== (task.workspace.repository ?? null)) {
        return { type: 'error', message: '补充中的仓库与原任务不一致，不会切换原任务的工作区。请明确原任务，或发送“做：新需求”另建任务。' };
      }
    }
    // An explicit `继续 <TaskID>` arrives without anchor metadata, so ownership
    // is settled here: in a group that is how a third party joins as a
    // participant rather than silently becoming the task's author.
    return {
      type: 'continue',
      task,
      message: command.message,
      anchor: command.anchor ?? 'explicit',
      via: command.via ?? 'task-id',
      // Carried through the re-wrap, or the evidence that bound the message is
      // gone by the time anything logs it.
      confidence: command.confidence ?? null,
      continuation: command.continuation ?? null,
      plan: command.plan || null,
      actorRole: command.actorRole ?? (ownedBy(task, source) ? 'owner' : 'participant'),
      ownerId: command.ownerId ?? task.source?.userId ?? null
    };
  }

  if (command.type === 'need-followup') {
    return { type: 'error', message: `请补充内容：继续 ${command.taskId}：<补充>` };
  }

  if (command.type === 'ambiguous-continue') {
    return ambiguousTasks(await listOpenTasks(manager, source, { match: 'owner' }), 'continue', source);
  }

  if (command.type === 'ack') {
    return ackReply(await listOpenTasks(manager, source, { match: 'owner' }), source);
  }

  if (command.type === 'status') {
    const task = await requireTask(manager, command.taskId);
    if (!task || !canAccessTask(task, source)) {
      return { type: 'error', message: `找不到任务 ${command.taskId}` };
    }
    return { type: 'status', task, scheduler: manager.stats?.() ?? null };
  }

  if (command.type === 'process') {
    const task = await requireTask(manager, command.taskId);
    if (!task || !canAccessTask(task, source)) {
      return { type: 'error', message: `找不到任务 ${command.taskId}` };
    }
    return { type: 'process', task, taskId: task.id };
  }

  if (command.type === 'cancel') {
    const task = await requireTask(manager, command.taskId);
    if (!task || !canAccessTask(task, source)) {
      return { type: 'error', message: `找不到任务 ${command.taskId}` };
    }
    if (!canControlTask(task, source)) return foreignControl(task);
    const cancelled = await manager.cancel(task.id);
    return { type: 'cancelled', task: cancelled };
  }

  if (command.type === 'list') {
    const match = source.chattype === 'group' ? 'conversation' : 'user';
    const open = await listOpenTasks(manager, source, { match });
    return { type: 'list', tasks: open, scoped: match };
  }

  return { type: 'help' };
}

/** Short yes/no answers authorize only a unique, owned, waiting gate. */
export async function resolvePendingGateReply(text, source, manager) {
  if (!source.userId || !source.conversationId) return null;
  if (!/^(?:是|同意|好的|好|可以|需要|yes|y|ok|okay|否|不同意|不用|不需要|先不要|跳过|no|n)[。.!！]?$/i.test(String(text ?? '').trim())) return null;
  const { all, open } = await listConversationTasks(manager, source, { match: 'owner' });
  const waiting = all.filter((task) => task.status === 'blocked'
    && ['commit', 'pr', 'tapd_backfill'].includes(task.delivery?.pendingGate));
  if (!waiting.length) return null;
  const otherOpen = open.filter((task) => !waiting.includes(task));
  if (waiting.length !== 1 || otherOpen.length) {
    return { type: 'error', message: '有多个可能关联的任务，请明确回复「继续 <TaskID>：同意/跳过」，不会自动选择确认目标。\n'
      + [...waiting, ...otherOpen].map((task) => formatTaskChoice(task, source)).join('\n') };
  }
  return { type: 'continue', taskId: waiting[0].id, message: String(text).trim(),
    actorRole: 'owner', anchor: 'pending-gate', via: 'owner-pending-gate' };
}

async function createRequirementTask(requirement, context, manager, intent = null, providerHint = null, plan = null) {
  if (!intent) intent = fastIntent(requirement);
  let workspace = resolveCreateWorkspace(context);
  if (!context.workspaceSelected) {
    for (const text of (context.requestTexts ?? [requirement]).slice().reverse()) {
      const targets = extractWorkspaceTargets(text);
      if (!targets.length) continue;
      if (targets.length > 1) return { type: 'error', message: '本条消息指定了多个目标仓库，请明确本次使用哪个仓库。' };
      const selected = resolveChoice({ target: targets[0] }, context);
      if (selected.type === 'error') return selected;
      workspace = selected.workspace;
      break;
    }
  }
  const needsWorkspace = intent ? intent.needsCode !== false : true;
  const provider = providerHint ?? context.provider ?? 'cursor';
  if (!workspace && context.requireWorkspace && needsWorkspace) {
    return {
      type: 'need-workspace',
      requirement,
      intent,
      provider,
      message: (intent?.kind === 'agent' ? '请选择本次会话的目标仓库，消息将交给 Codex 处理。\n'
        : intent?.kind === 'analysis' ? '已明确仅分析，只需补充执行仓库。\n' : '已明确需要修改实现，只需补充执行仓库。\n')
        + formatWorkspacePrompt(context.botRoot ?? process.cwd(), context.workspaces ?? [])
    };
  }
  const botRoot = context.botRoot ?? process.cwd();
  const taskWorkspace = toTaskWorkspace(workspace ?? (needsWorkspace ? null : botWorkspace(botRoot)), botRoot);
  const branchChoice = selectDevelopmentBranch({ requirement, workspace: taskWorkspace, intent });
  const workspaceRecord = taskWorkspace
    ? { ...taskWorkspace, branchSelection: branchChoice.source }
    : taskWorkspace;
  const source = context.source;
  const id = source?.messageId
    ? `task-wecom-${createHash('sha256').update(JSON.stringify([source.chatbotId, source.conversationId, source.userId, source.messageId])).digest('hex').slice(0, 24).replace(/(.{16})(.{8})/, '$1-$2')}`
    : createTaskId();
  const existing = typeof manager.get === 'function' ? await manager.get(id) : null;
  if (source?.messageId && existing?.id === id && existing.source?.messageId === source.messageId) {
    return existing.status === 'created'
      ? { type: 'created', task: existing, start: true, workspace: existing.workspace, intent }
      : { type: 'status', task: existing };
  }
  // The model is pinned here and reused by every later run of this task, so a
  // follow-up cannot silently switch models mid-conversation.
  const routed = provider === 'codex' ? { model: context.codexModel ?? null }
    : context.selectModel?.({ stage: 'task', intent, text: requirement }) ?? null;
  const tapd = buildTaskTapdContext(requirement, context.tapd);
  const task = await manager.create({
    id,
    kind: ['analysis', 'question'].includes(intent?.kind) ? 'analysis' : 'requirement',
    goal: requirement,
    requirement,
    provider,
    repository: workspaceRecord?.repository ?? context.repository ?? null,
    baseBranch: workspaceRecord?.baseBranch ?? context.baseBranch ?? 'main',
    taskBranch: branchChoice.branch,
    workspace: workspaceRecord,
    ...(routed?.model ? { model: routed.model } : {}),
    source: context.source,
    context: {
      userRequest: requirement,
      workspace: workspaceRecord,
      attachments: context.attachments ?? [],
      tapd,
      provider,
      ...(intent ? { intent } : {}),
      ...(plan ? { intentPlan: plan } : {}),
      ...(routed ? { model: routed } : {})
    }
  });
  return { type: 'created', task, start: true, workspace: workspaceRecord, intent, model: routed, provider };
}

function buildTaskTapdContext(requirement, tapdConfig) {
  const config = tapdConfig && typeof tapdConfig === 'object' ? tapdConfig : { enabled: true };
  return {
    enabled: config.enabled !== false,
    config,
    association: parseTapdAssociation(requirement)
  };
}

function botWorkspace(root) {
  return { id: 'local', name: 'Bot 运行目录', cwd: root, repository: null, mode: 'local' };
}

async function chooseWorkspaceAndCreate(command, context, manager) {
  const selected = resolveChoice(command, context);
  if (selected.type === 'error') return selected;
  context.rememberWorkspace?.(context.source?.conversationId, selected.workspace);
  return createRequirementTask(command.requirement, {
    ...context,
    workspace: selected.workspace,
    workspaceSelected: true,
    requireWorkspace: false
  }, manager, command.intent ?? null, command.provider, command.plan);
}

function resolveChoice(command, context) {
  const target = String(command.target ?? command.text ?? '').trim();
  const listed = (context.workspaces ?? []).find((item) => {
    const key = target.toLowerCase();
    return item.id === key || item.name.toLowerCase() === key;
  });
  if (listed) return { type: 'ok', workspace: listed };
  if (target === 'local' || target === '本地') {
    return {
      type: 'ok',
      workspace: {
        id: 'local',
        name: 'Bot 运行目录',
        cwd: context.botRoot,
        repository: null,
        mode: 'local'
      }
    };
  }
  const classified = classifyWorkspaceTarget(target, context.botRoot);
  if (classified.kind === 'local') {
    return {
      type: 'ok',
      workspace: {
        id: 'adhoc-local',
        name: classified.cwd,
        cwd: classified.cwd,
        repository: null,
        mode: 'local'
      }
    };
  }
  if (classified.kind === 'remote') {
    return {
      type: 'ok',
      workspace: {
        id: 'adhoc-remote',
        name: classified.repository,
        cwd: context.botRoot,
        repository: classified.repository,
        baseBranch: context.baseBranch ?? 'main',
        mode: 'cloud'
      }
    };
  }
  return { type: 'error', message: '无法识别仓库。请发送「本地」、本地路径、远程地址，或「仓库」里的 id。' };
}

function resolveCreateWorkspace(context) {
  if (context.workspace) return context.workspace;
  if (context.repository) {
    return {
      id: 'default',
      name: context.repository,
      cwd: context.botRoot,
      repository: context.repository,
      baseBranch: context.baseBranch ?? 'main',
      mode: 'cloud'
    };
  }
  return null;
}

async function bindImplicitCommand(command, context, manager) {
  const { source } = context;
  if (command.type === 'implicit-route' || command.type === 'implicit-continue') {
    // Conversation scope, not owner scope: a quote may point at a task somebody
    // else in the group started. Ownership is applied per anchor kind instead,
    // so an implicit binding still only ever reaches the speaker's own work.
    const { all } = await listConversationTasks(manager, source, { match: 'conversation' });
    const anchor = await resolveTaskAnchor({
      tasks: all,
      source,
      text: command.text ?? command.message ?? '',
      quote: context.quote ?? null,
      lookup: (id) => requireTask(manager, id),
      now: context.now,
      staleMs: staleWindow(command.intent, context),
      warmCompletedMs: context.warmCompletedMs,
      strictRecent: command.intent?.source === 'agent-direct'
    });
    if (command.type === 'implicit-continue') {
      if (command.intent?.source === 'agent-direct' && context.agentRouter) {
        const owned = all.filter((task) => ownedBy(task, source) && task.status !== 'cancelled');
        try {
          const decision = await context.agentRouter({
            text: command.message,
            tasks: owned,
            quote: context.quote,
            latestTaskId: owned[0]?.id ?? anchor.task?.id ?? null,
            boundTaskId: null
          });
          const routed = await applyLlmRoute({
            ...decision,
            action: 'continue',
            taskId: decision?.taskId || owned[0]?.id || anchor.task?.id,
            continuation: 'last'
          }, {
            text: command.message,
            intent: command.intent,
            owned: anchor.task && !owned.some((task) => task.id === anchor.task.id) ? [anchor.task, ...owned] : owned,
            source,
            quote: context.quote,
            manager: context.manager
          });
          if (routed.type === 'continue') return routed;
        } catch {
          // The plan step is optional for an explicit continuation. Losing the
          // planner must not drop the instruction.
        }
      }
      return followUp(anchor, all, command.message, source, command.intent);
    }
    return routeFreeform(command, anchor, all, source, { ...context, manager });
  }
  if (command.type === 'implicit-status') {
    const open = await listOpenTasks(manager, source, { match: 'owner' });
    if (open.length === 1) return { type: 'status', taskId: open[0].id };
    return ambiguousTasks(open, 'status', source);
  }
  if (command.type === 'implicit-cancel') {
    const open = await listOpenTasks(manager, source, { match: 'owner' });
    if (open.length === 1) return { type: 'cancel', taskId: open[0].id };
    return ambiguousTasks(open, 'cancel', source);
  }
  if (command.type === 'ambiguous-continue') {
    const open = await listOpenTasks(manager, source, { match: 'owner' });
    if (open.length === 1) return { type: 'need-followup', taskId: open[0].id };
  }
  return command;
}

async function routeFreeform(command, anchor, tasks = [], source = {}, context = {}) {
  const intent = command.intent ?? null;
  const prefer = intentPreference(intent) ?? command.prefer ?? 'work';
  const text = command.text;
  if (anchor.kind === 'missing') {
    return { type: 'error', message: `找不到任务 ${anchor.taskId}` };
  }
  // Naming several tasks is as deliberate as naming one, so it is answered
  // before any wording heuristic gets to reinterpret the message.
  if (anchor.kind === 'multiple') return multipleTargets(anchor.candidates, source);
  // Naming or quoting a task is a deliberate act, so it outranks any wording
  // heuristic. Starting separate work while pointing at an old task is what
  // `做：<需求>` is for.
  if (isExplicitAnchor(anchor) && intent?.source === 'agent-direct' && context.agentRouter) {
    const owned = tasks.filter((task) => ownedBy(task, source) && task.status !== 'cancelled');
    const subject = owned.some((task) => task.id === anchor.task.id) ? owned : [anchor.task, ...owned];
    try {
      const decision = await context.agentRouter({
        text,
        tasks: subject,
        quote: context.quote,
        latestTaskId: anchor.task.id,
        boundTaskId: anchor.task.id
      });
      return await applyLlmRoute({
        ...decision,
        action: 'continue',
        taskId: anchor.task.id,
        continuation: 'quoted'
      }, {
        text, intent, owned: subject, source, quote: context.quote, manager: context.manager
      });
    } catch {
      return continueAnchor(anchor, text);
    }
  }
  if (isExplicitAnchor(anchor)) return continueAnchor(anchor, text);
  if (intent?.source === 'agent-direct' && context.agentRouter) {
    const owned = tasks.filter((task) => ownedBy(task, source) && task.status !== 'cancelled');
    try {
      const decision = await context.agentRouter({
        text,
        tasks: owned,
        quote: context.quote,
        latestTaskId: owned[0]?.id ?? null,
        boundTaskId: null
      });
      return await applyLlmRoute(decision, {
        text, intent, owned, source, quote: context.quote, manager: context.manager
      });
    } catch (error) {
      // A bad target id is a real answer. A failed coordinator is not: the
      // message still belongs to the latest task, and that task's model is
      // what should read it.
      if (error?.message === 'llm-route-invalid-target') {
        return { type: 'error', message: '会话协调暂时未能完成，本次未执行任何任务。请稍后重试。' };
      }
      if (owned[0]) return continueOnTask(owned[0], text, source);
      return { type: 'create', requirement: text, intent };
    }
  }
  if (intent?.source === 'agent-direct') {
    // Only identity, explicit references and session scope are decided here.
    // Whether this is analysis, implementation or clarification is Codex's job.
    const gated = anchorGate(anchor, source);
    if (gated) return gated;
    if (anchor.task) return continueAnchor(anchor, text);
    return { type: 'create', requirement: text, intent };
  }
  if (prefer === 'new' || (prefer !== 'follow' && isNewWork(text))) {
    // A classifier that labels the decision as "code" would otherwise start a
    // second investigation whose requirement is the decision itself.
    if (anchor.kind === 'recent' && !isNewWork(text) && (intent?.action === 'apply' || intent?.kind === 'followup')) {
      return continueAnchor(anchor, text);
    }
    return { type: 'create', requirement: text, intent };
  }
  // Standalone work is already gone by here, so what is left would have landed
  // on the implicit anchor. Where that anchor declined, so does routing.
  const gated = anchorGate(anchor, source, intent);
  if (gated) return gated;
  if (prefer === 'follow') return followUp(anchor, tasks, text, source, intent);
  // `work`: nothing in the wording pointed anywhere and the classifier hedged.
  // Live work owned by the speaker takes it, which is what a reply in a running
  // conversation almost always means; the reply says which task it went to so a
  // wrong guess is visible and correctable in one message.
  if (anchor.task) return continueAnchor(anchor, text);
  return { type: 'create', requirement: text, intent };
}

function referencedRequirement(instruction, quote) {
  const text = String(instruction ?? '').trim();
  const quoted = String(quote?.text ?? '').trim();
  if (!quoted) return text;
  return [
    text,
    '',
    '引用的线上问题上下文：',
    quoted,
    '',
    '上下文处理步骤：',
    '1. 先阅读完整对话与附件，按参与者和时间顺序提取事实、用户反馈、链接参数、截图现象、期望结果及已尝试操作。',
    '2. 合并重复或互相补充的信息，区分事实、推测和待确认项，形成一段可独立理解的问题摘要。',
    '3. 从问题摘要生成本次任务定义：处理对象、当前行为、期望行为、可能影响范围和验收要点。',
    '4. 再以该任务定义为入口查找直接相关的代码与数据流，并继续执行任务。不要只解析 URL，也不要逐句机械复述聊天。',
    '',
    '分析约束：先基于引用内容概括用户可观察到的现象和业务入口，再查找与该现象直接相关的代码与数据流。',
    '不得用仓库中偶然发现的其他报错、测试配置或环境问题替代引用问题；若引用内容不足以识别现象，只报告缺失信息，不得猜测根因。'
  ].join('\n');
}

/**
 * The two ways an implicit anchor refuses to guess. Both name what the speaker
 * can point at, because a refusal without a next line is just a dead end.
 */
function anchorGate(anchor, source = {}, intent = null) {
  if (anchor.kind === 'multiple') return multipleTargets(anchor.candidates, source);
  if (anchor.kind === 'ambiguous') {
    return ambiguousTasks(anchor.candidates, 'continue', source, anchor.ranking);
  }
  if (anchor.kind === 'stale') return staleTarget(anchor.candidates[0], intent);
  return null;
}

/**
 * Two tasks named in one message. Running the instruction against either would
 * be a coin flip with a branch on the line, and running it against both is not
 * something one message can ask for, so the split has to be the user's.
 */
function multipleTargets(candidates = [], source = {}) {
  const ids = candidates.map((task) => formatTaskChoice(task, source)).join('\n');
  return {
    type: 'error',
    message: `这条消息同时指向多个任务，一条指令只能作用于一个。\n${ids}\n请分开发送，例如「继续 ${candidates[0].id}：<指令>」。`
  };
}

/**
 * Beyond the window the "last active task" is a guess about yesterday, and an
 * agent restarted on it is expensive to undo. Naming it keeps resuming to one
 * copied line.
 */
function staleTarget(task, intent = null) {
  if (intent?.action === 'ship') {
    return {
      type: 'error',
      message: `提交类操作不会自动认领旧任务。\`${task.id}\` 已经有一段时间没有动静，要对它执行请发「继续 ${task.id}：<指令>」。`
    };
  }
  return {
    type: 'error',
    message: `你最近的任务 \`${task.id}\` 已经很久没有动静，不会自动接在它后面。要接着做请发「继续 ${task.id}：<补充>」，新需求直接发即可。`
  };
}

/**
 * §13's higher bar for irreversible work, expressed as a shorter memory rather
 * than an extra question. Appending a sentence to yesterday's task is cheap to
 * undo; pushing a branch, opening a PR or writing back to TAPD against the
 * wrong one is not, so a submit instruction only claims a task that is still
 * visibly warm and otherwise asks to be pointed at one.
 */
const SHIP_STALE_MS = 2 * 60 * 60 * 1000;

function staleWindow(intent, context = {}) {
  if (intent?.action === 'ship') return context.shipStaleMs ?? SHIP_STALE_MS;
  return context.staleMs;
}

/**
 * The explicit follow-up path: `继续：<补充>`, or wording that reads as an
 * addendum. Without a target this reports why instead of inventing one.
 */
function followUp(anchor, tasks = [], message, source = {}, intent = null) {
  if (anchor.kind === 'missing') {
    return { type: 'error', message: `找不到任务 ${anchor.taskId}` };
  }
  if (anchor.task) return continueAnchor(anchor, message);
  const gated = anchorGate(anchor, source, intent);
  if (gated) return gated;
  // Someone else's live task cannot be joined by accident; 2.2 participation
  // needs the speaker to point at it.
  if (anchor.foreignActive?.length) return needAnchor(anchor.foreignActive, source);
  return noFollowUpTarget(tasks, source);
}

function continueOnTask(task, text, source) {
  return {
    type: 'continue',
    taskId: task.id,
    message: [
      '这是当前任务的后续消息。请根据它确认意图，列出逐步实现步骤和注意事项，然后在当前任务和当前分支上执行。不要新开任务。',
      text
    ].join('\n\n'),
    actorRole: 'owner',
    anchor: 'recent',
    via: 'target-llm',
    continuation: 'last',
    ownerId: task.source?.userId ?? source.userId ?? null
  };
}

function isClearContinuation(text) {
  const body = String(text ?? '').trim();
  return /^继续执行(?:任务)?(?:\s*[:：]|$)/.test(body)
    || /^继续\s*[:：]/.test(body)
    || /继续执行下一步|继续下一步/.test(body);
}

async function applyLlmRoute(decision, { text, intent, owned, source, quote, manager }) {
  if (decision && decision.action !== 'create' && decision.action !== 'ask' && owned[0]
    && !decision.taskId
    && (decision.action === 'continue' || !decision.action || isClearContinuation(text))) {
    decision = { ...decision, action: 'continue', taskId: owned[0].id, continuation: decision.continuation || 'last' };
  }
  const plan = renderIntentPlan(decision);
  if (decision?.action === 'create') return { type: 'create', requirement: text, intent, ...(plan ? { plan } : {}) };
  if (decision?.action === 'ask' && typeof decision.question === 'string' && decision.question.trim()) {
    return { type: 'error', agentRouteQuestion: true, message: decision.question };
  }
  const selected = owned.find((task) => task.id === decision?.taskId);
  const latest = selected && await requireTask(manager, selected.id);
  if (decision?.action !== 'continue' || !latest || !ownedBy(latest, source) || !canControlTask(latest, source)) {
    throw new Error('llm-route-invalid-target');
  }
  const continuation = ['last', 'quoted', 'other'].includes(decision.continuation)
    ? decision.continuation
    : (!quote?.present && selected.id === owned[0]?.id ? 'last' : 'other');
  return {
    type: 'continue',
    taskId: selected.id,
    message: text,
    actorRole: 'owner',
    anchor: 'agent',
    via: 'llm-intent',
    continuation,
    ...(plan ? { plan } : {}),
    ownerId: latest.source?.userId ?? null
  };
}

function continueAnchor(anchor, message) {
  return {
    type: 'continue',
    taskId: anchor.taskId,
    message,
    anchor: anchor.kind,
    via: anchor.via,
    confidence: anchor.confidence ?? null,
    actorRole: anchor.actorRole,
    ownerId: anchor.ownerId
  };
}

/**
 * A non-owner may contribute, but only on purpose: an implicit reply must not
 * land in a task started by somebody else, or two people's work merges.
 */
function needAnchor(foreignActive, source = {}) {
  const ids = foreignActive.map((task) => formatTaskChoice(task, source)).join('\n');
  return {
    type: 'error',
    message: `你在本群没有进行中的任务。要补充别人的任务，请引用那条任务消息，或带上 Task ID。\n${ids}\n用法：继续 <TaskID>：<补充>`
  };
}

/**
 * Explicit `继续` with nothing live: name the speaker's last finished task so
 * they can resume it by copying one line instead of hunting for its ID.
 */
function noFollowUpTarget(tasks = [], source = {}) {
  const latest = tasks.find((task) => ownedBy(task, source)) ?? null;
  if (latest && isTerminalStatus(latest.status)) {
    return {
      type: 'error',
      message: `当前没有进行中的任务。最近结束的是 \`${latest.id}\`，要接着做请发「继续 ${latest.id}：<补充>」。`
    };
  }
  return {
    type: 'error',
    message: source.chattype === 'group'
      ? '你在本群没有可继续的任务。其他人的任务请用「继续 <TaskID>：<补充>」。'
      : '当前会话没有未结束任务。直接发需求或 TAPD 链接即可创建。'
  };
}

/**
 * The classifier only overrides routing when it is sure; a hedged answer keeps
 * the keyword preference the parser already produced. The 0.7 bar for `new`
 * exists so an open task never swallows a clearly standalone request.
 */
function intentPreference(intent) {
  if (!intent) return null;
  if (intent.kind === 'followup') return intent.confidence >= 0.5 ? 'follow' : null;
  return intent.confidence >= 0.7 ? 'new' : null;
}

function ambiguousTasks(open, action, source = {}, ranking = []) {
  if (open.length === 0) {
    return {
      type: 'error',
      message: source.chattype === 'group'
        ? '你在本群没有未结束任务。其他人的任务请带上显式 Task ID。'
        : '当前会话没有未结束任务。直接发需求或 TAPD 链接即可创建。'
    };
  }
  const leading = leadingCandidate(ranking);
  const ids = open
    .map((task) => formatTaskChoice(task, source, task.id === leading?.taskId))
    .join('\n');
  const usage = action === 'status'
    ? '用法：状态 <TaskID>'
    : action === 'cancel'
      ? '用法：取消 <TaskID>'
      : '用法：继续 <TaskID>：<补充>';
  return {
    type: 'error',
    message: `有多个未结束任务，请带上显式 Task ID。\n${ids}\n${usage}`
  };
}

/**
 * The hint is only attached when the wording clearly favours one task. Marking
 * a near-tie as the likely answer teaches the user to accept whatever the bot
 * listed first, which is the mistake the question exists to avoid.
 */
function formatTaskChoice(task, source = {}, likely = false) {
  const owner = task.source?.userId && source.chattype === 'group'
    ? ` · ${task.source.userId}`
    : '';
  const hint = likely ? ' · 内容最接近' : '';
  return `- ${task.id}（${task.status}${owner}${hint}）${taskTitle(task)}`;
}

function taskTitle(task) {
  const goal = String(task.requirement ?? task.goal ?? '').replace(/\s+/g, ' ').trim();
  if (!goal) return '';
  return `\n  ${goal.length > 40 ? `${goal.slice(0, 40)}…` : goal}`;
}

function ackReply(open, source = {}) {
  if (open.length === 1) {
    return {
      type: 'ack',
      message: `任务 **${open[0].id}** 还在进行中。直接发补充即可继续，或发送「状态」。`
    };
  }
  if (open.length > 1) return ambiguousTasks(open, 'continue', source);
  // Nothing running, so there is nothing to acknowledge. Printing the manual
  // here was the same reflex that made greetings feel mechanical.
  return { type: 'ack', message: pickSmalltalkReply('thanks') ?? '收到。' };
}

export async function listOpenTasks(manager, source = {}, { match = 'user' } = {}) {
  const { open } = await listConversationTasks(manager, source, { match });
  return open;
}

/**
 * Classification needs to know whether a follow-up word can land somewhere:
 * live work, or a just-completed owned task still inside the warm window.
 */
export async function listOwnerContinuable(manager, source = {}, {
  now = Date.now,
  warmMs = WARM_COMPLETED_MS
} = {}) {
  const { all, open } = await listConversationTasks(manager, source, { match: 'owner' });
  const ts = typeof now === 'function' ? now() : Number(now);
  const hasRecentCompleted = all.some((task) => isWarmCompleted(task, ts, warmMs));
  return {
    open,
    hasActiveTask: open.length > 0,
    hasRecentTask: open.length > 0 || hasRecentCompleted
  };
}

async function listConversationTasks(manager, source = {}, { match = 'user' } = {}) {
  // Narrowed by the store's index so a chat message does not wait on every task
  // file on disk. The local filter stays as the authority: the query only ever
  // asks for a subset of what it accepts, and a manager without index support
  // simply returns more.
  const tasks = await manager.list({ limit: 200, sourceType: 'wecom', ...scopeQuery(source, match) });
  const mine = tasks
    .filter((task) => matchesWeComSource(task, source, match))
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  return {
    all: mine,
    open: mine.filter((task) => !isTerminalStatus(task.status)),
    latest: mine[0] ?? null
  };
}

function scopeQuery(source = {}, match = 'user') {
  if (match === 'owner') {
    return {
      ...(source.conversationId ? { conversationId: source.conversationId } : {}),
      ...(source.userId ? { userId: source.userId } : {})
    };
  }
  if (match === 'conversation' && source.conversationId) {
    return { conversationId: source.conversationId };
  }
  return source.userId ? { userId: source.userId } : {};
}

function matchesWeComSource(task, source = {}, match = 'user') {
  if (task.source?.type !== 'wecom') return false;
  if (match === 'owner') {
    if (source.conversationId && task.source.conversationId !== source.conversationId) return false;
    if (source.userId) return task.source.userId === source.userId;
    return true;
  }
  if (match === 'conversation' && source.conversationId) {
    return task.source.conversationId === source.conversationId;
  }
  if (source.userId) return task.source.userId === source.userId;
  return true;
}

export function canAccessTask(task, source = {}) {
  if (!task) return false;
  if (task.source?.type !== 'wecom') return true;
  if (source.conversationId && task.source.conversationId === source.conversationId) return true;
  if (source.userId && task.source.userId === source.userId) return true;
  return false;
}

/**
 * Reading a task and stopping it are different rights. Anyone in the
 * conversation may see one — that is how a group follows work — but killing a
 * run that is halfway through writing files costs its owner everything and the
 * bystander nothing, so only the person who started it may end it.
 *
 * Tasks with no recorded owner predate this and stay controllable, otherwise
 * they would be unstoppable.
 */
export function canControlTask(task, source = {}) {
  if (!task) return false;
  if (task.source?.type !== 'wecom') return true;
  const owner = task.source?.userId ?? null;
  if (!owner) return true;
  return source.userId === owner;
}

function foreignControl(task) {
  return {
    type: 'error',
    message: `任务 \`${task.id}\` 由 ${task.source?.userId ?? '其他人'} 发起，只有发起人能终止。你可以引用它补充内容。`
  };
}

async function requireTask(manager, taskId) {
  try {
    return await manager.get(taskId);
  } catch (error) {
    if (/task-not-found|invalid-task-id/.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}
