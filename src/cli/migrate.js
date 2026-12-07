/**
 * Project migrations for `.aafe/runtime/` and the AAFE config files.
 *
 * Upgrading the npm package cannot move anything on its own: `.aafe/runtime/`,
 * `.aafe/config.json` and `.aafe/agents.json` live in the user's repository, so
 * whatever an older version wrote stays exactly where that version put it.
 * Regenerating files does not fix this either — `bootstrapProject` writes the
 * new layout but never touches paths the current version no longer knows about,
 * which is how a superseded file outlives the release that created it.
 *
 * Every migration here is idempotent *by detection*: it inspects what is on
 * disk rather than a recorded version number. A project that skipped several
 * releases, one that already migrated by hand, and one that is fully up to date
 * all converge on the same result, and nothing has to be un-done if a migration
 * is interrupted halfway.
 *
 * To add one, append an entry whose `detect` returns `null` when there is
 * nothing to do and a plan otherwise. Prefer `relocate` over ad-hoc `rename`
 * calls so directory merges and cross-device moves stay consistent.
 */

import { appendFile, copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { AGENTS_CONFIG_FILE } from '../agent-platform/config/agentsConfig.js';
import { FILE_LICENSE_MEMORY_RELATIVE } from './fileLicenseRules.js';
import { resolveRepoConfig, stripLegacyE2eRepoTokens } from './repoConfig.js';

const CONFIG_FILE = '.aafe/config.json';
const RUNTIME_DIR = '.aafe/runtime';
const execFileAsync = promisify(execFile);
const LEGACY_LAYOUT = Object.freeze([
  ['.ai-agent', RUNTIME_DIR],
  ['.aafe-memory', '.aafe/memory'],
  ['.docs', '.aafe/docs'],
  ['openspec', '.aafe/sdd'],
  ['.aafe.config.json', CONFIG_FILE],
  ['.aafe.agents.json', AGENTS_CONFIG_FILE]
]);

/**
 * Flat skill files that shipped up to 0.1.x and are superseded by the packaged
 * `.aafe/runtime/ddd/` tree.
 *
 * Leaving them behind is not merely untidy. The Skill Index router still finds
 * them, so a stale `ddd-discovery.md` makes an agent start bounded-context
 * analysis on a request that never asked for domain modelling — precisely what
 * the DDD gate exists to prevent. They are AAFE-generated (every `aafe update`
 * rewrites `.aafe/runtime/skills/**` wholesale), so removing them cannot discard
 * anything the project was expected to keep.
 */
const SUPERSEDED_FLAT_DDD_SKILLS = [
  'ddd-discovery.md',
  'ddd-implementation-planner.md',
  'bounded-context-mapper.md',
  'aggregate-designer.md',
  'domain-event-designer.md'
];

export const MIGRATIONS = [
  {
    id: 'single-aafe-directory-layout',
    title: '将 AAFE 旧版外层目录统一迁移到 .aafe/',
    async detect({ root }) {
      const changes = [];
      for (const [from, to] of LEGACY_LAYOUT) {
        if (from === '.aafe.config.json' && await isExternalE2eOverlayConfig(root)) continue;
        if (await pathExists(path.join(root, from))) {
          changes.push({ action: 'relocate', from, to, detail: '合并到单一 .aafe 目录；冲突内容保留副本并登记，不静默覆盖' });
        }
      }
      return changes.length > 0 ? { changes } : null;
    },
    async apply({ root }, plan) {
      for (const change of plan.changes) {
        await relocateLayoutPath(root, change.from, change.to);
      }
      await rewriteUnifiedConfig(root);
      await rewriteProjectReferences(root);
    }
  },
  {
    id: 'analyze-under-single-aafe-layout',
    title: '将旧版 .aafe 根分析产物收敛到 .aafe/analyze',
    async detect({ root }) {
      const config = await readJson(path.join(root, CONFIG_FILE));
      const entries = ['manifest.json', 'index.json', 'modules', 'knowledge', 'graphs'];
      const changes = [];
      for (const entry of entries) {
        const from = `.aafe/${entry}`;
        if (await pathExists(path.join(root, from))) {
          changes.push({ action: 'relocate', from, to: `.aafe/analyze/${entry}`, detail: '分析产物与配置/Task 状态分层' });
        }
      }
      if (config?.analyze?.output === '.aafe') {
        changes.push({ action: 'rewrite-config', from: `${CONFIG_FILE} → analyze.output=.aafe`, to: `${CONFIG_FILE} → analyze.output=.aafe/analyze` });
      }
      return changes.length > 0 ? { changes } : null;
    },
    async apply({ root }, plan) {
      for (const change of plan.changes.filter((item) => item.action === 'relocate')) {
        await relocate(path.join(root, change.from), path.join(root, change.to));
      }
      const file = path.join(root, CONFIG_FILE);
      const config = await readJson(file);
      if (config?.analyze?.output === '.aafe') {
        config.analyze.output = '.aafe/analyze';
        await writeJson(file, config);
      }
    }
  },
  {
    id: 'single-aafe-gitignore-policy',
    title: '更新 .gitignore：忽略完整 .aafe AI Coding 工作目录',
    async detect({ root }) {
      const file = path.join(root, '.gitignore');
      const text = await readText(file);
      if (!text) return null;
      const hasUnifiedRule = /^\.aafe\/$/m.test(text);
      const hasPartialRule = /^\.aafe\/\*$/m.test(text) || /^!\.aafe\//m.test(text);
      const hasLegacyRules = /^(?:\.ai-agent\/|\.aafe-memory\/|\.docs\/|openspec\/)$/m.test(text);
      if (hasUnifiedRule && !hasPartialRule && !hasLegacyRules) return null;
      return {
        changes: [{
          action: 'rewrite-gitignore',
          from: '.gitignore 旧 AAFE 目录规则',
          to: '.aafe/',
          detail: 'Runtime、配置、记忆、分析和 OpenSpec/SDD 均为本地 AI Coding 状态'
        }]
      };
    },
    async apply({ root }) {
      const file = path.join(root, '.gitignore');
      const original = await readText(file);
      const retained = original.split(/\r?\n/).filter((line) =>
        !['.aafe/', '.aafe/*', '!.aafe/sdd/', '!.aafe/sdd/**', '.ai-agent/', '.aafe-memory/', '.docs/', 'openspec/'].includes(line.trim()));
      const oldMarker = '# AAFE: local generated state is ignored; shared SDD specs are versioned.';
      const marker = '# AAFE: local AI Coding state; do not commit.';
      const block = [marker, '.aafe/'];
      const withoutOldBlock = retained.filter((line) => line.trim() !== oldMarker
        && line.trim() !== marker
        && line.trim() !== '.aafe/*'
        && line.trim() !== '!.aafe/sdd/'
        && line.trim() !== '!.aafe/sdd/**');
      await writeFile(file, `${withoutOldBlock.join('\n').replace(/\n+$/, '')}\n${block.join('\n')}\n`, 'utf8');
    }
  },
  {
    id: 'untrack-aafe-local-state',
    title: '从 Git 索引移除历史追踪的 .aafe 本地状态',
    async detect({ root }) {
      const tracked = await trackedAafeFiles(root);
      if (tracked.length === 0) return null;
      return {
        changes: [{
          action: 'git-untrack',
          from: `${tracked.length} 个已追踪的 .aafe 文件`,
          to: '.aafe/ 仅保留在本地',
          detail: '只更新 Git 索引，不删除工作区文件'
        }]
      };
    },
    async apply({ root }) {
      try {
        await execFileAsync('git', ['rm', '-r', '--cached', '--ignore-unmatch', '.aafe'], { cwd: root });
      } catch (error) {
        if (!/not a git repository/i.test(`${error?.stderr ?? error?.message ?? ''}`)) throw error;
      }
    }
  },
  {
    id: 'superseded-flat-ddd-skills',
    title: '移除已被 .aafe/runtime/ddd/ 取代的扁平 DDD 技能文件',
    async detect({ root }) {
      // Only clean up once the replacement is actually installed, so a partial
      // or failed update never leaves the project with neither copy.
      if (!(await pathExists(path.join(root, RUNTIME_DIR, 'ddd', 'SKILL.md')))) return null;

      const changes = [];
      for (const name of SUPERSEDED_FLAT_DDD_SKILLS) {
        const rel = `${RUNTIME_DIR}/skills/${name}`;
        if (await pathExists(path.join(root, rel))) {
          changes.push({ action: 'remove', from: rel, to: null, detail: '由 .aafe/runtime/ddd/skills/ 取代' });
        }
      }
      return changes.length > 0 ? { changes } : null;
    },
    async apply({ root }, plan) {
      for (const change of plan.changes) {
        await rm(path.join(root, change.from), { force: true });
      }
    }
  },

  {
    id: 'file-license-memory-jsonl',
    title: '将 file-license 记忆从单个 .json 转换为追加式 .jsonl',
    async detect({ root }) {
      const legacyRel = `${RUNTIME_DIR}/${FILE_LICENSE_MEMORY_RELATIVE.replace(/\.jsonl$/, '.json')}`;
      if (!(await pathExists(path.join(root, legacyRel)))) return null;

      const entries = readLegacyLicenseEntries(await readJson(path.join(root, legacyRel)));
      return {
        changes: [{
          action: 'convert',
          from: legacyRel,
          to: `${RUNTIME_DIR}/${FILE_LICENSE_MEMORY_RELATIVE}`,
          detail: `迁移 ${entries.length} 条已校验记录`
        }],
        entries
      };
    },
    async apply({ root }, plan) {
      const [change] = plan.changes;
      const target = path.join(root, change.to);
      await mkdir(path.dirname(target), { recursive: true });

      // Carry the legacy blob's own fingerprint onto each line instead of the
      // current template's. If the template has since changed, these entries
      // must keep failing to match — re-validating a file is cheap, wrongly
      // trusting a stale header is not.
      const existing = await readText(target);
      const lines = plan.entries
        .filter((entry) => !existing.includes(`"path":${JSON.stringify(entry.path)},"ok":true,"fp":${JSON.stringify(entry.fp)}`))
        .map((entry) => JSON.stringify(entry));
      if (lines.length > 0) await appendFile(target, `${lines.join('\n')}\n`, 'utf8');
      await rm(path.join(root, change.from), { force: true });
    }
  },

  {
    id: 'analyze-output-key',
    title: '合并 analyze.docsOut → analyze.output（含产物目录）',
    /**
     * Two directory paths cannot be merged into one `analyze.output` string, so
     * the key itself is a pick-one. Which one is not a matter of taste: reads
     * resolve `output ?? docsOut`, and the config template has always written
     * `output`, so in any generated project `docsOut` was already inert.
     * Honouring it now would silently repoint analysis at a directory the
     * project may never have used.
     *
     * The artefacts on disk are a different question, and there merging is
     * exactly right — see `resolveAnalyzeOutputMerge`.
     */
    async detect({ root }) {
      const config = await readJson(path.join(root, CONFIG_FILE));
      const legacy = config?.analyze?.docsOut;
      if (typeof legacy !== 'string') return null;

      const merge = await resolveAnalyzeOutputMerge(root, legacy, config?.analyze?.output);
      const changes = [{
        action: 'rewrite-config',
        from: `${CONFIG_FILE} → analyze.docsOut`,
        to: `${CONFIG_FILE} → analyze.output`,
        detail: merge.detail
      }];
      if (merge.relocate) {
        changes.push({
          action: 'relocate',
          from: legacy,
          to: merge.effective,
          detail: '产物只存在于旧目录，迁移后配置与磁盘一致'
        });
      }
      return { changes, merge, legacy };
    },
    async apply({ root }, plan) {
      if (plan.merge.relocate) {
        await relocate(path.join(root, plan.legacy), path.join(root, plan.merge.effective));
      }

      const file = path.join(root, CONFIG_FILE);
      const config = await readJson(file);
      config.analyze.output = plan.merge.effective;
      delete config.analyze.docsOut;
      await writeJson(file, config);
    }
  },

  {
    id: 'analyze-llm-agents',
    title: '将废弃的 analyze.llm.agents 接线迁移到 .aafe/agents.json',
    async detect({ root }) {
      const config = await readJson(path.join(root, CONFIG_FILE));
      const legacy = config?.analyze?.llm?.agents;
      if (!legacy || typeof legacy !== 'object') return null;

      // The default template always writes this block with every domain false;
      // only an enabled domain represents a decision worth carrying over.
      const enabled = Object.entries(legacy).filter(([, value]) => value === true).map(([key]) => key);
      if (enabled.length === 0) return null;

      // `testing` is the only domain that ever changed runtime behaviour
      // (agentsConfig enables `test-agent` from it). The rest only produced a
      // deprecation warning, so they are reported and dropped rather than
      // silently reinterpreted as agent wiring they never were.
      const carried = enabled.filter((domain) => domain === 'testing');
      const dropped = enabled.filter((domain) => domain !== 'testing');

      // Never create the agents file here. `bootstrapProject` seeds it with the
      // full default wiring only when it is absent, so writing a stub first
      // would permanently rob the project of its planner and built-in agents.
      // Deferring costs nothing: the legacy key stays and migrates next run.
      if (carried.length > 0 && !(await pathExists(path.join(root, AGENTS_CONFIG_FILE)))) return null;

      return {
        changes: [{
          action: 'rewrite-config',
          from: `${CONFIG_FILE} → analyze.llm.agents`,
          to: AGENTS_CONFIG_FILE,
          detail: [
            carried.length > 0 ? `testing → ${AGENTS_CONFIG_FILE} agents["test-agent"].enabled` : null,
            dropped.length > 0 ? `仅告警、无行为的域已丢弃：${dropped.join(', ')}` : null
          ].filter(Boolean).join('；')
        }],
        carried
      };
    },
    async apply({ root }, plan) {
      if (plan.carried.includes('testing')) {
        const agentsFile = path.join(root, AGENTS_CONFIG_FILE);
        const agents = await readJson(agentsFile);
        if (agents) {
          agents.agents = agents.agents ?? {};
          agents.agents['test-agent'] = { ...agents.agents['test-agent'], enabled: true };
          await writeJson(agentsFile, agents);
        }
      }

      const file = path.join(root, CONFIG_FILE);
      const config = await readJson(file);
      delete config.analyze.llm.agents;
      await writeJson(file, config);
    }
  },

  {
    id: 'repo-access-tokens',
    title: '将 e2e.githubAccessToken / e2e.gongfengAccessToken 提升到 repo（代码仓库配置）',
    async detect({ root }) {
      const config = await readJson(path.join(root, CONFIG_FILE));
      const e2e = config?.e2e;
      if (!e2e || typeof e2e !== 'object') return null;
      const hasLegacy = e2e.githubAccessToken != null || e2e.gongfengAccessToken != null;
      if (!hasLegacy) return null;
      return {
        changes: [{
          action: 'rewrite-config',
          from: `${CONFIG_FILE} → e2e.githubAccessToken / e2e.gongfengAccessToken`,
          to: `${CONFIG_FILE} → repo`,
          detail: '代码提交 / 拉取 / PR / MR 统一读 repo 层 Token'
        }]
      };
    },
    async apply({ root }) {
      const file = path.join(root, CONFIG_FILE);
      const config = await readJson(file);
      if (!config) return;
      config.repo = resolveRepoConfig(config);
      if (config.e2e) config.e2e = stripLegacyE2eRepoTokens(config.e2e);
      await writeJson(file, config);
    }
  },

  {
    id: 'retire-uitest-cursor-adapters',
    title: '移除 .cursor 里的 uitest / ai-ui-test 适配层',
    async detect({ root }) {
      const changes = await collectUitestAdapterChanges(root);
      return changes.length > 0 ? { changes } : null;
    },
    async apply({ root }, plan) {
      for (const change of plan.changes) {
        await rm(path.resolve(root, change.from), { recursive: true, force: true });
      }
    }
  },

  {
    id: 'retire-internal-e2e-artifacts',
    title: '清理旧版内置 E2E 遗留配置、无效目录及脚手架文件（已统一收口至 bklog-e2e）',
    async detect({ root }) {
      const changes = await collectLegacyInternalE2eChanges(root);
      return changes.length > 0 ? { changes } : null;
    },
    async apply({ root }, plan) {
      for (const change of plan.changes) {
        if (change.action === 'remove') {
          await rm(path.resolve(root, change.from), { recursive: true, force: true });
        } else if (change.action === 'strip-config-e2e') {
          const file = path.join(root, CONFIG_FILE);
          const config = await readJson(file);
          if (config && typeof config === 'object' && Object.hasOwn(config, 'e2e')) {
            if (config.e2e?.githubAccessToken != null || config.e2e?.gongfengAccessToken != null) {
              config.repo = resolveRepoConfig(config);
            }
            delete config.e2e;
            await writeJson(file, config);
          }
        }
      }
    }
  },

  {
    id: 'cleanup-obsolete-analyze-runs',
    title: '清理项目目录内遗留的 analyze/runs 运行历史目录',
    async detect({ root }) {
      const changes = await collectObsoleteAnalyzeRunsChanges(root);
      return changes.length > 0 ? { changes } : null;
    },
    async apply({ root }, plan) {
      for (const change of plan.changes) {
        await rm(path.resolve(root, change.from), { recursive: true, force: true });
      }
    }
  }
];

async function rewriteUnifiedConfig(root) {
  const file = path.join(root, CONFIG_FILE);
  let config = await readJson(file);
  if (!config || typeof config !== 'object') return;
  config = rewriteLegacyValues(config);
  config.runtime = RUNTIME_DIR;
  if (config.memory && typeof config.memory === 'object') {
    config.memory.path = rewriteLegacyPath(config.memory.path, '.aafe/memory');
    if (typeof config.memory.log === 'string') config.memory.log = rewriteLegacyPath(config.memory.log, config.memory.log);
  }
  if (config.projectKnowledge && typeof config.projectKnowledge === 'object') {
    for (const key of ['entry', 'skillsPath', 'index']) {
      config.projectKnowledge[key] = rewriteLegacyPath(config.projectKnowledge[key], config.projectKnowledge[key]);
    }
  }
  if (config.sdd && typeof config.sdd === 'object') {
    config.sdd.root = rewriteLegacyPath(config.sdd.root, '.aafe/sdd');
  }
  if (config.taskCompletion && typeof config.taskCompletion.log === 'string') {
    config.taskCompletion.log = rewriteLegacyPath(config.taskCompletion.log, config.taskCompletion.log);
  }
  await writeJson(file, config);
}

async function trackedAafeFiles(root) {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '--', '.aafe'], { cwd: root });
    return stdout.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function rewriteLegacyValues(value) {
  if (Array.isArray(value)) return value.map(rewriteLegacyValues);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, rewriteLegacyValues(child)]));
  }
  if (typeof value !== 'string') return value;
  return value
    .replaceAll('.aafe.config.json', '.aafe/config.json')
    .replaceAll('.aafe.agents.json', '.aafe/agents.json')
    .replaceAll('.aafe-memory', '.aafe/memory')
    .replaceAll('.ai-agent', '.aafe/runtime')
    .replaceAll('openspec', '.aafe/sdd');
}

