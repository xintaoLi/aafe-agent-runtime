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

import { describeWeComError } from './logger.js';
import { buildTaskPresentation } from './presentation.js';
import { notifyTargetFromSource, sourceFromFrame } from './session.js';
import {
  buildAgentUIState,
  lastThinkingActivity,
  mergeText,
  renderAgentUI
} from './ui.js';

const TERMINAL = new Set(['task.finished', 'task.failed', 'task.cancelled', 'task.blocked']);
/**
 * Bringing an agent up is five events the user cannot act on, and listing them
 * as "过程" made the boot sequence look like the work. They now only move the
 * one-line status, and everything before the first token reads as 准备任务. Only
 * events worth interrupting for are logged into the process list.
 */
const STATUS = {
  'scheduler.queued': { status: 'created' },
  'scheduler.started': { status: 'created' },
  'cursor.agent.created': { status: 'created' },
  'cursor.agent.resumed': { status: 'created' },
  'task.cursor.bound': { status: 'created' },
  'cursor.run.started': { status: 'thinking', log: 'Agent 已开始执行' },
  'cursor.run.recovered': { status: 'thinking', log: '已恢复 Agent 执行' },
  'cursor.run.completed': { status: 'thinking' },
  'task.followup.queued': { status: 'thinking', log: '已收到补充' },
  'task.followup.pending': { status: 'thinking', log: '即将开始下一轮' },
  'task.blocked': { status: 'blocked', log: '被阻塞' },
  'task.partially_blocked': { status: 'partially_blocked', log: '部分步骤受阻，继续执行其余步骤' },
  'task.failed': { status: 'failed', log: '失败' },
  'task.cancelled': { status: 'canceled', log: '已取消' }
};
const MAX_BLOCKS = 80;
const MAX_BYTES = 18_000;
const ARCHIVE_LIMIT = 80;
const TEXT_FLUSH_MS = 800;
const HEARTBEAT_MS = 45_000;
const DANCE_MS = 0;
const STALL_MS = 15 * 60_000;

/**
 * WeCom stops accepting updates 10 minutes after the message that opened the
 * stream, and a code task routinely outlives that. The stream is closed one
 * minute early on purpose: hitting 846608 costs the frame that carried it, so
 * the last thing the user sees would be a view with no explanation in it.
 * After that the progress keeps flowing as pushed messages, which is the only
 * channel a bot can still write to on its own.
 */
const STREAM_TTL_MS = 9 * 60_000;
const PUSH_INTERVAL_MS = 3 * 60_000;
// A pushed message is a normal markdown message, far tighter than a stream.
const PUSH_MAX_BYTES = 3_000;
const STREAM_EXPIRED_ERRCODE = 846608;

/**
 * A WeCom stream reply is plain markdown text with no spinner element. Keep
 * the visible status text steady; motion and decorative emoji make the bot feel
 * less like the Codex agent output users expect.
 */
const DANCE_FRAMES = [''];

export function danceFrame(tick = 0) {
  const frames = DANCE_FRAMES.length;
  const index = ((Math.trunc(Number(tick)) || 0) % frames + frames) % frames;
  return DANCE_FRAMES[index];
}

