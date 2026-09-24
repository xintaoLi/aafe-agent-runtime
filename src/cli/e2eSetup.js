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
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { detectProject } from './detect.js';
import { DEFAULT_E2E_CONFIG, loadE2eConfig, readProjectConfig, NEED_BASE_URL_PROMPT } from '../testing/e2e/config.js';
import { detectPlaywright } from '../testing/e2e/runner.js';
import { captureAuthState, storageStateLooksValid, NEED_AUTH_PROMPT } from '../testing/e2e/auth.js';
import { withE2eConfigRoots } from '../testing/e2e/configContext.js';
import { parsePlatformArgs } from './platform.js';
import { startE2eDevServer } from '../testing/e2e/devServer.js';

export const PLAYWRIGHT_PACKAGES = Object.freeze(['playwright', '@playwright/test']);

export async function inspectPlaywrightSetup(root) {
  const pkg = await readJson(path.join(root, 'package.json'));
  const declared = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
    ...(pkg.optionalDependencies ?? {})
  };
  const declaredNames = PLAYWRIGHT_PACKAGES.filter((name) => declared[name]);
  const resolved = detectPlaywright(root);
  return {
    declared: declaredNames,
    resolved: resolved?.id ?? null,
    installed: Boolean(resolved),
    missing: !resolved
  };
}

export function buildPlaywrightInstallCommand(packageManager = 'npm') {
  if (packageManager === 'pnpm') {
    return { bin: 'pnpm', args: ['add', '-D', ...PLAYWRIGHT_PACKAGES] };
  }
  if (packageManager === 'yarn') {
    return { bin: 'yarn', args: ['add', '-D', ...PLAYWRIGHT_PACKAGES] };
  }
  if (packageManager === 'bun') {
    return { bin: 'bun', args: ['add', '-D', ...PLAYWRIGHT_PACKAGES] };
  }
  return { bin: 'npm', args: ['install', '-D', ...PLAYWRIGHT_PACKAGES] };
}

export async function installPlaywrightDeps(root, {
  packageManager = 'npm',
  browsers = true,
  dryRun = false
} = {}) {
  const add = buildPlaywrightInstallCommand(packageManager);
  const browser = { bin: 'npx', args: ['playwright', 'install', 'chromium'] };
  if (dryRun) {
    return { dryRun: true, commands: [add, browser] };
  }
  await runCommand(add.bin, add.args, { cwd: root });
  if (browsers) await runCommand(browser.bin, browser.args, { cwd: root });
  return { dryRun: false, installed: true, commands: [add, ...(browsers ? [browser] : [])] };
}

export async function patchE2eConfig(root, patch = {}) {
  const config = await readProjectConfig(root);
  config.e2e = { ...DEFAULT_E2E_CONFIG, ...(config.e2e ?? {}), ...patch };
  await mkdir(path.join(root, '.aafe'), { recursive: true });
  await writeFile(path.join(root, '.aafe/config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return config.e2e;
}

export async function ensurePlaywrightInstalled(root, { yes = false, dryRun = false, packageManager } = {}) {
  const setup = await inspectPlaywrightSetup(root);
  if (!setup.missing) return { ...setup, action: 'already-installed' };
  const manager = packageManager ?? (await detectProject(root)).packageManager;
  if (!yes) return { ...setup, action: 'missing', packageManager: manager };
  const installed = await installPlaywrightDeps(root, { packageManager: manager, dryRun });
  return { ...setup, action: dryRun ? 'would-install' : 'installed', packageManager: manager, installed };
}

export async function runE2eSetupCommand(root, args = []) {
  return withE2eConfigRoots(root, args, () => runE2eSetupWithConfig(root, args));
}

async function runE2eSetupWithConfig(root, args = []) {
  const { subcommand, options } = parseE2eSetupArgs(args);
  if (subcommand === 'status') {
    const setup = await inspectPlaywrightSetup(root);
    const e2e = await loadE2eConfig(root);
    const authValid = await storageStateLooksValid(e2e.authStatePath);
    const payload = {
      command: 'aafe e2e status',
      enabled: e2e.enabled,
      playwright: setup,
      auth: {
        mode: e2e.authMode,
        statePath: e2e.authStatePath,
        stateValid: authValid
      },
      enableWith: 'aafe e2e enable',
      captureAuthWith: 'aafe e2e auth --base-url=<url>'
    };
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }

  if (subcommand === 'disable') {
    const e2e = await patchE2eConfig(root, { enabled: false });
    const payload = { command: 'aafe e2e disable', enabled: e2e.enabled };
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }

  if (subcommand === 'install') {
    const result = await ensurePlaywrightInstalled(root, {
      yes: options.yes || options.installPlaywright,
      dryRun: options.dryRun
    });
    if (result.action === 'missing') {
      console.error('未检测到 playwright。加上 --yes 安装：`aafe e2e install --yes`。');
      process.exitCode = 3;
    }
    console.log(JSON.stringify({ command: 'aafe e2e install', ...result }, null, 2));
    return result;
  }

  if (subcommand === 'auth') {
    return runE2eAuthCommand(root, options.rest ?? []);
  }

  const e2e = await patchE2eConfig(root, { enabled: true });
  let playwright = await ensurePlaywrightInstalled(root, {
    yes: options.yes || options.installPlaywright,
    dryRun: options.dryRun
  });
  if (playwright.action === 'missing' && process.stdin.isTTY && !options.yes) {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question('Playwright is not installed. Install playwright + @playwright/test and Chromium? (Y/n): ')).trim() || 'Y';
      if (!/^n/i.test(answer)) {
        playwright = await ensurePlaywrightInstalled(root, { yes: true, dryRun: options.dryRun });
      }
    } finally {
      rl.close();
    }
  }
  if (playwright.action === 'missing') {
    console.error('E2E 已启用，但未检测到 playwright / @playwright/test。');
    console.error('安装：`aafe e2e install --yes`，或 `npm install -D playwright @playwright/test` 后 `npx playwright install chromium`。');
  }
  const payload = { command: 'aafe e2e enable', enabled: e2e.enabled, playwright };
  console.log(JSON.stringify(payload, null, 2));
  return payload;
}

