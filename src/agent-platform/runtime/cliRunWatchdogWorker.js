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

const parentPid = process.ppid;
let pid = 0;
let stallTimeoutMs = 0;
let lastProgressAt = Date.now();
let seenEvent = false;
let stopped = false;
let timer = null;

process.on('message', (message) => {
  if (stopped || !message) return;
  if (message.type === 'init') {
    pid = Number(message.pid);
    stallTimeoutMs = Number(message.stallTimeoutMs);
    const pollMs = Number(message.pollMs) > 0 ? Number(message.pollMs) : 1000;
    lastProgressAt = Date.now();
    timer = setInterval(check, pollMs);
    return;
  }
  if (message.type === 'close') {
    shutdown();
    return;
  }
  if (message.type === 'mark') {
    seenEvent = true;
    if (message.progress) lastProgressAt = Date.now();
  }
});

function check() {
  if (stopped) return;
  if (!parentAlive()) {
    shutdown();
    return;
  }
  if (!seenEvent || Date.now() - lastProgressAt < stallTimeoutMs) return;
  stopped = true;
  if (timer) clearInterval(timer);
  try { process.send?.({ type: 'stall' }); } catch { /* parent already gone */ }
  signal(pid, 'SIGTERM');
  setTimeout(() => {
    signal(pid, 'SIGKILL');
    process.exit(0);
  }, 2000);
}

function parentAlive() {
  if (process.ppid !== parentPid) return false;
  try {
    process.kill(parentPid, 0);
    return true;
  } catch {
    return false;
  }
}

function shutdown() {
  stopped = true;
  if (timer) clearInterval(timer);
  process.exit(0);
}

function signal(target, name) {
  if (!Number.isInteger(target) || target <= 1) return;
  try {
    process.kill(-target, name);
  } catch (error) {
    if (error?.code === 'ESRCH') return;
    try { process.kill(target, name); } catch { /* already gone */ }
  }
}