export function formatProgressEvent(event = {}) {
  // The unified channel rewrites the provider's `*.run.started` into this
  // event, and the notifier drops the original on the legacy channel. The
  // message therefore has to be produced here: without it a run that has not
  // called a tool yet renders as a bare "思考中" with nothing under it.
  if (event.type === 'execution.started') {
    return { kind: 'status', text: 'thinking', log: 'Agent 已开始执行' };
  }
  if (event.type === 'thinking.delta') {
    const text = eventText(event.payload);
    return text ? { kind: 'thinking', text } : null;
  }
  if (event.type === 'message.delta') {
    const text = eventText(event.payload);
    return text ? { kind: 'assistant', text, messageId: event.payload?.messageId } : null;
  }
  if (event.type === 'tool.started') {
    const tools = event.payload?.tools ?? (event.payload?.tool
      ? [{ name: event.payload.tool, detail: event.payload.detail ?? '' }] : []);
    return tools.length ? { kind: 'tool', tools } : null;
  }
  if (['execution.completed', 'execution.failed', 'execution.cancelled'].includes(event.type)) {
    return { kind: 'terminal', type: event.type };
  }
  const type = event.type?.replace(/^codex\./, 'cursor.').replace(/^task\.codex\./, 'task.cursor.');
  if (!type) return null;
  if (TERMINAL.has(type)) return { kind: 'terminal', type, ...(type === 'task.blocked' ? { log: '被阻塞' } : {}) };
  const status = STATUS[type];
  if (status) {
    return {
      kind: 'status',
      text: status.status ?? status.text,
      log: status.log || false,
      extra: event.payload?.error ?? event.error ?? event.reason
    };
  }
  if (type === 'cursor.message') return formatCursorMessage(event.payload);
  return null;
}

/**
 * The one view both channels render. WeCom's stream body exposes a single
 * `content` field, so status line, recent thinking steps, current output and
 * eventually the result all live in this document and are refreshed in place;
 * the pushed-message channel reuses it so the two surfaces never disagree.
 */
export function renderProgressView({
  header,
  transcript = [],
  footer = '',
  status = 'thinking',
  finished = false,
  tick = 0,
  taskId = '',
  presentation = null,
  // A pushed message never refreshes, so an animation frame would freeze there
  // as a stray character instead of reading as motion.
  animate = true,
  expanded = false,
  maxBytes = MAX_BYTES,
  supportsTemplateCards = true,
  // Only a streaming reply renders `<think>` as a collapsible area; a pushed
  // markdown message would show the tag as literal text.
  thinkTag = false,
  closeThinking = false
} = {}) {
  const dancing = animate && !finished && status !== 'canceling' && status !== 'canceled'
    && status !== 'completed' && status !== 'failed' && status !== 'blocked';
  return fitStreamDocument(renderAgentUI(buildAgentUIState({
    header: header && dancing ? danceOnTitle(header, tick) : header,
    transcript,
    footer,
    status,
    finished,
    expanded,
    taskId,
    presentation,
    supportsTemplateCards,
    thinkTag,
    thinkClosed: finished || closeThinking
  }), { thinkTag }), maxBytes);
}

