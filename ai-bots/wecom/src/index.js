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

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { existsSync, readdirSync } from 'node:fs';
import { createMessageInbox } from './inbox.js';
import { createTaskManager } from '../../../src/agent-platform/tasks/index.js';
import { resolveCursorMcpForRun, resolveCodexMcpForRun, toCursorMcpServers } from '../../../src/cli/agentMcp.js';
import { createTaskManagerOptions, loadWeComBotConfig, persistCurrentWorkspace } from './config.js';
import { createWeComLogger, describeWeComError, resolveWeComLogConfig } from './logger.js';
import { createWeComGateway } from './gateway.js';
import { handleWeComCard, handleWeComMedia, handleWeComMessage } from './handler.js';
import { HELP_TEXT, WELCOME_TEXT } from './help.js';
import { attachWeComNotifier } from './notify.js';
import { createModelRouter, validateModelRules } from './models.js';
import { createPendingStore } from './pending.js';
import { createReminderScheduler, createReminderStore } from './reminders.js';
import { createWeComProgressHub } from './progress.js';
import { sessionKeyFromSource, sourceFromFrame } from './session.js';
import { createChatResponder } from './chat.js';
import { createIntentAnalyzer } from './understand.js';
import { startWeComConfigAdminService } from './configAdmin.js';
import { createWorkspaceStore } from './workspace.js';
import { createProjectOnboarding } from './projectOnboarding.js';
import { createInboundContextBuffer, mergeInboundContext } from './inboundContext.js';
import { parseWeComUnknownMessage } from './media.js';
import { readFile } from 'node:fs/promises';
import { InvocationMetricStore } from '../../../src/telemetry/index.js';

export { loadWeComBotConfig, createTaskManagerOptions, resolveWeComTapdConfig, resolveWeComRepoConfig } from './config.js';
export { parseWeComCommand, stripMentions } from './commands.js';
export { analyzeWeComIntent } from './intent.js';
export { createMessageDedup } from './dedup.js';
export { resolveWeComAction } from './resolver.js';
export { attachWeComNotifier, formatTaskNotify } from './notify.js';
export { createWeComProgressHub, formatProgressEvent, renderProgressView } from './progress.js';
export { buildAgentUIState, getThinkingPreview, renderAgentUI } from './ui.js';
export { handleWeComMessage, handleWeComCard, handleWeComMedia } from './handler.js';
export { createWeComGateway } from './gateway.js';
export { startWeComConfigAdminService } from './configAdmin.js';
export { createWorkspaceStore, classifyWorkspaceTarget } from './workspace.js';
export { parseCardEvent, buildCancelledCard } from './cards.js';
export { createWeComLogger, resolveWeComLogConfig } from './logger.js';
export { parseWeComMedia, parseWeComUnknownMessage, mediaRequirement, inferMediaType } from './media.js';
export { parseWeComQuote, hasStandaloneAnalysisContext } from './quote.js';
export { createInboundContextBuffer, mergeInboundContext } from './inboundContext.js';
export { createIntentAnalyzer, classifyIntentByRules, parseIntent } from './understand.js';
export {
  createModelRouter,
  validateModelRules,
  mergeModelRules,
  DEFAULT_MODEL_RULES
} from './models.js';

export function ensureWeComServiceEnv(env = process.env, {
  home = os.homedir(),
  execPath = process.execPath
} = {}) {
  const username = safeUserName();
  if (!env.HOME && home) env.HOME = home;
  if (!env.USER && username) env.USER = username;
  if (!env.LOGNAME && username) env.LOGNAME = username;
  if (!env.SHELL) env.SHELL = '/bin/zsh';
  if (!env.TMPDIR) env.TMPDIR = os.tmpdir();
  env.PATH = mergePath([
    path.dirname(execPath),
    ...nvmNodeBinDirs(home),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ], env.PATH);
  return env;
}

/**
 * Resident WeCom process. Must not reuse `aafe task`'s manager.close() on idle.
 */
