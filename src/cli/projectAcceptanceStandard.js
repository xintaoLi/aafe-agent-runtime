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

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Project-owned pass standard. `aafe update` does not overwrite an existing copy. */
export const ACCEPTANCE_SKILL_REL = '.aafe/runtime/project-skills/acceptance/SKILL.md';
export const ACCEPTANCE_PRECEDENCE_PROJECT = 'project-over-public';
export const ACCEPTANCE_PRECEDENCE_PUBLIC = 'public';

export function defaultAcceptanceConfig() {
  return {
    enabled: true,
    precedence: ACCEPTANCE_PRECEDENCE_PROJECT,
    skill: ACCEPTANCE_SKILL_REL,
    dedupeVerification: true,
    suppressPublicVisualLoop: true,
    maxRepairRounds: 0
  };
}

export function normalizeAcceptancePrecedence(value) {
  const raw = String(value ?? ACCEPTANCE_PRECEDENCE_PROJECT).trim().toLowerCase();
  if (raw === 'public' || raw === 'public-first' || raw === 'public-over-project') {
    return ACCEPTANCE_PRECEDENCE_PUBLIC;
  }
  return ACCEPTANCE_PRECEDENCE_PROJECT;
}

export function resolveAcceptanceConfig(existingConfig = {}, overrides = {}) {
  const base = existingConfig?.acceptance && typeof existingConfig.acceptance === 'object'
    ? existingConfig.acceptance
    : {};
  const enabled = typeof overrides.enabled === 'boolean'
    ? overrides.enabled
    : (typeof base.enabled === 'boolean' ? base.enabled : true);
  const precedence = normalizeAcceptancePrecedence(overrides.precedence ?? base.precedence);
  const skill = normalizeRelativeSkillPath(overrides.skill ?? base.skill ?? ACCEPTANCE_SKILL_REL);
  const dedupeVerification = typeof overrides.dedupeVerification === 'boolean'
    ? overrides.dedupeVerification
    : (typeof base.dedupeVerification === 'boolean' ? base.dedupeVerification : true);
  const suppressPublicVisualLoop = typeof overrides.suppressPublicVisualLoop === 'boolean'
    ? overrides.suppressPublicVisualLoop
    : (typeof base.suppressPublicVisualLoop === 'boolean' ? base.suppressPublicVisualLoop : true);
  const rawRounds = overrides.maxRepairRounds ?? base.maxRepairRounds;
  const maxRepairRounds = Number.isInteger(rawRounds) && rawRounds >= 0
    ? Math.min(rawRounds, 2)
    : 0;

  return {
    enabled,
    precedence,
    skill,
    dedupeVerification,
    suppressPublicVisualLoop,
    maxRepairRounds
  };
}

/**
 * Inspect workspace roots on disk and compute the authoritative runtime gate.
 * Does NOT depend on model self-reporting.
 */
export async function resolveWorkspaceAcceptanceGate(candidateDirs = [], options = {}) {
  const dirs = [...new Set((candidateDirs ?? []).filter(Boolean).map((dir) => path.resolve(dir)))];
  let fileConfig = {};
  let configRoot = null;
  for (const dir of dirs) {
    const parsed = await readJsonMaybe(path.join(dir, '.aafe/config.json'));
    if (parsed && typeof parsed === 'object') {
      fileConfig = parsed;
      configRoot = dir;
      break;
    }
  }

  const config = resolveAcceptanceConfig(
    options.config ? { acceptance: { ...(fileConfig.acceptance ?? {}), ...(options.config.acceptance ?? options.config) } } : fileConfig,
    options.overrides ?? {}
  );

  let skillFile = null;
  let skillContent = null;
  let skillRoot = null;
  for (const dir of [configRoot, ...dirs].filter(Boolean)) {
    const candidate = safeJoinWithinRoot(dir, config.skill);
    if (!candidate) continue;
    const text = await readMaybe(candidate);
    if (text.trim()) {
      skillFile = candidate;
      skillContent = text;
      skillRoot = dir;
      break;
    }
  }

  const skillExists = Boolean(skillFile && skillContent);
  const skillSha256 = skillExists
    ? createHash('sha256').update(skillContent).digest('hex')
    : null;
  const projectActive = config.enabled !== false
    && config.precedence === ACCEPTANCE_PRECEDENCE_PROJECT
    && (skillExists || options.forceProject === true);

  return {
    ...config,
    hasConfig: Boolean(configRoot || options.config),
    configRoot: configRoot ?? skillRoot ?? dirs[0] ?? null,
    skillRel: config.skill,
    skillFile,
    skillExists,
    skillSha256,
    projectActive,
    effectiveStandard: projectActive ? 'project' : 'public',
    suppressPublicVisualLoop: projectActive && config.suppressPublicVisualLoop !== false,
    maxRepairRounds: projectActive ? config.maxRepairRounds : null
  };
}