export function createWeComProgressHub({
  replyProgress,
  pushMessage,
  supportsTemplateCard = () => true,
  logger = console,
  now = () => Date.now(),
  textFlushMs = TEXT_FLUSH_MS,
  heartbeatMs = HEARTBEAT_MS,
  danceMs = DANCE_MS,
  streamTtlMs = STREAM_TTL_MS,
  pushIntervalMs = PUSH_INTERVAL_MS,
  stallMs = STALL_MS,
  onStall = null
} = {}) {
  const sessions = new Map();
  const archives = new Map();
  // The title animation needs its own cadence: without it the frame would only
  // advance when the Agent emits something, so a silent step looks frozen.
  const tickMs = danceMs > 0 ? Math.max(500, danceMs) : Math.min(heartbeatMs, 15_000);
  const timer = setInterval(() => { void tickAll(); }, tickMs);
  if (typeof timer.unref === 'function') timer.unref();

  async function tickAll() {
    for (const session of [...sessions.values()]) {
      if (session.finished) continue;
      if (stallMs > 0 && now() - session.lastEventAt >= stallMs) {
        await stallSession(session);
        continue;
      }
      await flushSession(session, { heartbeat: true });
    }
  }

  /**
   * @param handoff true when the notifier will send its own terminal message,
   * so a session already on the pushed channel must not send a second one.
   */
  async function flushSession(session, { finish = false, footer = '', heartbeat = false, handoff = false } = {}) {
    if (!session || session.finished) return false;
    if (heartbeat && !finish && !shouldTick(session, now())) return false;
    if (session.mode === 'stream' && !finish && streamAged(session, now())) {
      await closeAgedStream(session);
      if (session.finished) return false;
    }
    return session.mode === 'push'
      ? pushSession(session, { finish, footer, handoff })
      : streamSession(session, { finish, footer, handoff });
  }

  async function streamSession(session, { finish, footer, handoff }) {
    const ts = now();
    session.updatedAt = ts;
    session.lastFlushAt = ts;
    const content = renderProgressView({
      header: session.header,
      transcript: session.transcript,
      status: session.status,
      footer,
      finished: finish,
      tick: session.tick,
      taskId: session.taskId,
      presentation: session.presentation,
      animate: danceMs > 0,
      supportsTemplateCards: Boolean(supportsTemplateCard?.()),
      thinkTag: true
    });
    capture(session, { finished: finish });
    if (!finish) session.tick += 1;
    if (!finish && session.lastContent === content) return true;
    try {
      await replyProgress?.(session.frame, session.streamId, content, finish);
      session.lastContent = content;
      if (finish) {
        session.finished = true;
        sessions.delete(session.taskId);
      }
      return true;
    } catch (error) {
      // The frame that hit the expiry is lost, so the pushed channel has to
      // resend it rather than wait out an interval.
      if (isStreamExpired(error) && canPush(session)) {
        logger.event?.('progress.degraded', { taskId: session.taskId, reason: 'expired', to: 'push' });
        session.mode = 'push';
        session.pushedAt = 0;
        session.dirty = false;
        return pushSession(session, { finish, footer, handoff });
      }
      const reason = describeWeComError(error);
      logger.error?.(`wecom-progress-failed:${session.taskId}:${reason}`);
      logger.event?.('progress.failed', { taskId: session.taskId, error: reason });
      session.finished = true;
      sessions.delete(session.taskId);
      return false;
    }
  }

  async function pushSession(session, { finish, footer, handoff }) {
    const ts = now();
    if (finish) {
      session.finished = true;
      capture(session, { finished: true });
      sessions.delete(session.taskId);
      if (handoff || !canPush(session)) return false;
    } else if (session.pushedAt && ts - session.pushedAt < pushIntervalMs) {
      session.dirty = true;
      return true;
    }
    const content = renderProgressView({
      header: session.header,
      transcript: session.transcript,
      status: session.status,
      footer: footer || (finish ? '' : RUNNING_NOTICE),
      finished: finish,
      animate: false,
      taskId: session.taskId,
      presentation: session.presentation,
      maxBytes: PUSH_MAX_BYTES,
      supportsTemplateCards: Boolean(supportsTemplateCard?.())
    });
    capture(session, { finished: finish });
    session.updatedAt = ts;
    session.lastFlushAt = ts;
    session.pushedAt = ts;
    session.dirty = false;
    if (!finish && session.lastPushContent === content) return true;
    try {
      await pushMessage?.(session.target, content);
      session.lastPushContent = content;
      logger.event?.('progress.push', { taskId: session.taskId, finish });
      return true;
    } catch (error) {
      const reason = describeWeComError(error);
      logger.error?.(`wecom-progress-push-failed:${session.taskId}:${reason}`);
      logger.event?.('progress.push.failed', { taskId: session.taskId, error: reason });
      session.finished = true;
      sessions.delete(session.taskId);
      return false;
    }
  }

  /**
   * Closing the stream ourselves keeps the explanation visible: the frame still
   * lands, so the user reads why the live view stopped instead of watching it
   * freeze mid-task.
   */
  async function closeAgedStream(session) {
    const handoff = canPush(session);
    const content = renderProgressView({
      header: session.header,
      transcript: session.transcript,
      status: session.status,
      footer: handoff ? handoffNotice(pushIntervalMs) : STREAM_STOP_NOTICE,
      // The task is still running, so this is a closed stream, not a result.
      finished: false,
      animate: false,
      taskId: session.taskId,
      presentation: session.presentation,
      supportsTemplateCards: Boolean(supportsTemplateCard?.()),
      thinkTag: true,
      closeThinking: true
    });
    capture(session, { finished: false });
    try {
      await replyProgress?.(session.frame, session.streamId, content, true);
    } catch (error) {
      logger.event?.('progress.stream.close.failed', {
        taskId: session.taskId,
        error: describeWeComError(error)
      });
    }
    logger.event?.('progress.degraded', { taskId: session.taskId, reason: 'ttl', to: handoff ? 'push' : 'none' });
    if (!handoff) {
      session.finished = true;
      sessions.delete(session.taskId);
      return;
    }
    session.mode = 'push';
    // The frame just sent carries the current view, so the first pushed update
    // waits a full interval instead of repeating it.
    session.pushedAt = now();
    session.dirty = false;
  }

  function canPush(session) {
    return Boolean(pushMessage && session.target);
  }

  function streamAged(session, ts) {
    return streamTtlMs > 0 && ts - session.openedAt >= streamTtlMs;
  }

  function shouldTick(session, ts) {
    if (session.mode === 'push') return ts - session.pushedAt >= pushIntervalMs;
    if (streamAged(session, ts)) return true;
    if (danceMs > 0 && ts - session.lastFlushAt >= danceMs) return true;
    return ts - session.updatedAt >= heartbeatMs;
  }

  async function stallSession(session) {
    if (!session || session.finished) return false;
    session.lastEventAt = now();
    const current = lastActivity(session);
    appendBlock(session, { kind: 'status', text: '长时间无新输出' });
    const extra = current
      ? `最后进展：${current}`
      : '期间没有任何新的过程输出';
    logger.event?.('progress.stalled', { taskId: session.taskId });
    const flushed = await flushSession(session, {
      finish: false,
      footer: `${extra}。任务仍在运行，可查询状态或显式取消。`
    });
    try {
      await onStall?.(session.taskId);
    } catch (error) {
      logger.error?.(`wecom-progress-stall-failed:${session.taskId}:${describeWeComError(error)}`);
    }
    return flushed;
  }

  function capture(session, extra = {}) {
    if (!session?.taskId) return;
    archives.set(session.taskId, {
      header: session.header,
      transcript: session.transcript.slice(),
      status: extra.status ?? session.status,
      finished: extra.finished ?? session.finished,
      taskId: session.taskId,
      presentation: session.presentation
    });
    if (archives.size <= ARCHIVE_LIMIT) return;
    const oldest = archives.keys().next().value;
    archives.delete(oldest);
  }

  return {
    open({ taskId, frame, streamId, header, source }) {
      if (!taskId || !frame || !streamId) return;
      sessions.set(taskId, {
        taskId,
        frame,
        streamId,
        header,
        // Where progress goes once the stream expires. A conversation we cannot
        // address actively simply loses the live view at that point.
        target: notifyTargetFromSource(source ?? sourceFromFrame(frame)),
        mode: 'stream',
        transcript: [],
        status: 'created',
        openedAt: now(),
        updatedAt: now(),
        lastEventAt: now(),
        lastFlushAt: 0,
        pushedAt: 0,
        dirty: false,
        tick: 0,
        finished: false
      });
    },
    has(taskId) {
      return sessions.has(taskId);
    },
    renderProcess(taskId) {
      const snap = sessions.get(taskId) ?? archives.get(taskId);
      if (!snap) return '';
      return renderProgressView({
        header: snap.header,
        transcript: snap.transcript,
        status: snap.status,
        finished: snap.finished,
        expanded: true,
        animate: false,
        taskId: snap.taskId,
        presentation: snap.presentation,
        maxBytes: MAX_BYTES,
        supportsTemplateCards: Boolean(supportsTemplateCard?.())
      });
    },
    async tick() {
      return tickAll();
    },
    async handle(event, { task } = {}) {
      const session = sessions.get(event?.taskId);
      if (!session || session.finished) return false;
      const item = formatProgressEvent(event);
      if (!item) return false;
      session.lastEventAt = now();
      if (item.kind === 'terminal') {
        const finalTask = task ?? event.task ?? { id: event.taskId, status: event.status };
        const terminalText = [
          event?.payload?.content,
          event?.payload?.text,
          finalTask?.result?.text,
          finalTask?.result?.content,
          finalTask?.blocker?.question,
          finalTask?.blocker?.message,
          finalTask?.error?.message,
          typeof finalTask?.error === 'string' ? finalTask.error : null
        ].find((value) => typeof value === 'string' && value.trim());
        // Keep the terminal result separate from the last public commentary.
        // The result is rendered in its own section and must not swallow the
        // final progress sentence when buildAgentUIState omits it there.
        if (terminalText) appendBlock(session, { kind: 'assistant', text: terminalText, messageId: 'terminal' });
        session.presentation = buildTaskPresentation(finalTask, event);
        session.status = session.presentation.status;
        const delivered = await flushSession(session, {
          finish: true,
          // On the pushed channel the notifier already owns the terminal
          // message, and it carries the files, PR and media this view does not.
          handoff: true
        });
        // The initial controls card is intentionally not recreated here.
        // Terminal content is delivered as selectable native text.
        return delivered;
      }
      if (item.kind === 'status') {
        session.status = item.text;
        if (item.log || item.extra) {
          const line = typeof item.log === 'string' ? item.log : item.text;
          appendBlock(session, { kind: 'status', text: item.extra ? `${line}：${item.extra}` : line });
        }
        return flushSession(session);
      }
      if (item.kind === 'tool') {
        if (session.status === 'created' || session.status === 'thinking') session.status = 'executing';
        appendBlock(session, item);
        if (item.text) mergeTextBlock(session, { kind: 'assistant', text: item.text, messageId: item.messageId });
        return flushSession(session);
      }
      if (item.kind === 'thinking' || item.kind === 'assistant') {
        if (session.status === 'created') session.status = 'thinking';
        const last = session.transcript[session.transcript.length - 1];
        const same = last?.kind === item.kind && (!item.messageId || last.messageId === item.messageId);
        mergeTextBlock(session, item);
        session.updatedAt = now();
        if (!same || now() - session.lastFlushAt >= textFlushMs) return flushSession(session);
        return true;
      }
      return true;
    },
    async fail(taskId, error) {
      const session = sessions.get(taskId);
      if (!session) return false;
      session.status = 'failed';
      appendBlock(session, { kind: 'status', text: `启动失败：${error instanceof Error ? error.message : error}` });
      return flushSession(session, {
        finish: true,
        footer: `任务 **${taskId}** 启动失败`
      });
    },
    async beginCancel(taskId) {
      const session = sessions.get(taskId);
      if (!session || session.finished) return false;
      session.status = 'canceling';
      return flushSession(session, { finish: false });
    },
    async cancel(taskId) {
      const session = sessions.get(taskId);
      if (!session) return false;
      session.status = 'canceled';
      return flushSession(session, {
        finish: true,
        footer: `任务 **${taskId}** 已终止`
      });
    },
    async close() {
      clearInterval(timer);
      sessions.clear();
    }
  };
}

