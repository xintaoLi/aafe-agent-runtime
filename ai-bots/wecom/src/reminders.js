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

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const REMINDER_TIME_ZONE = 'Asia/Shanghai';
const LATE_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TEMPLATE = '**{{title}}**\n{{content}}';
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const CN_WEEKDAY = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const WEEKDAY_LABEL = ['日', '一', '二', '三', '四', '五', '六'];
const REMINDER_TYPES = new Set(['reminder-list', 'reminder-cancel', 'reminder-create', 'reminder-draft', 'reminder-error']);

export function isReminderCommand(command) {
  return REMINDER_TYPES.has(command?.type);
}

export function parseReminderRequest(raw, now = Date.now()) {
  const body = String(raw ?? '').trim();
  if (!body) return null;
  if (/^(?:提醒列表|定时提醒列表|定时任务列表|我的提醒)$/.test(body)) return { type: 'reminder-list' };
  const cancel = body.match(/^(?:取消|停止|删除)(?:定时)?提醒\s+(\S+)\s*$/);
  if (cancel) return { type: 'reminder-cancel', id: cancel[1] };
  if (/^(?:制定|新建|创建)?定时(?:提醒|任务)$/.test(body)) return { type: 'reminder-draft', draft: {} };

  const inline = parseInline(body, now);
  if (inline) return inline;
  if (/^时间\s*[:：]/m.test(body) && /提醒|定时|通知/.test(body)) return parseStructured(body, now);
  return parseLooseReminder(body, now);
}

export function continueReminderDraft(draft = {}, text = '', now = Date.now()) {
  const incoming = parseReminderRequest(text, now);
  if (incoming?.type === 'reminder-list' || incoming?.type === 'reminder-cancel') return incoming;
  const next = incoming?.type === 'reminder-create' || incoming?.type === 'reminder-draft'
    ? incoming.draft
    : guessDraft(text, now);
  if (incoming?.type === 'reminder-error') return incoming;
  const merged = compact({ ...draft, ...next });
  if (merged.schedule && merged.content) return { type: 'reminder-create', draft: merged };
  return { type: 'reminder-draft', draft: merged };
}

export function reminderDraftReply(draft = {}) {
  const missing = [];
  if (!draft.schedule) missing.push('时间可以写到年、月、日、时、分、秒，例如：每天 09:30:15、每分钟 30秒、每年1月1日 00:00:00，或 年=* 月=1 日=1 时=8 分=30 秒=0');
  if (!draft.content) missing.push('通知内容');
  return [
    '要在当前会话创建定时提醒，还缺：',
    ...missing.map((item) => `- ${item}`),
    '可选：标题、通知模板。模板可用 {{title}}、{{content}}、{{time}}、{{owner}}。',
    '也可以一次发齐，例如：',
    '每天 09:30 提醒：请更新今日进度',
    '模板：【{{title}}】{{content}}'
  ].join('\n');
}

export function reminderCreatedReply(item) {
  return [
    `已创建定时提醒 \`${item.id}\``,
    `时间：${item.schedule.label}（北京时间）`,
    `下次：${formatZoned(item.nextAt)}`,
    `标题：${item.title}`,
    `模板：${item.template}`,
    `内容：${item.content}`,
    `到点会发到当前会话。取消请发送：取消提醒 ${item.id}`
  ].join('\n');
}

export function formatReminderList(items) {
  if (!items.length) return '这个会话还没有定时提醒。发送「每天 09:30 提醒：…」或「定时提醒」即可创建。';
  return ['当前会话的定时提醒：', ...items.map((item) =>
    `- \`${item.id}\` ${item.schedule.label}，下次 ${formatZoned(item.nextAt)}：${clip(item.content, 40)}`)].join('\n');
}

export function renderReminder(item, now = Date.now()) {
  const map = {
    title: item.title || '定时提醒',
    content: item.content || '',
    time: formatZoned(now),
    owner: item.userId || ''
  };
  const rendered = String(item.template || DEFAULT_TEMPLATE)
    .replace(/\{\{\s*(title|content|time|owner)\s*\}\}/g, (_, key) => map[key] ?? '');
  return clip(rendered, 3000);
}