export async function startWeComBot(options = {}) {
  const env = ensureWeComServiceEnv(options.env ?? process.env);
  const config = options.config ?? await loadWeComBotConfig({ ...options, env });
  const logConfig = config.log ?? resolveWeComLogConfig({
    env,
    root: config.root
  });
  const logger = options.logger ?? createWeComLogger({
    ...logConfig,
    sink: console
  });
  const mcp = options.mcpServers
    ? { servers: options.mcpServers }
    : await (config.agent?.provider === 'codex' ? resolveCodexMcpForRun : resolveCursorMcpForRun)(config.agent?.mcp, {
      root: config.root,
      env
    });

  const manager = options.manager ?? createTaskManager(createTaskManagerOptions(config, {
    mcpServers: toCursorMcpServers(mcp.servers)
  }));

  const sdk = options.sdk ?? (options.WSClient ? {} : await loadWeComSdk());
  const WSClient = options.WSClient ?? sdk.default?.WSClient ?? sdk.WSClient ?? sdk.AiBot?.WSClient;
  const generateReqId = options.generateReqId ?? sdk.generateReqId;
  const gateway = options.gateway ?? createWeComGateway({
    botId: config.botId,
    secret: config.secret,
    wsUrl: config.wsUrl,
    WSClient,
    generateReqId,
    logger
  });
  // WeCom renders a template card as its own message, never inside the
  // streaming one, so it can never sit at the bottom of the panel the user is
  // reading. Task controls are typed commands in the body text instead, and
  // reporting `false` here keeps every surface honest about that.
  const cardsSupported = () => false;
  let initialized = false;
  const initializeManager = async () => {
    if (initialized || options.recoverOnStart === false) return [];
    initialized = true;
    return manager.initialize();
  };

  const dedup = options.dedup ?? null;
  const inbox = options.inbox ?? createMessageInbox({ file: config.root ? path.join(config.root, '.aafe', 'wecom', 'inbox.json') : null });
  await inbox.ready?.();
  const pending = options.pending ?? createPendingStore();
  const reminders = options.reminders === false
    ? null
    : (options.reminders ?? createReminderStore({
      file: config.root ? path.join(config.root, '.aafe', 'wecom', 'reminders.json') : null
    }));
  await reminders?.ready?.();
  const reminderScheduler = reminders ? createReminderScheduler({
    store: reminders,
    send: async (item, content) => gateway.sendMessage(item.chatid, {
      msgtype: 'markdown',
      markdown: { content },
      chat_type: item.chatType
    }),
    logger
  }) : null;
  reminderScheduler?.start();
  const inboundContext = options.inboundContext ?? createInboundContextBuffer();
  const workspaces = options.workspaces ?? createWorkspaceStore(config, {
    persistCurrent: (id) => persistCurrentWorkspace(config.localConfigPath, id),
    refreshConfig: config.localConfigPath?.endsWith('.json')
      ? async () => JSON.parse(await readFile(config.localConfigPath, 'utf8')) : null
  });
  const projectOnboarding = options.projectOnboarding ?? createProjectOnboarding({ config, workspaces });
  const metricStore = options.metricStore === false ? null : (options.metricStore
    ?? new InvocationMetricStore({ root: config.root ?? process.cwd(), output: config.output ?? '.aafe' }));
  const replyAck = (frame, content, extra) => gateway.replyAck(frame, content, extra);
  const replyProgress = (frame, streamId, content, finish, extra) =>
    gateway.replyProgress(frame, streamId, content, finish, extra);
  // A rule that fails validation is dropped and logged, never fatal.
  for (const error of config.models?.configErrors ?? []) {
    logger.error?.(`wecom-model-rule-invalid:${error}`);
  }
  const models = options.models ?? createModelRouter({
    rules: await acceptedModelRules(config, {
      logger,
      listModels: options.listModels ?? loadCursorModelIds
    }),
    fallback: config.models?.default,
    logger
  });
  const understanding = options.understanding ?? createIntentAnalyzer({
    settings: config.intent ?? {},
    env: options.env ?? process.env,
    selectModel: (input) => models.model(input),
    logger,
    metricStore
  });
  const chat = options.chat ?? createChatResponder({
    settings: config.intent ?? {},
    env: options.env ?? process.env,
    selectModel: (input) => models.model(input),
    logger,
    metricStore
  });
  const progress = options.progress ?? createWeComProgressHub({
    // Deduplicated progress must await the ACK; a dropped non-blocking frame
    // must not be remembered as delivered.
    replyProgress: (frame, streamId, content, finish, extra = {}) => gateway.replyProgress(
      frame,
      streamId,
      content,
      finish,
      { ...extra, blocking: true }
    ),
    supportsTemplateCard: cardsSupported,
    // Once the stream expires the bot can only write by sending a new message.
    pushMessage: (target, content) => gateway.sendMessage(target.chatid, {
      msgtype: 'markdown',
      markdown: { content },
      chat_type: target.chatType
    }),
    onStall: (taskId) => {
      logger.event?.('progress.stalled', { taskId });
      // Silence is a transport observation, not proof that a tool stopped.
    },
    logger
  });
    attachWeComNotifier({
    manager,
    sendMessage: (chatid, body) => gateway.sendMessage(chatid, body),
    sendMedia: (chatid, type, mediaId, extra) => gateway.sendMedia(chatid, type, mediaId, extra),
    uploadMedia: (buffer, options) => gateway.uploadMedia(buffer, options),
    progress,
    supportsTemplateCard: cardsSupported,
    logger
  });
  const configAdmin = options.configAdmin === false ? null : await startWeComConfigAdminService({
    config,
    logger,
    enabled: options.configAdminEnabled ?? config.web?.enabled
  });

  // A rejected handler must never reach the process: Node would exit the bot.
  const guard = (what, work) => {
    void Promise.resolve()
      .then(work)
      .catch((error) => {
        logger.error?.(`wecom-${what}-failed:${describeWeComError(error)}`);
        logger.event?.(`${what}.failed`, { error: describeWeComError(error) });
      });
  };

  gateway.onText((frame) => guard('message', () => inbox.dispatch(frame, async () => {
    const source = sourceFromFrame(frame);
    const instruction = frame?.body?.text?.content ?? '';
    const context = inboundContext.takeFor(source, instruction);
    if (context && !context.readable) {
      const reply = '企微没有向机器人下发这条合并聊天记录中的对话、图片和链接，无法可靠总结问题。请将相关消息逐条转发，或发送完整聊天截图/文字；收到后会先总结问题与待处理任务，再进入分析执行。';
      await replyAck(frame, reply, { finish: true });
      return { skipped: false, reason: 'unknown-context-unreadable', reply };
    }
    const effectiveFrame = context ? mergeInboundContext(frame, context) : frame;
    return handleWeComMessage(effectiveFrame, {
      manager, replyAck, replyProgress, progress, pending, reminders, workspaces, config, dedup,
      understanding, chat, models, logger, projectOnboarding,
      metricStore,
      downloadFile: (url, aeskey) => gateway.downloadFile(url, aeskey)
    });
  })));
  gateway.onUnknownMessage?.((frame) => guard('unknown-message', () => inbox.dispatch(frame, async () => {
    const parsed = parseWeComUnknownMessage(frame);
    const source = sourceFromFrame(frame);
    inboundContext.put(source, parsed);
    logger.event?.('message.context.cached', {
      msgid: frame?.body?.msgid ?? null,
      msgtype: parsed.type,
      readable: parsed.readable,
      textBytes: Buffer.byteLength(parsed.text ?? ''),
      conversationId: source.conversationId,
      userId: source.userId
    });
    const reply = parsed.readable
      ? '已读取聊天上下文。请继续说明目标；后续会先总结对话中的问题与处理任务，再进入分析执行。'
      : '已收到合并聊天记录，但企微未向机器人提供其中的对话、图片和链接。请逐条转发相关消息，或发送完整聊天截图/文字。';
    await replyAck(frame, reply, { finish: true });
    return { skipped: false, command: { type: 'context' }, parsed, reply };
  })));
  // Card taps are the only one-click control surface WeCom gives a bot. The
  // SDK emits them as `template_card_event`; with no listener they arrive and
  // are dropped, so every button on a task card is silently dead.
  gateway.onCard?.((frame) => guard('card', () => inbox.dispatch(frame, () => handleWeComCard(frame, {
    manager,
    models,
    progress,
    pending,
    workspaces,
    config,
    logger,
    projectOnboarding,
    sendText: (content, source) => gateway.sendMarkdown(source, content),
    updateCard: (cardFrame, card) => gateway.updateCard(cardFrame, card),
    supportsTemplateCard: cardsSupported
  }))));
  gateway.onMedia((frame) => guard('media', () => inbox.dispatch(frame, () => handleWeComMedia(frame, {
    manager,
    replyAck,
    replyProgress,
    understanding,
    chat,
    models,
    progress,
    pending,
    workspaces,
    config,
    dedup,
    projectOnboarding,
    logger,
    downloadFile: (url, aeskey) => gateway.downloadFile(url, aeskey)
  }))));
  // The full manual belongs to first contact only. WeCom fires this every time
  // someone opens the conversation, so returning visitors get one warm line
  // instead of the command list again.
  const greeted = options.greeted ?? new Set();
  gateway.onEnterChat((frame) => guard('welcome', async () => {
    const who = sessionKeyFromSource(sourceFromFrame(frame));
    const first = !greeted.has(who);
    greeted.add(who);
    await gateway.replyWelcome(frame, first ? HELP_TEXT : WELCOME_TEXT);
  }));

  let shuttingDown = false;
  const shutdown = async (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info?.(`wecom-bot shutdown:${reason}`);
    logger.event?.('bot.shutdown', { reason });
    try { reminderScheduler?.stop(); } catch { /* ignore */ }
    try { await configAdmin?.close?.(); } catch { /* ignore */ }
    try { await progress.close?.(); } catch { /* ignore */ }
    try { await logger.flush?.(); } catch { /* ignore */ }
    try { gateway.disconnect(); } catch { /* ignore */ }
    try { await manager.close(); } catch { /* ignore */ }
    if (options.exitOnShutdown !== false) process.exit(reason === 'kicked' ? 1 : 0);
  };

  gateway.onKicked(() => {
    logger.error?.('wecom-bot kicked by another connection; exiting to keep a single socket');
    logger.event?.('bot.kicked', {});
    void shutdown('kicked');
  });
  gateway.onAuthenticated?.(() => {
    guard('recover', initializeManager);
  });

  if (options.installSignals !== false) {
    process.once('SIGINT', () => { void shutdown('sigint'); });
    process.once('SIGTERM', () => { void shutdown('sigterm'); });
  }

  gateway.connect();
  if (logger.enabled) {
    logger.info?.(`wecom-log enabled dir=${logger.dir}`);
  }
  logger.event?.('bot.start', {
    provider: config.agent?.provider ?? 'cursor',
    intentBackend: config.workflow?.routing === 'agent'
      ? `${config.agent?.provider ?? 'cursor'}-cli` : understanding.backend ?? 'custom',
    wsUrl: config.wsUrl,
    workspace: config.currentWorkspace ?? null,
    logEnabled: Boolean(logger.enabled),
    logDir: logger.dir ?? null,
    runtime: process.version,
    entry: import.meta.url,
    path: env.PATH
  });
  logger.info?.(`wecom-bot connecting ${config.wsUrl}`);
  logger.info?.(`wecom-bot runtime ${process.version} entry=${import.meta.url}`);

  if (options.keepAlive === false) await initializeManager();
  if (options.keepAlive === false) return { manager, gateway, config, models, configAdmin, shutdown };
  return new Promise(() => {});
}