function rewriteLegacyPath(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  return value
    .replace(/^\.ai-agent(?=\/|$)/, '.aafe/runtime')
    .replace(/^\.aafe-memory(?=\/|$)/, '.aafe/memory')
    .replace(/^\.docs(?=\/|$)/, '.aafe/docs')
    .replace(/^openspec(?=\/|$)/, '.aafe/sdd');
}

/**
 * Works out which migrations apply without touching the project.
 *
 * @param {string} root
 * @returns {Promise<Array<{ id: string, title: string, changes: Array<object> }>>}
 */
export async function planMigrations(root) {
  const ctx = { root };
  const pending = [];
  for (const migration of MIGRATIONS) {
    const plan = await migration.detect(ctx);
    if (plan) pending.push({ ...plan, id: migration.id, title: migration.title });
  }
  return pending;
}

/**
 * Applies every pending migration.
 *
 * Detection runs again for each migration right before it is applied, so a
 * migration that an earlier one made unnecessary is skipped rather than acting
 * on a stale plan.
 *
 * @param {string} root
 * @param {{ dryRun?: boolean }} [options]
 */
export async function runMigrations(root, options = {}) {
  const ctx = { root };
  const applied = [];

  for (const migration of MIGRATIONS) {
    const plan = await migration.detect(ctx);
    if (!plan) continue;
    if (!options.dryRun) await migration.apply(ctx, plan);
    applied.push({ id: migration.id, title: migration.title, changes: plan.changes });
  }

  return {
    status: 'pass',
    dryRun: Boolean(options.dryRun),
    migrated: applied.length,
    migrations: applied,
    summary: applied.length === 0
      ? '没有需要迁移的历史文件或配置。'
      : `${options.dryRun ? '将迁移' : '已迁移'} ${applied.length} 项历史文件/配置到新位置。`
  };
}