export function formatCursorMessage(payload = {}) {
  const tools = Array.isArray(payload.tools) && payload.tools.length
    ? payload.tools
    : extractToolsFromPayload(payload);
  if (tools.length) return { kind: 'tool', tools,
    ...(payload.text ? { text: payload.text, messageId: payload.messageId } : {}) };
  const thinking = payload.thinking || extractThinkingFromPayload(payload);
  if (thinking && !payload.text) return { kind: 'thinking', text: thinking };
  const text = payload.text || extractTextFromPayload(payload);
  if (text) return { kind: 'assistant', text, ...(payload.messageId ? { messageId: payload.messageId } : {}) };
  return null;
}

/** Recover the latest run from persisted public events after a Bot restart. */
export function renderStoredProcess(task, events = []) {
  if (!task) return '';
  let start = 0;
  for (let index = 0; index < events.length; index += 1) {
    if (['task.workspace.leased', 'task.prompt.budget'].includes(events[index].type)) start = index;
  }
  const snapshot = { transcript: [] };
  for (const event of events.slice(start)) {
    const item = formatProgressEvent(event);
    if (!item || item.kind === 'terminal') continue;
    if (item.kind === 'assistant' || item.kind === 'thinking') mergeTextBlock(snapshot, item);
    else if (item.kind === 'tool') {
      appendBlock(snapshot, item);
      if (item.text) mergeTextBlock(snapshot, { kind: 'assistant', text: item.text, messageId: item.messageId });
    } else if (item.kind === 'status' && (item.log || item.extra)) {
      appendBlock(snapshot, { kind: 'status', text: [item.log, item.extra].filter(Boolean).join('：') });
    }
  }
  const finished = ['completed', 'failed', 'blocked', 'cancelled'].includes(task.status);
  return renderProgressView({ transcript: snapshot.transcript, status: task.status,
    presentation: finished ? buildTaskPresentation(task) : null,
    taskId: task.id, finished, expanded: true, animate: false,
    supportsTemplateCards: true });
}

