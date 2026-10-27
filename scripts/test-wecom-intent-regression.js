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
import { handleWeComMessage, STAY_ON_TASK_TEXT } from '../ai-bots/wecom/src/handler.js';
import { createPendingStore } from '../ai-bots/wecom/src/pending.js';
import { createWorkspaceStore } from '../ai-bots/wecom/src/workspace.js';
import { sessionKeyFromSource, sourceFromFrame } from '../ai-bots/wecom/src/session.js';
import { createCodexTaskRouter } from '../ai-bots/wecom/src/codexRouter.js';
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

// Agent-led routing must never invoke the local classifier, regardless of
// confidence, keywords or whether the message supplies a URL vs a config file.
const forbiddenAnalyzer = { analyze() { throw new Error('local classifier must not run'); } };
const agent = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer,
  agentRouter: async (input) => {
    if (!input.tasks.length) return { action: 'create', intent: '处理这条消息', steps: ['按消息实现'], cautions: ['先确认仓库'] };
    if (input.tasks.length === 1) return { action: 'continue', taskId: input.tasks[0].id, continuation: 'last', intent: '继续当前任务', steps: ['沿用当前任务'], cautions: [] };
    return { action: 'ask', question: '你要继续测试还是另一个任务？' };
  } });
assert.equal((await agent.send('这个事情怎么处理比较合适')).action.type, 'created');
assert.equal(agent.tasks[0].context.intent.source, 'agent-direct');
const agentId = agent.tasks[0].id;
agent.tasks[0].status = 'blocked';
agent.tasks[0].codex = { agentId: 'existing-native-thread' };
const testFeedback = '使用 /Users/lixintao/github/bk-monitor/bklog/web/local.settings.e2e.js 这里配置，结合playwright执行测试';
assert.equal((await agent.send(testFeedback)).action.type, 'continue');
assert.equal(agent.continued[0].id, agentId);
assert.ok(agent.continued[0].message.includes(testFeedback));
assert.equal(agent.continued[0].options.intent.source, 'agent-direct');
assert.equal(agent.tasks[0].codex.agentId, 'existing-native-thread');
assert.equal((await agent.send('仅分析原因，不修改、不提交')).action.type, 'continue');
assert.ok(agent.continued.at(-1).message.includes('仅分析原因，不修改、不提交'));
assert.equal((await agent.send('好的')).action.type, 'continue');
assert.equal(agent.tasks.length, 1);
assert.equal((await agent.send('状态')).action.type, 'status');
assert.deepEqual(parseWeComCommand('继续执行任务：将剩余模块完成迁移，注意 v1 已封板'), {
  type: 'implicit-continue',
  message: '将剩余模块完成迁移，注意 v1 已封板'
});
assert.equal(analyzeWeComIntent('按照TAPD内的规划，继续执行下一步计划').prefer, 'work');
assert.equal(analyzeWeComIntent('使用这个配置继续测试').prefer, 'work');
const broken = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer,
  agentRouter: async () => { throw new Error('planner-down'); } });
assert.equal((await broken.send('做：迁移第一期')).action.type, 'created');
const brokenId = broken.tasks[0].id;
broken.tasks[0].status = 'completed';
broken.tasks[0].updatedAt = new Date().toISOString();
const resumed = await broken.send('继续执行任务：将剩余的管理模块和其他未涉及到的模块完成迁移计划，注意：v1版本已封板，不做任何处理');
assert.equal(resumed.action.type, 'continue');
assert.equal(resumed.action.task.id, brokenId);
assert.equal(broken.tasks.length, 1);
assert.match(resumed.action.message, /v1版本已封板/);
assert.doesNotMatch(String(resumed.reply ?? ''), /会话协调暂时未能完成/);
const migration = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer,
  agentRouter: async () => { throw new Error('cursor-route-unavailable'); } });
assert.equal((await migration.send('做：AINative 迁移')).action.type, 'created');
const migrationId = migration.tasks[0].id;
migration.tasks[0].status = 'completed';
migration.tasks[0].updatedAt = new Date().toISOString();
const migrationText = '现在可以实施具体的功能迁移了，注意：尽量将所有功能都在 v3 目录内，最终期望的目标是 v2 版本可以全部删除；因为迁移工作量非常大，这里可以制定逐步的实现计划，然后按照计划逐步实现；';
const migrationStep = await migration.send(migrationText);
assert.equal(migrationStep.action.type, 'continue');
assert.equal(migrationStep.action.task.id, migrationId);
assert.equal(migrationStep.action.via, 'target-llm');
assert.match(migrationStep.action.message, /v3 目录内/);
assert.match(migrationStep.action.message, /v2 版本可以全部删除/);
assert.match(migrationStep.action.message, /逐步实现/);
assert.equal(migration.tasks.length, 1);
assert.doesNotMatch(String(migrationStep.reply ?? ''), /会话协调暂时未能完成/);
const planCalls = [];
const plan = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer,
  agentRouter: async (input) => {
    planCalls.push(input);
    if (/登录页/.test(input.text)) {
      return { action: 'create', intent: '新做登录页', steps: ['加登录页'], cautions: ['不改当前分支'] };
    }
    return {
      action: 'continue',
      taskId: input.boundTaskId || input.latestTaskId,
      continuation: input.boundTaskId ? 'quoted' : 'last',
      intent: '继续当前迁移',
      steps: ['沿用当前分支', '做下一步'],
      cautions: ['不要新开工作区']
    };
  } });