export function createReminderStore({ file = null, now = () => Date.now() } = {}) {
  let items = [];
  let writes = Promise.resolve();
  let seenMtime = 0;
  const loaded = file ? readFile(file, 'utf8').then((raw) => {
    const parsed = JSON.parse(raw);
    items = Array.isArray(parsed?.items) ? parsed.items : [];
  }).catch((error) => { if (error.code !== 'ENOENT') throw error; }) : Promise.resolve();

  function persist() {
    const work = writes.then(async () => {
      if (!file) return;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify({ items }), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    writes = work.catch(() => {});
    return work;
  }

  return {
    ready: () => loaded,
    async reload() {
      if (!file) return false;
      let fileStat;
      try { fileStat = await stat(file); } catch { return false; }
      if (fileStat.mtimeMs === seenMtime) return false;
      seenMtime = fileStat.mtimeMs;
      let parsed;
      try { parsed = JSON.parse(await readFile(file, 'utf8')); } catch { return false; }
      const disk = Array.isArray(parsed?.items) ? parsed.items : [];
      const known = new Map(items.map((item) => [item.id, item]));
      for (const item of disk) {
        if (!item?.id || !item.schedule || !Number.isFinite(item.nextAt)) continue;
        const local = known.get(item.id);
        if (!local) {
          const copy = { ...item };
          items.push(copy);
          known.set(copy.id, copy);
          continue;
        }
        if (item.status === 'cancelled' && local.status === 'active') local.status = 'cancelled';
      }
      return true;
    },
    list(chatid) {
      return items
        .filter((item) => item.status === 'active' && item.chatid === chatid)
        .sort((a, b) => a.nextAt - b.nextAt);
    },
    due(at = now()) {
      return items
        .filter((item) => item.status === 'active' && Number.isFinite(item.nextAt) && item.nextAt <= at)
        .sort((a, b) => a.nextAt - b.nextAt);
    },
    async create({ draft, source, now: at = now() } = {}) {
      await loaded;
      const schedule = draft?.schedule;
      const content = String(draft?.content ?? '').trim();
      if (!schedule || !content) throw new Error('reminder-incomplete');
      const item = {
        id: nextId(items),
        chatid: String(source?.conversationId ?? ''),
        chatType: source?.chattype === 'group' ? 2 : 1,
        userId: String(source?.userId ?? ''),
        title: clip(String(draft.title ?? '').trim() || content, 40),
        template: clip(String(draft.template ?? '').trim() || DEFAULT_TEMPLATE, 500),
        content: clip(content, 1000),
        schedule,
        nextAt: nextFire(schedule, at - 1),
        status: 'active',
        createdAt: at,
        lastFiredAt: null
      };
      if (!item.chatid || !Number.isFinite(item.nextAt)) throw new Error('reminder-invalid');
      items.push(item);
      await persist();
      return item;
    },
    async cancel(id, chatid) {
      await loaded;
      const item = items.find((entry) => entry.id === id && entry.chatid === chatid && entry.status === 'active');
      if (!item) return null;
      item.status = 'cancelled';
      await persist();
      return item;
    },
    async advance(id, at = now(), result = 'sent') {
      await loaded;
      const item = items.find((entry) => entry.id === id && entry.status === 'active');
      if (!item) return null;
      item.lastFiredAt = at;
      item.lastResult = result;
      if (item.schedule.kind === 'once') item.status = 'done';
      else item.nextAt = nextFire(item.schedule, at);
      await persist();
      return item;
    }
  };
}

export function createReminderScheduler({
  store,
  send,
  logger = console,
  now = () => Date.now(),
  intervalMs = 1000,
  lateMs = LATE_MS
} = {}) {
  let timer = null;
  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      await store.reload?.();
      for (const item of store.due(now())) {
        const late = now() - item.nextAt > lateMs;
        if (!late) {
          try {
            await send(item, renderReminder(item, now()));
          } catch (error) {
            logger.error?.(`wecom-reminder-send-failed:${item.id}:${error instanceof Error ? error.message : error}`);
            continue;
          }
        }
        await store.advance(item.id, now(), late ? 'skipped-late' : 'sent');
      }
    } finally {
      ticking = false;
    }
  }
  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch((error) => logger.error?.(`wecom-reminder-tick-failed:${error instanceof Error ? error.message : error}`));
      }, intervalMs);
      timer.unref?.();
      void tick();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick
  };
}