export async function runMigrateCommand(root, argv = []) {
  const report = await runMigrations(root, { dryRun: argv.includes('--dry-run') });
  console.log(JSON.stringify(report, null, 2));
}

/**
 * Moves a file or directory to a new location, merging into whatever is there.
 *
 * Anything already at the destination was written by the current version and
 * therefore wins: an upgrade must never let a stale copy overwrite freshly
 * generated content. The source is removed either way, so a second run finds
 * nothing to do instead of resurrecting the old path.
 *
 * @param {string} from absolute path
 * @param {string} to absolute path
 * @returns {Promise<string[]>} destination paths that received content
 */
export async function relocate(from, to) {
  const info = await statOrNull(from);
  if (!info) return [];

  if (info.isDirectory()) {
    const moved = [];
    for (const entry of await readdir(from)) {
      moved.push(...await relocate(path.join(from, entry), path.join(to, entry)));
    }
    await rm(from, { recursive: true, force: true });
    return moved;
  }

  if (await pathExists(to)) {
    await rm(from, { force: true });
    return [];
  }

  await mkdir(path.dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (error) {
    // Crossing a device boundary (a bind-mounted repo, a container volume)
    // makes rename fail where a copy still succeeds.
    if (error?.code !== 'EXDEV') throw error;
    await copyFile(from, to);
    await rm(from, { force: true });
  }
  return [to];
}

/**
 * Lossless variant used by the single-directory upgrade.
 *
 * A destination collision is not proof that the source is stale: projects
 * commonly extend generated rules and keep local E2E adapters beside them.
 * Identical files are deduplicated; divergent files are retained under a
 * stable conflict path and recorded for the following bootstrap merge.
 */
async function relocateLayoutPath(root, fromRel, toRel) {
  const from = path.join(root, fromRel);
  const to = path.join(root, toRel);
  const info = await statOrNull(from);
  if (!info) return [];
  if (info.isDirectory()) {
    const moved = [];
    for (const entry of await readdir(from)) {
      moved.push(...await relocateLayoutPath(root, path.join(fromRel, entry), path.join(toRel, entry)));
    }
    await rm(from, { recursive: true, force: true });
    return moved;
  }
  if (!(await pathExists(to))) return relocate(from, to);

  const [source, target] = await Promise.all([readFile(from), readFile(to)]);
  if (source.equals(target)) {
    await rm(from, { force: true });
    return [];
  }

  const digest = createHash('sha256').update(source).digest('hex').slice(0, 12);
  const conflictRel = path.join('.aafe/migrations/single-aafe-directory-layout/conflicts', `${toRel}.${digest}.legacy`);
  const conflict = path.join(root, conflictRel);
  await mkdir(path.dirname(conflict), { recursive: true });
  if (!(await pathExists(conflict))) await copyFile(from, conflict);
  await appendMigrationConflict(root, { from: fromRel, to: toRel, preservedAt: conflictRel, digest });
  await rm(from, { force: true });
  return [conflict];
}

async function appendMigrationConflict(root, entry) {
  const file = path.join(root, '.aafe/migrations/single-aafe-directory-layout/conflicts.jsonl');
  await mkdir(path.dirname(file), { recursive: true });
  const previous = await readText(file);
  const line = JSON.stringify(entry);
  if (!previous.split(/\r?\n/).includes(line)) await appendFile(file, `${line}\n`, 'utf8');
}

async function rewriteProjectReferences(root) {
  const candidates = [
    '.aafe', '.cursor', 'package.json',
    'local.settings.e2e.js', 'local.settings.e2e.cjs',
    'local.settings.e2e.aafe.js', 'local.settings.e2e.aafe.cjs',
    'aafe.e2e.webpack.js', 'aafe.e2e.webpack.cjs'
  ];
  for (const rel of candidates) await rewriteReferencePath(path.join(root, rel));
}

async function rewriteReferencePath(target) {
  if (target.split(path.sep).includes('migrations')) return;
  const info = await statOrNull(target);
  if (!info) return;
  if (info.isDirectory()) {
    for (const entry of await readdir(target)) await rewriteReferencePath(path.join(target, entry));
    return;
  }
  if (!/\.(?:md|mdc|json|ya?ml|c?js|mjs|sh|cmd)$/i.test(target)) return;
  const original = await readText(target);
  const next = original
    .replaceAll('.aafe.config.json', '.aafe/config.json')
    .replaceAll('.aafe.agents.json', '.aafe/agents.json')
    .replaceAll('.aafe-memory', '.aafe/memory')
    .replaceAll('.ai-agent', '.aafe/runtime')
    .replaceAll('openspec', '.aafe/sdd');
  if (next !== original) await writeFile(target, next, 'utf8');
}

/**
 * Decides what happens to the analyze output when both keys are set.
 *
 * The config value stays whatever already wins at read time, but the artefacts
 * on disk get merged when — and only when — that cannot lose information:
 *
 * - target directory missing, legacy one present: the config points somewhere
 *   empty while every artefact sits at the old path. Moving them makes config
 *   and disk agree again, and nothing is overwritten.
 * - both present: the legacy directory holds output from an older analysis, and
 *   merging would file stale modules alongside current ones where nothing marks
 *   them as outdated. Analyze output is regenerable, so the honest move is to
 *   leave the old directory alone and say it is still there.
 *
 * Paths that escape the project are never touched.
 */
async function resolveAnalyzeOutputMerge(root, legacy, current) {
  if (typeof current !== 'string') {
    return { effective: legacy, relocate: false, detail: `analyze.output 设为 "${legacy}"` };
  }
  if (current === legacy) {
    return { effective: current, relocate: false, detail: '两个键指向同一目录，仅移除旧键' };
  }

  const legacyDir = withinRoot(root, legacy);
  const currentDir = withinRoot(root, current);
  const base = `analyze.output 保留生效值 "${current}"（旧键 "${legacy}" 从未生效）`;

  if (!legacyDir || !currentDir || !(await pathExists(legacyDir))) {
    return { effective: current, relocate: false, detail: `${base}，旧目录不存在` };
  }
  if (await pathExists(currentDir)) {
    return { effective: current, relocate: false, detail: `${base}；旧目录 "${legacy}" 仍有历史产物，确认后可自行删除` };
  }
  return { effective: current, relocate: true, detail: `${base}，旧目录产物一并迁移` };
}

/** @returns {string|null} absolute path, or null when it escapes the project. */
function withinRoot(root, relative) {
  const absolute = path.resolve(root, relative);
  const contained = absolute === root || absolute.startsWith(`${root}${path.sep}`);
  return contained ? absolute : null;
}

/**
 * Flattens the legacy `{ fingerprint, files: { path: { ok, style, at } } }`
 * blob into the append-only line format.
 */
function readLegacyLicenseEntries(blob) {
  if (!blob || typeof blob !== 'object') return [];
  const fingerprint = typeof blob.fingerprint === 'string' ? blob.fingerprint : '';
  const files = blob.files && typeof blob.files === 'object' ? blob.files : {};

  return Object.entries(files)
    .filter(([, value]) => value && typeof value === 'object' && value.ok === true)
    .map(([filePath, value]) => ({
      path: filePath,
      ok: true,
      fp: fingerprint,
      style: value.style,
      at: value.at ?? new Date().toISOString()
    }));
}

async function statOrNull(target) {
  try {
    return await stat(target);
  } catch {
    return null;
  }
}

/**
 * Leftover `@aafe/ai-test` Cursor ads. Their descriptions steal「分析此PR」
 * and send the agent to `npx uitest from-pr`.
 */
export async function collectUitestAdapterChanges(root) {
  const cursorRoots = [path.join(root, '.cursor')];
  const config = await readJson(path.join(root, CONFIG_FILE));
  const workspaceRel = config?.workspace?.workspaceRoot;
  if (typeof workspaceRel === 'string' && workspaceRel !== '.') {
    cursorRoots.push(path.resolve(root, workspaceRel, '.cursor'));
  }
  const seen = new Set();
  const changes = [];
  for (const cursorRoot of cursorRoots) {
    for (const change of await walkUitestLeftovers(cursorRoot, root)) {
      if (seen.has(change.from)) continue;
      seen.add(change.from);
      changes.push(change);
    }
  }
  return changes;
}

async function walkUitestLeftovers(dir, root, acc = []) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const from = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (entry.name === 'ai-ui-test') {
        acc.push({ action: 'remove', from, to: null, detail: '旧版 uitest 适配层已废弃，统一由独立 bklog-e2e 承接' });
        continue;
      }
      await walkUitestLeftovers(full, root, acc);
      continue;
    }
    if (entry.name === 'uitest-from-pr.mdc') {
      acc.push({ action: 'remove', from, to: null, detail: '旧版 uitest 规则已废弃' });
    }
  }
  return acc;
}