assert.equal((await plan.send('做：迁移 AINative 第一期')).action.type, 'created');
const planId = plan.tasks[0].id;
plan.tasks[0].status = 'completed';
plan.tasks[0].updatedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
plan.tasks[0].taskBranch = 'feat/ainative/#123';
const quoted = await plan.send('执行下一步', 'intent-test', {
  quote: { msgtype: 'text', text: { content: `对话 ID：\`${planId}\`` } }
});
assert.equal(quoted.action.type, 'continue');
assert.equal(quoted.action.task.id, planId);
assert.equal(quoted.action.via, 'llm-intent');
assert.equal(planCalls.at(-1).boundTaskId, planId);
assert.equal(plan.continued.at(-1).message.includes('意图：继续当前迁移'), true);
assert.equal(plan.continued.at(-1).message.includes('实现步骤：'), true);
assert.equal(plan.continued.at(-1).message.includes('注意事项：'), true);
const planNext = await plan.send('按照TAPD内的规划，继续执行下一步计划');
assert.equal(planNext.action.type, 'continue');
assert.equal(planNext.action.via, 'llm-intent');
assert.equal(planNext.action.task.id, planId);
assert.equal(planCalls.at(-1).latestTaskId, planId);
assert.equal(plan.tasks.length, 1);
assert.equal(plan.tasks[0].taskBranch, 'feat/ainative/#123');
assert.equal(plan.continued.at(-1).message.includes(STAY_ON_TASK_TEXT), true);
const otherWording = await plan.send('往下把剩下的模块做完');
assert.equal(otherWording.action.task.id, planId);
assert.equal(plan.tasks.length, 1);
const fresh = await plan.send('另外做一个登录页');
assert.equal(fresh.action.type, 'created');
assert.equal(plan.tasks.length, 2);
assert.match(plan.tasks.at(-1).requirement, /登录页/);
assert.match(plan.tasks.at(-1).context.intentPlan, /意图：新做登录页/);
assert.match(plan.tasks.at(-1).context.intentPlan, /1\. 加登录页/);
assert.match(plan.tasks.at(-1).context.intentPlan, /不改当前分支/);
assert.equal((await agent.send('做：另一个独立任务')).action.type, 'created');
const count = agent.continued.length;
const ambiguous = await agent.send('使用这个配置继续测试');
assert.notEqual(ambiguous.action.type, 'continue');
assert.equal(agent.continued.length, count);
assert.doesNotMatch(ambiguous.reply, /是仅分析原因|修改实现并验证/);
await agent.send('这是我的独立问题', 'someone-else');
assert.equal(agent.continued.length, count, 'another user cannot implicitly bind an owned task');
const migrated = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer });
migrated.pending.set(sessionKeyFromSource(sourceFromFrame(frame)), { type: 'need-intent',
  text: request, feedback: ['仅分析，不修改'] });
assert.equal((await migrated.send(testFeedback)).action.type, 'created');
assert.ok(migrated.tasks[0].requirement.includes('仅分析，不修改'));
assert.ok(migrated.tasks[0].requirement.includes(testFeedback));
assert.equal(migrated.pending.get(sessionKeyFromSource(sourceFromFrame(frame))), null);

console.log('wecom natural-language and agent-led routing regression passed (no PR, model or repository writes)');

// The reported duplicate-TAPD incident: multiple blocked tasks must reach
// Codex, not be rejected locally with a mandatory Task ID template.
const decisions = [];
const multi = fixture({ routing: 'agent', analyzer: forbiddenAnalyzer,
  agentRouter: async (input) => { decisions.push(input); return { action: 'continue', taskId: input.tasks[0].id }; } });
await multi.send('做：https://tapd.woa.com/tapd_fe/10158081/story/detail/101015808137994989');
await multi.send('做：另一个任务');
for (const task of multi.tasks) task.status = 'blocked';
const linked = await multi.send('https://tapd.woa.com/tapd_fe/10158081/story/detail/101015808137994989 实现这个任务');
assert.equal(decisions.length, 1);
assert.equal(decisions[0].tasks.length, 2);
assert.equal(linked.action.type, 'continue');
assert.equal(linked.action.via, 'llm-intent');
assert.equal(multi.tasks.length, 2);
assert.doesNotMatch(linked.reply, /请带上显式|有多个未结束任务/);
const rejected = fixture({ routing: 'agent', agentRouter: async () => ({ action: 'continue', taskId: 'foreign-or-invented' }) });
await rejected.send('做：任务一'); await rejected.send('做：任务二');
assert.equal((await rejected.send('继续做吧')).action.type, 'error');
assert.equal(rejected.continued.length, 0);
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