export async function applyReminderCommand(command, { store, source, now = Date.now() } = {}) {
  if (!store) return { reply: '定时提醒还没准备好，请稍后再试。', pending: null, clearPending: false };
  if (command.type === 'reminder-error') return { reply: command.message, pending: null, clearPending: false };
  if (command.type === 'reminder-list') {
    return { reply: formatReminderList(store.list(source?.conversationId)), pending: null, clearPending: false };
  }
  if (command.type === 'reminder-cancel') {
    const item = await store.cancel(command.id, source?.conversationId);
    return {
      reply: item ? `已取消定时提醒 \`${item.id}\`。` : `找不到提醒 ${command.id}。发送「提醒列表」查看本会话的提醒。`,
      pending: null,
      clearPending: false
    };
  }
  if (command.type === 'reminder-draft') {
    const draft = command.draft ?? {};
    return { reply: reminderDraftReply(draft), pending: { type: 'reminder-draft', draft }, clearPending: false };
  }
  const item = await store.create({ draft: command.draft, source, now });
  return { reply: reminderCreatedReply(item), reminder: item, pending: null, clearPending: true };
}

function parseLooseReminder(body, now) {
  if (!/(提醒|定时)/.test(body)) return null;
  if (/(实现|开发|修复|改代码|排查|缺陷|\bbug\b|分支|前端|仓库)/i.test(body)) return null;
  const week = body.match(/每?个?星期([日天一二三四五六])|每?周([日天一二三四五六])/);
  const day = week?.[1] || week?.[2];
  const clockMatch = body.match(/(上午|下午|晚上|中午|凌晨)?\s*(\d{1,2})\s*(?:[:：](\d{2})|点半|点)/);
  if (!day || !clockMatch) return null;
  let hour = Number(clockMatch[2]);
  const minute = clockMatch[3] !== undefined ? Number(clockMatch[3]) : body.includes('点半') ? 30 : 0;
  const part = clockMatch[1] ?? '';
  if ((part === '下午' || part === '晚上') && hour < 12) hour += 12;
  if (part === '中午' && hour < 11) hour += 12;
  if (part === '上午' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  const schedule = parseSchedule(`每周${day} ${pad(hour)}:${pad(minute)}`, now);
  if (!schedule || schedule.error) return schedule?.error ? { type: 'reminder-error', message: schedule.error } : null;
  const url = body.match(/https?:\/\/\S+/)?.[0] ?? '';
  let text = body
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/每?个?星期[日天一二三四五六]|每?周[日天一二三四五六]/g, ' ')
    .replace(/(?:上午|下午|晚上|中午|凌晨)?\s*\d{1,2}\s*(?:[:：]\d{2}|点半|点)/g, ' ')
    .replace(/提醒(?:大家|所有人|本群|一下)?/g, ' ')
    .replace(/定时|请|帮我|通知/g, ' ')
    .replace(/[：:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (/周报/.test(body)) text = text.includes('周报') && text !== '填写周报' ? text : '请填写本周周报';
  const content = [text, url].filter(Boolean).join('\n');
  const draft = compact({
    schedule,
    title: /周报/.test(body) ? '填写周报' : undefined,
    content
  });
  if (!draft.content) return { type: 'reminder-draft', draft };
  return { type: 'reminder-create', draft };
}

function parseInline(body, now) {
  const rules = [
    [/^((?:(?:年|月|日|时|分|秒)\s*[:：=]\s*\S+\s*)+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(每\d*\s*秒)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(每\d*\s*分钟(?:\s*\d{1,2}\s*秒)?)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(每年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]\s+\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]\s+\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(每\d*\s*小时(?:\s*[:：]?\s*\d{1,2}\s*分(?:\s*\d{1,2}\s*秒)?)?)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(每月\s*最后一天\s+\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(每月\s*\d{1,2}\s*[日号]\s+\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2],
    [/^(?:每个?工作日)\s+(\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(`每个工作日 ${match[1]}`, now), 2],
    [/^(?:每天|每日)\s+(\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(`每天 ${match[1]}`, now), 2],
    [/^每周(\S+)\s+(\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(`每周${match[1]} ${match[2]}`, now), 3],
    [/^(今天|明天|后天)\s+(\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(`${match[1]} ${match[2]}`, now), 3],
    [/^(\d+)\s*(秒|分钟|小时)后\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(`${match[1]}${match[2]}后`, now), 3],
    [/^(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\S+)\s*提醒\s*[:：]?\s*([\s\S]*)$/, (match) => parseSchedule(match[1], now), 2]
  ];
  for (const [pattern, scheduleOf, contentAt] of rules) {
    const match = body.match(pattern);
    if (!match) continue;
    const schedule = scheduleOf(match);
    if (!schedule) return null;
    if (schedule.error) return { type: 'reminder-error', message: schedule.error };
    return finishDraft(schedule, splitTail(match[contentAt]));
  }
  return null;
}

function parseStructured(body, now) {
  const fields = extractFields(body);
  if (!fields.time) return null;
  const schedule = parseSchedule(fields.time, now);
  if (!schedule) return null;
  if (schedule.error) return { type: 'reminder-error', message: schedule.error };
  return finishDraft(schedule, fields);
}

function finishDraft(schedule, fields) {
  const draft = compact({
    schedule,
    title: fields.title,
    template: fields.template,
    content: fields.content
  });
  if (!draft.content) return { type: 'reminder-draft', draft };
  return { type: 'reminder-create', draft };
}

function guessDraft(text, now) {
  const fields = extractFields(text);
  if (fields.time || fields.content || fields.template || fields.title) {
    const schedule = fields.time ? parseSchedule(fields.time, now) : null;
    if (schedule?.error) return {};
    return compact({
      title: fields.title,
      template: fields.template,
      content: fields.content,
      schedule: schedule ?? undefined
    });
  }
  const schedule = parseSchedule(text, now);
  if (schedule && !schedule.error) return { schedule };
  const content = String(text ?? '').trim();
  return content ? { content } : {};
}

function extractFields(body) {
  const fields = { content: '' };
  const loose = [];
  for (const line of String(body ?? '').split('\n')) {
    const match = line.match(/^(时间|标题|模板|通知模板|内容|通知内容)\s*[:：]\s*(.*)$/);
    if (!match) {
      const trimmed = line.trim();
      if (trimmed && !/^(?:制定|新建|创建)?定时(?:提醒|任务)$/.test(trimmed)) loose.push(trimmed);
      continue;
    }
    const value = match[2].trim();
    if (match[1] === '时间') fields.time = value;
    else if (match[1] === '标题') fields.title = value;
    else if (match[1].includes('模板')) fields.template = value;
    else fields.content = value;
  }
  if (!fields.content && loose.length) fields.content = loose.join('\n');
  return fields;
}

function splitTail(rest) {
  return extractFields(rest);
}

export function parseSchedule(text, now = Date.now()) {
  const body = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (!body) return null;
  const configured = parseFieldExpression(body);
  if (configured?.error) return configured;
  if (configured) return futureSchedule(configured, now);
  let match = body.match(/^(\d+)\s*(秒|分钟|小时)后$/);
  if (match) {
    const amount = Number(match[1]);
    if (!amount) return null;
    const unitMs = match[2] === '小时' ? 60 * 60 * 1000 : match[2] === '分钟' ? 60 * 1000 : 1000;
    return { kind: 'once', at: now + amount * unitMs, label: `${amount}${match[2]}后` };
  }
  match = body.match(/^每(\d+)?\s*秒$/);
  if (match) {
    const step = match[1] ? Number(match[1]) : 1;
    if (!step || step > 59) return null;
    return futureSchedule(fieldsSchedule({ second: stepSpec(step, 0, 59) }, step === 1 ? '每秒' : `每${step}秒`), now);
  }
  match = body.match(/^每(\d+)?\s*分钟(?:\s*(\d{1,2})\s*秒)?$/);
  if (match) {
    const step = match[1] ? Number(match[1]) : 1;
    const second = match[2] === undefined ? 0 : Number(match[2]);
    if (!step || step > 59 || second > 59) return null;
    const secondLabel = second ? ` ${pad(second)}秒` : '';
    return futureSchedule(fieldsSchedule({
      minute: step === 1 ? null : stepSpec(step, 0, 59),
      second: valueSpec(second)
    }, step === 1 ? `每分钟${secondLabel}` : `每${step}分钟${secondLabel}`), now);
  }
  match = body.match(/^每年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s+(.+)$/);
  if (match) {
    const month = Number(match[1]);
    const day = Number(match[2]);
    const clock = parseClock(match[3]);
    if (!clock || month < 1 || month > 12 || day < 1 || day > 31) return null;
    return futureSchedule(fieldsSchedule({
      month: valueSpec(month),
      day: valueSpec(day),
      hour: valueSpec(clock.hour),
      minute: valueSpec(clock.minute),
      second: valueSpec(clock.second ?? 0)
    }, `每年${month}月${day}日 ${padClock(clock)}`), now);
  }
  match = body.match(/^(今天|明天|后天)\s+(.+)$/);
  if (match) {
    const clock = parseClock(match[2]);
    if (!clock) return null;
    const at = zonedToUtc({ ...addDays(zonedParts(now), { 今天: 0, 明天: 1, 后天: 2 }[match[1]]), ...clock });
    if (at <= now) return { error: '这个时间已经过了，请换一个未来的时间。' };
    return { kind: 'once', at, label: `${match[1]} ${padClock(clock)}` };
  }
  match = body.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(.+)$/);
  if (match) {
    const clock = parseClock(match[4]);
    if (!clock) return null;
    const at = zonedToUtc({ year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), ...clock });
    if (at <= now) return { error: '这个时间已经过了，请换一个未来的时间。' };
    return { kind: 'once', at, label: `${match[1]}-${pad(match[2])}-${pad(match[3])} ${padClock(clock)}` };
  }
  match = body.match(/^每(\d+)?\s*小时(?:\s*[:：]?\s*(\d{1,2})\s*分(?:\s*(\d{1,2})\s*秒)?)?$/);
  if (match) {
    const interval = match[1] ? Number(match[1]) : 1;
    const minute = match[2] === undefined ? 0 : Number(match[2]);
    const second = match[3] === undefined ? 0 : Number(match[3]);
    if (!interval || interval > 23 || minute > 59 || second > 59) return null;
    const minuteLabel = minute || second ? ` ${pad(minute)}分` : '';
    const secondLabel = second ? `${pad(second)}秒` : '';
    return { kind: 'hourly', interval, minute, second, label: interval === 1 ? `每小时${minuteLabel}${secondLabel}` : `每${interval}小时${minuteLabel}${secondLabel}` };
  }
  match = body.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s+(.+)$/);
  if (match) {
    const clock = parseClock(match[4]);
    if (!clock) return null;
    const at = zonedToUtc({ year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), ...clock });
    if (at <= now) return { error: '这个时间已经过了，请换一个未来的时间。' };
    return { kind: 'once', at, label: `${match[1]}年${Number(match[2])}月${Number(match[3])}日 ${padClock(clock)}` };
  }
  match = body.match(/^每月\s*最后一天\s+(.+)$/);
  if (match) {
    const clock = parseClock(match[1]);
    if (!clock) return null;
    return { kind: 'monthly', day: 'last', ...clock, label: `每月最后一天 ${padClock(clock)}` };
  }
  match = body.match(/^每月\s*(\d{1,2})\s*[日号]\s+(.+)$/);
  if (match) {
    const day = Number(match[1]);
    const clock = parseClock(match[2]);
    if (!clock || day < 1 || day > 31) return null;
    return { kind: 'monthly', day, ...clock, label: `每月${day}日 ${padClock(clock)}` };
  }
  match = body.match(/^(?:每个?工作日)\s+(.+)$/);
  if (match) {
    const clock = parseClock(match[1]);
    if (!clock) return null;
    return { kind: 'weekly', weekdays: [1, 2, 3, 4, 5], ...clock, label: `每个工作日 ${padClock(clock)}` };
  }
  match = body.match(/^(?:每天|每日)\s+(.+)$/);
  if (match) {
    const clock = parseClock(match[1]);
    if (!clock) return null;
    return { kind: 'daily', weekdays: null, ...clock, label: `每天 ${padClock(clock)}` };
  }
  match = body.match(/^每周([日天一二三四五六、,，和]+)\s+(.+)$/);
  if (match) {
    const weekdays = parseWeekdays(match[1]);
    const clock = parseClock(match[2]);
    if (!weekdays || !clock) return null;
    const labelDays = weekdays.map((day) => WEEKDAY_LABEL[day]).join('、');
    return { kind: 'weekly', weekdays, ...clock, label: `每周${labelDays} ${padClock(clock)}` };
  }
  return null;
}

export function nextFire(schedule, afterMs) {
  if (schedule.kind === 'once') return schedule.at;
  if (schedule.kind === 'fields') return nextFields(schedule, afterMs);
  if (schedule.kind === 'hourly') return nextHourly(schedule, afterMs);
  if (schedule.kind === 'monthly') return nextMonthly(schedule, afterMs);
  let cursor = zonedParts(afterMs);
  for (let i = 0; i < 370; i += 1) {
    const at = zonedToUtc({ year: cursor.year, month: cursor.month, day: cursor.day, hour: schedule.hour, minute: schedule.minute, second: schedule.second ?? 0 });
    const weekday = zonedParts(at).weekday;
    if (at > afterMs && (!schedule.weekdays || schedule.weekdays.includes(weekday))) return at;
    cursor = addDays(cursor, 1);
  }
  return afterMs + DAY_MS;
}

export function zonedParts(ms, timeZone = REMINDER_TIME_ZONE) {
  const map = {};
  for (const part of new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short'
  }).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: WEEKDAY_INDEX[map.weekday]
  };
}

export function zonedToUtc(parts, timeZone = REMINDER_TIME_ZONE) {
  const second = parts.second ?? 0;
  let utc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, second);
  for (let i = 0; i < 3; i += 1) {
    const shown = zonedParts(utc, timeZone);
    const delta = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second)
      - Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, second);
    if (delta === 0) return utc;
    utc -= delta;
  }
  return utc;
}

