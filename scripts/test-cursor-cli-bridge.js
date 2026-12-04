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

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { composeExecutionPrompt } from '../src/agent-platform/tasks/TaskManager.js';
import { createTaskRuntime } from '../src/agent-platform/runtime/createTaskRuntime.js';
import {
  CursorCliBridgeRuntime,
  cursorCliArgs,
  usesCursorCliBridge
} from '../src/agent-platform/runtime/CursorCliBridgeRuntime.js';
import { createCliRunWatchdog } from '../src/agent-platform/runtime/CliRunWatchdog.js';
import { loadWeComBotConfig } from '../ai-bots/wecom/src/config.js';
import { parseRouteDecision } from '../ai-bots/wecom/src/cursorCliRouter.js';

const session = 'c6b62c6f-7ead-4fd6-9922-e952131177ff';

assert.equal(usesCursorCliBridge({ provider: 'cursor' }, { mode: 'local' }), true);
assert.equal(usesCursorCliBridge({ provider: 'cursor', workspace: { repository: 'owner/repo' } }, { mode: 'cloud' }), false);
assert.equal(usesCursorCliBridge({ provider: 'cursor', cursor: { transport: 'sdk' } }, { mode: 'local' }), false);
assert.equal(usesCursorCliBridge({ provider: 'codex' }, { mode: 'local' }), false);
assert.deepEqual(cursorCliArgs({ cwd: '/repo', executionMode: 'plan', sessionId: session }).slice(0, 2), ['-p', '--output-format']);
assert.ok(cursorCliArgs({ cwd: '/repo', executionMode: 'agent' }).includes('--force'));
assert.ok(!cursorCliArgs({ cwd: '/repo', executionMode: 'plan' }).includes('--force'));

const resumed = composeExecutionPrompt({
  task: { provider: 'cursor', cursor: { transport: 'cli', agentId: session } },
  followUp: '你所在的服务器是哪个',
  fullPrompt: 'FULL CONTEXT THAT MUST NOT BE REPLAYED',
  workspaceSection: 'Workspace: /repo',
  e2eInstructions: '\nE2E',
  interactionInstructions: '\nASK',
  cursorCli: true
});
assert.equal(resumed.includes('FULL CONTEXT'), false);
assert.equal(resumed.includes('E2E'), false);
assert.match(resumed, /^你所在的服务器是哪个/);

const first = composeExecutionPrompt({
  task: { provider: 'cursor' },
  followUp: null,
  fullPrompt: 'native cli prompt',
  e2eInstructions: '\nE2E',
  interactionInstructions: '',
  cursorCli: true
});
assert.match(first, /native cli prompt/);
assert.match(first, /E2E/);

function fakeSpawn(lines, { fail = false } = {}) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = (data) => { child.prompt = String(data); };
    child.pid = 77;
    child.kill = () => {};
    fakeSpawn.last = { command, args, options, child };
    queueMicrotask(() => {
      if (fail) {
        child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
        child.emit('close', 127);
        return;
      }
      for (const line of lines) child.stdout.emit('data', Buffer.from(line + '\n'));
      child.emit('close', 0);
    });
    return child;
  };
}

function delayedSpawn({ initDelay = 0, resultDelay = 30, noOutput = false } = {}) {
  const signals = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = (data) => { child.prompt = String(data); };
    child.pid = null;
    child.kill = (signal) => { signals.push(signal); child.emit('close', signal === 'SIGTERM' ? 143 : 137); };
    delayedSpawn.last = { command, args, options, child, signals };
    if (!noOutput) {
      setTimeout(() => child.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'system', subtype: 'init', session_id: session
      }) + '\n')), initDelay);
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          type: 'result', subtype: 'success', is_error: false, result: '慢任务完成', session_id: session
        }) + '\n'));
        child.emit('close', 0);
      }, resultDelay);
    }
    return child;
  };
  spawn.signals = signals;
  return spawn;
}

const runtime = new CursorCliBridgeRuntime({
  spawnProcess: fakeSpawn([
    JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model: 'Composer' }),
    JSON.stringify({ type: 'assistant', timestamp_ms: 1, message: { content: [{ type: 'text', text: '主机是 build-1' }] } }),
    JSON.stringify({ type: 'assistant', timestamp_ms: 2, model_call_id: 'dup', message: { content: [{ type: 'text', text: '主机是 build-1' }] } }),
    JSON.stringify({ type: 'tool_call', subtype: 'started', tool_call: { shellToolCall: { args: { command: 'hostname' } } }, session_id: session }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '主机是 build-1', session_id: session })
  ])
});
const events = [];
runtime.onEvent = (event) => events.push(event);
let bound = null;
const result = await runtime.run({ id: 'task-1', provider: 'cursor' }, '你所在的服务器是哪个', {
  cwd: '/repo', mode: 'local', executionMode: 'agent',
  onBinding: async (value) => { bound = value; }
});
assert.equal(result.status, 'finished');
assert.equal(result.agentId, session);
assert.equal(result.text, '主机是 build-1');
assert.equal(bound.transport, 'cli');
assert.equal(fakeSpawn.last.command, 'agent');
assert.equal(fakeSpawn.last.args.includes('--resume'), false);
assert.equal(fakeSpawn.last.args.at(-2), '--');
assert.equal(fakeSpawn.last.args.at(-1), '你所在的服务器是哪个');
assert.equal(events.filter((event) => event.type === 'cursor.message' && event.payload.text).length, 1);
assert.equal(events.some((event) => event.payload?.tools?.[0]?.name === 'shell'), true);