const STREAM_STOP_NOTICE = '实时进度已到企微 10 分钟上限，且无法继续推送。请发送 `状态` 查询；完成后如可推送会再通知。';
const RUNNING_NOTICE = '任务仍在执行，尚无结果。';

function handoffNotice(pushIntervalMs) {
  const minutes = Math.max(1, Math.round(pushIntervalMs / 60_000));
  return `实时进度已到企微 10 分钟上限，任务仍在后台运行。\n后续进度改为每约 ${minutes} 分钟单独发一条，完成后推送结果。`;
}

export function isStreamExpired(error) {
  const code = Number(error?.errcode ?? error?.errCode);
  if (code === STREAM_EXPIRED_ERRCODE) return true;
  const message = String(error?.errmsg ?? error?.errMsg ?? error?.message ?? '');
  return /stream message update expired/i.test(message);
}

function danceOnTitle(header, tick) {
  const lines = String(header).split('\n');
  lines[0] = `${lines[0]} ${danceFrame(tick)}`.trim();
  return lines.join('\n');
}

function lastActivity(session) {
  return lastThinkingActivity(session?.transcript ?? []);
}

function appendBlock(session, block) {
  const last = session.transcript[session.transcript.length - 1];
  if (last && last.kind === block.kind && last.kind === 'status' && last.text === block.text) return;
  session.transcript.push(block);
  if (session.transcript.length > MAX_BLOCKS) {
    session.transcript = session.transcript.slice(-MAX_BLOCKS);
  }
}

