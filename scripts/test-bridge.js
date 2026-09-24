import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadBridgeConfig } from '../src/bridge/config.js';
import { createBridgeServer } from '../src/bridge/server.js';
import { parseBridgeArgs } from '../src/cli/bridge.js';
import { resolveTaskReadinessRoot } from '../src/agent-platform/tasks/TaskManager.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'aafe-bridge-'));
const projectDir = path.join(root, 'bklog-web');
await mkdir(projectDir);
await mkdir(path.join(root, '.aafe'), { recursive: true });
await writeFile(path.join(root, '.aafe/config.json'), JSON.stringify({
  agent: { provider: 'cursor', model: 'composer-2.5', repository: null },
  bridge: {
    port: 4317, provider: 'codex', providers: ['codex', 'cursor'], token: 'local-test-token',
    allowedOrigins: ['https://console.example'], projects: [{ id: 'bklog-web', name: 'BKLog Web', cwd: projectDir,
      provider: 'cursor', providers: ['cursor'], baseBranch: 'master',
      sharedPaths: [{ path: '.aafe/docs/architecture-chema', shadow: ['tests'] }, '.aafe/runtime'] }]
  }
}), 'utf8');
const loaded = await loadBridgeConfig(root);
assert.equal(loaded.host, '127.0.0.1');
assert.equal(loaded.provider, 'codex');
assert.deepEqual(loaded.allowedProviders, ['codex', 'cursor']);
assert.equal(loaded.token, 'local-test-token');
assert.equal(loaded.projects[0].cwd, projectDir);
assert.deepEqual(loaded.projects[0].providers, ['cursor']);
assert.deepEqual(loaded.projects[0].sharedPaths, [
  { path: '.aafe/docs/architecture-chema', shadow: ['tests'] },
  { path: '.aafe/runtime', shadow: [] }
]);
assert.equal(loaded.validateProjectRuntime, false,
  'Bridge must not inherit AAFE Runtime project-readiness checks');
assert.equal(resolveTaskReadinessRoot({ workspace: { cwd: projectDir } }, root), projectDir,
  'project readiness must inspect the selected Bridge workspace');
assert.equal(resolveTaskReadinessRoot({ workspace: {} }, root), root,
  'tasks without a workspace retain the manager root fallback');
await assert.rejects(() => loadBridgeConfig(root, { host: '0.0.0.0' }), /allowRemote/);
assert.deepEqual(parseBridgeArgs(['start', '--provider=cursor', '--port=5000', '--prompt=检查登录']), {
  command: 'start', provider: 'cursor', port: '5000', prompt: '检查登录'
});
assert.deepEqual(parseBridgeArgs(['run', '--project=bklog-web', '--provider=cursor', '检查需求']), {
  command: 'run', project: 'bklog-web', provider: 'cursor', prompt: '检查需求'
});
assert.deepEqual(parseBridgeArgs(['auth', 'login']), { command: 'auth', authAction: 'login' });
assert.deepEqual(parseBridgeArgs(['auth']), { command: 'auth', authAction: 'status' });
assert.deepEqual(parseBridgeArgs(['run', '--profile=weekly-e2e', '--prompt=run']), {
  command: 'run', profile: 'weekly-e2e', prompt: 'run'
});

const tasks = [];
const calls = [];
const listeners = new Set();
const manager = {
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  subscribeExecution() { return () => {}; },
  async create(input) { const task = { ...input, status: 'created' }; tasks.push(task); return task; },
  async list() { return tasks; },
  async get(id) { return tasks.find((task) => task.id === id) ?? null; },
  async start(id) { calls.push(['start', id]); return tasks.find((task) => task.id === id); },
  async continue(id, prompt) { calls.push(['continue', id, prompt]); return tasks.find((task) => task.id === id); },
  async cancel(id) { calls.push(['cancel', id]); return { ...(tasks.find((task) => task.id === id)), status: 'cancelled' }; }
};
const config = { ...loaded, port: 0 };
const server = createBridgeServer({ config, manager, logger: { error() {} } });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const request = (method, pathname, body, headers = {}) => new Promise((resolve, reject) => {
  const payload = body == null ? null : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, method, path: pathname,
    headers: { authorization: 'Bearer local-test-token', ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
    const chunks = []; res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  });
  req.on('error', reject); if (payload) req.write(payload); req.end();
});

assert.equal((await request('GET', '/v1/health', null, { authorization: '' })).status, 401);
const health = await request('GET', '/v1/health');
assert.equal(health.status, 200);
assert.equal(health.body.provider, 'codex');
assert.deepEqual(health.body.projects, [{ id: 'bklog-web', name: 'BKLog Web', providers: ['cursor'] }]);
assert.equal(JSON.stringify(health.body).includes(projectDir), false);
const created = await request('POST', '/v1/tasks', {
  project: 'bklog-web', provider: 'cursor', cwd: '/tmp/web-must-not-control-this',
  title: '登录态问题', requirement: '分析并修复登录问题',
  context: { route: '/login' }, constraints: ['保留 SSO'], acceptanceCriteria: ['刷新后保持登录'],
  parameters: { priority: 'P1', apiKey: 'must-not-leak' }
});
assert.equal(created.status, 202);
assert.equal(created.body.task.provider, 'cursor');
assert.equal(created.body.task.workspace.id, 'bklog-web');
assert.equal(created.body.task.workspace.cwd, projectDir);
assert.equal(created.body.task.workspace.baseBranch, 'master');
assert.equal(created.body.task.context.bridge.projectId, 'bklog-web');
assert.match(created.body.task.requirement, /# Web Task[\s\S]*Title: 登录态问题/);
assert.match(created.body.task.requirement, /## Context[\s\S]*route: \/login/);
assert.match(created.body.task.requirement, /## Acceptance Criteria[\s\S]*刷新后保持登录/);
assert.equal(created.body.task.requirement.includes('must-not-leak'), false);
await new Promise((resolve) => setImmediate(resolve));
assert.deepEqual(calls[0], ['start', created.body.task.id]);
assert.match((await request('GET', `/v1/tasks/${created.body.task.id}`)).body.task.requirement, /分析并修复登录问题/);
assert.equal((await request('POST', `/v1/tasks/${created.body.task.id}/continue`, { prompt: '补充单测' })).status, 202);
await new Promise((resolve) => setImmediate(resolve));
assert.equal(calls[1][0], 'continue');
assert.equal(calls[1][1], created.body.task.id);
assert.match(calls[1][2], /## Objective\n补充单测/);
assert.equal((await request('POST', '/v1/tasks', { provider: 'other', prompt: 'x' })).status, 403);
assert.equal((await request('POST', '/v1/tasks', { project: 'unknown', prompt: 'x' })).status, 404);
assert.equal((await request('POST', `/v1/tasks/${created.body.task.id}/cancel`, {})).body.task.status, 'cancelled');
assert.equal((await request('GET', '/v1/tasks', null, { origin: 'https://evil.example' })).status, 403);

server.close(); await once(server, 'close');
console.log('AAFE Bridge tests passed');
