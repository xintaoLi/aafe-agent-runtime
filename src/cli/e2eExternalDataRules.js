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

export const E2E_EXTERNAL_DATA_RULE_FILE = 'aafe-e2e-external-data.mdc';
export const E2E_EXTERNAL_DATA_PROJECT_RULE_RELATIVE = 'rules/e2e-external-data.mdc';

export function e2eExternalDataRuleMdc(ctx = {}) {
  return e2eExternalDataPointerRuleMdc(ctx);
}

export function e2eExternalDataPointerRuleMdc(ctx = {}) {
  const agentPrefix = ctx.agentPrefix ?? '.aafe/runtime';
  const moduleName = ctx.moduleName ?? 'module';
  const moduleGlob = ctx.moduleGlob;
  const header = moduleGlob
    ? `---\ndescription: AAFE E2E Standalone Skill & GitHub Zero-Commit Policy (${moduleName})\nalwaysApply: true\nglobs: ${moduleGlob}\n---`
    : '---\ndescription: AAFE E2E Standalone Skill & GitHub Zero-Commit Policy\nalwaysApply: true\n---';

  return `${header}

# AAFE E2E 独立仓库收口与 GitHub 禁提规范（Pointer）

Source of truth:

1. Rule: \`${agentPrefix}/${E2E_EXTERNAL_DATA_PROJECT_RULE_RELATIVE}\`

所有 E2E 逻辑、Mock 功能、Mock 业务数据与测试 Case 统一收口到独立工蜂仓库（如 \`bklog-e2e\`），通过全局 SKILL 安装与 \`.aafe.config.json\` 映射关联；绝对禁止向 GitHub 提交任何 E2E 代码、Mock 数据或测试案例；MCP 同步仅在明确指令下执行。Do not duplicate project knowledge here.
`;
}

export function e2eExternalDataProjectRuleMdc(ctx = {}) {
  const agentPrefix = ctx.agentPrefix ?? '.aafe/runtime';
  return `---
description: 所有 E2E 逻辑、Mock 功能与测试数据统一收口到独立工蜂仓库并通过 SKILL 安装使用，绝对禁止提交至 GitHub。
alwaysApply: true
---

${e2eExternalDataProjectRuleBody(agentPrefix)}
`;
}

export function e2eExternalDataRuleSection(ctx = {}) {
  const agentPrefix = ctx.agentPrefix ?? '.aafe/runtime';
  return [
    '## AAFE E2E 独立仓库收口与 GitHub 禁提规范',
    '',
    '1. 所有 E2E 逻辑、Mock 功能、Mock 业务数据与测试 Case 统一整合在独立工蜂仓库（如 `bklog-e2e`），通过用户级全局 SKILL 安装并在目标项目通过 gitignored 的 `.aafe.config.json`（`init`）关联执行。',
    '2. **绝对禁止向 GitHub 仓库提交**任何 E2E 运行时、Mock 功能、Mock 业务数据、测试 Case、HAR、Cookie、`.aafe.config.json` 或测试报告。',
    '3. 通过 MCP 拉取更新或提交同步远端数据时，仅在用户明确指令下执行，同步目录与远端项目路径统一读取 `.aafe.config.json` 配置。',
    `详见 \`${agentPrefix}/${E2E_EXTERNAL_DATA_PROJECT_RULE_RELATIVE}\`。`,
    ''
  ].join('\n');
}

function e2eExternalDataProjectRuleBody(agentPrefix = '.aafe/runtime') {
  return `# E2E 独立工蜂仓库收口、SKILL 安装与 GitHub 禁提规范

## 核心准则

### 1. 所有 E2E 逻辑、Mock 功能与测试资产统一走独立工蜂仓库

- 所有 E2E 执行引擎、YAML 编译器、Mock 拦截器、Mock 业务数据、测试 Case（YAML/spec/文档/fixtures）均统一收口在独立工蜂仓库（如 \`bklog-e2e\`）。
- 业务产品仓库与 \`aafe-agent-runtime\` 不存放具体业务的 E2E 运行时、Mock 业务数据或测试 Case；仅通过 gitignored 的 \`.aafe.config.json\`（\`e2e.repoRoot\` / \`e2e.runnerCommand\` / \`e2e.target\` / \`e2e.localMock\`）与独立仓库建立本机关联。

### 2. 通过全局 SKILL 安装关联，对产品仓库零侵入

- 在本机通过独立工蜂仓库执行 \`install-skills\` 将 E2E Skill 安装到用户级全局目录（\`~/.cursor/skills/\`、\`~/.agents/skills/\`）。
- 在目标项目目录执行 \`init\` 生成本机 gitignored 的 \`.aafe.config.json\` 完成绑定；禁止把 \`.e2e-skills/\`、\`local.settings.e2e*\` 或测试报告写入产品仓库。

### 3. 绝对禁止向 GitHub 提交

- 严禁向任何 GitHub 仓库（含私有仓库）提交 E2E 运行时、Mock 功能、Mock 录制数据、API 响应快照、HAR 文件、测试 Case、Cookie、业务截图或 \`.aafe.config.json\`。
- 严禁通过部分脱敏、Base64 编码或 \`git add -f\` 绕过限制。

### 4. 通过 MCP 同步：仅在明确指令下执行

- 通过 MCP（如 \`get_repository_directory\`、\`sync_project_memory\`）拉取或提交同步远端制品库数据时，**仅在用户明确发出指令时执行**，目录参数统一读取 \`.aafe.config.json\`。

规则详情见 \`${agentPrefix}/${E2E_EXTERNAL_DATA_PROJECT_RULE_RELATIVE}\`。`;
}