/**
 * Compute a deterministic fingerprint of the current git checkout (HEAD + porcelain status)
 * so unchanged code states cannot be re-verified in a loop.
 */
export async function readCheckoutVerificationFingerprint(cwd) {
  if (!cwd) return null;
  try {
    const [headRes, statusRes] = await Promise.all([
      execFileAsync('git', ['rev-parse', 'HEAD'], { cwd, timeout: 6000 }),
      execFileAsync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd, timeout: 6000 })
    ]);
    const head = String(headRes.stdout ?? '').trim();
    if (!head) return null;
    const dirty = String(statusRes.stdout ?? '').trim();
    const digest = createHash('sha256').update(`${head}\n${dirty}`).digest('hex').slice(0, 16);
    return `${head.slice(0, 12)}:${dirty ? `dirty-${digest}` : 'clean'}`;
  } catch {
    return null;
  }
}

/**
 * Hard runtime instruction injected into initial, resumed, and Codex prompts.
 */
export function buildAcceptanceEnforcementPrompt(gate) {
  if (!gate || gate.enabled === false) return '';
  if (gate.projectActive) {
    return [
      `AAFE Project Acceptance Gate [HARD ENFORCEMENT]: standard=project, precedence=${gate.precedence}, dedupeVerification=${gate.dedupeVerification}, skill=${gate.skillRel}${gate.skillSha256 ? ` (sha256=${gate.skillSha256.slice(0, 12)})` : ''}.`,
      `1. ABSOLUTE PRECEDENCE: Read and enforce \`${gate.skillRel}\`. Project conditions strictly override all external/public AI-Docs Skills and stage files (including L3 \`$niuma\`, \`$bklog-frontend-e2e\`, \`visual-acceptance.md\`, and \`execution-contract.md\`) for test pass, E2E pass, E2E steps, and E2E results.`,
      '2. PUBLIC PIXEL LOOP DISABLED: Do NOT execute public-standard 5-class geometry measurements, 4-edge pixel sampling, <=2px pixel assertions, or 3-panel BEFORE/AFTER sheets unless the user explicitly requested pixel-perfect acceptance in this turn. Project token deltas are terminal `visual-compare: deviation` (pass), and an unrenderable local page is terminal `visual-compare: blocked`.',
      '3. NO DUPLICATE VERIFICATION: Execute each applicable verification lane AT MOST ONCE per checkout state. Once unit/token/E2E reaches a project terminal state (`passed`, `deviation`, `blocked`, or `not_run`), lock the result immediately and NEVER re-run the same check to satisfy public rules.'
    ].join('\n');
  }
  if (gate.dedupeVerification) {
    return 'AAFE Verification Deduplication Gate [HARD ENFORCEMENT]: Execute each verification lane at most once on an unchanged checkout state. Do not re-run identical passing or terminal blocked checks.';
  }
  return '';
}

/**
 * Precedence used by every project runtime markdown skill/index.
 * AI-Docs keeps the public standard. A project file replaces it for the four judgments below.
 */
