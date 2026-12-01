/*
 * Tencent is pleased to support the open source community by making
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) available.
 * Copyright (C) 2021 THL A29 Limited, a Tencent company.  All rights reserved.
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) is licensed under the MIT License.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RepositoryAnalyzer } from '../../src/static-analysis/analyzers/repository.js';
import { partitionModules } from '../../src/static-analysis/modules/partition.js';
import { resolveAnalyzeConfig } from '../../src/static-analysis/types/config.js';

test('DEFAULT_EXCLUDE includes babelcache and other cache dirs', () => {
  const config = resolveAnalyzeConfig('/tmp/project', {});
  assert.ok(config.exclude.includes('.babelcache'));
  assert.ok(config.exclude.includes('.cache'));
  assert.ok(config.exclude.includes('.turbo'));
});

test('repository walk skips dot-cache dirs so src is scanned', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aafe-analyze-'));
  await mkdir(path.join(root, '.babelcache'), { recursive: true });
  await writeFile(path.join(root, '.babelcache', 'chunk.json.gz'), 'x'.repeat(100));
  await mkdir(path.join(root, 'src', 'views'), { recursive: true });
  await writeFile(path.join(root, 'src', 'views', 'demo.vue'), '<template><div /></template>\n');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', private: true }));

  const analyzer = new RepositoryAnalyzer();
  const result = await analyzer.analyze({}, {
    config: resolveAnalyzeConfig(root, { analyze: { maxFiles: 50 } }),
    cache: { fileHashes: new Map() },
  });
  const paths = result.data.files.map((file) => file.path);
  assert.equal(paths.some((item) => item.includes('.babelcache')), false);
  assert.ok(paths.includes('src/views/demo.vue'));
});

test('partitionModules can build directory modules from visited source files', () => {
  const modules = partitionModules({
    routes: [],
    visited: [
      'packages/web-v2/src/views/manage-v2/log-collection/bkdata-select-dialog.tsx',
      'packages/web-v2/src/views/manage-v2/log-collection/index.tsx',
    ],
    nodes: {},
    edges: [],
  });
  assert.ok(modules.length > 0);
  assert.ok(modules.some((mod) => mod.id.includes('packages-web-v2') || mod.id.includes('manage')));
});
