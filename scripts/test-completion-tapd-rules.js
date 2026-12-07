import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  architectureImpactTestForecastSkillContent,
  minimalConvergentSelfTestSkillContent,
  taskCompletionImpactProjectRuleMdc,
  taskCompletionImpactRuleMdc,
  taskCompletionImpactRuleSection
} from '../src/cli/completionImpactRules.js';
import {
  tapdSubmitBackfillSkillContent,
  tapdSubmitProjectRuleMdc,
  tapdSubmitRuleMdc,
  tapdSubmitRuleSection
} from '../src/cli/tapdSubmitRules.js';
import { taskSpineHookContext, taskSpineMarkdown } from '../src/cli/taskSpine.js';
import {
  bklogWebV3AcceptanceSkill,
  defaultAcceptanceConfig,
  isBklogWebV3Root,
  resolveAcceptanceConfig,
  resolveWorkspaceAcceptanceGate
} from '../src/cli/projectAcceptanceStandard.js';

const layeredImpact = taskCompletionImpactRuleMdc({
  agentPrefix: 'bklog/web/.aafe/runtime',
  moduleGlob: 'bklog/web/**',
  moduleName: 'bklog-web'
});
assert.match(layeredImpact, /Pointer/);
assert.match(layeredImpact, /ui_test_paths/);
assert.match(layeredImpact, /bklog\/web\/\.aafe\/runtime\/rules\/task-completion-impact\.mdc/);
assert.match(layeredImpact, /globs: bklog\/web\/\*\*/);
assert.doesNotMatch(layeredImpact, /## 强制询问/);

const flatImpact = taskCompletionImpactRuleMdc();
assert.match(flatImpact, /Pointer/);
assert.match(flatImpact, /\.aafe\/runtime\/rules\/task-completion-impact\.mdc/);

const projectImpact = taskCompletionImpactProjectRuleMdc({ agentPrefix: '.aafe/runtime' });
assert.match(projectImpact, /aafe test --diff/);
assert.match(projectImpact, /ui_test_paths/);
assert.match(projectImpact, /询问是否 Commit|Commit 门禁|workflow-mode/);
assert.match(projectImpact, /mode\.workflow|自主判断/);
assert.match(projectImpact, /submit\.cli/);
assert.match(projectImpact, /仅当任务过程中有关联 TAPD 单/);
assert.match(projectImpact, /任务评估/);
assert.match(projectImpact, /改进空间评估/);
assert.match(projectImpact, /Commit 成功后继续尝试 PR/);
assert.match(projectImpact, /状态映射逐步流转到 doing/);
assert.match(projectImpact, /Figma 约束与本地 diff/);
assert.match(projectImpact, /禁止只按本地 diff 生成 UI 用例/);

const impactSection = taskCompletionImpactRuleSection({ agentPrefix: '.aafe/runtime' });
assert.match(impactSection, /aafe test --diff/);
assert.match(impactSection, /ui_test_paths/);
assert.match(impactSection, /submit\.cli/);
assert.match(impactSection, /改进空间/);
assert.match(impactSection, /PR 成功后记录 pr_url/);

const forecast = architectureImpactTestForecastSkillContent('.aafe/runtime');
assert.match(forecast, /impact_class/);
assert.match(forecast, /ui_test_paths/);
assert.match(forecast, /Step 2\.5/);
assert.match(forecast, /tapd-submit-backfill\.md/);
assert.match(forecast, /本 Skill 不自动开浏览器/);
assert.match(forecast, /figma_design_context/);
assert.match(forecast, /Local diff pass/);
assert.match(forecast, /Figma regression pass/);
assert.match(forecast, /figma_assertions/);

const selfTest = minimalConvergentSelfTestSkillContent('.aafe/runtime');
assert.match(selfTest, /aafe test --diff/);
assert.match(selfTest, /test\//);
assert.match(selfTest, /ui_test_paths/);
assert.match(selfTest, /Step 2\.5/);
assert.match(selfTest, /Hand off to submit/);
assert.match(selfTest, /user_declined_browser_mcp/);
assert.match(selfTest, /请提供要测试的完整页面 URL/);
assert.match(selfTest, /等待用户输入/);
assert.match(selfTest, /needInput: "baseUrl"/);
assert.match(selfTest, /Figma 结构化设计/);
assert.match(selfTest, /关键 node-id/);
assert.doesNotMatch(selfTest, /无 Playwright \/ 无 baseUrl/);
assert.match(selfTest, /项目通过标准硬门禁/);
assert.match(selfTest, /禁止重复校验/);
assert.match(selfTest, /E2E 步骤/);
assert.match(selfTest, /acceptance-standard: project/);

const v3Standard = bklogWebV3AcceptanceSkill();
assert.match(v3Standard, /禁止重复校验/);
assert.match(v3Standard, /测试通过/);
assert.match(v3Standard, /E2E 通过/);
assert.match(v3Standard, /E2E 步骤/);
assert.match(v3Standard, /E2E 结果/);
assert.match(v3Standard, /visual-compare: deviation/);
assert.match(v3Standard, /--bklog-\*/);
assert.match(v3Standard, /本项目不执行：五类几何逐项实测/);

assert.deepEqual(defaultAcceptanceConfig(), {
  enabled: true,
  precedence: 'project-over-public',
  skill: '.aafe/runtime/project-skills/acceptance/SKILL.md',
  dedupeVerification: true,
  suppressPublicVisualLoop: true,
  maxRepairRounds: 0
});
assert.equal(resolveAcceptanceConfig({}, { precedence: 'public' }).precedence, 'public');

const v3Root = await mkdtemp(path.join(tmpdir(), 'aafe-v3-'));
const plainRoot = await mkdtemp(path.join(tmpdir(), 'aafe-plain-'));
try {
  assert.equal(await isBklogWebV3Root(plainRoot), false);
  const plainGate = await resolveWorkspaceAcceptanceGate([plainRoot]);
  assert.equal(plainGate.projectActive, false);
  assert.equal(plainGate.effectiveStandard, 'public');
  assert.equal(plainGate.dedupeVerification, true);

  await mkdir(path.join(v3Root, 'packages/web-v3'), { recursive: true });
  await writeFile(path.join(v3Root, 'packages/web-v3/package.json'), '{}\n');
  assert.equal(await isBklogWebV3Root(v3Root), true);
  await mkdir(path.join(v3Root, '.aafe/runtime/project-skills/acceptance'), { recursive: true });
  await writeFile(path.join(v3Root, '.aafe/runtime/project-skills/acceptance/SKILL.md'), v3Standard);
  const activeGate = await resolveWorkspaceAcceptanceGate([v3Root]);
  assert.equal(activeGate.projectActive, true);
  assert.equal(activeGate.effectiveStandard, 'project');
  assert.equal(activeGate.maxRepairRounds, 0);
  assert.ok(activeGate.skillSha256);

  const publicOverrideGate = await resolveWorkspaceAcceptanceGate([v3Root], {
    overrides: { precedence: 'public' }
  });
  assert.equal(publicOverrideGate.projectActive, false);
  assert.equal(publicOverrideGate.effectiveStandard, 'public');
} finally {
  await rm(v3Root, { recursive: true, force: true });
  await rm(plainRoot, { recursive: true, force: true });
}

const layeredTapd = tapdSubmitRuleMdc({
  agentPrefix: 'bklog/web/.aafe/runtime',
  moduleGlob: 'bklog/web/**',
  moduleName: 'bklog-web'
});
assert.match(layeredTapd, /Pointer/);
assert.match(layeredTapd, /有关联 TAPD 单/);
assert.match(layeredTapd, /bklog\/web\/\.aafe\/runtime\/rules\/tapd-submit-backfill\.mdc/);

const projectTapd = tapdSubmitProjectRuleMdc({ agentPrefix: '.aafe/runtime' });
assert.match(projectTapd, /Commit\/PR Gate/);
assert.match(projectTapd, /submit\.cli/);
assert.match(projectTapd, /gtm commit/);
assert.match(projectTapd, /--bug=/);
assert.match(projectTapd, /comments_create/);
assert.match(projectTapd, /ui_test_paths/);
assert.match(projectTapd, /PR 链接字段/);
assert.match(projectTapd, /Commit 成功后必须继续尝试 PR/);
assert.match(projectTapd, /TAPD 来源任务/);
assert.match(projectTapd, /回填失败.*不阻塞后续独立步骤/);
assert.match(projectTapd, /状态映射逐步流转到 doing/);
assert.match(projectTapd, /临时注入/);
assert.match(projectTapd, /ID 不匹配/);
assert.match(projectTapd, /不得因当前分支已有相关提交或存在未提交改动而放行继续需求分析、设计还原或实现/);

const tapdSection = tapdSubmitRuleSection();
assert.match(tapdSection, /comments_create/);
assert.match(tapdSection, /submit\.cli/);
assert.match(tapdSection, /Commit\/PR Gate|询问 Commit/);
assert.match(tapdSection, /Commit 成功后必须继续尝试 PR/);
assert.match(tapdSection, /未关联或 ID 不匹配/);

const tapdSkill = tapdSubmitBackfillSkillContent('.aafe/runtime');
assert.match(tapdSkill, /Basic 认证/);
assert.doesNotMatch(tapdSkill, /git -c http\.extraheader="AUTHORIZATION: bearer/);
assert.match(tapdSkill, /Commit\/PR Gate/);
assert.match(tapdSkill, /Phase B — Commit gate/);
assert.match(tapdSkill, /autonomous mode/);
assert.match(tapdSkill, /submit\.cli/);
assert.match(tapdSkill, /gtm commit/);
assert.match(tapdSkill, /gtm pr/);
assert.match(tapdSkill, /aafe repo pr/);
assert.match(tapdSkill, /repo-submit\.md/);
assert.match(tapdSkill, /不依赖/);
assert.match(tapdSkill, /提示降级原因/);
assert.match(tapdSkill, /aafe update --submit-cli/);
assert.match(tapdSkill, /repo\.githubAccessToken/);
assert.match(tapdSkill, /repo\.gongfengAccessToken/);
assert.match(tapdSkill, /repo\.reviewers/);
assert.match(tapdSkill, /repo\.labels/);
assert.match(tapdSkill, /reviewer_ids/);
assert.match(tapdSkill, /TAPD Branch Association/);
assert.match(tapdSkill, /git 和 gtm 均适用/);
assert.match(tapdSkill, /gtm create issue/);
assert.match(tapdSkill, /upstream\/master/);
assert.match(tapdSkill, /末 9 位/);
assert.match(tapdSkill, /准备进入需求分析、设计还原或写代码前/);
assert.match(tapdSkill, /Phase D — Try PR/);
assert.match(tapdSkill, /Phase E — TAPD backfill gate/);
assert.match(tapdSkill, /有关联 TAPD 时/);
assert.match(tapdSkill, /Commit 成功后必须尝试 PR/);
assert.match(tapdSkill, /TAPD-origin default/);
assert.match(tapdSkill, /Final aggregation/);
assert.match(tapdSkill, /临时注入 `GITHUB_TOKEN`/);
assert.match(tapdSkill, /按配置状态映射逐步流转到 doing/);
assert.match(tapdSkill, /TAPD ID 不匹配不是可忽略警告/);
assert.match(tapdSkill, /不能替代“用户已明确确认当前分支可用”/);

import {
  requirementIntakeAnalysisSkillContent,
  requirementIntakeProjectRuleMdc,
  requirementIntakeRuleMdc,
  requirementIntakeRuleSection
} from '../src/cli/requirementAnalysisRules.js';

const projectReq = requirementIntakeProjectRuleMdc({ agentPrefix: '.aafe/runtime' });
assert.match(projectReq, /阶段 A — 需求分析与澄清/);
assert.match(projectReq, /历史积累检索/);
assert.match(projectReq, /SwitchMode/);
assert.match(projectReq, /> 5 个函数/);
assert.match(projectReq, /TAPD Figma 设计稿 Gate/);
assert.match(projectReq, /get_design_context/);
assert.match(projectReq, /get_full_bundle/);
assert.match(projectReq, /TAPD ID 不匹配/);
assert.match(projectReq, /不得因当前分支已有相关提交或未提交改动而放行继续分析、设计还原或实现/);

const reqSkill = requirementIntakeAnalysisSkillContent('.aafe/runtime');
assert.match(reqSkill, /Workflow mode/);
assert.match(reqSkill, /Phase 1 — Analyze & clarify/);
assert.match(reqSkill, /Phase 2 — Historical/);
assert.match(reqSkill, /target_mode_id: \"plan\"/);
assert.match(reqSkill, /memory-recaller/);
assert.match(reqSkill, /Phase 0\.6 — TAPD Figma design intake/);
assert.match(reqSkill, /figma_ui_constraints/);
assert.match(reqSkill, /design_deviation/);
assert.match(reqSkill, /TAPD ID 不匹配时，分支关联门禁未关闭/);
assert.match(reqSkill, /禁止继续 Phase 1、设计还原或写代码/);
assert.match(reqSkill, /尚未开始需求分析、设计还原或写代码/);

const reqSection = requirementIntakeRuleSection({ agentPrefix: '.aafe/runtime' });
assert.match(reqSection, /Requirement Intake/);
assert.match(reqSection, /Figma MCP/);

const flatReq = requirementIntakeRuleMdc();
assert.match(flatReq, /requirement-intake-analysis/);
assert.match(flatReq, /Task Spine/);
assert.match(flatReq, /Figma 设计稿/);

const tapdPointer = tapdSubmitRuleMdc();
assert.match(tapdPointer, /Task Spine/);
assert.match(tapdPointer, /repo-submit/);

const spine = taskSpineMarkdown('.aafe/runtime');
assert.match(spine, /Task Spine/);
assert.match(spine, /\[1\].*需求与分支决策/);
assert.match(spine, /需求\/设计分析或写代码前/);
assert.match(spine, /非 TAPD/);
assert.match(spine, /动态路由/);
assert.match(spine, /\[3\].*自测/);
assert.match(spine, /\[4\].*PR/);
assert.match(spine, /repo-submit\.md/);
assert.match(spine, /Figma 回归验证收敛/);
assert.match(taskSpineHookContext('.aafe/runtime'), /Task Spine/);
assert.match(taskSpineHookContext('.aafe/runtime'), /TAPD includes Figma/);

console.log('completion/tapd rules generator tests passed');
