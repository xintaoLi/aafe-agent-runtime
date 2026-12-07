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

import { access, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseSourceFile } from '../ast/parseFile.js';
import { extractFromParsedFile } from '../ast/extractors.js';
import { ModuleResolver } from '../resolve/ModuleResolver.js';
import { joinRoutePath, looksLikeComponentFile } from './normalize.js';

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'coverage', 'out']);

/**
 * Resolve routes by walking imports from entry files + framework file-based routes.
 */
export async function resolveRoutesFromEntries(root, entryDiscovery, options = {}) {
  const maxDepth = options.maxDepth ?? 40;
  const maxFiles = options.maxAstFiles ?? 400;
  const framework = entryDiscovery.frameworkHint;
  const entryRoots = Array.isArray(options.entryRoots) && options.entryRoots.length > 0
    ? options.entryRoots
    : Array.isArray(entryDiscovery.entryRoots) && entryDiscovery.entryRoots.length > 0
      ? entryDiscovery.entryRoots
      : ['.'];
  // Aliased imports (`@/views/Foo`) are the normal way a frontend project
  // wires its routes; following only relative paths would stop the BFS at the
  // first alias and report most of the app as unreachable.
  const resolver = options.resolver ?? await new ModuleResolver(root, { entryRoots }).load();
  const graph = {
    nodes: {},
    edges: [],
    routes: [],
    warnings: [],
    visited: []
  };

  const queue = [];
  // Route modules are authoritative and must not lose the traversal race to
  // a large application's general import graph. In sizeable Vue apps the
  // max-files budget can otherwise be exhausted before src/router/** is
  // reached, leaving only incidental strings that look like routes.
  const routeEntries = await collectRouteEntryFiles(root, entryRoots);
  for (const file of routeEntries) queue.push({ file, depth: 0, from: null });
  for (const entry of entryDiscovery.entries ?? []) {
    if (!entry.exists && entry.kind === 'candidate') continue;
    const file = entry.file;
    if (await fileExists(path.join(root, file))) {
      queue.push({ file, depth: 0, from: null });
    }
  }

  while (queue.length && graph.visited.length < maxFiles) {
    const current = queue.shift();
    if (!current || current.depth > maxDepth) continue;
    if (graph.nodes[current.file]) continue;

    const absolute = path.join(root, current.file);
    const content = await safeRead(absolute);
    if (!content) {
      graph.nodes[current.file] = { file: current.file, missing: true };
      continue;
    }

    const parsed = parseSourceFile(current.file, content);
    const extracted = extractFromParsedFile(current.file, parsed, content);
    graph.nodes[current.file] = {
      file: current.file,
      imports: extracted.imports,
      exports: extracted.exports,
      calls: unique(extracted.calls).slice(0, 40),
      frameworkSignals: unique(extracted.frameworkSignals),
      dataHints: unique(extracted.dataHints).slice(0, 40),
      components: extracted.components.slice(0, 20),
      routePaths: unique(extracted.routePaths),
      routeObjects: extracted.routeObjects,
      routeTrees: extracted.routeTrees,
      namedRouteArrays: extracted.namedRouteArrays,
      resolvedImports: {},
      warnings: extracted.warnings
    };
    graph.visited.push(current.file);
    graph.warnings.push(...extracted.warnings);

    const follow = new Set();
    for (const item of extracted.imports) {
      if (item.source) follow.add(item.source);
    }
    for (const route of extracted.routeObjects ?? []) {
      if (route.importSource) follow.add(route.importSource);
    }

    for (const specifier of follow) {
      const resolved = await resolver.resolve(current.file, specifier);
      if (!resolved) continue;
      const node = graph.nodes[current.file];
      node.resolvedImports[specifier] = resolved;
      for (const item of extracted.imports) {
        if (item.source !== specifier) continue;
        for (const local of item.locals ?? []) node.resolvedImports[local] = resolved;
      }
      if (graph.nodes[resolved]) {
        graph.edges.push({ from: current.file, to: resolved, kind: 'import' });
        continue;
      }
      queue.push({ file: resolved, depth: current.depth + 1, from: current.file });
    }

    if (current.from) {
      graph.edges.push({ from: current.from, to: current.file, kind: 'import' });
    }
  }

  stitchImportedChildren(graph);
  await emitJoinedRoutes(graph, resolver);

  const fileRoutes = await collectFileBasedRoutes(root, framework, entryRoots);
  for (const route of fileRoutes) graph.routes.push(route);

  graph.routes = uniqueBy(graph.routes, (item) => `${item.path}|${item.file}|${item.component ?? ''}`);
  return graph;
}

async function collectRouteEntryFiles(root, entryRoots = ['.']) {
  const files = [];
  const routeSubDirs = ['src/router', 'src/app/router', 'src/routes', 'src/app/routes', 'router', 'routes'];
  for (const entryRoot of entryRoots) {
    for (const sub of routeSubDirs) {
      const base = entryRoot === '.' ? sub : path.posix.join(entryRoot, sub);
      const absolute = path.join(root, base);
      if (!(await isDirectory(absolute))) continue;
      for (const file of await walkFiles(absolute, 200)) {
        if (!/\.(?:[cm]?[jt]sx?|vue)$/.test(file)) continue;
        files.push(normalize(path.relative(root, file)));
      }
    }
  }
  return unique(files);
}