function mergeTextBlock(session, block) {
  const last = session.transcript[session.transcript.length - 1];
  if (last && last.kind === block.kind && (!block.messageId || last.messageId === block.messageId)) {
    last.text = mergeText(last.text, block.text);
    return;
  }
  appendBlock(session, { kind: block.kind, text: block.text, ...(block.messageId ? { messageId: block.messageId } : {}) });
}

function extractToolsFromPayload(payload) {
  const tools = [];
  if (/tool/i.test(String(payload?.type ?? ''))) {
    const raw = payload.toolCall ?? payload.tool_call ?? payload.message?.toolCall ?? payload.message?.tool_call ?? payload;
    const name = raw?.name ?? raw?.toolName ?? raw?.function?.name;
    if (name) tools.push({ name, detail: toolDetail(raw) });
  }
  const content = payload?.message?.content ?? payload?.message?.message?.content ?? [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!/tool/i.test(String(block?.type ?? ''))) continue;
      const name = block.name ?? block.toolName ?? block.toolCall?.name;
      if (name) tools.push({ name, detail: toolDetail(block) });
    }
  }
  return tools;
}

function extractThinkingFromPayload(payload) {
  const content = payload?.message?.content ?? [];
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => ['thinking', 'reasoning', 'thought'].includes(block?.type))
    .map((block) => block.thinking ?? block.text ?? '')
    .filter(Boolean)
    .join('');
}

