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

export function renderBotBoxPage(token) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bot-Box</title>
<style>
  :root { color-scheme: light; font-family: "Segoe UI", sans-serif; }
  body { margin: 0; background: #f4f6f8; color: #1c2430; }
  header { display: flex; justify-content: space-between; gap: 16px; align-items: center; padding: 16px 24px; background: #16324f; color: white; }
  header p { margin: 4px 0 0; color: #d5e2ee; font-size: 13px; }
  nav { display: flex; gap: 8px; padding: 12px 24px; }
  button, select, input, textarea { font: inherit; }
  button { border: 0; border-radius: 6px; padding: 8px 12px; background: #245b8a; color: white; cursor: pointer; }
  button.ghost { background: white; color: #245b8a; border: 1px solid #c5d3e0; }
  button:disabled { opacity: .5; cursor: default; }
  main { display: grid; grid-template-columns: 1.4fr .8fr; gap: 16px; padding: 0 24px 24px; }
  section { background: white; border-radius: 10px; padding: 16px; box-shadow: 0 1px 2px rgba(16, 32, 48, .06); }
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .card { background: #f7fafc; border-radius: 8px; padding: 10px; }
  .card b { display: block; font-size: 22px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px 4px; border-bottom: 1px solid #e6edf3; vertical-align: top; }
  textarea, input[type="text"], input[type="number"], select { width: 100%; box-sizing: border-box; padding: 8px; border: 1px solid #c5d3e0; border-radius: 6px; }
  .muted { color: #5d6b7a; font-size: 13px; }
  .warn { background: #fff6e8; border-radius: 8px; padding: 10px; }
  .row { display: flex; gap: 8px; align-items: center; margin: 8px 0; }
  .hidden { display: none; }
  #events { max-height: 180px; overflow: auto; white-space: pre-wrap; background: #101820; color: #d7e6c5; border-radius: 8px; padding: 8px; font-size: 12px; }
</style>
</head>
<body>
<header>
  <div><strong>Bot-Box</strong><p id="note">任务收件、汇总和确认后的开发执行</p></div>
  <button id="sync" type="button">立即同步</button>
</header>
<nav>
  <button type="button" data-tab="board">工作台</button>
  <button type="button" data-tab="inbox" class="ghost">收件箱</button>
  <button type="button" data-tab="batches" class="ghost">批次</button>
  <button type="button" data-tab="settings" class="ghost">设置</button>
</nav>
<main>
  <div>
    <section id="board">
      <div class="cards" id="cards"></div>
      <h3>归组</h3>
      <div id="groups"></div>
    </section>
    <section id="inbox" class="hidden">
      <div class="row">
        <select id="statusFilter"><option value="">全部状态</option><option>new</option><option>triaged</option><option>batched</option><option>developing</option><option>done</option><option>ignored</option></select>
        <button id="batchSelected" type="button">汇总所选</button>
      </div>
      <table><thead><tr><th></th><th>标题</th><th>来源</th><th>状态</th><th></th></tr></thead><tbody id="items"></tbody></table>
    </section>
    <section id="batches" class="hidden">
      <div id="batchList"></div>
    </section>
    <section id="settings" class="hidden">
      <div class="warn" id="executorNote"></div>
      <label>执行器<select id="executor"><option value="cursor-cli">Cursor CLI</option><option value="codex-cli">Codex CLI</option><option value="openai">OpenAI SDK</option></select></label>
      <div class="row"><label><input id="scheduleEnabled" type="checkbox"> 定时同步</label></div>
      <label>间隔（秒）<input id="interval" type="number" min="30" max="86400"></label>
      <div class="row"><label><input id="summaryEnabled" type="checkbox"> 用模型生成批次摘要</label></div>
      <p class="muted">项目目录来自白名单，页面不能改工作目录，也不会回显密钥。</p>
      <div id="projects"></div>
      <button id="save" type="button">保存设置</button>
    </section>
  </div>
  <section>
    <h3>跟进</h3>
    <div id="detail" class="muted">选择一条单据查看原文、评论和开发结果。</div>
    <h3>事件</h3>
    <div id="events"></div>
  </section>
</main>
<script>
const TOKEN = ${JSON.stringify(token ?? '')};
const state = { items: [], config: null, selected: null };
const events = document.querySelector('#events');
function headers() {
  const value = { 'content-type': 'application/json' };
  if (TOKEN) value.authorization = 'Bearer ' + TOKEN;
  return value;
}
async function api(path, options) {
  const response = await fetch(path, Object.assign({ headers: headers() }, options || {}));
  const payload = await response.json().catch(function () { return {}; });
  if (!response.ok) throw new Error(payload.error || ('http-' + response.status));
  return payload;
}
function log(line) {
  events.textContent = (line + '\\n' + events.textContent).slice(0, 4000);
}
function show(tab) {
  ['board', 'inbox', 'batches', 'settings'].forEach(function (id) {
    document.querySelector('#' + id).classList.toggle('hidden', id !== tab);
  });
}
document.querySelectorAll('nav button').forEach(function (button) {
  button.addEventListener('click', function () { show(button.dataset.tab); });
});
async function refresh() {
  const status = await api('/api/status');
  document.querySelector('#note').textContent = status.executorNote || '';
  const counts = status.counts || {};
  document.querySelector('#cards').innerHTML = ['new', 'developing', 'done', 'ignored'].map(function (key) {
    return '<div class="card"><b>' + (counts[key] || 0) + '</b><span>' + key + '</span></div>';
  }).join('');
  const groups = await api('/api/groups');
  document.querySelector('#groups').innerHTML = groups.groups.map(function (group) {
    return '<p>' + [group.projectId, group.iteration, group.priority].filter(Boolean).join(' / ') + ' · ' + group.items.length + ' 项</p>';
  }).join('') || '<p class="muted">没有待汇总单据</p>';
  const filter = document.querySelector('#statusFilter').value;
  const listed = await api('/api/items' + (filter ? ('?status=' + encodeURIComponent(filter)) : ''));
  state.items = listed.items;
  document.querySelector('#items').innerHTML = listed.items.map(function (item) {
    return '<tr><td><input type="checkbox" data-id="' + item.id + '"></td><td>' + escapeHtml(item.title) + '</td><td>' + item.source + '</td><td>' + item.status + '</td><td><button type="button" data-open="' + item.id + '">跟进</button></td></tr>';
  }).join('');
  const batches = await api('/api/batches');
  document.querySelector('#batchList').innerHTML = batches.batches.map(function (batch) {
    return '<article><h4>' + escapeHtml(batch.title) + '</h4><p class="muted">' + batch.status + ' · ' + batch.itemIds.length + ' 项</p><pre>' + escapeHtml(batch.summary || '') + '</pre><button type="button" data-run-batch="' + batch.id + '">逐个执行</button> <button type="button" data-merge-batch="' + batch.id + '" class="ghost">合并为一次开发</button></article>';
  }).join('') || '<p class="muted">还没有批次</p>';
  const config = await api('/api/config');
  state.config = config.config;
  document.querySelector('#executor').value = config.config.executor;
  document.querySelector('#executorNote').textContent = config.executorNote || '';
  document.querySelector('#scheduleEnabled').checked = config.config.schedule.enabled !== false;
  document.querySelector('#interval').value = config.config.schedule.intervalSec;
  document.querySelector('#summaryEnabled').checked = config.config.summary.enabled === true;
  document.querySelector('#projects').innerHTML = (config.config.projects || []).map(function (project) {
    return '<p class="muted">' + escapeHtml(project.id) + ' · ' + escapeHtml(project.baseBranch) + '<br>' + escapeHtml(project.cwd) + '</p>';
  }).join('');
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"]/g, function (char) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char];
  });
}
document.body.addEventListener('click', async function (event) {
  const open = event.target.dataset.open;
  const runBatch = event.target.dataset.runBatch;
  const mergeBatch = event.target.dataset.mergeBatch;
  try {
    if (open) await openDetail(open);
    if (runBatch) { await api('/api/batches/' + runBatch + '/execute', { method: 'POST', body: '{}' }); await refresh(); }
    if (mergeBatch) { await api('/api/batches/' + mergeBatch + '/execute', { method: 'POST', body: JSON.stringify({ merge: true }) }); await refresh(); }
  } catch (error) { log(error.message); }
});
async function openDetail(id) {
  state.selected = id;
  const payload = await api('/api/items/' + id);
  const item = payload.item;
  const task = payload.task;
  document.querySelector('#detail').innerHTML = '<h4>' + escapeHtml(item.title) + '</h4><p class="muted">' + escapeHtml(item.url || '') + '</p><pre>' + escapeHtml(item.body || '') + '</pre><p>状态 ' + item.status + (task ? (' · 任务 ' + task.id + ' / ' + (task.status || '')) : '') + '</p><p class="muted">' + escapeHtml(item.result && (item.result.pullRequest || item.result.branch || item.result.error) || '') + '</p><textarea id="followText" rows="3" placeholder="来源评论"></textarea><div class="row"><button type="button" id="sendComment">评论到来源</button><button type="button" id="execute" class="ghost">执行开发</button><button type="button" id="ignore" class="ghost">忽略</button></div>' + (task ? '<div class="row"><button type="button" id="continueTask">继续</button><button type="button" id="cancelTask" class="ghost">取消</button></div>' : '');
  const follow = document.querySelector('#followText');
  document.querySelector('#sendComment').onclick = async function () {
    await api('/api/items/' + id + '/comment', { method: 'POST', body: JSON.stringify({ body: follow.value }) });
    log('已回写评论');
    await openDetail(id);
  };
  document.querySelector('#execute').onclick = async function () {
    await api('/api/items/' + id + '/execute', { method: 'POST', body: '{}' });
    log('已开始开发');
    await refresh();
    await openDetail(id);
  };
  document.querySelector('#ignore').onclick = async function () {
    await api('/api/items/' + id + '/ignore', { method: 'POST', body: '{}' });
    await refresh();
    await openDetail(id);
  };
  const cont = document.querySelector('#continueTask');
  if (cont && task) cont.onclick = async function () {
    await api('/api/tasks/' + task.id + '/continue', { method: 'POST', body: JSON.stringify({ message: follow.value || '继续当前任务' }) });
    log('已继续任务');
  };
  const cancel = document.querySelector('#cancelTask');
  if (cancel && task) cancel.onclick = async function () {
    await api('/api/tasks/' + task.id + '/cancel', { method: 'POST', body: '{}' });
    log('已取消任务');
    await refresh();
  };
}
document.querySelector('#sync').onclick = async function () {
  const result = await api('/api/sync', { method: 'POST', body: '{}' });
  log('同步 ' + JSON.stringify(result.runs.map(function (run) { return { sourceId: run.sourceId, created: run.created, updated: run.updated, error: run.error }; })));
  await refresh();
};
document.querySelector('#statusFilter').onchange = refresh;
document.querySelector('#batchSelected').onclick = async function () {
  const itemIds = [...document.querySelectorAll('#items input:checked')].map(function (input) { return input.dataset.id; });
  if (!itemIds.length) return;
  await api('/api/batches', { method: 'POST', body: JSON.stringify({ itemIds: itemIds }) });
  show('batches');
  await refresh();
};
document.querySelector('#save').onclick = async function () {
  await api('/api/config', { method: 'PUT', body: JSON.stringify({
    executor: document.querySelector('#executor').value,
    schedule: { enabled: document.querySelector('#scheduleEnabled').checked, intervalSec: Number(document.querySelector('#interval').value) },
    summary: { enabled: document.querySelector('#summaryEnabled').checked }
  }) });
  log('设置已保存');
  await refresh();
};
const stream = new EventSource('/api/events' + (TOKEN ? ('?token=' + encodeURIComponent(TOKEN)) : ''));
stream.addEventListener('box', function (event) { log(event.data); });
refresh().catch(function (error) { log(error.message); });
</script>
</body>
</html>`;
}
