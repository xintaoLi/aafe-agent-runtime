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
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FORBIDDEN_COMMAND_PATTERNS } from '../policy/ExecutionPolicy.js';

const TOOLS = [
  { type: 'function', function: { name: 'list_dir', description: 'List one directory inside the task workspace.', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a UTF-8 file inside the task workspace.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'apply_patch', description: 'Replace text in a workspace file, or write the file when content is set and oldText is omitted.', parameters: { type: 'object', properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' }, content: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'run_command', description: 'Run one command in the task workspace. Destructive commands are denied.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }
];

const SYSTEM = [
  '你在一个隔离工作区里处理这一条开发任务。',
  '只能使用提供的工具。不要访问工作区以外的路径。',
  '命令若被拒绝，换一种不破坏仓库的做法，或说明阻塞原因。',
  '完成后用中文简要说明改了什么。这不是 Cursor CLI 或 Codex CLI，没有它们的完整工具面。'
].join('\n');

export class OpenAiTaskRuntime {
  static kind = 'openai';

  constructor({ onEvent = () => {}, spawnProcess = spawn } = {}) {
    this.onEvent = onEvent;
    this.spawnProcess = spawnProcess;
    this.active = new Map();
    this.kind = 'openai';
  }

  async run(task, prompt, options = {}) {
    if (!task?.id || !String(prompt ?? '').trim()) throw new Error('openai-task-prompt-required');
    const cwd = options.cwd;
    if (!cwd) return { status: 'blocked', text: 'openai-local-workspace-required' };
    const settings = options.openai ?? {};
    const client = settings.client ?? this.client ?? null;
    if (!client && !settings.apiKey) return { status: 'blocked', text: 'openai-api-key-missing' };
    const api = client ?? await createOpenAiClient(settings);
    const maxTurns = Number(settings.maxTurns ?? 8);
    const abort = new AbortController();
    this.active.set(task.id, abort);
    const messages = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: String(prompt) }
    ];
    let spent = 0;
    let cost = 0;
    try {
      for (let turn = 0; turn < maxTurns; turn += 1) {
        if (abort.signal.aborted) return { status: 'cancelled', text: 'cancelled' };
        const completion = await api.chat.completions.create({
          model: settings.model ?? task.model ?? 'gpt-4.1',
          temperature: 0,
          messages,
          tools: TOOLS
        }, { signal: abort.signal });
        if (abort.signal.aborted) return { status: 'cancelled', text: 'cancelled' };
        const usage = completion.usage ?? {};
        spent += Number(usage.total_tokens ?? 0);
        if (settings.maxCost != null) {
          cost += (Number(usage.total_tokens ?? 0) / 1000) * Number(settings.usdPer1kTokens ?? 0.01);
          if (cost > Number(settings.maxCost)) {
            return { status: 'blocked', text: 'openai-max-cost-exceeded', runId: completion.id ?? null };
          }
        }
        const message = completion.choices?.[0]?.message ?? { role: 'assistant', content: '' };
        messages.push(message);
        const calls = message.tool_calls ?? [];
        if (!calls.length) {
          return { status: 'finished', text: message.content ?? '', runId: completion.id ?? null, usage: { total_tokens: spent } };
        }
        for (const call of calls) {
          const output = await dispatchTool(cwd, call, { spawnProcess: this.spawnProcess, signal: abort.signal });
          this.onEvent?.({ type: 'openai.tool', taskId: task.id, name: call.function?.name ?? call.name ?? 'tool' });
          messages.push({ role: 'tool', tool_call_id: call.id, content: output });
        }
      }
      return { status: 'blocked', text: 'openai-max-turns-exceeded' };
    } catch (error) {
      if (abort.signal.aborted || error?.name === 'AbortError') return { status: 'cancelled', text: 'cancelled' };
      return { status: 'error', text: error instanceof Error ? error.message : String(error) };
    } finally {
      this.active.delete(task.id);
    }
  }

  async continue(task, prompt, options = {}) {
    return this.run(task, prompt, options);
  }

  async recover() {
    throw new Error('openai-run-stale');
  }

  async cancel(task) {
    const abort = this.active.get(task?.id);
    if (!abort) return { cancelled: false, reason: 'not-running' };
    abort.abort();
    return { cancelled: true };
  }

  async close(taskId) {
    const abort = this.active.get(taskId);
    abort?.abort();
    this.active.delete(taskId);
  }

  async closeAll() {
    for (const abort of this.active.values()) abort.abort();
    this.active.clear();
  }
}

export async function createOpenAiClient(settings = {}) {
  const { default: OpenAI } = await import('openai');
  return new OpenAI({ apiKey: settings.apiKey, baseURL: settings.baseURL ?? undefined });
}

async function dispatchTool(cwd, call, options) {
  let args;
  try { args = toolArgs(call); }
  catch { return 'invalid-tool-arguments'; }
  const name = call.function?.name ?? call.name;
  try {
    if (name === 'list_dir') return await listDir(cwd, args.path || '.');
    if (name === 'read_file') return await readInside(cwd, args.path);
    if (name === 'apply_patch') return await applyPatch(cwd, args);
    if (name === 'run_command') return await runCommand(cwd, args.command, options);
    return `unknown-tool:${name ?? 'missing'}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function toolArgs(call) {
  const raw = call.function?.arguments ?? call.arguments ?? '{}';
  if (raw && typeof raw === 'object') return raw;
  return JSON.parse(String(raw || '{}'));
}

function resolveInside(cwd, target) {
  if (!target || typeof target !== 'string') throw new Error('openai-path-denied');
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error('openai-path-denied');
  return resolved;
}

async function listDir(cwd, relative) {
  const dir = resolveInside(cwd, relative || '.');
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.slice(0, 200).map((entry) => `${entry.isDirectory() ? 'dir' : 'file'} ${entry.name}`).join('\n') || 'empty';
}

async function readInside(cwd, relative) {
  const file = resolveInside(cwd, relative);
  const text = await readFile(file, 'utf8');
  return text.slice(0, 100000);
}

async function applyPatch(cwd, args) {
  const file = resolveInside(cwd, args.path);
  if (typeof args.content === 'string' && args.oldText == null) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, args.content);
    return 'wrote';
  }
  const current = await readFile(file, 'utf8');
  if (typeof args.oldText !== 'string' || !current.includes(args.oldText)) return 'patch-context-missing';
  await writeFile(file, current.replace(args.oldText, args.newText ?? ''));
  return 'patched';
}

function runCommand(cwd, command, { spawnProcess, signal, timeoutMs = 20000 }) {
  if (!command || typeof command !== 'string') return Promise.resolve('command-required');
  const denied = FORBIDDEN_COMMAND_PATTERNS.find((pattern) => pattern.test(command));
  if (denied) return Promise.resolve(`command-denied:${denied.source}`);
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (text) => {
      if (settled) return;
      settled = true;
      resolve(String(text).slice(0, 20000));
    };
    let child;
    try {
      child = spawnProcess(command, { cwd, shell: true, env: process.env });
    } catch (error) {
      finish(`command-failed:${error instanceof Error ? error.message : error}`);
      return;
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(`command-timeout\n${output}`); }, timeoutMs);
    const onAbort = () => { child.kill('SIGKILL'); finish('command-cancelled'); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk) => { output += chunk; });
    child.stderr?.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => { clearTimeout(timer); finish(`command-failed:${error.message}`); });
    child.on('close', (code) => { clearTimeout(timer); finish(`exit ${code}\n${output}`); });
  });
}