function extractTextFromPayload(payload) {
  if (payload?.text) return String(payload.text);
  const content = payload?.message?.content ?? [];
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && block.text)
    .map((block) => block.text)
    .join('');
}

/**
 * A unified `thinking.delta` carries its text under `thinking`, not `text`.
 * Reading only `text`/`content` therefore dropped every reasoning chunk, which
 * is why the collapsible block had nothing but tool summaries in it.
 */
function eventText(payload = {}) {
  return String(payload?.text ?? payload?.content ?? payload?.thinking ?? '').trim();
}

function toolDetail(tool) {
  const input = tool?.input ?? tool?.args ?? tool?.arguments ?? tool?.params ?? {};
  if (typeof input === 'string') return input.slice(0, 160);
  if (!input || typeof input !== 'object') return '';
  const file = input.path ?? input.file ?? input.filename ?? input.target_file;
  const query = input.query ?? input.pattern ?? input.grep;
  const command = input.command ?? input.cmd;
  if (file && query) return `${file} · ${query}`;
  return String(file ?? query ?? command ?? '').slice(0, 160);
}

/**
 * Prefer keeping the folded conclusion intact. Drop earlier thinking lines
 * first; only then shorten the conclusion body. The closing tag stays so the
 * client can still expand what remains.
 */
function fitStreamDocument(text, maxBytes) {
  let value = String(text ?? '');
  if (!Number.isFinite(maxBytes) || Buffer.byteLength(value) <= maxBytes) return value;
  value = shrinkThinkingBeforeConclusion(value, maxBytes);
  if (Buffer.byteLength(value) <= maxBytes) return value;
  value = shrinkFoldedConclusion(value, maxBytes);
  if (Buffer.byteLength(value) <= maxBytes) return value;
  return clipUtf8KeepEnds(value, maxBytes);
}

function shrinkThinkingBeforeConclusion(text, maxBytes) {
  const openToken = '<think>\n';
  const closeToken = '\n</think>';
  const mark = '\n**详细分析**\n';
  const open = text.indexOf(openToken);
  const close = text.indexOf(closeToken, open + openToken.length);
  if (open < 0 || close < 0) return text;
  const markAt = text.indexOf(mark, open);
  const splitAt = markAt > open && markAt < close ? markAt : close;
  const lines = text.slice(open + openToken.length, splitAt).split('\n').filter(Boolean);
  if (lines.length < 2) return text;
  let count = lines.length;
  let next = text;
  while (count > 1 && Buffer.byteLength(next) > maxBytes) {
    count = Math.max(1, Math.floor(count / 2));
    const kept = lines.slice(-count).join('\n');
    next = text.slice(0, open + openToken.length) + kept + text.slice(splitAt);
  }
  return next;
}

function shrinkFoldedConclusion(text, maxBytes) {
  const mark = '\n**详细分析**\n';
  const closeToken = '\n</think>';
  const markAt = text.indexOf(mark);
  const close = text.indexOf(closeToken, markAt + mark.length);
  if (markAt < 0 || close < 0) return text;
  const prefix = text.slice(0, markAt + mark.length);
  const suffix = text.slice(close);
  const note = '\n…（超出单条消息长度，折叠内已截断）\n';
  let room = maxBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix) - Buffer.byteLength(note);
  if (room < 120) return text;
  const body = text.slice(markAt + mark.length, close);
  return `${prefix}${clipUtf8ByBudget(body, room)}${note}${suffix}`;
}

function clipUtf8ByBudget(text, maxBytes) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= maxBytes) return text;
  return buffer.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '');
}

function clipUtf8KeepEnds(text, maxBytes) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= maxBytes) return text;
  const head = buffer.subarray(0, 700).toString('utf8');
  const tail = buffer.subarray(buffer.length - (maxBytes - 900)).toString('utf8').replace(/^\uFFFD/, '');
  const headLines = head.split('\n').slice(0, 6).join('\n');
  return `${headLines}\n\n…\n\n${tail}`;
}
