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
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const SECRET_KEYS = /(?:secret|apiKey|token|password|credential)/i;

export async function startWeComConfigAdminService({ config, logger = console, enabled = config?.web?.enabled } = {}) {
  if (!enabled) return null;
  const host = config.web?.host ?? '127.0.0.1';
  const port = Number(config.web?.port ?? 17371);
  const token = config.web?.token ?? null;
  if (!LOOPBACK.has(host) && !token) throw new Error('wecom-config-web-token-required');
  const state = { config, logger, token };
  const server = http.createServer((request, response) => {
    void handleRequest(request, response, state).catch((error) => {
      logger.error?.(`wecom-config-web-error:${error instanceof Error ? error.message : error}`);
      sendJson(response, 500, { error: 'internal-error' });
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
  const url = `http://${host}:${typeof address === 'object' && address ? address.port : port}`;
  logger.info?.(`wecom-config-web listening ${url}`);
  return {
    url,
    server,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function handleRequest(request, response, state) {
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname === '/health') return sendJson(response, 200, { ok: true });
  if (!authorized(request, url, state.token)) return sendJson(response, 401, { error: 'unauthorized' });
  if (request.method === 'GET' && url.pathname === '/') return sendHtml(response, renderAdminPage(state.config, state.token));
  if (request.method === 'GET' && url.pathname === '/api/config') {
    const local = await readLocalJson(state.config);
    return sendJson(response, 200, {
      path: resolveConfigPath(state.config),
      runtime: sanitizeConfig(state.config),
      local: sanitizeConfig(local)
    });
  }
  if ((request.method === 'PUT' || request.method === 'POST') && url.pathname === '/api/config') {
    const body = await readJsonBody(request);
    const file = resolveConfigPath(state.config);
    const current = await readLocalJson(state.config);
    const incoming = stripMaskedSecrets(normalizeEditableConfig(body?.config ?? body));
    const next = mergeConfig(current, incoming);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return sendJson(response, 200, { ok: true, path: file, local: sanitizeConfig(next) });
  }
  return sendJson(response, 404, { error: 'not-found' });
}

async function readLocalJson(config) {
  const file = resolveConfigPath(config);
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return {};
  }
}

function resolveConfigPath(config) {
  return config.localConfigPath?.endsWith('.json')
    ? config.localConfigPath
    : path.join(config.root ?? process.cwd(), '.aafe', 'wecom.local.json');
}

function normalizeEditableConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-config-payload');
  return pick(value, [
    'botId', 'secret', 'apiKey', 'codexApiKey', 'provider', 'wsUrl', 'repository',
    'baseBranch', 'targetBranch', 'currentWorkspace', 'requireGroupMention',
    'workflow', 'cursor', 'codex', 'intent', 'llm', 'modelGateway', 'models',
    'tapd', 'repo', 'workspaces', 'log', 'web'
  ]);
}

function pick(value, keys) {
  return Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

function mergeConfig(base, next) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return next;
  const merged = { ...base };
  for (const [key, value] of Object.entries(next)) {
    merged[key] = isPlainObject(base[key]) && isPlainObject(value) ? mergeConfig(base[key], value) : value;
  }
  return merged;
}

function stripMaskedSecrets(value) {
  if (Array.isArray(value)) return value.map(stripMaskedSecrets);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => !(SECRET_KEYS.test(key) && item === '******'))
    .map(([key, item]) => [key, stripMaskedSecrets(item)]));
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeConfig(value) {
  if (Array.isArray(value)) return value.map(sanitizeConfig);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    SECRET_KEYS.test(key) && item ? '******' : sanitizeConfig(item)
  ]));
}

function authorized(request, url, token) {
  if (!token) return true;
  const header = request.headers.authorization ?? '';
  return header === `Bearer ${token}` || url.searchParams.get('token') === token;
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        reject(new Error('request-too-large'));
        request.destroy();
      }
    });
    request.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

function sendHtml(response, body) {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  response.end(body);
}