function stitchImportedChildren(graph) {
  const treesOf = (file) => graph.nodes[file]?.routeTrees ?? [];
  for (const file of graph.visited ?? []) {
    const node = graph.nodes[file];
    if (!node) continue;
    const resolveTree = (tree) => {
      if (tree.childrenRef) {
        const target = node.resolvedImports?.[tree.childrenRef];
        if (target && treesOf(target).length) {
          tree.children = rebaseRouteTrees(treesOf(target), tree.path || '');
          tree.childrenRef = '';
          if (graph.nodes[target]) graph.nodes[target].nestedRouteSource = true;
        }
      }
      for (const child of tree.children ?? []) resolveTree(child);
    };
    for (const tree of node.routeTrees ?? []) resolveTree(tree);
  }
}

function rebaseRouteTrees(trees, parentPath) {
  return (trees ?? []).map((tree) => {
    const path = joinRoutePath(parentPath, tree.rawPath || (String(tree.path || '').startsWith('/') ? '' : tree.path) || '');
    return {
      ...tree,
      path,
      children: rebaseRouteTrees(tree.children, path)
    };
  });
}

async function emitJoinedRoutes(graph, resolver) {
  const emit = async (tree, file) => {
    if (tree.path && (tree.path.startsWith('/') || /^https?:\/\//i.test(tree.path))) {
      let component = tree.component || '';
      const spec = tree.importSource || (looksLikeComponentFile(tree.component) ? tree.component : '');
      if (spec && resolver) {
        const resolved = await resolver.resolve(file, spec);
        if (resolved) component = resolved;
      }
      graph.routes.push({
        path: tree.path,
        file,
        component,
        name: tree.name || '',
        source: 'ast'
      });
    }
    for (const child of tree.children ?? []) await emit(child, file);
  };
  for (const file of graph.visited ?? []) {
    const node = graph.nodes[file];
    if (node?.nestedRouteSource) continue;
    for (const tree of node?.routeTrees ?? []) await emit(tree, file);
    // Some projects expose route arrays through factory functions. The AST
    // extractor still finds their literal paths even when it cannot build a
    // route tree. Only accept this fallback from explicit router directories.
    if ((node?.routeTrees ?? []).length === 0 && /(^|\/)(?:router|routes)\//.test(file)) {
      for (const routePath of node?.routePaths ?? []) {
        if (!String(routePath).startsWith('/')) continue;
        graph.routes.push({ path: routePath, file, component: '', name: '', source: 'ast-path' });
      }
    }
  }
}

async function collectFileBasedRoutes(root, framework, entryRoots = ['.']) {
  const routes = [];
  // Only frameworks with an actual file-system routing convention may infer
  // URLs from files. Vue/React projects normally declare routes explicitly;
  // treating src/views/** as pages turns component paths into bogus URLs.
  const subBases = framework === 'next'
    ? ['app', 'pages', 'src/pages']
    : framework === 'nuxt'
      ? ['pages']
      : [];
  const bases = [];
  for (const entryRoot of entryRoots) {
    for (const sub of subBases) {
      bases.push(entryRoot === '.' ? sub : path.posix.join(entryRoot, sub));
    }
  }
  if (bases.length > 0) {
    for (const base of bases) {
      const abs = path.join(root, base);
      if (!(await isDirectory(abs))) continue;
      const files = await walkFiles(abs, 800);
      for (const absolute of files) {
        const rel = normalize(path.relative(root, absolute));
        const ext = path.extname(rel).toLowerCase();
        if (!['.js', '.jsx', '.ts', '.tsx', '.vue'].includes(ext)) continue;
        if (framework === 'next' && base.startsWith('app') && !/\/page\.(js|jsx|ts|tsx)$/.test(rel) && !/(^|\/)page\.(js|jsx|ts|tsx)$/.test(rel)) {
          if (!rel.includes('/pages/') && !rel.startsWith('pages/')) continue;
        }
        routes.push({
          path: inferRoutePath(rel),
          file: rel,
          component: rel,
          name: path.basename(rel, ext),
          source: 'file'
        });
      }
    }
  }
  return routes;
}

function inferRoutePath(file) {
  const withoutExt = file.replace(/\.[^.]+$/, '');
  let routeRoot = withoutExt
    .replace(/^.*\/(pages|views)\//, '/')
    .replace(/^(pages|views)\//, '/')
    .replace(/^.*\/app\//, '/')
    .replace(/^app\//, '/');
  routeRoot = routeRoot
    .replace(/\/page$/, '/')
    .replace(/\/index$/, '/')
    .replace(/\/_app$/, '/')
    .replace(/\/layout$/, '/')
    .replace(/\[\[\.\.\.(.+?)\]\]/g, ':$1*')
    .replace(/\[\.\.\.(.+?)\]/g, ':$1*')
    .replace(/\[(.+?)\]/g, ':$1')
    .replace(/\/+/g, '/');
  if (!routeRoot.startsWith('/')) routeRoot = `/${routeRoot}`;
  return routeRoot || '/';
}

async function walkFiles(dir, limit) {
  const results = [];
  async function walk(current) {
    if (results.length >= limit) return;
    let entries = [];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= limit) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        await walk(full);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  }
  await walk(dir);
  return results;
}

async function isDirectory(filePath) {
  try {
    return (await stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function safeRead(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

function normalize(value) {
  return value.split(path.sep).join('/');
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function uniqueBy(items, getKey) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const key = getKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}
