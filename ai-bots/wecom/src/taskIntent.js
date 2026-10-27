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

/**
 * Routing rules carried inside the intent prompt. A quoted conversation can
 * already name its task; the model still writes the plan for that message.
 */
export const TASK_INTENT_RULES = [
  'Do not implement the message and do not load a repository. This turn is only the plan.',
  '1. Quoted conversation: if the user quoted one conversation, or the quote/text names one task id, action=continue on that exact id and continuation="quoted". This case is unambiguous.',
  '2. Continue, however it is phrased: if the message means proceed, take the next step, or carry out the existing plan, action=continue on latestTaskId when that is the task just finished. continuation="last". Do not open a new task.',
  '3. Other descriptions: continue only when the text clearly extends one candidate; otherwise action=create. Ask only when two candidates are equally plausible.',
  'Multiple blocked tasks do NOT automatically require asking for an ID.'
].join('\n');

/**
 * The user message is the body of one prompt. The model returns a short plan
 * before any task implementation starts.
 */
export function buildTaskIntentPrompt({
  message,
  quote = null,
  tasks = [],
  latestTaskId = null,
  boundTaskId = null
} = {}, { outcome = 'cursor' } = {}) {
  const lines = [
    '下面是用户刚发来的消息。请只根据这段消息做意图分析，并给出简化计划。不要执行，不要改文件，不要调用工具。',
    TASK_INTENT_RULES,
    boundTaskId
      ? `这条消息已经引用并绑定任务 ${boundTaskId}。action 必须是 continue，taskId 必须是这个 id，continuation 必须是 quoted。`
      : null,
    '只输出一个 JSON 对象，字段为：',
    '{"action":"continue"|"create"|"ask","taskId":string|null,"question":string|null,"continuation":"last"|"quoted"|"other"|null,"intent":"一句话意图","steps":["实现步骤"],"cautions":["注意事项"]}',
    'intent 是意图分析。steps 是按顺序执行的实现步骤，最多 6 条。cautions 是注意事项，最多 4 条。ask 时 question 必填。',
    outcome === 'codex'
      ? 'Return the standard outcome JSON with status=completed, nonempty evidence, remainingSteps=[], delivery=[]. Its summary MUST be that JSON object. Continue must select an exact supplied ID.'
      : 'Reply with that JSON object only. Continue must select an exact supplied ID.',
    '用户消息：',
    String(message ?? ''),
    '上下文：',
    JSON.stringify({
      latestTaskId,
      boundTaskId,
      quote: quote?.text ? String(quote.text).slice(0, 2000) : null,
      tasks
    })
  ];
  return lines.filter(Boolean).join('\n\n');
}

function planLines(value, limit) {
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  return list.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, limit);
}

function parseIntentObject(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * The coordinator often answers with a plan instead of the exact action enum.
 * A latest task still receives that answer; only a missing target with no
 * conversation to continue is a failure.
 */
export function recoverIntentDecision(text, { latestTaskId = null, candidateIds = [] } = {}) {
  const parsed = parseIntentObject(text);
  const ids = new Set(candidateIds.filter(Boolean));
  if (parsed && ['continue', 'create', 'ask'].includes(parsed.action)) {
    if (parsed.action === 'continue' && latestTaskId && (!parsed.taskId || !ids.has(parsed.taskId))) {
      return { ...parsed, taskId: latestTaskId, continuation: parsed.continuation || 'last' };
    }
    return parsed;
  }
  if (!latestTaskId) return null;
  const prose = String(text ?? '').replace(/\s+/g, ' ').trim();
  return {
    action: 'continue',
    taskId: latestTaskId,
    continuation: 'last',
    intent: prose.slice(0, 280),
    steps: Array.isArray(parsed?.steps) ? parsed.steps : [],
    cautions: Array.isArray(parsed?.cautions) ? parsed.cautions : []
  };
}

/** Text the implementation turn follows. Empty when the model gave no plan. */
export function renderIntentPlan(decision = {}) {
  const intent = String(decision.intent ?? '').trim();
  const steps = planLines(decision.steps, 6);
  const cautions = planLines(decision.cautions, 4);
  if (!intent && !steps.length && !cautions.length) return '';
  return [
    '简化计划（按此执行，不要另起分析）：',
    intent ? `意图：${intent}` : null,
    steps.length ? `实现步骤：\n${steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}` : null,
    cautions.length ? `注意事项：\n${cautions.map((item) => `- ${item}`).join('\n')}` : null
  ].filter(Boolean).join('\n');
}