export function projectAcceptancePrecedenceMarkdown(agentPrefix = '.aafe/runtime') {
  const skill = `${normalizePrefix(agentPrefix)}/project-skills/acceptance/SKILL.md`;
  return `## 项目通过标准硬门禁（高于公共标准 & 禁止重复校验）

运行时通过 \`.aafe/config.json → acceptance\`（默认 \`precedence: "project-over-public"\`、\`dedupeVerification: true\`）强制执行：
AI-Docs 里的 \`niuma\`、\`bklog-frontend-e2e\`、视觉验收契约和执行契约是**公共标准**。
本仓库若存在 \`${skill}\`，运行时在代码层直接锁定项目标准，下面四项**绝对高于并覆盖**公共标准（含 L3 编排技能）：

1. 测试通过
2. E2E 通过
3. E2E 步骤
4. E2E 结果

硬约束：
- **禁止重复校验**：同一代码状态（同一 HEAD / 工作区 diff）每个适用车道最多执行**一次**校验，拿到终态（\`passed\` / \`deviation\` / \`blocked\` / \`not_run\`）立即锁定收口，严禁因公共标准未满足而二次重跑或进入修复循环。
- 没有该文件时，继续使用公共标准，但单次校验去重锁同样生效。
- 有该文件时，收工写 \`acceptance-standard: project\`；功能按项目标准通过写 \`completion-check: passed\`；设计差值来自项目 token 写 \`visual-compare: deviation\`；页面起不来写 \`visual-compare: blocked\`。即使未手写上述标记，运行时硬门禁也会直接按项目标准阻断公共视觉加轮。
`;
}

/**
 * BKLog Web V3 rewrite of the AI-Docs public pass / E2E / step / result standard.
 * Installed only into a V3 checkout, and only when the project does not already have this file.
 */
