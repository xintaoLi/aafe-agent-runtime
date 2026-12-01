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

import http from 'node:http';
import { renderBotBoxPage } from './page.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_BODY_BYTES = 1024 * 1024;

export async function startBotBoxServer({ service, host = '127.0.0.1', port = 4320, token = null } = {}) {
  if (!service) throw new Error('bot-box-service-required');
  if (!LOOPBACK.has(host) && !token) throw new Error('bot-box-token-required');
  const streams = new Set();
  const unsubscribe = service.subscribe((event) => broadcast(streams, event));
  const server = http.createServer((request, response) => {
    void route(request, response, { service, token, streams }).catch((error) => {
      sendJson(response, statusFor(error), { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  return {
    url: `http://${host}:${typeof address === 'object' && address ? address.port : port}`,
    address,
    close() {
      unsubscribe();
      for (const stream of streams) stream.end();
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

async function route(request, response, { service, token, streams }) {
  const url = new URL(request.url ?? '/', 'http://bot-box.local');
  if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
    return sendJson(response, 200, { ok: true });
  }
  if (!authorized(request, url, token)) return sendJson(response, 401, { error: 'unauthorized' });
  if (request.method === 'GET' && url.pathname === '/') return sendHtml(response, renderBotBoxPage(token));
  if (request.method === 'GET' && url.pathname === '/api/events') {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive'
    });
    response.write('event: ready\ndata: {}\n\n');
    streams.add(response);
    request.on('close', () => streams.delete(response));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/status') return sendJson(response, 200, await service.status());
  if (request.method === 'GET' && url.pathname === '/api/config') return sendJson(response, 200, service.configView());
  if (request.method === 'PUT' && url.pathname === '/api/config') {
    return sendJson(response, 200, await service.updateConfig(await readJson(request)));
  }
  if (request.method === 'POST' && url.pathname === '/api/sync') return sendJson(response, 200, await service.sync());
  if (request.method === 'GET' && url.pathname === '/api/items') {
    return sendJson(response, 200, { items: service.items({ status: url.searchParams.get('status') || null }) });
  }
  if (request.method === 'GET' && url.pathname === '/api/groups') return sendJson(response, 200, { groups: service.groups() });
  if (request.method === 'GET' && url.pathname === '/api/batches') return sendJson(response, 200, { batches: service.store.listBatches() });
  if (request.method === 'POST' && url.pathname === '/api/batches') {
    return sendJson(response, 201, { batch: await service.createBatch(await readJson(request)) });
  }
  const item = url.pathname.match(/^\/api\/items\/([^/]+)(?:\/(ignore|comment|note|execute))?$/);
  if (item) {
    const id = decodeURIComponent(item[1]);
    const action = item[2];
    if (request.method === 'GET' && !action) return sendJson(response, 200, await service.detail(id));
    const body = request.method === 'POST' ? await readJson(request) : {};
    if (request.method === 'POST' && action === 'ignore') return sendJson(response, 200, { item: service.ignore(id) });
    if (request.method === 'POST' && action === 'note') return sendJson(response, 200, { item: service.note(id, body.body ?? body.note) });
    if (request.method === 'POST' && action === 'comment') return sendJson(response, 200, { item: await service.comment(id, body.body) });
    if (request.method === 'POST' && action === 'execute') return sendJson(response, 202, await service.executeItem(id));
  }
  const batch = url.pathname.match(/^\/api\/batches\/([^/]+)\/execute$/);
  if (batch && request.method === 'POST') {
    const body = await readJson(request);
    return sendJson(response, 202, await service.executeBatch(decodeURIComponent(batch[1]), body));
  }
  const task = url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(continue|cancel))?$/);
  if (task) {
    const id = decodeURIComponent(task[1]);
    const action = task[2];
    if (request.method === 'GET' && !action) {
      const found = service.taskManager?.get ? await service.taskManager.get(id) : null;
      if (!found) throw new Error('bot-box-task-not-found');
      return sendJson(response, 200, { task: { id: found.id, status: found.status, provider: found.provider } });
    }
    if (request.method === 'POST' && action === 'continue') {
      const body = await readJson(request);
      return sendJson(response, 202, { taskId: id, status: 'scheduled', task: await service.continueTask(id, body.message) });
    }
    if (request.method === 'POST' && action === 'cancel') return sendJson(response, 200, { task: await service.cancelTask(id) });
  }
  sendJson(response, 404, { error: 'bot-box-route-not-found' });
}

function authorized(request, url, token) {
  if (!token) return true;
  const header = request.headers.authorization;
  return header === `Bearer ${token}` || url.searchParams.get('token') === token;
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('bot-box-request-too-large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('bot-box-invalid-json'); }
}

function sendJson(response, status, payload) {
  if (response.headersSent) return;
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  response.end(body);
}

function sendHtml(response, html) {
  const body = Buffer.from(html);
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
  response.end(body);
}

function statusFor(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'unauthorized') return 401;
  if (/not-found/.test(message)) return 404;
  if (/invalid|required|denied|missing|empty|ignored|developing|not-executable|not-batchable/.test(message)) return 400;
  return 500;
}

function broadcast(streams, event) {
  const payload = `event: box\ndata: ${JSON.stringify(event)}\n\n`;
  for (const response of streams) {
    try { response.write(payload); } catch { streams.delete(response); }
  }
}
