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

const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 120_000;
const DEFAULT_STALL_TIMEOUT_MS = 5 * 60_000;

export function resolveCliRunTimeouts(settings = {}, options = {}, fallbackMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const requestTimeoutMs = positive(settings.timeoutMs ?? options.timeoutMs, fallbackMs);
  return {
    requestTimeoutMs,
    firstEventTimeoutMs: positive(
      settings.firstEventTimeoutMs ?? options.firstEventTimeoutMs,
      Math.min(requestTimeoutMs, DEFAULT_FIRST_EVENT_TIMEOUT_MS)
    ),
    stallTimeoutMs: positive(
      settings.stallTimeoutMs ?? options.stallTimeoutMs,
      Math.min(Math.max(requestTimeoutMs, DEFAULT_STALL_TIMEOUT_MS), DEFAULT_STALL_TIMEOUT_MS)
    ),
    hardTimeoutMs: nullablePositive(settings.hardTimeoutMs ?? options.hardTimeoutMs)
  };
}

export function createCliRunWatchdog({
  provider,
  reasonPrefix = provider,
  timeouts,
  emit = () => {},
  stop,
  now = () => Date.now()
} = {}) {
  const startedAt = now();
  let lastEventAt = startedAt;
  let lastProgressAt = startedAt;
  let seenEvent = false;
  let closed = false;
  let timer = null;
  let requestWarned = false;

  function start() {
    notify('process.started', { startedAt, timeouts });
    schedule();
  }

  function markEvent(type = 'event', { progress = false } = {}) {
    seenEvent = true;
    lastEventAt = now();
    if (progress) lastProgressAt = lastEventAt;
    notify('heartbeat', { eventType: type, progress, ...snapshot() });
  }

  function close() {
    closed = true;
    if (timer) clearTimeout(timer);
  }

  function snapshot() {
    const current = now();
    return {
      startedAt,
      lastEventAt,
      lastProgressAt,
      elapsedMs: current - startedAt,
      idleEventMs: current - lastEventAt,
      idleProgressMs: current - lastProgressAt
    };
  }

  function schedule() {
    if (closed) return;
    if (timer) clearTimeout(timer);
    const nextDelay = Math.max(10, Math.min(
      timeouts.firstEventTimeoutMs,
      timeouts.requestTimeoutMs,
      timeouts.stallTimeoutMs,
      timeouts.hardTimeoutMs ?? Number.POSITIVE_INFINITY
    ));
    timer = setTimeout(check, nextDelay);
  }

  function check() {
    if (closed) return;
    const state = snapshot();
    if (!seenEvent && state.elapsedMs >= timeouts.firstEventTimeoutMs) {
      timeout('first-event-timeout', `${reasonPrefix}-first-event-timeout`, state);
      return;
    }
    if (timeouts.hardTimeoutMs && state.elapsedMs >= timeouts.hardTimeoutMs) {
      timeout('hard-timeout', `${reasonPrefix}-hard-timeout`, state);
      return;
    }
    if (!requestWarned && state.elapsedMs >= timeouts.requestTimeoutMs) {
      requestWarned = true;
      notify('timeout.warning', { kind: 'request-budget', action: 'continue-monitoring', ...state });
    }
    if (seenEvent && state.idleProgressMs >= timeouts.stallTimeoutMs) {
      timeout('stall-timeout', `${reasonPrefix}-stall-timeout`, state);
      return;
    }
    schedule();
  }

  function timeout(kind, reason, state) {
    notify('timeout', { kind, reason, ...state });
    stop(reason);
  }

  function notify(suffix, payload) {
    try {
      const result = emit(`${provider}.${suffix}`, payload);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // Watchdog telemetry must never change execution state.
    }
  }

  return { start, markEvent, close, snapshot };
}

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function nullablePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}
