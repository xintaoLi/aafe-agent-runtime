---
name: aafe-runtime
description: Use the AAFE project runtime for architecture-aware frontend work. Read the generated skill index first, then load only matching project skills on demand.
---

# AAFE Runtime (Cursor)

1. Read `.aafe/runtime/skill-index.md` first and follow **Task Spine**.
2. Read `.aafe/runtime/project.md` when present.
3. Load only the matching `.aafe/runtime/project-skills/<domain>/SKILL.md`.
4. Follow `.aafe/runtime/skill-index.md` **Task Spine** as a dynamic decision chain: [1] 需求/分支判定（TAPD ID 不匹配且用户未确认当前分支可用时必须继续切换/创建分支；TAPD 含 Figma 时先取结构化设计/截图）→ [2] 执行判定 → [3] 影响/自测判定（TAPD+Figma 用 diff+设计稿收敛）→ [4] 提交/PR/MR/回填判定。
5. For non-trivial work, follow `.aafe/runtime/runtime/engine.md`, `.aafe/runtime/runtime/router.yaml` and the selected pipeline.
6. Preserve successful decisions and reusable solutions in `.aafe/memory/`.

The project `.aafe/runtime/` directory is the single source of truth; this file is only the editor discovery entry.
