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
import { parseWeComCommand, stripMentions } from '../ai-bots/wecom/src/commands.js';
import { createIntentAnalyzer } from '../ai-bots/wecom/src/understand.js';
import { handleWeComMessage } from '../ai-bots/wecom/src/handler.js';
import { createPendingStore } from '../ai-bots/wecom/src/pending.js';
import { createWorkspaceStore } from '../ai-bots/wecom/src/workspace.js';
import { sessionKeyFromSource, sourceFromFrame } from '../ai-bots/wecom/src/session.js';
import { createCodexTaskRouter } from '../ai-bots/wecom/src/codexRouter.js';
import { explicitNewTaskEvidence, recoverIntentDecision } from '../ai-bots/wecom/src/taskIntent.js';
import { analyzeWeComIntent } from '../ai-bots/wecom/src/intent.js';

// The user's three messages, as seen in the incident (never execute this PR).
const request = 'https://github.com/TencentBlueKing/bk-monitor/pull/12303\n\n分析这个PR，处理冲突，移除package.json 中\n"@biomejs/biome": "^2.1.4",\n"@blueking/bkui-lint": "0.0.3",\n其他冲突大部分是格式冲突';
const repo = '/Users/lixintao/github/bk-monitor/bklog/web';
const feedback = '目标仓库：' + repo + '，\n根据PR 处理冲突，更新PR';
const direct = '直接修改：\n' + feedback;
const frame = { body: { chattype: 'single', from: { userid: 'intent-test' } } };
function fixture({ configured = true, analyzer, routing = 'legacy', agentRouter = async (input) => (
  input?.tasks?.length
    ? { action: 'ask', question: '你要继续测试还是另一个任务？' }
    : { action: 'create' }
) } = {}) {
  const tasks = [], started = [], continued = [], pending = createPendingStore(), replies = [];
  const config = { root: '/tmp/aafe-bot', agent: { provider: 'codex' },
    workflow: { mode: 'auto', routing, intentConfidence: 0.7 },
    workspaces: configured ? [{ id: 'log-web', cwd: repo }] : [] };
  const manager = {
    async list() { return tasks; }, async get(id) { return tasks.find((task) => task.id === id) ?? null; },
    async create(input) { const task = { ...input, status: 'created', updatedAt: new Date().toISOString() }; tasks.push(task); return task; },
    async start(id) { started.push(id); },
    async continue(id, message, options) { continued.push({ id, message, options }); }
  };
  let sequence = 0;
  const understanding = analyzer ?? createIntentAnalyzer({ settings: {}, env: {},
    fetchImpl: () => { throw new Error('unexpected model call'); },
    importSdk: () => { throw new Error('must not call Cursor under Codex'); } });
  const send = (text, user = 'intent-test', extra = {}) => handleWeComMessage({ body: { ...frame.body,
    from: { userid: user }, msgid: 'incident-' + ++sequence, text: { content: text },
    ...(extra.quote ? { quote: extra.quote } : {}) } },
    { manager, pending, config, workspaces: createWorkspaceStore(config), understanding, agentRouter,
      replyAck: async (_frame, text) => { replies.push(text); return 'stream-fixture'; },
      replyProgress: async () => {}, logger: { event() {}, error() {} } });
  return { tasks, started, continued, pending, replies, send };
}
const parsed = parseWeComCommand(request);
assert.match(parsed.text, /@biomejs\/biome/);
assert.match(parsed.text, /@blueking\/bkui-lint/);
for (const text of ['@biomejs/biome', 'git@github.com:owner/repo.git', 'user@example.com', '"@blueking/bkui-lint": "0.0.3"']) {
  assert.equal(stripMentions(text), text);
}
assert.equal(stripMentions('@AAFE @机器人 修复登录'), '修复登录');