export function parseE2eSetupArgs(args = []) {
  const known = new Set(['enable', 'disable', 'status', 'install', 'auth']);
  const subcommand = known.has(args[0]) ? args[0] : 'status';
  const rest = known.has(args[0]) ? args.slice(1) : args;
  return {
    subcommand,
    options: {
      yes: rest.includes('--yes') || rest.includes('-y'),
      dryRun: rest.includes('--dry-run'),
      installPlaywright: rest.includes('--install-playwright'),
      rest
    }
  };
}

async function runE2eAuthCommand(root, args = []) {
  const parsed = parsePlatformArgs(args);
  const e2e = await loadE2eConfig(root, null, {
    baseUrl: parsed.baseUrl,
    urlRole: parsed.urlRole,
    authMode: parsed.authMode || 'headed',
    authEnv: parsed.authEnv,
    storageState: parsed.storageState
  });
  if (!e2e.baseUrlConfigured) {
    console.error(NEED_BASE_URL_PROMPT);
    process.exitCode = 3;
    return { command: 'aafe e2e auth', needInput: 'baseUrl', prompt: NEED_BASE_URL_PROMPT, persistBaseUrl: false };
  }
  const setup = await inspectPlaywrightSetup(root);
  if (setup.missing) {
    console.error('未检测到 playwright。请先 `aafe e2e install --yes`。');
    process.exitCode = 3;
    return { command: 'aafe e2e auth', blocked: true, reason: 'playwright-not-installed' };
  }
  const captureMode = e2e.authMode === 'auto' || e2e.authMode === 'reuse-or-auto' ? 'auto' : 'headed';
  if (captureMode === 'headed' && !process.stdin.isTTY) {
    console.error(NEED_AUTH_PROMPT);
    process.exitCode = 3;
    return { command: 'aafe e2e auth', needInput: 'auth', prompt: NEED_AUTH_PROMPT, persistBaseUrl: false };
  }
  let devServer;
  try {
    devServer = await startE2eDevServer(e2e);
    const captured = await captureAuthState({ config: e2e, mode: captureMode });
    if (captured.needInput) {
      console.error(captured.prompt);
      process.exitCode = 3;
      return { command: 'aafe e2e auth', needInput: 'auth', prompt: captured.prompt, persistBaseUrl: false };
    }
    const payload = {
      command: 'aafe e2e auth',
      mode: captureMode,
      statePath: captured.storageState,
      persistBaseUrl: false,
      next: 'aafe test --run --base-url=<url> --auth-mode=reuse'
    };
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`采集认证失败：${message}`);
    process.exitCode = 2;
    return { command: 'aafe e2e auth', status: 'failed', reason: message };
  } finally {
    await devServer?.stop();
  }
}

function runCommand(bin, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: 'inherit', cwd });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${bin} ${args.join(' ')} failed with exit code ${code}`));
    });
  });
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return {};
  }
}
