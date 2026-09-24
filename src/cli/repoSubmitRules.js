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

export function repoSubmitSkillContent(agentPrefix = '.aafe/runtime') {
  const prefix = String(agentPrefix ?? '.aafe/runtime').replace(/\/+$/, '') || '.aafe/runtime';
  return `# Skill: Repo Submit（Token-first GitHub / 工蜂）

Trigger: 代码 **提交 / 拉取 / push / PR / MR**，或 TAPD Submit Phase D。

Companion: \`${prefix}/skills/tapd-submit-backfill.md\`

Hard:

- 先读 \`.aafe/config.json\` → \`repo\`（代码仓库配置）。
- **先判定 \`GITHUB_TOKEN\` / \`GH_TOKEN\`，再判定 \`repo.githubAccessToken\`**。解析到 Token 后，临时注入 \`GITHUB_TOKEN\` 执行 GitHub 相关操作，**不依赖项目内是否安装 \`gh\`**。
- **禁止**把 Token 写进命令行参数、\`git remote set-url\` 或对话明文。
- \`repo.reviewers\` / \`repo.labels\` 非空时，创建或补写 PR/MR **必须**带上。

---

## Phase R0 — 读配置

\`\`\`text
.aafe/config.json → repo
  githubAccessToken / gongfengAccessToken
  reviewers[] / labels[]
.aafe/config.json → submit.cli   # git | gtm
\`\`\`

展开 \`\${ENV}\`。环境变量已有值时优先于配置文件；配置文件 Token 只允许进入本次子进程环境，禁止落盘到 remote URL。

---

## Phase R1 — 解析 GitHub Token

1. \`GITHUB_TOKEN\` / \`GH_TOKEN\`
2. 否则 \`repo.githubAccessToken\`（可写 \`\${GITHUB_TOKEN}\`）

**有 Token（mode=token）→ 先临时注入 \`GITHUB_TOKEN\` / \`GH_TOKEN\`，再走 R2 + R3，禁止因为没有 \`gh\` 而失败。**  
**无 Token** → 明确提示“未解析到 \`repo.githubAccessToken\` / \`GITHUB_TOKEN\`”，然后降级 \`gh pr create\`。若 \`gh\` 未登录，如实报告 gh 登录错误（不阻断 TAPD Phase E）。

---

## Phase R2 — fetch / pull / push（GitHub + Token）

Git HTTPS 使用 \`AUTHORIZATION: basic <base64(x-access-token:TOKEN)>\`，不是 REST API 的 Bearer。Base64 不是加密，同样禁止打印或放入命令行参数。

调用进程使用 \`withGithubGitAuthEnv\` 构造本次 Git 子进程环境：保留已有配置项，通过 \`GIT_CONFIG_COUNT\` / \`GIT_CONFIG_KEY_n\` / \`GIT_CONFIG_VALUE_n\` 注入 \`http.https://github.com/.extraheader\`。Token 从上述配置/环境解析，不写入参数、全局配置或 remote。

AAFE Bot 已注入时直接执行以下命令，不再叠加认证头；未注入时先按上述方式构造子进程环境。认证失败应核对来源、格式及权限，禁止盲重试或切换为匿名推送。

\`\`\`bash
git fetch <remote>
git pull --ff-only
git push -u origin HEAD
\`\`\`

不要把 Token 写进 remote URL 并 \`git remote set-url\`（会落盘）。

---

## Phase R3 — 创建 / 补写 GitHub PR（Token API，不依赖 gh）

优先跑（\`aafe\` 不在 PATH 时用 \`node_modules/.bin/aafe\`）：

\`\`\`bash
aafe repo pr --title="<title>" --body="<body>" --base=<base> --head=<head>
\`\`\`

该命令读取 \`repo.githubAccessToken\`，用 GitHub REST API：

1. \`GET /repos/{owner}/{repo}/pulls?head={owner}:{head}&base={base}&state=open\`
2. 没有则 \`POST /repos/{owner}/{repo}/pulls\`（title / body / head / base）
3. \`repo.reviewers\` → \`POST .../pulls/{n}/requested_reviewers\`
4. \`repo.labels\` → \`POST .../issues/{n}/labels\`

也可用 curl（\`Authorization: Bearer $GITHUB_TOKEN\`），效果相同。  
\`--dry-run\` 只打印计划，不发请求。

若 Token API 创建失败，允许降级到 \`gh pr create\`，但必须先输出降级提示和失败原因；降级子进程也要沿用临时注入的 Token 环境。正常情况下 \`.aafe/config.json\` Token 优先于 \`gh\`。

---

## Phase R4 — 工蜂 MR

已配置 \`repo.gongfengAccessToken\` / \`GIT_PRIVATE_TOKEN\`：

1. \`submit.cli=gtm\` 可先 \`gtm pr\`
2. 再用 Token 调工蜂 API 写入 \`labels\` 与 \`reviewer_ids\`（username 先查用户 id；纯数字当 id）
3. **不要**因为没有 \`gh\` 改走 GitHub

---

## 禁止

- 未配置 Token 时假装 PR 已创建
- 把 Token 打印到日志 / commit / remote
- 仅因 \`gh\` 不存在且已有 \`githubAccessToken\` 而跳过 PR
`;
}

export function repoSubmitSkill() {
  return repoSubmitSkillContent('.aafe/runtime');
}