const rules = createIntentAnalyzer({ settings: {}, env: {} });
assert.equal(rules.backend, 'rules');
for (const text of [request, feedback, direct, '先分析问题，然后修复入口并补充测试', '分析 PR，删除无用依赖', '分析原因，同时修改实现',
  '我希望直接修改代码', '请把 package.json 中的两个依赖移除']) {
  const intent = await rules.analyze({ text: parseWeComCommand(text).text });
  assert.equal(intent?.kind, 'code', text);
  assert.ok(intent.confidence >= 0.7, text);
}
for (const text of ['分析这个 PR 是否有副作用', '分析如何修复冲突', '仅分析 PR，不要修改代码', '分析这个 PR，说明如何移除依赖，不要执行', '先分析，不修改；暂时不要提交 PR']) {
  const intent = await rules.analyze({ text });
  assert.equal(intent?.kind, 'analysis', text);
  assert.ok(intent.confidence >= 0.7, text);
}
const ready = fixture();
const result = await ready.send(request);
assert.equal(result.action.type, 'created');
assert.equal(ready.tasks[0].kind, 'requirement');
assert.equal(ready.tasks[0].provider, 'codex');
assert.equal(ready.tasks[0].workspace.cwd, repo);
assert.match(ready.tasks[0].requirement, /@biomejs\/biome/);
assert.equal(ready.started.length, 1);
assert.equal((await ready.send(feedback)).action.type, 'continue');
assert.equal((await ready.send(direct)).action.type, 'continue');
assert.equal(ready.tasks.length, 1, 'the three-turn conversation must not create duplicate PR tasks');
assert.equal(ready.continued.length, 2);
assert.ok(ready.continued.every((item) => item.id === ready.tasks[0].id));
assert.equal((await ready.send('直接修改：目标仓库：/tmp/different-project')).action.type, 'error');
assert.equal(ready.continued.length, 2, 'a follow-up must not silently switch the task checkout');

// Replay an already pending conversation from the older broken router.
for (const answer of [feedback, direct]) {
  const f = fixture();
  f.pending.set(sessionKeyFromSource(sourceFromFrame(frame)), { type: 'need-intent', text: request, feedback: [] });
  assert.equal((await f.send(answer)).action.type, 'created');
  assert.equal(f.tasks.length, 1);
  assert.match(f.tasks[0].requirement, /pull\/12303/);
  assert.match(f.tasks[0].requirement, /@blueking\/bkui-lint/);
  assert.match(f.tasks[0].requirement, /更新PR/);
  assert.equal(f.tasks[0].workspace.cwd, repo);
  assert.equal(f.pending.get(sessionKeyFromSource(sourceFromFrame(frame))), null);
}
const unconfigured = fixture({ configured: false });
assert.equal((await unconfigured.send(request)).action.type, 'need-workspace');
assert.equal((await unconfigured.send(feedback)).action.type, 'created');
assert.equal(unconfigured.tasks[0].workspace.cwd, repo);
assert.match(unconfigured.tasks[0].requirement, /pull\/12303/);
assert.match(unconfigured.tasks[0].requirement, /更新PR/);
assert.match(unconfigured.tasks[0].requirement, /@biomejs\/biome/);

const restricted = fixture({ configured: false });
restricted.pending.set(sessionKeyFromSource(sourceFromFrame(frame)), { type: 'need-intent',
  text: request, feedback: ['仅分析，不修改'] });
assert.equal((await restricted.send('目标仓库：' + repo)).action.type, 'created');
assert.equal(restricted.tasks[0].kind, 'analysis', 'path-only feedback cannot discard the earlier read-only restriction');

const inline = fixture();
assert.equal((await inline.send('直接修改：目标仓库：/tmp/explicit-project，修复登录问题')).action.type, 'created');
assert.equal(inline.tasks[0].workspace.cwd, '/tmp/explicit-project', 'explicit target beats the configured default');

// Scope/authorization boundaries remain closed without a classifier model.
for (const text of ['分析这个 PR，是否需要移除依赖', '分析处理冲突的方案', '分析为何修改 package.json 后失败', '解释如何修复这个问题',
  '修复方案是什么', '分析 PR，修改建议是什么']) {
  const classified = await rules.analyze({ text });
  assert.ok(classified.kind !== 'code' || classified.confidence < 0.7, text);
}
const unknown = fixture();
const firstAsk = await unknown.send('这个事情怎么处理比较合适');
assert.equal(firstAsk.action.type, 'clarify');
const secondAsk = await unknown.send('还没确定');
assert.equal(secondAsk.action.type, 'clarify');
assert.notEqual(secondAsk.reply, firstAsk.reply);
assert.match(secondAsk.reply, /无需重复发送/);
assert.equal(unknown.tasks.length, 0);
const otherUser = await unknown.send('目标仓库：' + repo, 'someone-else');
assert.notEqual(otherUser.action.type, 'created', 'another user cannot fill the pending request');
const newRequest = await unknown.send('做：修复另一个登录问题');
assert.equal(newRequest.action.type, 'created');
assert.doesNotMatch(unknown.tasks[0].requirement, /这个事情怎么处理/);