const LEGACY_INTERNAL_E2E_ROOT_FILES = [
  'aafe.e2e.vite.mjs',
  'aafe.e2e.vite.js',
  'aafe.e2e.vite.cjs',
  'aafe.e2e.webpack.cjs',
  'aafe.e2e.webpack.js',
  'local.settings.e2e.aafe.cjs',
  'local.settings.e2e.aafe.js'
];

/**
 * Collect obsolete internal E2E files, directories, Cursor adapters and
 * `.aafe/config.json -> e2e` blocks left over from older aafe-agent-runtime versions.
 * Strictly preserves root `.aafe.config.json` (used by standalone external `bklog-e2e`).
 */
export async function collectLegacyInternalE2eChanges(root) {
  const changes = [];
  const seen = new Set();
  const push = (change) => {
    const key = `${change.action}:${change.from}`;
    if (seen.has(key)) return;
    seen.add(key);
    changes.push(change);
  };

  for (const rel of LEGACY_INTERNAL_E2E_ROOT_FILES) {
    if (await pathExists(path.join(root, rel))) {
      push({
        action: 'remove',
        from: rel,
        to: null,
        detail: '旧版内置 E2E 脚手架文件，已由独立仓库 bklog-e2e 统一收口'
      });
    }
  }

  for (const rel of ['.aafe/e2e', '.aafe/runtime/skills/aafe-test-from-pr.md']) {
    if (await pathExists(path.join(root, rel))) {
      push({
        action: 'remove',
        from: rel,
        to: null,
        detail: '旧版内置 E2E 目录/技能，已由独立仓库 bklog-e2e 统一收口'
      });
    }
  }

  const config = await readJson(path.join(root, CONFIG_FILE));
  if (config && typeof config === 'object' && Object.hasOwn(config, 'e2e')) {
    push({
      action: 'strip-config-e2e',
      from: `${CONFIG_FILE} → e2e`,
      to: null,
      detail: '移除旧版 .aafe/config.json 内置 e2e 配置块（保留仓库外 .aafe.config.json 绑定）'
    });
  }

  const cursorRoots = [path.join(root, '.cursor')];
  const workspaceRel = config?.workspace?.workspaceRoot;
  if (typeof workspaceRel === 'string' && workspaceRel !== '.') {
    cursorRoots.push(path.resolve(root, workspaceRel, '.cursor'));
  }
  for (const cursorRoot of cursorRoots) {
    for (const change of await walkLegacyE2eCursorAdapters(cursorRoot, root)) {
      push(change);
    }
  }

  return changes;
}