/**
 * A rule naming a model the account cannot run would otherwise only fail when
 * a task starts, so the model list is checked once at boot. The check is
 * advisory: if the call fails the rules stand on structural validation alone.
 */
async function acceptedModelRules(config, { logger, listModels }) {
  const rules = config.models?.rules ?? [];
  if (config.agent?.provider === 'codex') return rules;
  let known;
  try {
    known = await listModels(config.apiKey);
  } catch (error) {
    logger.warn?.(`wecom-model-list-unavailable:${error instanceof Error ? error.message : error}`);
    return rules;
  }
  const { rules: accepted, errors } = validateModelRules(rules, { models: known });
  for (const error of errors) logger.error?.(`wecom-model-rule-invalid:${error}`);
  return accepted;
}

async function loadCursorModelIds(apiKey) {
  if (!apiKey) throw new Error('cursor-api-key-missing');
  const sdk = await import('@cursor/sdk');
  const list = await sdk.Cursor.models.list({ apiKey });
  return (list?.models ?? list ?? []).map((item) => item.id ?? item.name).filter(Boolean);
}

export async function loadWeComSdk() {
  try {
    return await import('@wecom/aibot-node-sdk');
  } catch (first) {
    try {
      return await import(new URL('../node_modules/@wecom/aibot-node-sdk/dist/index.js', import.meta.url));
    } catch {
      throw new Error(`wecom-sdk-unavailable:${first instanceof Error ? first.message : first}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await startWeComBot();
}

function mergePath(prefixes, current) {
  const seen = new Set();
  return [...prefixes, ...(current ? String(current).split(path.delimiter) : [])]
    .filter(Boolean)
    .filter((entry) => {
      const key = path.resolve(entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(path.delimiter);
}

function nvmNodeBinDirs(home) {
  const root = home ? path.join(home, '.nvm', 'versions', 'node') : '';
  if (!root || !existsSync(root)) return [];
  try {
    return readdirSync(root)
      .filter((name) => existsSync(path.join(root, name, 'bin')))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((name) => path.join(root, name, 'bin'));
  } catch {
    return [];
  }
}

function safeUserName() {
  try { return os.userInfo().username; } catch { return ''; }
}