const readonly = fixture();
readonly.pending.set(sessionKeyFromSource(sourceFromFrame(frame)), { type: 'need-intent', text: request, feedback: [] });
assert.equal((await readonly.send('仅分析，不修改；目标仓库：' + repo)).action.type, 'created');
assert.equal(readonly.tasks[0].kind, 'analysis');
assert.match(readonly.tasks[0].requirement, /仅分析，不修改/);
const ambiguousRepo = fixture();
assert.equal((await ambiguousRepo.send('直接修改：目标仓库：/tmp/one，目标仓库：/tmp/two')).action.type, 'error');
assert.equal(ambiguousRepo.tasks.length, 0);

// CLI direct mode must never invoke the local classifier or a separate routing
// agent. Every non-control message becomes a fresh CLI task with the original
// text. Continuing a native CLI session requires an explicit Task ID.
const forbiddenAnalyzer = { analyze() { throw new Error('local classifier must not run'); } };
let forbiddenRouterCalls = 0;
const agent = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer,
  agentRouter: async () => { forbiddenRouterCalls++; throw new Error('router-must-not-run'); } });
assert.equal((await agent.send('这个事情怎么处理比较合适')).action.type, 'created');
assert.equal(agent.tasks[0].context.intent.source, 'agent-direct');
const agentId = agent.tasks[0].id;
agent.tasks[0].status = 'blocked';
agent.tasks[0].codex = { agentId: 'existing-native-thread' };
const testFeedback = '使用 /Users/lixintao/github/bk-monitor/bklog/web/local.settings.e2e.js 这里配置，结合playwright执行测试';
assert.equal((await agent.send(testFeedback)).action.type, 'created');
assert.equal(agent.tasks.at(-1).requirement, testFeedback);
assert.equal((await agent.send('仅分析原因，不修改、不提交')).action.type, 'created');
assert.equal((await agent.send('好的')).action.type, 'created');
assert.equal(agent.continued.length, 0);
assert.equal((await agent.send(`状态 ${agentId}`)).action.type, 'status');
const explicitContinue = await agent.send(`继续 ${agentId}：补充回归测试`);
assert.equal(explicitContinue.action.type, 'continue');
assert.equal(agent.continued[0].id, agentId);
assert.match(agent.continued[0].message, /补充回归测试/);
assert.equal(agent.continued[0].options.intent.source, 'agent-direct');
assert.equal(forbiddenRouterCalls, 0);

const tapdDirect = await agent.send('https://tapd.woa.com/tapd_fe/10158081/iteration/card/1010158081002293497?q=x\n总结一下这个迭代 前端相关的任务');
assert.equal(tapdDirect.action.type, 'created');
assert.match(agent.tasks.at(-1).requirement, /iteration\/card/);
assert.match(agent.tasks.at(-1).requirement, /总结一下这个迭代/);

const migrated = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer });
migrated.pending.set(sessionKeyFromSource(sourceFromFrame(frame)), { type: 'need-intent',
  text: request, feedback: ['仅分析，不修改'] });
assert.equal((await migrated.send(testFeedback)).action.type, 'created');
assert.equal(migrated.tasks[0].requirement, testFeedback);
assert.equal(migrated.pending.get(sessionKeyFromSource(sourceFromFrame(frame))), null);

console.log('wecom CLI direct-pass regression passed (no local intent or task router)');

let routingRuns = 0;
const router = createCodexTaskRouter({ apiKey: 'fixture-secret', mcpServers: { ignored: {} } }, {
  runtime: { async run(task, prompt, options) {
    routingRuns++;
    assert.equal(options.executionMode, 'plan');
    assert.equal(options.ephemeral, true);
    assert.deepEqual(options.codex.mcpServers, {});
    assert.equal(options.codex.delivery.enabled, false);
    assert.ok(!prompt.includes('fixture-secret'));
    assert.match(prompt, /Multiple blocked tasks do NOT automatically/);
    assert.match(prompt, /实现这个需求/);
    assert.match(prompt, /实现步骤/);
    assert.match(prompt, /注意事项/);
    assert.match(prompt, /用户消息/);
    return { status: 'completed', outcome: { summary: JSON.stringify({ action: 'continue', taskId: 'candidate-1' }) } };
  } }
});
assert.equal((await router({ text: '实现这个需求', tasks: [{ id: 'candidate-1', status: 'blocked' }] })).taskId, 'candidate-1');
assert.equal(routingRuns, 1);
console.log('Codex multi-task coordination passed (mocked Codex, no model calls)');

