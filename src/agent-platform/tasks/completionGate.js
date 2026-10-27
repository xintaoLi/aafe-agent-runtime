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

import { assessVisualComparison, renderVisualRepairFollowUp, VISUAL_COMPARE_PROMPT } from './visualComparison.js';

export const MAX_COMPLETION_REPAIR_ROUNDS = 2;

const COMPLETION_CHECK = /completion-check:\s*(passed|success|needs-work|gaps|blocked|failed)/i;
const EXPLICIT_UNRESOLVED = /visual-compare:\s*gaps|completion-check:\s*(?:needs-work|gaps|failed)/i;
const EXPLICIT_BLOCKED = /completion-check:\s*blocked/i;
const BLOCKING_LINE = /(?:^|\n)\s*(?:阻塞|blocked|本单\s*blocked|不记通过|未通过|失败|timeout|超时)[:：\s]/i;

export const COMPLETION_GATE_PROMPT = [
  'Completion gate: for non-trivial tasks, do not treat "implemented", "tests passed", or "comment backfilled" as completion by itself.',
  'Before saying the task is done, build an acceptance ledger from the original request, TAPD/story children and comments when present, constraints, changed files, and verification evidence.',
  'Use separate sub-agent roles when the task spans multiple deliverables: scope-planner (split acceptance units and risks), implementer/fixer (finish one unit at a time), and verifier/critic (challenge the result against the ledger and evidence). Keep the verifier independent from the implementer.',
  'For TAPD parent stories with child tickets, each child is a deliverable; read child ticket comments/evidence before completion and do not let a parent summary override a failing child.',
  'End with `completion-check: passed` only when every acceptance unit has direct evidence. End with `completion-check: needs-work` when more autonomous repair is possible, or `completion-check: blocked` when required evidence or input is unavailable.',
  VISUAL_COMPARE_PROMPT
].join(' ');

export function assessTaskCompletion(text) {
  const body = String(text ?? '');
  const visual = assessVisualComparison(body);
  if (visual.applies && !visual.aligned) {
    return { applies: true, action: 'continue', kind: 'ui-comparison', reason: visual.reason, gaps: visual.gaps, visual };
  }
  if (EXPLICIT_BLOCKED.test(body)) {
    return { applies: true, action: 'blocked', kind: 'explicit-blocked', reason: 'completion-blocked', gaps: extractUnresolvedLines(body) };
  }
  if (EXPLICIT_UNRESOLVED.test(body)) {
    return { applies: true, action: 'continue', kind: 'explicit-needs-work', reason: 'completion-needs-work', gaps: extractUnresolvedLines(body) };
  }
  if (BLOCKING_LINE.test(body) && !COMPLETION_CHECK.test(body)) {
    return { applies: true, action: 'blocked', kind: 'blocking-evidence', reason: 'completion-blocking-evidence', gaps: extractUnresolvedLines(body) };
  }
  return { applies: false, action: null, kind: null, reason: null, gaps: [] };
}

export function renderCompletionRepairFollowUp(assessment) {
  if (assessment.kind === 'ui-comparison') return renderVisualRepairFollowUp(assessment.visual ?? assessment);
  const listed = assessment.gaps?.length ? `\n已记录的问题：\n${assessment.gaps.map((line) => `- ${line}`).join('\n')}` : '';
  return [
    '任务完成判定未通过，本轮不能记为成功，也不要结束任务。',
    '请自行扩展多个子 Agent，按验收单元继续执行：',
    '1. 范围/验收子 Agent：从原始需求、TAPD 父子单、评论和已有变更里重建验收清单，标出已完成、未完成、缺证据的单元。',
    '2. 实现/修复子 Agent：只处理仍可自主完成的单元，逐项补齐实现、测试或回填证据。',
    '3. 验证/批判子 Agent：独立核对验收清单和证据；全部通过才写 completion-check: passed。仍能继续修复就写 completion-check: needs-work；缺用户输入或环境证据才写 completion-check: blocked。',
    listed
  ].filter(Boolean).join('\n');
}

function extractUnresolvedLines(text) {
  return String(text ?? '').split(/\n/)
    .map((line) => line.trim())
    .filter((line) => /completion-check|visual-compare|仍有|未完成|缺证据|阻塞|blocked|不记通过|未通过|失败|timeout|超时/i.test(line))
    .slice(0, 8);
}