async function walkLegacyE2eCursorAdapters(dir, root, acc = []) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const from = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (entry.name === 'aafe-test-from-pr') {
        acc.push({ action: 'remove', from, to: null, detail: '旧版内置 E2E PR 测试技能，已迁移至 bklog-e2e' });
        continue;
      }
      await walkLegacyE2eCursorAdapters(full, root, acc);
      continue;
    }
    if (entry.name === 'aafe-test-from-pr.mdc') {
      acc.push({ action: 'remove', from, to: null, detail: '旧版内置 E2E PR 测试规则，已迁移至 bklog-e2e' });
    }
  }
  return acc;
}

async function collectObsoleteAnalyzeRunsChanges(root) {
  const changes = [];
  const seen = new Set();
  const candidates = ['.aafe/analyze/runs', '.aafe/runs'];
  const config = await readJson(path.join(root, CONFIG_FILE));
  const analyzeOutput = typeof config?.analyze?.output === 'string'
    ? config.analyze.output.trim().replace(/\/+$/, '')
    : '';
  if (analyzeOutput) {
    const customRuns = path.posix.join(analyzeOutput.split(path.sep).join('/'), 'runs');
    if (!candidates.includes(customRuns)) candidates.push(customRuns);
  }
  for (const rel of candidates) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const full = path.resolve(root, rel);
    const resolvedRoot = path.resolve(root);
    if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}${path.sep}`)) continue;
    if (await pathExists(full)) {
      changes.push({
        action: 'remove',
        from: rel,
        to: null,
        detail: '运行历史默认改为内存态，清理项目内遗留的 runs 目录'
      });
    }
  }
  return changes;
}

async function pathExists(target) {
  return (await statOrNull(target)) !== null;
}

/**
 * `.aafe.config.json` is reused as the gitignored per-machine binding file for
 * external standalone E2E repos (containing `e2e.localMock.dataRoot` or `e2e.repoRoot`).
 * When `.aafe/config.json` already exists, never relocate/delete that binding file.
 */
async function isExternalE2eOverlayConfig(root) {
  if (!(await pathExists(path.join(root, CONFIG_FILE)))) return false;
  const overlay = await readJson(path.join(root, '.aafe.config.json'));
  if (!overlay || typeof overlay !== 'object') return false;
  const e2e = overlay.e2e;
  if (!e2e || typeof e2e !== 'object') return false;
  return Boolean(e2e.repoRoot || e2e.localMock?.dataRoot || e2e.runnerCommand);
}

async function readText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
