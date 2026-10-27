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

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseWeComCommand } from '../ai-bots/wecom/src/commands.js';
import { handleWeComMessage } from '../ai-bots/wecom/src/handler.js';
import { createPendingStore } from '../ai-bots/wecom/src/pending.js';
import {
  createReminderScheduler,
  createReminderStore,
  formatZoned,
  nextFire,
  parseReminderRequest,
  renderReminder
} from '../ai-bots/wecom/src/reminders.js';

const now = Date.parse('2026-10-22T00:00:00Z');

const daily = parseReminderRequest('每天 09:30 提醒：请更新今日进度\n模板：【{{title}}】{{content}}\n标题：日报', now);
assert.equal(daily.type, 'reminder-create');
assert.equal(daily.draft.schedule.label, '每天 09:30');
assert.equal(daily.draft.title, '日报');
assert.equal(daily.draft.template, '【{{title}}】{{content}}');
assert.equal(formatZoned(daily.draft.schedule.kind === 'daily' ? Date.parse('2026-10-22T01:30:00Z') : 0), '2026-10-22 09:30');

const structured = parseReminderRequest([
  '定时提醒',
  '时间：每周一 10:00',
  '标题：周会',
  '通知模板：【{{title}}】{{content}}',
  '通知内容：请准时参加'
].join('\n'), now);
assert.equal(structured.type, 'reminder-create');
assert.equal(structured.draft.schedule.label, '每周一 10:00');
assert.equal(structured.draft.content, '请准时参加');

const hourly = parseReminderRequest('每小时 15分 提醒：巡检', now);
assert.equal(hourly.draft.schedule.kind, 'hourly');
assert.equal(hourly.draft.schedule.minute, 15);
assert.equal(formatZoned(nextFire(hourly.draft.schedule, now - 1)), '2026-10-22 08:15');
assert.equal(formatZoned(nextFire(hourly.draft.schedule, Date.parse('2026-10-22T00:15:00Z'))), '2026-10-22 09:15');
const everyTwoHours = parseReminderRequest('每2小时 30分 提醒：巡检', now);
assert.equal(formatZoned(nextFire(everyTwoHours.draft.schedule, now - 1)), '2026-10-22 08:30');
assert.equal(formatZoned(nextFire(everyTwoHours.draft.schedule, Date.parse('2026-10-22T00:30:00Z'))), '2026-10-22 10:30');
const monthly = parseReminderRequest('每月1日 09:30 提醒：月报', now);
assert.equal(monthly.draft.schedule.kind, 'monthly');
assert.equal(formatZoned(nextFire(monthly.draft.schedule, now - 1)), '2026-11-01 09:30');
const monthEnd = parseReminderRequest('每月31日 10:00 提醒：对账', now);
assert.equal(formatZoned(nextFire(monthEnd.draft.schedule, now - 1)), '2026-10-31 10:00');
assert.equal(formatZoned(nextFire(monthEnd.draft.schedule, Date.parse('2026-11-01T00:00:00+08:00'))), '2026-12-31 10:00');
assert.equal(formatZoned(nextFire(parseReminderRequest('每月最后一天 18:00 提醒：结算', now).draft.schedule, now - 1)), '2026-10-31 18:00');

const withSecond = parseReminderRequest('每天 09:30:15 提醒：秒级日报', now);
assert.equal(withSecond.draft.schedule.second, 15);
assert.equal(formatZoned(nextFire(withSecond.draft.schedule, now - 1)), '2026-10-22 09:30:15');
const everyTenSeconds = parseReminderRequest('每10秒 提醒：心跳', now);
assert.equal(formatZoned(nextFire(everyTenSeconds.draft.schedule, now)), '2026-10-22 08:00:10');
const minuteSecond = parseReminderRequest('每分钟 30秒 提醒：巡检', now);
assert.equal(formatZoned(nextFire(minuteSecond.draft.schedule, now - 1)), '2026-10-22 08:00:30');
const yearly = parseReminderRequest('每年1月1日 00:00:00 提醒：元旦', now);
assert.equal(formatZoned(nextFire(yearly.draft.schedule, now - 1)), '2027-01-01 00:00');
const configured = parseReminderRequest('年=* 月=1 日=1 时=8 分=0 秒=0 提醒：开工', now);
assert.equal(configured.draft.schedule.kind, 'fields');
assert.equal(formatZoned(nextFire(configured.draft.schedule, now - 1)), '2027-01-01 08:00');
const exact = parseReminderRequest('2026年10月22日 18时30分15秒 提醒：发布', now);
assert.equal(formatZoned(exact.draft.schedule.at), '2026-10-22 18:30:15');
assert.equal(parseReminderRequest('30秒后提醒：看一眼', now).draft.schedule.at, now + 30 * 1000);
assert.equal(parseReminderRequest('年=2020 月=1 日=1 时=0 分=0 秒=0 提醒：过期', now).message, '这个时间组合在未来没有匹配的时刻。');

assert.equal(parseReminderRequest('定时提醒', now).type, 'reminder-draft');
assert.equal(parseReminderRequest('每个工作日 9点半 提醒：站会', now).draft.schedule.label, '每个工作日 09:30');
assert.equal(parseReminderRequest('10分钟后提醒：喝水', now).draft.schedule.at, now + 10 * 60 * 1000);
assert.equal(parseReminderRequest('明天 9:00 提醒：评审', now).draft.schedule.label, '明天 09:00');
assert.equal(parseReminderRequest('今天 07:00 提醒：早会', now).message, '这个时间已经过了，请换一个未来的时间。');
assert.equal(parseWeComCommand('@前端助手 提醒列表').type, 'reminder-list');
assert.equal(parseWeComCommand('做：增加定时发布').type, 'create');