export function formatZoned(ms) {
  const parts = zonedParts(ms);
  const text = `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`;
  return parts.second ? `${text}:${pad(parts.second)}` : text;
}

function parseClock(text) {
  const body = String(text ?? '').trim().replace(/：/g, ':');
  let match = body.match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (match) return clock(match[1], match[2], match[3]);
  match = body.match(/^(\d{1,2}):(\d{2})$/);
  if (match) return clock(match[1], match[2], 0);
  match = body.match(/^(\d{1,2})\s*点\s*半$/);
  if (match) return clock(match[1], 30, 0);
  match = body.match(/^(\d{1,2})\s*(?:点|时)(?:\s*(\d{1,2})\s*分(?:\s*(\d{1,2})\s*秒)?)?$/);
  if (match) return clock(match[1], match[2] ?? 0, match[3] ?? 0);
  return null;
}

function clock(hour, minute, second = 0) {
  const h = Number(hour);
  const m = Number(minute);
  const s = Number(second);
  if (![h, m, s].every(Number.isInteger) || h > 23 || m > 59 || s > 59) return null;
  return { hour: h, minute: m, second: s };
}

function parseWeekdays(text) {
  const days = [...new Set([...String(text)].filter((char) => char in CN_WEEKDAY).map((char) => CN_WEEKDAY[char]))];
  return days.length ? days : null;
}

