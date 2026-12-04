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

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { createCliRunWatchdog, resolveCliRunTimeouts } from './CliRunWatchdog.js';

/**
 * TAPD and GitHub skills stay available, but they are not the whole toolset.
 * The native CLI keeps its own session, rules, skills, MCP and shell.
 */
export const CLI_CAPABILITY_PREFACE = [
  'The native Cursor CLI or Codex CLI is the execution surface. Its files, shell, git, search, MCP, project rules and skills stay available.',
  'TAPD and GitHub workflows are additional primary capabilities. Use them when the request involves a TAPD story/bug or a GitHub/工蜂 change. They do not replace or limit other CLI work.',
  'Answer questions the CLI can answer directly, including which host, checkout or environment this process is using. Do not turn a direct question into an analysis-versus-implementation confirmation.'
].join('\n');

export function normalizeCursorTransport(value) {
  return String(value ?? '').trim().toLowerCase() === 'sdk' ? 'sdk' : 'cli';
}

/**
 * Local Cursor defaults to the CLI bridge. Cloud repositories stay on the API
 * SDK. A task that already bound one transport keeps it.
 */
export function resolveCursorTransport(task, options = {}) {
  const bound = task?.cursor?.transport;
  if (bound === 'cli' || bound === 'sdk') return bound;
  const requested = options.cursor?.transport ?? options.cursorTransport;
  return normalizeCursorTransport(requested);
}

export function usesCursorCliBridge(task, options = {}) {
  const provider = String(task?.provider ?? options.provider ?? 'cursor').trim().toLowerCase();
  if (provider !== 'cursor') return false;
  const mode = String(options.mode ?? options.runtime ?? '').toLowerCase();
  if (mode === 'cloud') return false;
  if (mode !== 'local') {
    const repository = options.repository ?? options.repositories ?? task?.repository ?? task?.workspace?.repository;
    if (repository) return false;
  }
  return resolveCursorTransport(task, options) === 'cli';
}

export function cursorCliArgs({
  cwd,
  sessionId = null,
  model = null,
  executionMode = 'agent',
  sandbox = null
} = {}) {
  const args = [
    '-p', '--output-format', 'stream-json', '--stream-partial-output',
    '--trust', '--approve-mcps', '--workspace', cwd
  ];
  if (executionMode === 'plan') args.push('--mode', 'plan');
  else args.push('--force');
  if (sandbox === 'enabled' || sandbox === 'disabled') args.push('--sandbox', sandbox);
  if (model) args.push('--model', String(model));
  if (sessionId) args.push('--resume', sessionId);
  return args;
}

/**
 * Local Cursor Agent CLI. The CLI owns the chat transcript; AAFE only stores
 * the session id and sends the next user message. Replaying an SDK Agent
 * history is what drops local rules, skills and tools.
 */
export class CursorCliBridgeRuntime {
  static kind = 'cursor-cli';

  constructor({ spawnProcess = spawn, env = process.env, onEvent = () => {} } = {}) {
    this.spawnProcess = spawnProcess;
    this.env = env;
    this.onEvent = onEvent;
    this.active = new Map();
  }

  get kind() {
    return 'cursor-cli';
  }