const dir = await mkdtemp(path.join(os.tmpdir(), 'aafe-wecom-reminder-'));
const file = path.join(dir, 'reminders.json');
const store = createReminderStore({ file, now: () => now });
await store.ready();
const source = { conversationId: 'wr-group', chattype: 'group', userId: 'alice' };
const created = await store.create({ draft: daily.draft, source, now });
assert.equal(formatZoned(created.nextAt), '2026-10-22 09:30');
assert.equal(renderReminder(created, created.nextAt), '【日报】请更新今日进度');

const reloaded = createReminderStore({ file, now: () => now });
await reloaded.ready();
assert.equal(reloaded.list('wr-group')[0].id, created.id);
assert.equal(reloaded.list('other').length, 0);

const sent = [];
const scheduler = createReminderScheduler({
  store: reloaded,
  now: () => created.nextAt + 1000,
  send: async (item, content) => { sent.push({ id: item.id, content }); }
});
await scheduler.tick();
assert.deepEqual(sent, [{ id: created.id, content: '【日报】请更新今日进度' }]);
assert.equal(formatZoned(reloaded.list('wr-group')[0].nextAt), '2026-10-23 09:30');

const late = await reloaded.create({
  draft: parseReminderRequest('10分钟后提醒：过期', created.nextAt - 3 * 60 * 60 * 1000).draft,
  source,
  now: created.nextAt - 3 * 60 * 60 * 1000
});
const lateScheduler = createReminderScheduler({
  store: reloaded,
  now: () => created.nextAt,
  send: async () => { sent.push({ id: 'late' }); }
});
await lateScheduler.tick();
assert.equal(sent.some((item) => item.id === 'late'), false);
assert.equal(reloaded.list('wr-group').some((item) => item.id === late.id), false);

const pending = createPendingStore();
const replies = [];
const frame = (content, id) => ({
  body: { msgid: id, chattype: 'group', chatid: 'wr-group', from: { userid: 'alice' }, text: { content } }
});
const handled = await handleWeComMessage(frame('@前端助手 定时提醒', 'draft-1'), {
  reminders: store,
  pending,
  replyAck: async (_frame, content) => { replies.push(content); return 'stream-1'; },
  logger: { event() {}, error() {} }
});
assert.equal(handled.action.type, 'reminder-draft');
assert.match(replies[0], /通知内容/);
const filled = await handleWeComMessage(frame('时间：每周一 10:00\n通知模板：【{{title}}】{{content}}\n通知内容：请准时参加\n标题：周会', 'draft-2'), {
  reminders: store,
  pending,
  replyAck: async (_frame, content) => { replies.push(content); return 'stream-2'; },
  logger: { event() {}, error() {} }
});
assert.equal(filled.action.type, 'reminder-create');
assert.match(replies[1], /每周一 10:00/);
assert.match(replies[1], /请准时参加/);
const listed = await handleWeComMessage(frame('提醒列表', 'list-1'), {
  reminders: store,
  pending,
  replyAck: async (_frame, content) => { replies.push(content); return 'stream-3'; },
  logger: { event() {}, error() {} }
});
assert.match(listed.reply, new RegExp(filled.action.reminder.id));
const cancelled = await handleWeComMessage(frame(`取消提醒 ${filled.action.reminder.id}`, 'cancel-1'), {
  reminders: store,
  pending,
  replyAck: async (_frame, content) => { replies.push(content); return 'stream-4'; },
  logger: { event() {}, error() {} }
});
assert.match(cancelled.reply, /已取消/);
assert.equal(store.list('wr-group').some((item) => item.id === filled.action.reminder.id), false);

const weekly = parseReminderRequest('每周五上午10点提醒填写周报\nhttps://team-page.bkapps.woa.com/pmc/weekly/new', now);
assert.equal(weekly.type, 'reminder-create');
assert.equal(weekly.draft.title, '填写周报');
assert.match(weekly.draft.content, /请填写本周周报/);
assert.match(weekly.draft.content, /team-page\.bkapps\.woa\.com/);
assert.equal(formatZoned(nextFire(weekly.draft.schedule, now - 1)), '2026-10-23 10:00');
assert.equal(parseReminderRequest('提醒我修复登录 bug', now), null);
assert.equal(parseWeComCommand('做：增加定时发布').type, 'create');
const weeklyHandled = await handleWeComMessage(frame('@机器人 每周五上午10点提醒填写周报 https://team-page.bkapps.woa.com/pmc/weekly/new', 'weekly-report'), {
  reminders: store,
  pending,
  config: { workflow: { routing: 'agent' }, repository: 'bklog' },
  manager: { async create() { throw new Error('must not open a repository task'); } },
  replyAck: async (_frame, content) => { replies.push(content); return 'stream-weekly'; },
  logger: { event() {}, error() {} }
});
assert.equal(weeklyHandled.action.type, 'reminder-create');
assert.match(weeklyHandled.reply, /每周五 10:00/);
assert.match(weeklyHandled.reply, new RegExp(formatZoned(nextFire(weekly.draft.schedule, Date.now()))));
const saved = JSON.parse(await readFile(file, 'utf8'));
saved.items.push({
  id: 'Rexternal',
  chatid: 'wr-group',
  chatType: 2,
  userId: 'alice',
  title: '填写周报',
  template: '**{{title}}**\n{{content}}',
  content: '请填写本周周报',
  schedule: weekly.draft.schedule,
  nextAt: nextFire(weekly.draft.schedule, now - 1),
  status: 'active',
  createdAt: now,
  lastFiredAt: null
});
await writeFile(file, JSON.stringify(saved));
await store.reload();
assert.equal(store.list('wr-group').some((item) => item.id === 'Rexternal'), true);

await rm(dir, { recursive: true, force: true });
console.log('wecom reminder tests passed');
