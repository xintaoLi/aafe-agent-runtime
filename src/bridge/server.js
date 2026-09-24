import http from 'node:http';
import { URL } from 'node:url';
import { createBridgeTask } from './manager.js';
import { buildBridgePrompt } from './prompt.js';

const MAX_BODY_BYTES = 1024 * 1024;

export function createBridgeServer({ config, manager, logger = console } = {}) {
  if (!config || !manager) throw new Error('bridge-config-and-manager-required');
  const streams = new Set();
  const unsubscribe = manager.subscribe?.((event) => broadcast(streams, event));
  const unsubscribeExecution = manager.subscribeExecution?.((event) => broadcast(streams, event));
  const server = http.createServer((request, response) => {
    void route(request, response, { config, manager, streams }).catch((error) => {
      logger.error?.(`bridge-request-failed:${error.message}`);
      sendJson(response, statusFor(error), { error: error.message });
    });
  });
  server.on('close', () => {
    unsubscribe?.(); unsubscribeExecution?.();
    for (const response of streams) response.end(); streams.clear();
  });
  return server;
}

async function route(request, response, { config, manager, streams }) {
  applyCors(request, response, config);
  if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
  authorize(request, config);
  const url = new URL(request.url ?? '/', 'http://bridge.local');
  if (request.method === 'GET' && url.pathname === '/v1/health') {
    return sendJson(response, 200, { status: 'ok', provider: config.provider, root: config.root,
      projects: (config.projects ?? []).map((project) => ({ id: project.id, name: project.name, providers: project.providers })) });
  }
  if (request.method === 'GET' && url.pathname === '/v1/events') {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
    response.write('event: ready\ndata: {}\n\n'); streams.add(response);
    request.on('close', () => streams.delete(response)); return;
  }
  if (request.method === 'GET' && url.pathname === '/v1/tasks') {
    const limit = Math.min(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 200);
    return sendJson(response, 200, { tasks: await manager.list({ limit }) });
  }
  if (request.method === 'POST' && url.pathname === '/v1/tasks') {
    const task = await createBridgeTask(manager, config, await readJson(request));
    startInBackground(manager, task.id); return sendJson(response, 202, { task });
  }
  const match = url.pathname.match(/^\/v1\/tasks\/([^/]+)(?:\/(continue|cancel))?$/);
  if (match) {
    const taskId = decodeURIComponent(match[1]); const action = match[2];
    if (request.method === 'GET' && !action) {
      const task = await manager.get(taskId); if (!task) throw new Error('bridge-task-not-found');
      return sendJson(response, 200, { task });
    }
    if (request.method === 'POST' && action === 'continue') {
      const body = await readJson(request);
      const task = await manager.get(taskId); if (!task) throw new Error('bridge-task-not-found');
      if (body.provider && String(body.provider).toLowerCase() !== task.provider) throw new Error('bridge-provider-change-denied');
      const prompt = buildBridgePrompt(body);
      startInBackground(manager, taskId, prompt); return sendJson(response, 202, { taskId, status: 'scheduled' });
    }
    if (request.method === 'POST' && action === 'cancel') return sendJson(response, 200, { task: await manager.cancel(taskId) });
  }
  sendJson(response, 404, { error: 'bridge-route-not-found' });
}

function startInBackground(manager, taskId, followUp = null) {
  void Promise.resolve(followUp ? manager.continue(taskId, followUp) : manager.start(taskId)).catch(() => {});
}
function authorize(request, config) {
  if (config.token && request.headers.authorization !== `Bearer ${config.token}`) throw new Error('bridge-unauthorized');
}
function applyCors(request, response, config) {
  const origin = request.headers.origin; if (!origin) return;
  const local = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin);
  if (!local && !config.allowedOrigins.includes(origin)) throw new Error('bridge-origin-denied');
  response.setHeader('access-control-allow-origin', origin); response.setHeader('vary', 'origin');
  response.setHeader('access-control-allow-headers', 'authorization, content-type');
  response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
}
async function readJson(request) {
  const chunks = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > MAX_BODY_BYTES) throw new Error('bridge-request-too-large'); chunks.push(chunk); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('bridge-invalid-json'); }
}
function sendJson(response, status, payload) {
  if (response.headersSent) return; const body = JSON.stringify(payload);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) }); response.end(body);
}
function statusFor(error) {
  if (/unauthorized/.test(error.message)) return 401; if (/origin-denied|provider-denied|provider-change-denied/.test(error.message)) return 403;
  if (/not-found/.test(error.message)) return 404; if (/required|invalid|too-large/.test(error.message)) return 400; return 500;
}
function broadcast(streams, event) {
  const payload = `event: task\ndata: ${JSON.stringify(event)}\n\n`;
  for (const response of streams) { try { response.write(payload); } catch { streams.delete(response); } }
}
