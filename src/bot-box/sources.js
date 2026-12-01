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

export function createSourceAdapter(source, { fetchImpl = globalThis.fetch, token = null } = {}) {
  if (!token) throw new Error(`${source.type}-token-missing`);
  if (source.type === 'tapd') return new TapdSource(source, { fetchImpl, token });
  if (source.type === 'gitcode') return new GitCodeSource(source, { fetchImpl, token });
  if (source.type === 'github') return new GitHubSource(source, { fetchImpl, token });
  throw new Error(`bot-box-source-unsupported:${source.type}`);
}

export class GitHubSource {
  constructor(source, { fetchImpl, token }) {
    if (!source.repo) throw new Error('github-repo-missing');
    this.source = source;
    this.fetchImpl = fetchImpl;
    this.token = token;
  }

  async listUpdatedSince(since) {
    const url = new URL(`https://api.github.com/repos/${this.source.repo}/issues`);
    url.searchParams.set('state', 'open');
    url.searchParams.set('per_page', '100');
    if (since) url.searchParams.set('since', since);
    const payload = await this.#request(url, { method: 'GET' });
    const rows = Array.isArray(payload) ? payload : [];
    return rows.filter((issue) => !issue.pull_request).map((issue) => ({
      source: 'github',
      externalId: `${this.source.repo}#${issue.number}`,
      title: issue.title ?? `Issue ${issue.number}`,
      body: issue.body ?? '',
      url: issue.html_url ?? null,
      priority: issue.labels?.find((label) => /^P\d/i.test(label.name ?? ''))?.name ?? null,
      iteration: issue.milestone?.title ?? null,
      sourceUpdatedAt: issue.updated_at ?? null
    }));
  }

  async comment(item, body) {
    const number = item.externalId.split('#').at(-1);
    await this.#request(`https://api.github.com/repos/${this.source.repo}/issues/${number}/comments`, {
      method: 'POST',
      body: { body }
    });
  }

  async #request(url, { method, body }) {
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        'user-agent': 'aafe-bot-box'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) throw new Error(`github-http-${response.status}`);
    return response.json();
  }
}

export class TapdSource {
  constructor(source, { fetchImpl, token }) {
    if (!source.workspaceId) throw new Error('tapd-workspace-missing');
    this.source = source;
    this.fetchImpl = fetchImpl;
    this.token = token;
    this.types = (source.entityTypes ?? ['story', 'bug']).filter((type) => type === 'story' || type === 'bug');
  }

  async listUpdatedSince(since) {
    const items = [];
    for (const type of this.types) {
      const resource = type === 'bug' ? 'bugs' : 'stories';
      const url = new URL(`https://api.tapd.cn/${resource}`);
      url.searchParams.set('workspace_id', String(this.source.workspaceId));
      url.searchParams.set('limit', '100');
      url.searchParams.set('order', 'modified desc');
      if (since) url.searchParams.set('modified', `>${since}`);
      const payload = await this.#request(url, { method: 'GET' });
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      for (const row of rows) {
        const entity = row.Story ?? row.Bug ?? row.story ?? row.bug ?? row;
        if (!entity?.id) continue;
        items.push({
          source: 'tapd',
          externalId: `${this.source.workspaceId}:${type}:${entity.id}`,
          title: entity.name ?? entity.title ?? String(entity.id),
          body: entity.description ?? '',
          url: entity.url ?? null,
          priority: entity.priority ?? null,
          iteration: entity.iteration_id ? String(entity.iteration_id) : null,
          sourceUpdatedAt: normalizeTapdTime(entity.modified)
        });
      }
    }
    return items;
  }

  async comment(item, body) {
    const [, type, entryId] = item.externalId.split(':');
    await this.#request('https://api.tapd.cn/comments', {
      method: 'POST',
      body: {
        workspace_id: this.source.workspaceId,
        entry_id: entryId,
        entry_type: type === 'bug' ? 'bug' : 'stories',
        description: body,
        author: 'bot-box'
      }
    });
  }

  async #request(url, { method, body }) {
    const authorization = this.source.apiUser
      ? `Basic ${Buffer.from(`${this.source.apiUser}:${this.token}`).toString('base64')}`
      : `Bearer ${this.token}`;
    const response = await this.fetchImpl(url, {
      method,
      headers: { authorization, 'content-type': 'application/json', accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) throw new Error(`tapd-http-${response.status}`);
    const payload = await response.json();
    if (payload && Object.hasOwn(payload, 'status') && payload.status !== 1) throw new Error('tapd-request-failed');
    return payload;
  }
}

export class GitCodeSource {
  constructor(source, { fetchImpl, token }) {
    if (!source.project) throw new Error('gitcode-project-missing');
    this.source = source;
    this.fetchImpl = fetchImpl;
    this.token = token;
    this.origin = String(source.host ?? 'https://git.woa.com').replace(/\/$/, '');
  }

  async listUpdatedSince(since) {
    const project = encodeURIComponent(this.source.project);
    const url = new URL(`${this.origin}/api/v3/projects/${project}/issues`);
    url.searchParams.set('state', 'opened');
    url.searchParams.set('per_page', '100');
    if (since) url.searchParams.set('updated_after', since);
    const payload = await this.#request(url, { method: 'GET' });
    const rows = Array.isArray(payload) ? payload : [];
    return rows.map((issue) => {
      const iid = issue.iid ?? issue.id;
      return {
        source: 'gitcode',
        externalId: `${this.source.project}#${iid}`,
        title: issue.title ?? `Issue ${iid}`,
        body: issue.description ?? '',
        url: issue.web_url ?? `${this.origin}/${this.source.project}/issues/${iid}`,
        priority: Array.isArray(issue.labels) ? (issue.labels.find((label) => /^P\d/i.test(String(label))) ?? null) : null,
        iteration: issue.milestone?.title ?? null,
        sourceUpdatedAt: issue.updated_at ?? null
      };
    });
  }

  async comment(item, body) {
    const iid = item.externalId.split('#').at(-1);
    const project = encodeURIComponent(this.source.project);
    await this.#request(`${this.origin}/api/v3/projects/${project}/issues/${iid}/notes`, {
      method: 'POST',
      body: { body }
    });
  }

  async #request(url, { method, body }) {
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        'PRIVATE-TOKEN': this.token,
        'content-type': 'application/json',
        accept: 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) throw new Error(`gitcode-http-${response.status}`);
    return response.json();
  }
}

function normalizeTapdTime(value) {
  if (!value) return null;
  return String(value).trim().replace(' ', 'T');
}