const resumedRuntime = new CursorCliBridgeRuntime({
  spawnProcess: fakeSpawn([
    JSON.stringify({ type: 'system', subtype: 'init', session_id: session }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '仍然是 build-1', session_id: session })
  ])
});
await resumedRuntime.run({
  id: 'task-1', provider: 'cursor', cursor: { transport: 'cli', agentId: session }
}, '再确认一次', { cwd: '/repo', mode: 'local' });
assert.ok(fakeSpawn.last.args.includes('--resume'));
assert.equal(fakeSpawn.last.args[fakeSpawn.last.args.indexOf('--resume') + 1], session);
assert.equal(fakeSpawn.last.args.at(-1), '再确认一次');

const missing = new CursorCliBridgeRuntime({ spawnProcess: fakeSpawn([], { fail: true }) });
await assert.rejects(missing.run({ id: 'task-2' }, 'hi', { cwd: '/repo', mode: 'local' }), /cursor-cli-not-found/);

const slowEvents = [];
const slowRuntime = new CursorCliBridgeRuntime({
  spawnProcess: delayedSpawn({ resultDelay: 30 }),
  onEvent: (event) => slowEvents.push(event)
});
const slow = await slowRuntime.run({ id: 'task-slow' }, 'long work', {
  cwd: '/repo',
  mode: 'local',
  cursor: { timeoutMs: 10, firstEventTimeoutMs: 100, stallTimeoutMs: 100 }
});
assert.equal(slow.status, 'finished');
assert.equal(delayedSpawn.last.signals.length, 0);
assert.equal(slowEvents.some((event) => event.type === 'cursor.timeout.warning'), true);

const silent = new CursorCliBridgeRuntime({ spawnProcess: delayedSpawn({ noOutput: true }) });
await assert.rejects(silent.run({ id: 'task-silent' }, 'silent work', {
  cwd: '/repo',
  mode: 'local',
  cursor: { timeoutMs: 100, firstEventTimeoutMs: 10, stallTimeoutMs: 100 }
}), /cursor-cli-first-event-timeout/);
assert.deepEqual(delayedSpawn.last.signals, ['SIGTERM']);

let sdkOpened = false;
const routed = createTaskRuntime('cursor', {
  spawnProcess: () => { throw new Error('cli-should-not-start-for-cloud'); },
  importSdk: async () => {
    sdkOpened = true;
    return { Agent: { create() { return { agentId: 'sdk-1', send() { return { id: 'run-1', status: 'finished', supports: () => false, wait: async () => ({ id: 'run-1', status: 'finished', result: 'cloud' }) }; } }; }, resume() {}, getRun() {} } };
  },
  env: { CURSOR_API_KEY: 'test-key' }
});
const cloud = await routed.run({ id: 'cloud-1', provider: 'cursor', repository: 'owner/repo' }, 'cloud work', {
  mode: 'cloud', repository: 'owner/repo', apiKey: 'test-key'
});
assert.equal(sdkOpened, true);
assert.equal(cloud.status, 'finished');

const sdkConfig = await loadWeComBotConfig({
  root: process.cwd(),
  env: { WECOM_BOT_ID: 'bot', WECOM_BOT_SECRET: 'secret', AAFE_WECOM_CURSOR_TRANSPORT: 'sdk' },
  readConfig: async () => ({}),
  readLocalConfig: async () => ({})
});
assert.equal(sdkConfig.cursor.transport, 'sdk');
assert.equal(sdkConfig.workflow.routing, 'legacy');

const cliConfig = await loadWeComBotConfig({
  root: process.cwd(),
  env: { WECOM_BOT_ID: 'bot', WECOM_BOT_SECRET: 'secret' },
  readConfig: async () => ({}),
  readLocalConfig: async () => ({})
});
assert.equal(cliConfig.cursor.transport, 'cli');
assert.equal(cliConfig.workflow.routing, 'agent');

assert.deepEqual(parseRouteDecision('```json\n{"action":"create","taskId":null,"question":null}\n```'), {
  action: 'create', taskId: null, question: null
});

const sleeper = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
const blockedWatchdog = createCliRunWatchdog({
  provider: 'cursor',
  reasonPrefix: 'cursor-cli',
  timeouts: {
    requestTimeoutMs: 60_000,
    firstEventTimeoutMs: 60_000,
    stallTimeoutMs: 300,
    hardTimeoutMs: null
  },
  enforcePid: sleeper.pid,
  stop: () => {}
});
try {
  blockedWatchdog.start();
  blockedWatchdog.markEvent('thinking');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(processAlive(sleeper.pid), true);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
  assert.equal(processAlive(sleeper.pid), false);
} finally {
  blockedWatchdog.close();
  try { process.kill(-sleeper.pid, 'SIGKILL'); } catch { /* already stopped */ }
}

function processAlive(pid) {
  try {
    const state = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^State:\s+(\S)/m)?.[1];
    return state != null && state !== 'Z';
  } catch {
    return false;
  }
}

console.log('cursor cli bridge ok');