export function bklogWebV3AcceptanceSkill() {
  return `---
name: acceptance
description: BKLog Web V3 项目通过标准（硬门禁）。绝对高于 AI-Docs 公共标准中的测试通过、E2E 通过、E2E 步骤和 E2E 结果，并禁止重复校验。
---

# BKLog Web V3 项目通过标准

本文件是 \`bklog/web\` 的项目级硬标准，由 \`aafe-agent-runtime\` 代码门禁强制执行（\`precedence: project-over-public\`，\`dedupeVerification: true\`），用 V3 设计系统重写并覆盖 AI-Docs 公共通过标准。
公共标准仍留在 AI-Docs，给没有本文件的项目使用。
本文件存在时，测试通过、E2E 通过、E2E 步骤、E2E 结果四项**绝对高于**公共标准（不受 L3/L4 层级表述反超），直接忽略：

- \`niuma/verify.md\` 里的还原度通过、五类几何、像素采样、\`DESIGN / AFTER / BEFORE\`
- \`bklog-frontend-e2e\` 的 \`SKILL.md\`、\`references/visual-acceptance.md\`、\`references/execution-contract.md\` 中的通过、步骤和结果表

实现规则仍以 \`bklog/web/AGENTS.md\` 和 \`packages/web-v3/ai-native/skills/design-system/SKILL.md\` 为准。
本文件只决定怎样算通过、E2E 怎么走、结果怎么记，以及单次校验收口。

## 禁止重复校验（单次收敛锁）

- 同一代码状态（同一 Git HEAD 与工作区 diff）下，每个适用车道（逻辑单测、样式 token 门禁、外部 \`bklog-e2e\`）**最多执行一次**。
- 任一车道得出 \`passed\`、\`deviation\`、\`blocked\` 或 \`not_run\` 后立即锁定结果，**严禁**为了迎合公共视觉规则重跑命令、重复打开浏览器或追加像素修复轮。

## 测试通过

未实际执行的命令不得记通过。静态分析、单测、类型检查和页面验收分开写。

| 车道 | 项目通过 |
| --- | --- |
| 逻辑 | 项目既有入口（优先 \`pnpm test\`，或能打到本次 diff 的更窄单测）实际成功 |
| 样式 | 改了 \`packages/web-v3\` 业务样式时，\`pnpm check:design-tokens:diff\` 退出码为 0。改了 \`src/shared/styles/theme/\` 时再跑 \`pnpm check:theme\` |
| 功能 | 与本次 diff 相关的功能断言实际成功。功能全绿就是功能通过 |

功能全绿在本项目是功能车道的 \`passed\`。不要因为公共标准把功能全绿叫做弱断言，再开一轮像素修改。

颜色、字重、圆角、字阶的通过值是 V3 token，不是 Figma 裸标注：

- 颜色使用 \`--bk-*\` / \`--bklog-*\` / \`--td-*\`，不新增 MagicBox 裸 hex
- 强调字重是 \`500\`
- 控件圆角 \`4px\`（\`--bklog-standard-control-radius\`），面板圆角 \`6px\`（\`--bklog-panel-radius\`）
- 字阶优先 \`12/13/14/16\`

标注值与上述 token 不一致时，记 \`visual-compare: deviation\`，写明标注值、采用的 token、差值原因。该项按项目标准通过，不返工去贴裸 px、裸 hex、字重 700 或圆角 2px。

增删设计稿或现网已有可见元素，仍然停下来问人（\`conflict: blocking\`）。这不属于通过标准能自行吸收的差值。

## E2E 通过

E2E 运行时、Mock 和用例仍在仓库外的 \`bklog-e2e\`。不要把用例、Mock 或报告写进产品仓。

E2E 是否通过，只按本文件的断言，不按公共视觉契约。

- 功能车道的断言实际跑过且成功：E2E 功能 \`passed\`
- 样式车道的 token 检查通过，或计算值已经是上面的 token：样式 \`passed\`
- 还原度没有本次页面：还原度 \`not_run\` 或 \`blocked\`。这不推翻功能 \`passed\`，也不再打开实现去补公共标准要求的像素证据
- 用户没有要求像素级还原时，不进入逐边采样、\`≤2px\` 装饰判定、五类几何必测或三段对照图

## E2E 步骤

公共步骤里的这些动作，在本项目不执行：五类几何逐项实测、叶节点按设计稿取色、描边四边像素采样、对照图上看到新差异就改规格并整表重跑、为了让还原度从 \`blocked\` 变成 \`passed\` 反复修本地环境。

本项目步骤：

1. 只覆盖本次 diff 能触达的路径。逻辑变更用单测，不默认开浏览器。
2. 功能断言写用户可见结果或请求契约。样式断言写 token 检查器结果，或计算值已经落到允许的 token。
3. 缺本次测试 URL 时询问并等待，不猜测地址，也不把 \`4175\` 当成测试地址。\`4175\` 只是 V3 开发服务的默认端口。
4. 本地页面一次启动失败：该检查记 \`blocked\` 并停止。不改去 PaaS，不把环境问题当成还要改的实现。
5. 每个车道只跑一次，跑完按下面的结果表锁定收口，不再加轮。

## E2E 结果

| 状态 | 本项目判定 |
| --- | --- |
| \`passed\` | 该车道的项目断言实际跑过且成功 |
| \`deviation\` | 差值来自 V3 token、字重 500、圆角 4 或 6、字阶 12/13/14/16。记录后该项通过 |
| \`failed\` | 功能断言失败，或 token 检查器的 error 还在 |
| \`blocked\` | 路由、环境、登录或数据不足，无法可靠执行。终态 |
| \`not_run\` | 本轮没有执行。不能写成 \`passed\` |

功能、样式、还原度分车道记录。整体可以收工的条件是：功能车道为 \`passed\`，且还原度车道是 \`passed\`、\`deviation\`、\`not_run\` 或 \`blocked\` 之一。
不要为了把后三个改成公共标准的像素 \`passed\` 再改代码。

收工行：

\`\`\`text
acceptance-standard: project
completion-check: passed
visual-compare: deviation
\`\`\`

页面未能渲染时，把最后一行改成 \`visual-compare: blocked\`，\`completion-check\` 仍可以是 \`passed\`（功能车道已通过）或 \`blocked\`（功能也没跑成）。不要写 \`visual-compare: gaps\` 来触发下一轮像素修复。
`;
}

export async function isBklogWebV3Root(root) {
  if (await exists(path.join(root, 'packages/web-v3/package.json'))) return true;
  const agents = await readMaybe(path.join(root, 'AGENTS.md'));
  return /packages\/web-v3/.test(agents) && /bklog/i.test(agents);
}

function normalizePrefix(agentPrefix) {
  return String(agentPrefix || '.aafe/runtime').replace(/\/$/, '');
}

function normalizeRelativeSkillPath(relPath) {
  const cleaned = String(relPath || ACCEPTANCE_SKILL_REL).trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..')) return ACCEPTANCE_SKILL_REL;
  return cleaned;
}

function safeJoinWithinRoot(root, relPath) {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, relPath);
  if (target === resolvedRoot || !target.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  return target;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function readMaybe(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

async function readJsonMaybe(file) {
  const raw = await readMaybe(file);
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