function renderAdminPage(config, token) {
  const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>WeCom AI Bot 配置管理</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;background:#f6f8fb;color:#172033}
main{max-width:1180px;margin:0 auto;padding:28px}
.card{background:#fff;border:1px solid #e5eaf2;border-radius:14px;padding:20px;margin-bottom:16px;box-shadow:0 8px 24px rgba(23,32,51,.06)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
.item{background:#f8fafc;border-radius:10px;padding:12px}
label{display:block;font-size:13px;color:#667085;margin-bottom:6px}
input,select,textarea{width:100%;border:1px solid #d0d7e2;border-radius:10px;padding:10px 12px;box-sizing:border-box;background:#fff;color:#172033}
input[type=checkbox]{width:auto;margin-right:8px}
textarea{min-height:140px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
details{border:1px solid #edf0f5;border-radius:12px;margin:12px 0;background:#fbfcfe}
summary{cursor:pointer;font-weight:700;padding:14px 16px}
.section{padding:0 16px 16px}
.hint{font-size:13px;color:#667085}
.inline{display:flex;align-items:center;gap:8px}
button{background:#1769ff;color:#fff;border:0;border-radius:10px;padding:10px 16px;font-weight:600;cursor:pointer}
button.secondary{background:#eef3ff;color:#175cd3}
#status{white-space:pre-wrap;color:#475467}
</style>
</head>
<body>
<main>
<h1>WeCom AI Bot 配置管理</h1>
<section class="card">
<div class="grid">
<div class="item"><label>Provider</label><strong id="provider">-</strong></div>
<div class="item"><label>Model</label><strong id="model">-</strong></div>
<div class="item"><label>Workspace</label><strong id="workspace">-</strong></div>
<div class="item"><label>Config Path</label><strong id="path">-</strong></div>
</div>
</section>
<section class="card">
<p class="hint">以下字段会写入本地 WeCom 配置。敏感字段读取时会显示掩码；如需更新密钥，请输入新值后保存。</p>
<details open><summary>基础连接</summary><div class="section grid">
<div><label>Bot ID</label><input data-path="botId" /></div>
<div><label>Bot Secret</label><input data-path="secret" type="password" placeholder="留空表示不修改" /></div>
<div><label>Provider</label><select data-path="provider"><option value="">默认</option><option value="cursor">Cursor</option><option value="codex">Codex</option></select></div>
<div><label>WeCom WS URL</label><input data-path="wsUrl" placeholder="wss://openws.work.weixin.qq.com" /></div>
<div><label>仓库</label><input data-path="repository" placeholder="owner/repo 或本地路径" /></div>
<div><label>基线分支</label><input data-path="baseBranch" placeholder="main" /></div>
<div><label>目标分支</label><input data-path="targetBranch" /></div>
<div><label>当前工作区</label><input data-path="currentWorkspace" /></div>
<div class="inline"><input data-path="requireGroupMention" type="checkbox" /><label>群聊必须 @ Bot 才响应</label></div>
</div></details>
<details open><summary>工作流与权限</summary><div class="section grid">
<div><label>Workflow Mode</label><select data-path="workflow.mode"><option value="">默认 auto</option><option value="auto">auto</option><option value="ask">ask</option><option value="autonomous">autonomous</option></select></div>
<div><label>Routing</label><select data-path="workflow.routing"><option value="">默认</option><option value="agent">agent</option><option value="legacy">legacy</option></select></div>
<div><label>意图置信度</label><input data-path="workflow.intentConfidence" type="number" min="0.5" max="1" step="0.01" /></div>
</div></details>
<details><summary>Cursor 执行器</summary><div class="section grid">
<div><label>Transport</label><select data-path="cursor.transport"><option value="">默认</option><option value="cli">cli</option><option value="sdk">sdk</option></select></div>
<div><label>Executable</label><input data-path="cursor.executable" placeholder="agent" /></div>
<div><label>Model</label><input data-path="cursor.model" /></div>
<div><label>API Key Env</label><input data-path="cursor.apiKeyEnv" placeholder="CURSOR_API_KEY" /></div>
<div><label>API Key</label><input data-path="cursor.apiKey" type="password" placeholder="留空表示不修改" /></div>
<div><label>Sandbox</label><input data-path="cursor.sandbox" /></div>
<div><label>Timeout(ms)</label><input data-path="cursor.timeoutMs" type="number" min="0" /></div>
<div><label>First Event Timeout(ms)</label><input data-path="cursor.firstEventTimeoutMs" type="number" min="0" /></div>
<div><label>Stall Timeout(ms)</label><input data-path="cursor.stallTimeoutMs" type="number" min="0" /></div>
<div><label>Hard Timeout(ms)</label><input data-path="cursor.hardTimeoutMs" type="number" min="0" /></div>
<div class="inline"><input data-path="cursor.autoCreatePR" type="checkbox" /><label>自动创建 PR</label></div>
<div class="inline"><input data-path="cursor.skipReviewerRequest" type="checkbox" /><label>跳过 Reviewer 请求</label></div>
</div></details>
<details><summary>Codex 执行器</summary><div class="section grid">
<div><label>Executable</label><input data-path="codex.executable" placeholder="codex" /></div>
<div><label>Model</label><input data-path="codex.model" /></div>
<div><label>API Key</label><input data-path="codex.apiKey" type="password" placeholder="留空表示不修改" /></div>
<div><label>Timeout(ms)</label><input data-path="codex.timeoutMs" type="number" min="0" /></div>
<div><label>First Event Timeout(ms)</label><input data-path="codex.firstEventTimeoutMs" type="number" min="0" /></div>
<div><label>Stall Timeout(ms)</label><input data-path="codex.stallTimeoutMs" type="number" min="0" /></div>
<div><label>Hard Timeout(ms)</label><input data-path="codex.hardTimeoutMs" type="number" min="0" /></div>
<div class="inline"><input data-path="codex.delivery.enabled" type="checkbox" /><label>启用 Codex 交付门禁</label></div>
</div></details>
<details><summary>意图识别与聊天模型</summary><div class="section grid">
<div class="inline"><input data-path="intent.enabled" type="checkbox" /><label>启用意图识别</label></div>
<div><label>Intent Provider</label><input data-path="intent.provider" /></div>
<div><label>Intent Policy</label><input data-path="intent.policy" placeholder="intent" /></div>
<div><label>Chat Provider</label><input data-path="intent.chatProvider" /></div>
<div><label>Chat Policy</label><input data-path="intent.chatPolicy" placeholder="chat" /></div>
<div><label>Intent Model</label><input data-path="intent.model" /></div>
<div><label>Intent Timeout(ms)</label><input data-path="intent.timeoutMs" type="number" min="0" /></div>
<div><label>LLM Provider</label><input data-path="llm.defaultProvider" /></div>
<div><label>LLM Endpoint</label><input data-path="llm.endpoint" /></div>
<div><label>LLM Model</label><input data-path="llm.model" /></div>
<div><label>LLM API Key</label><input data-path="llm.apiKey" type="password" placeholder="留空表示不修改" /></div>
</div></details>
<details><summary>TAPD / 代码仓库</summary><div class="section grid">
<div class="inline"><input data-path="tapd.enabled" type="checkbox" /><label>启用 TAPD</label></div>
<div><label>GitHub Token</label><input data-path="repo.githubAccessToken" type="password" placeholder="留空表示不修改" /></div>
<div><label>工蜂 Token</label><input data-path="repo.gongfengAccessToken" type="password" placeholder="留空表示不修改" /></div>
</div></details>
<details><summary>工作区与模型规则</summary><div class="section">
<label>Workspaces JSON</label><textarea data-json-path="workspaces" spellcheck="false"></textarea>
<label>Models JSON</label><textarea data-json-path="models" spellcheck="false"></textarea>
</div></details>
<details><summary>Web 管理服务</summary><div class="section grid">
<div class="inline"><input data-path="web.enabled" type="checkbox" /><label>启用 Web 管理服务</label></div>
<div><label>Host</label><input data-path="web.host" placeholder="127.0.0.1" /></div>
<div><label>Port</label><input data-path="web.port" type="number" min="0" placeholder="17371" /></div>
<div><label>Token</label><input data-path="web.token" type="password" placeholder="公网访问必须设置" /></div>
</div></details>
<details><summary>高级原始 JSON</summary><div class="section">
<p class="hint">用于处理表单尚未覆盖的配置。保存表单时会同步更新这里。</p>
<textarea id="editor" spellcheck="false"></textarea>
</div></details>
<p>
<button id="save">保存配置</button>
<button id="reload" class="secondary">重新加载</button>
</p>
<div id="status"></div>
</section>
</main>
<script>
const tokenQuery = ${JSON.stringify(tokenQuery)};
let currentConfig = {};
async function load(){
  const res = await fetch('/api/config'+tokenQuery);
  const data = await res.json();
  if(!res.ok) throw new Error(data.error||res.statusText);
  document.getElementById('provider').textContent = data.runtime?.agent?.provider || data.local?.provider || '-';
  document.getElementById('model').textContent = data.runtime?.agent?.model || data.local?.model || '-';
  document.getElementById('workspace').textContent = data.runtime?.currentWorkspace || data.local?.currentWorkspace || '-';
  document.getElementById('path').textContent = data.path || '-';
  currentConfig = data.local || {};
  renderForm(currentConfig);
  document.getElementById('status').textContent = '已加载';
}
async function save(){
  const config = readForm();
  const res = await fetch('/api/config'+tokenQuery,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({config})});
  const data = await res.json();
  if(!res.ok) throw new Error(data.error||res.statusText);
  document.getElementById('status').textContent = '保存成功。重启 Bot 后完整生效。';
}
function renderForm(config){
  document.querySelectorAll('[data-path]').forEach(input=>{
    const value = get(config,input.dataset.path);
    if(input.type==='checkbox') input.checked = Boolean(value);
    else input.value = value === undefined || value === null || value === '******' ? '' : value;
  });
  document.querySelectorAll('[data-json-path]').forEach(input=>{
    const value = get(config,input.dataset.jsonPath);
    input.value = value === undefined ? '' : JSON.stringify(value,null,2);
  });
  document.getElementById('editor').value = JSON.stringify(config || {}, null, 2);
}
function readForm(){
  let config = {};
  try{ config = JSON.parse(document.getElementById('editor').value || '{}'); }catch{ config = {}; }
  document.querySelectorAll('[data-path]').forEach(input=>{
    const value = fieldValue(input);
    if(value !== undefined) set(config,input.dataset.path,value);
  });
  document.querySelectorAll('[data-json-path]').forEach(input=>{
    const text = input.value.trim();
    if(text) set(config,input.dataset.jsonPath,JSON.parse(text));
  });
  document.getElementById('editor').value = JSON.stringify(config,null,2);
  return config;
}
function fieldValue(input){
  if(input.type==='checkbox') return input.checked;
  const raw = input.value.trim();
  if(!raw || raw === '******') return undefined;
  if(input.type==='number') return Number(raw);
  return raw;
}
function get(obj,path){
  return path.split('.').reduce((acc,key)=>acc && acc[key] !== undefined ? acc[key] : undefined,obj);
}
function set(obj,path,value){
  const keys = path.split('.');
  let cursor = obj;
  for(let i=0;i<keys.length-1;i++){ cursor[keys[i]] ??= {}; cursor = cursor[keys[i]]; }
  cursor[keys.at(-1)] = value;
}
document.getElementById('reload').onclick=()=>load().catch(e=>document.getElementById('status').textContent=e.message);
document.getElementById('save').onclick=()=>save().catch(e=>document.getElementById('status').textContent=e.message);
load().catch(e=>document.getElementById('status').textContent=e.message);
</script>
</body>
</html>`;
}