// Boundary corrections must beat recency, a quoted task, and a contradictory
// router. New records carry neither the old request nor its native session.
for (const wording of [
  '这是一个单独的新的任务，不要管上下文的任务，新开一个任务：采集配置保存失败时补充错误提示',
  '这是另一个需求，单独处理：采集配置保存失败时补充错误提示',
  '你又接错任务了，不要再接到上一单：采集配置保存失败时补充错误提示'
]) {
  let calls = 0;
  const isolated = fixture({ routing: 'agent', agentRouter: async (input) => {
    calls++;
    return { action: 'continue', taskId: input.latestTaskId };
  } });
  await isolated.send('做：ESC 应逐层关闭，仅分析不实现');
  const old = isolated.tasks[0];
  old.codex = { agentId: 'old-native-thread' };
  old.cursor = { agentId: 'old-cursor-session' };
  const result = await isolated.send(wording + '\nhttps://tapd.woa.com/tapd_fe/10158081/story/detail/1010158081139521613', 'intent-test', {
    quote: { msgtype: 'text', text: { content: `对话 ID：${old.id} ESC 应逐层关闭` } }
  });
  assert.equal(result.action.type, 'created');
  const freshTask = isolated.tasks[1];
  assert.notEqual(freshTask.id, old.id);
  assert.match(freshTask.requirement, /引用消息原文/);
  assert.match(freshTask.requirement, /ESC/);
  assert.equal(freshTask.codex, undefined);
  assert.equal(freshTask.cursor, undefined);
  assert.equal(freshTask.context.userRequest, freshTask.requirement);
  assert.equal(freshTask.context.tapd.association.shortId, '139521613');
  assert.equal(isolated.continued.length, 0);
  assert.equal(calls, 0);
  assert.equal(old.codex.agentId, 'old-native-thread');
}

// Negations, examples, quoted phrases, and questions must not trigger a local
// boundary override; the semantic router still decides these relationships.
for (const text of ['不是新任务，继续刚才的', '不要新开任务，继续修复', '不用新建任务', '不是另一个需求，还是刚才那单', '这个改动影响另一个需求',
  '如果这是另一个需求该怎么办', '为什么新开一个任务', '说明“这是一个新任务”的意思',
  '> 新开一个任务\n继续当前工作']) assert.equal(explicitNewTaskEvidence(text), null, text);

const quoteBackground = fixture({ routing: 'agent', agentRouter: async () => ({ action: 'create' }) });
await quoteBackground.send('做：旧需求');
const backgroundResult = await quoteBackground.send('参考这个布局，帮我做一个不同用途的页面', 'intent-test', {
  quote: { msgtype: 'text', text: { content: `对话 ID：${quoteBackground.tasks[0].id}` } }
});
assert.equal(backgroundResult.action.type, 'created');
assert.equal(quoteBackground.continued.length, 0);
assert.match(quoteBackground.tasks[1].requirement, /对话 ID/);

const pendingBoundary = fixture({ routing: 'agent' });
pendingBoundary.pending.set(sessionKeyFromSource(sourceFromFrame(frame)), {
  type: 'need-intent', text: '旧单 ESC 弹层', feedback: ['旧单分析'], attachments: [{ name: 'old-file' }]
});
assert.equal((await pendingBoundary.send('这是另一个需求，采集保存失败时显示错误')).action.type, 'created');
assert.doesNotMatch(pendingBoundary.tasks[0].requirement, /ESC|旧单/);
assert.deepEqual(pendingBoundary.tasks[0].context.attachments, []);

for (const output of ['', '继续处理最近的任务', '{broken', '{"action":"continue"}',
  '{"action":"continue","taskId":"foreign"}', '{"action":"ask"}']) {
  assert.equal(recoverIntentDecision(output, { latestTaskId: 'old', candidateIds: ['old'] }), null);
}
assert.equal(recoverIntentDecision('{"action":"continue","taskId":"old"}', { candidateIds: ['old'] }).taskId, 'old');
for (const output of ['先按照新需求执行', '{"action":"continue","taskId":"unknown"}']) {
  const invalidRouter = createCodexTaskRouter({}, { runtime: { async run() {
    return { status: 'completed', outcome: { summary: output } };
  } } });
  await assert.rejects(invalidRouter({ text: '处理这个需求', tasks: [{ id: 'old' }] }), /codex-route-unavailable/);
}
console.log('Task boundary isolation passed (natural language, quote background, pending reset, malformed routing)');