function nextHourly(schedule, afterMs) {
  const interval = schedule.interval ?? 1;
  let cursor = zonedParts(afterMs);
  cursor = { ...cursor, minute: 0 };
  for (let i = 0; i < 24 * 14; i += 1) {
    if (cursor.hour % interval === 0) {
      const at = zonedToUtc({ ...cursor, minute: schedule.minute ?? 0, second: schedule.second ?? 0 });
      if (at > afterMs) return at;
    }
    cursor = zonedParts(zonedToUtc({ ...cursor, minute: 0 }) + 60 * 60 * 1000);
  }
  return afterMs + interval * 60 * 60 * 1000;
}

function nextMonthly(schedule, afterMs) {
  let cursor = zonedParts(afterMs);
  for (let i = 0; i < 24; i += 1) {
    const dim = daysInMonth(cursor.year, cursor.month);
    const day = schedule.day === 'last' ? dim : schedule.day;
    if (day <= dim) {
      const at = zonedToUtc({
        year: cursor.year,
        month: cursor.month,
        day,
        hour: schedule.hour,
        minute: schedule.minute,
        second: schedule.second ?? 0
      });
      if (at > afterMs) return at;
    }
    cursor = cursor.month === 12
      ? { year: cursor.year + 1, month: 1, day: 1 }
      : { year: cursor.year, month: cursor.month + 1, day: 1 };
  }
  return afterMs + 31 * DAY_MS;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addDays(parts, days) {
  const noon = zonedToUtc({ year: parts.year, month: parts.month, day: parts.day, hour: 12, minute: 0 });
  return zonedParts(noon + days * DAY_MS);
}

function padClock(clockValue) {
  const text = `${pad(clockValue.hour)}:${pad(clockValue.minute)}`;
  return clockValue.second ? `${text}:${pad(clockValue.second)}` : text;
}

const FIELD_NAMES = { 年: 'year', 月: 'month', 日: 'day', 时: 'hour', 分: 'minute', 秒: 'second' };
const FIELD_RANGE = { year: [1970, 2100], month: [1, 12], day: [1, 31], hour: [0, 23], minute: [0, 59], second: [0, 59] };

function parseFieldExpression(body) {
  if (!/[年月日时分秒]\s*[:：=]/.test(body)) return null;
  const found = {};
  for (const match of body.matchAll(/(年|月|日|时|分|秒)\s*[:：=]\s*(\S+)/g)) {
    const key = FIELD_NAMES[match[1]];
    const [min, max] = FIELD_RANGE[key];
    const spec = parseSpec(match[2], min, max, key === 'day');
    if (spec?.error) return { error: `${match[1]} 的取值无法识别。可用 *、数字、1-5、1,3、*/5，日还可以写最后一天。` };
    found[key] = spec;
  }
  if (!Object.keys(found).length) return null;
  const label = ['year', 'month', 'day', 'hour', 'minute', 'second'].map((key) => {
    const name = Object.entries(FIELD_NAMES).find(([, value]) => value === key)[0];
    return `${name}=${formatSpec(found[key], key)}`;
  }).join(' ');
  return fieldsSchedule(found, label);
}

function fieldsSchedule(specs, label) {
  return {
    kind: 'fields',
    year: specs.year ?? null,
    month: specs.month ?? null,
    day: specs.day ?? null,
    hour: specs.hour ?? null,
    minute: specs.minute ?? null,
    second: specs.second ?? null,
    label
  };
}

function parseSpec(raw, min, max, allowLast) {
  const text = String(raw).replace(/，/g, ',');
  if (text === '*' || text === '每') return null;
  if (allowLast && text === '最后一天') return { last: true };
  const step = text.match(/^\*\/(\d+)$/);
  if (step) {
    const size = Number(step[1]);
    if (!size) return { error: true };
    return stepSpec(size, min, max);
  }
  const range = text.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    const size = range[3] ? Number(range[3]) : 1;
    if (start < min || end > max || start > end || !size) return { error: true };
    return stepSpec(size, start, end);
  }
  if (!/^\d+(?:,\d+)*$/.test(text)) return { error: true };
  const values = [...new Set(text.split(',').map(Number))].sort((a, b) => a - b);
  if (values.some((value) => value < min || value > max)) return { error: true };
  return { values };
}

