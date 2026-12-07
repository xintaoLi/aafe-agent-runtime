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

/** Automatic compare/fix/verify rounds after a run reports a UI comparison and still claims success. */
export const MAX_VISUAL_REPAIR_ROUNDS = 2;

const VISUAL_EVIDENCE = /截图|效果图|对照图|对比图|设计稿|screenshot|\.png\b|\bimg\b/i;
const COMPARISON = /对照|对比|还原|对齐|改前|改后|before|after|baseline|expected|actual|design/i;
const RESIDUAL = /仍有差|仍有差距|观感仍|不完全一致|完全不一致|不视为通过|效果不一致|still differs|does not match|mismatch/i;
const SIGNED_OFF = /visual-compare:\s*aligned/i;
const VISUAL_DEVIATION = /visual-compare:\s*deviation/i;
const VISUAL_BLOCKED = /visual-compare:\s*blocked/i;
const PROJECT_STANDARD = /acceptance-standard:\s*project/i;
const EXPLICIT_GAPS = /visual-compare:\s*gaps/i;
/** Visual and comparison words this far apart are different statements, not one UI comparison. */
const VISUAL_PAIR_WINDOW = 96;

/**
 * Assess UI comparison evidence.
 *
 * Hard enforcement: when `options.projectAcceptance?.projectActive` is true on disk,
 * project acceptance conditions strictly outrank public visual-comparison loops
 * even if the model did not emit `acceptance-standard: project`.
 */
export function assessVisualComparison(text, options = {}) {
  const body = String(text ?? '');
  const projectAcceptance = options?.projectAcceptance ?? null;
  const projectEnforced = projectAcceptance?.projectActive === true
    && projectAcceptance?.suppressPublicVisualLoop !== false;

  if (!VISUAL_EVIDENCE.test(body) || !COMPARISON.test(body) || !signalsShareAStatement(body)) {
    return { applies: false, aligned: true, reason: null, gaps: [] };
  }

  // Hard runtime override: project standard on disk suppresses public visual loops unconditionally.
  if (projectEnforced) {
    if (EXPLICIT_GAPS.test(body) && Number(projectAcceptance?.maxRepairRounds ?? 0) > 0) {
      const explicitGaps = body.split(/\n/).map((line) => line.trim()).filter((line) => RESIDUAL.test(line)).slice(0, 6);
      return { applies: true, aligned: false, enforced: 'project', reason: 'project-explicit-visual-gap', gaps: explicitGaps };
    }
    return {
      applies: true,
      aligned: true,
      enforced: 'project',
      terminal: VISUAL_BLOCKED.test(body) ? 'project-visual-blocked' : 'project-accepted',
      reason: 'project-acceptance-enforced',
      gaps: []
    };
  }

  const gaps = body.split(/\n/).map((line) => line.trim()).filter((line) => RESIDUAL.test(line)).slice(0, 6);
  const residual = gaps.length > 0 || RESIDUAL.test(body);
  if (VISUAL_BLOCKED.test(body)) {
    if (PROJECT_STANDARD.test(body) && /completion-check:\s*passed/i.test(body)) {
      return { applies: true, aligned: true, reason: 'project-acceptance', gaps: [] };
    }
    return { applies: true, aligned: false, terminal: 'blocked', reason: 'ui-compare-blocked', gaps };
  }
  if ((PROJECT_STANDARD.test(body) || VISUAL_DEVIATION.test(body)) && !EXPLICIT_GAPS.test(body)) {
    return { applies: true, aligned: true, reason: 'project-acceptance', gaps: [] };
  }
  if (SIGNED_OFF.test(body) && !residual) {
    return { applies: true, aligned: true, reason: null, gaps: [] };
  }
  return {
    applies: true,
    aligned: false,
    reason: residual ? 'ui-visual-gap' : 'ui-compare-unsigned',
    gaps
  };
}

export const VISUAL_COMPARE_PROMPT = [
  'UI comparison gate: if `.aafe/runtime/project-skills/acceptance/SKILL.md` exists, that project standard is the only rule for test pass, E2E pass, E2E steps, and E2E results. Ignore AI-Docs public pass criteria for those four.',
  'With that file, end with `acceptance-standard: project`. Functional pass under the project standard is `completion-check: passed`. A design delta explained by the project token map is `visual-compare: deviation`. A page that cannot be rendered is `visual-compare: blocked`. Those lines are terminal. Do not open another pixel repair round.',
  'Only when that file is absent: paired UI evidence (design and implementation, a baseline and the current screen, before and after, or any other side-by-side screenshots) is not finished by a passing UI test or style-token check.',
  'Skipping pixel diff does not make a different control, density, empty state, or copy count as aligned.',
  'Spawn three sub-agents and keep them separate: compare (read the paired UI evidence and list layout, control shape, density, empty state, and copy gaps), fix (change the implementation so it matches the reference; do not change the reference to match the implementation), verify (take the comparison again).',
  'Only the verify sub-agent may end with a line `visual-compare: aligned`. If a material difference remains, end with `visual-compare: gaps` and the list, and do not describe the task as done.'
].join(' ');

function signalsShareAStatement(body) {
  const visualAt = matchIndexes(body, VISUAL_EVIDENCE);
  const comparisonAt = matchIndexes(body, COMPARISON);
  return visualAt.some((visual) => comparisonAt.some((comparison) => Math.abs(visual - comparison) <= VISUAL_PAIR_WINDOW));
}

function matchIndexes(text, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return [...text.matchAll(new RegExp(pattern.source, flags))].map((match) => match.index);
}

export function renderVisualRepairFollowUp(assessment) {
  const listed = assessment.gaps?.length ? `\n已记录的差异：\n${assessment.gaps.map((line) => `- ${line}`).join('\n')}` : '';
  return [
    '若仓库存在 `.aafe/runtime/project-skills/acceptance/SKILL.md`，测试通过、E2E 通过、E2E 步骤和 E2E 结果只按该文件判定，忽略 AI-Docs 公共标准。符合项目标准就写 acceptance-standard: project 和 completion-check: passed；token 差值写 visual-compare: deviation；页面起不来写 visual-compare: blocked。这三种都结束本轮，不要再改像素。',
    '没有该文件时，界面对照未通过，本轮不能记为成功，也不要结束任务。',
    '自行扩展三个子 Agent，按顺序做完，实现的那一轮不能自己签字：',
    '1. 对比：读取本轮的成对界面证据（设计稿与实现、基线与当前、改前与改后，或需求里的对照截图），列出布局、控件形态、密度、空态和文案差异。UI 测试通过、样式 token 通过，都不算对齐。不用像素差当门槛，但观感、结构或关键控件不一致就不能收工。',
    '2. 修复：按差异改实现，使界面对齐对照基线。不要改对照基线来迁就实现。',
    '3. 回归：重新取得对照证据并核对。差异清掉后单独写一行 visual-compare: aligned。还有差异就写 visual-compare: gaps 并列出，不要写已完成或已落地。',
    listed
  ].filter(Boolean).join('\n');
}