  async run(task, prompt, options = {}) {
    if (!task?.id || !String(prompt ?? '').trim()) throw new Error('cursor-cli-prompt-required');
    if (String(options.mode ?? '').toLowerCase() === 'cloud') throw new Error('cursor-cli-local-workspace-required');
    if (this.active.has(task.id)) throw new Error('cursor-cli-already-running');
    const settings = options.cursor ?? {};
    const cwd = path.resolve(options.cwd ?? task.workspace?.cwd ?? task.execution?.cwd ?? process.cwd());
    const sessionId = task.cursor?.transport === 'cli' && validSessionId(task.cursor.agentId)
      ? task.cursor.agentId : null;
    const executable = settings.executable || 'agent';
    const model = options.model ?? task.model ?? settings.model ?? null;
    const args = cursorCliArgs({
      cwd,
      sessionId,
      model,
      executionMode: options.executionMode === 'plan' ? 'plan' : 'agent',
      sandbox: settings.sandbox ?? null
    });
    // The CLI takes the prompt as argv. `--` keeps a leading dash in the user
    // text from being parsed as another flag. The session, not this process,
    // keeps the prior transcript.
    args.push('--', String(prompt));
    const timeouts = resolveCliRunTimeouts(settings, options);
    const apiKey = options.apiKey ?? settings.apiKey ?? null;
    const env = cliEnv(this.env, apiKey);
    const secretValues = [apiKey, env.CURSOR_API_KEY].filter((value) => typeof value === 'string' && value.length > 3);
    const redact = (value) => secretValues.reduce((text, secret) => text.split(secret).join('[REDACTED]'), String(value));
    const runId = randomUUID();
    let agentId = sessionId;
    let text = '';
    let failure = null;
    let pending = '';
    const decoder = new StringDecoder('utf8');
    let events = Promise.resolve();
    const child = this.spawnProcess(executable, args, {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', shell: false
    });
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    const active = { child, closed, cancelled: false, killTimer: null };
    this.active.set(task.id, active);
    const stop = (reason) => {
      failure ??= reason;
      signal(child, 'SIGTERM');
      active.killTimer ??= setTimeout(() => signal(child, 'SIGKILL'), 2000);
    };
    active.stop = stop;
    const emit = (type, payload) => this.onEvent({ taskId: task.id, type, payload });
    const watchdog = createCliRunWatchdog({
      provider: 'cursor',
      reasonPrefix: 'cursor-cli',
      timeouts,
      emit,
      stop,
      enforcePid: child.pid
    });
    watchdog.start();
    const consume = (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      watchdog.markEvent(event.type ?? 'json');
      events = events.then(async () => {
        const nextSession = validSessionId(event.session_id) ? event.session_id : null;
        if (nextSession) {
          if (agentId && agentId !== nextSession) throw new Error('cursor-cli-session-mismatch');
          agentId = nextSession;
        }
        if (event.type === 'system' && event.subtype === 'init' && agentId) {
          await options.onBinding?.({ agentId, runId, transport: 'cli' });
          await emit('cursor.run.started', { agentId, runId, transport: 'cli' });
        }
        if (event.type === 'assistant' && isStreamDelta(event)) {
          const delta = redact(assistantText(event));
          watchdog.markEvent('assistant.delta', { progress: Boolean(delta.trim()) });
          if (delta.trim()) await emit('cursor.message', { type: 'assistant', text: delta });
        }
        if (event.type === 'tool_call' && event.subtype === 'started') {
          const tool = toolCallSummary(event);
          watchdog.markEvent('tool.started', { progress: Boolean(tool) });
          if (tool) await emit('cursor.message', { type: 'tool', tools: [tool] });
        }
        if (event.type === 'result') {
          watchdog.markEvent('result', { progress: true });
          text = redact(event.result ?? '').slice(-64_000);
          if (event.is_error || event.subtype === 'error') failure ??= 'cursor-cli-run-failed';
        }
      }).catch((error) => stop(error.message));
    };
    child.stdout.on('data', (chunk) => {
      pending += decoder.write(chunk);
      if (pending.length > 2_000_000) { pending = ''; stop('cursor-cli-output-limit'); return; }
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        consume(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
      }
    });
    let diagnosticTail = '';
    child.stderr.on('data', (chunk) => { diagnosticTail = (diagnosticTail + chunk.toString()).slice(-4096); });
    child.stdin.on('error', () => stop('cursor-cli-stdin-failed'));
    child.on('error', (error) => { failure = error.code === 'ENOENT' ? 'cursor-cli-not-found' : 'cursor-cli-process-error'; });
    child.on('close', (code) => resolveClosed(code));
    child.stdin.end();
    try {
      const code = await closed;
      pending += decoder.end();
      if (pending) consume(pending);
      await events;
      if (active.cancelled) return { status: 'cancelled', agentId, runId, text, transport: 'cli' };
      if (failure === 'cursor-cli-not-found') throw new Error('cursor-cli-not-found');
      if (failure || code !== 0 || !agentId || !text.trim()) {
        const detail = redact(diagnosticTail).replace(/\s+/g, ' ').trim().slice(0, 300);
        throw new Error(failure ?? `cursor-cli-run-incomplete:exit-${code}${detail ? `:${detail}` : ''}`);
      }
      await emit('cursor.run.completed', { agentId, runId, transport: 'cli' });
      return { status: 'finished', agentId, runId, text, transport: 'cli' };
    } finally {
      watchdog.close();
      clearTimeout(active.killTimer);
      this.active.delete(task.id);
    }
  }

  async continue(task, prompt, options = {}) {
    return this.run(task, prompt, options);
  }

  async recover(task) {
    throw new Error(`cursor-run-stale:${task?.id ?? 'cli'}`);
  }

  async cancel(task) {
    const active = this.active.get(task?.id);
    if (!active) return { cancelled: false, reason: 'cursor-cli-process-not-owned' };
    active.cancelled = true;
    active.stop('cursor-cli-run-cancelled');
    await active.closed;
    return { cancelled: true };
  }

  async close(taskId) { await this.cancel({ id: taskId }); }

  async closeAll() { await Promise.all([...this.active.keys()].map((id) => this.close(id))); }
}

function cliEnv(source, apiKey) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TEMP|TMP|LANG|LC_.*|CURSOR_API_KEY|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|SYSTEMROOT)$/i.test(key)));
  if (apiKey) env.CURSOR_API_KEY = String(apiKey);
  return env;
}

function validSessionId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(value);
}

function isStreamDelta(event) {
  return event.timestamp_ms != null && event.model_call_id == null;
}

function assistantText(event) {
  const content = event.message?.content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('');
}

function toolCallSummary(event) {
  const call = event.tool_call;
  if (!call || typeof call !== 'object') return null;
  const key = Object.keys(call)[0];
  if (!key) return null;
  const body = call[key] ?? {};
  const name = key === 'function' ? (body.name ?? 'tool') : key.replace(/ToolCall$/, '');
  const args = body.args ?? body.arguments ?? {};
  const detail = typeof args === 'string' ? args : (args.path ?? args.command ?? args.cmd ?? '');
  return { name: String(name), detail: String(detail).slice(0, 160) };
}

function signal(child, name) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, name);
    else child.kill(name);
  } catch (error) {
    if (error.code !== 'ESRCH') child.kill?.(name);
  }
}