function valueSpec(value) {
  return { values: [value] };
}

function stepSpec(step, start, end) {
  return { step, start, end };
}

function formatSpec(spec, key) {
  if (!spec) return '*';
  if (spec.last) return '最后一天';
  if (spec.values) return spec.values.join(',');
  const [min, max] = FIELD_RANGE[key];
  if (spec.step && spec.start === min && spec.end === max) return `*/${spec.step}`;
  if (spec.step) return `${spec.start}-${spec.end}${spec.step === 1 ? '' : `/${spec.step}`}`;
  return '*';
}

function futureSchedule(schedule, now) {
  if (!schedule || schedule.error || schedule.kind !== 'fields') return schedule;
  return nextFire(schedule, now) == null ? { error: '这个时间组合在未来没有匹配的时刻。' } : schedule;
}

function startOfNextDay(cursor) {
  const next = addDays({ year: cursor.year, month: cursor.month, day: cursor.day, hour: 12, minute: 0, second: 0 }, 1);
  return { year: next.year, month: next.month, day: next.day, hour: 0, minute: 0, second: 0 };
}

function nextFields(schedule, afterMs) {
  let cursor = zonedParts(zonedToUtc(zonedParts(afterMs)) + 1000);
  for (let i = 0; i < 5000; i += 1) {
    const year = alignField(schedule.year, cursor.year, 1970, 2100);
    if (year == null) return null;
    if (year !== cursor.year) {
      cursor = { year, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
      continue;
    }
    const month = alignField(schedule.month, cursor.month, 1, 12);
    if (month == null) {
      cursor = { year: cursor.year + 1, month: 1, day: 1, hour: 0, minute: 0, second: 0 };
      continue;
    }
    if (month !== cursor.month) {
      cursor = { year: cursor.year, month, day: 1, hour: 0, minute: 0, second: 0 };
      continue;
    }
    const dim = daysInMonth(cursor.year, cursor.month);
    if (schedule.day?.last) {
      if (cursor.day !== dim) {
        cursor = cursor.day < dim
          ? { ...cursor, day: dim, hour: 0, minute: 0, second: 0 }
          : nextMonthStart(cursor);
        continue;
      }
    } else {
      const day = alignField(schedule.day, cursor.day, 1, dim);
      if (day == null) {
        cursor = nextMonthStart(cursor);
        continue;
      }
      if (day !== cursor.day) {
        cursor = { ...cursor, day, hour: 0, minute: 0, second: 0 };
        continue;
      }
    }
    const hour = alignField(schedule.hour, cursor.hour, 0, 23);
    if (hour == null) {
      cursor = startOfNextDay(cursor);
      continue;
    }
    if (hour !== cursor.hour) {
      cursor = { ...cursor, hour, minute: 0, second: 0 };
      continue;
    }
    const minute = alignField(schedule.minute, cursor.minute, 0, 59);
    if (minute == null) {
      cursor = cursor.hour >= 23
        ? startOfNextDay(cursor)
        : { ...cursor, hour: cursor.hour + 1, minute: 0, second: 0 };
      continue;
    }
    if (minute !== cursor.minute) {
      cursor = { ...cursor, minute, second: 0 };
      continue;
    }
    const second = alignField(schedule.second, cursor.second, 0, 59);
    if (second == null) {
      if (cursor.minute >= 59) {
        cursor = cursor.hour >= 23
          ? startOfNextDay(cursor)
          : { ...cursor, hour: cursor.hour + 1, minute: 0, second: 0 };
      } else {
        cursor = { ...cursor, minute: cursor.minute + 1, second: 0 };
      }
      continue;
    }
    if (second !== cursor.second) {
      cursor = { ...cursor, second };
      continue;
    }
    const at = zonedToUtc(cursor);
    if (at > afterMs) return at;
    cursor = zonedParts(at + 1000);
  }
  return null;
}

function alignField(spec, current, min, max) {
  if (!spec) return current >= min && current <= max ? current : null;
  const values = spec.values ?? expandStep(spec);
  return values.find((value) => value >= current && value >= min && value <= max) ?? null;
}

function expandStep(spec) {
  const values = [];
  for (let value = spec.start; value <= spec.end; value += spec.step) values.push(value);
  return values;
}

function nextMonthStart(cursor) {
  return cursor.month === 12
    ? { year: cursor.year + 1, month: 1, day: 1, hour: 0, minute: 0, second: 0 }
    : { year: cursor.year, month: cursor.month + 1, day: 1, hour: 0, minute: 0, second: 0 };
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== ''));
}

function clip(value, max) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

function nextId(items) {
  const used = new Set(items.map((item) => item.id));
  let id = '';
  do { id = `R${randomBytes(3).toString('hex')}`; } while (used.has(id));
  return id;
}
