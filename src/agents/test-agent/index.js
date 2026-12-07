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

import { agentPartial, agentSkipped, agentSuccess } from '../../agent-platform/protocol/response.js';
import { detectTestRunners } from '../../testing/runnerDetect.js';
import { collectDiffFacts } from '../../static-analysis/git/DiffFacts.js';
import { buildTestPlan } from './plan.js';
import { generateTests } from './generate.js';

/**
 * A3 — Test Agent (unit/integration test planning & skeleton generation).
 * All browser E2E runtime, Mock data, and E2E test cases have been consolidated
 * into standalone external `bklog-e2e`.
 */
export class TestAgent {
  id = 'test-agent';
  version = '1.0.0';

  constructor({ knowledge = null } = {}) {
    this.knowledge = knowledge;
  }

  async run(request) {
    const root = request.context?.root ?? process.cwd();
    const knowledge = request.context?.knowledge ?? this.knowledge;
    const runners = await detectTestRunners(root);

    switch (request.capability) {
      case 'test-planning':
        return this.#plan(request, root, knowledge, runners);
      case 'test-generation':
        return this.#generate(request, root, knowledge, runners);
      case 'e2e-execution':
        return agentSkipped('e2e-delegated-to-bklog-e2e', {
          result: {
            delegatedTo: 'bklog-e2e',
            commands: ['bklog-e2e mock', 'bklog-e2e impact', 'bklog-e2e smoke', 'bklog-e2e doctor'],
            reason: 'aafe-agent-runtime 已移除内置 E2E 运行时，请统一使用独立仓库工具 bklog-e2e 执行。'
          }
        });
      default:
        return agentSkipped(`unsupported-capability:${request.capability}`);
    }
  }

  async #plan(request, root, knowledge, runners) {
    const task = request.context?.task ?? {};
    const scenario = request.input?.scenario ?? task.scenario ?? 'changes';
    const impact = pickImpact(request);

    if (!impact) {
      return agentSkipped('no-impact-report-to-plan-tests-from', {
        nextActions: [{ capability: 'requirement-impact', reason: 'test planning is scoped by the impact report' }]
      });
    }

    const started = Date.now();
    const diff = await collectDiffFacts(root, task.diffRef ?? request.input?.diffRef ?? null);
    const changedFiles = (diff.files ?? []).map((file) => file.path);

    const plan = await buildTestPlan({
      impact,
      knowledge,
      requirement: request.input?.requirement ?? task.requirement ?? task.goal ?? '',
      runners,
      scenario,
      changedFiles
    });
    plan.scenario = scenario;

    const response = {
      metrics: { duration: Date.now() - started },
      evidence: plan.evidence,
      nextActions: plan.scenarios.length > 0
        ? [{ capability: 'test-generation', reason: 'turn the plan into runnable unit skeletons' }]
        : []
    };

    if (plan.scenarios.length === 0) {
      return agentPartial(plan, 'impact report yielded no testable artifact', response);
    }
    return agentSuccess(plan, response);
  }

  async #generate(request, root, knowledge, runners) {
    const plan = pickPlan(request)
      ?? (await this.#plan(request, root, knowledge, runners)).result;
    if (plan?.blocked) {
      return agentPartial(plan, plan.error ?? 'blocked', {});
    }
    if (!plan?.scenarios?.length) {
      return agentSkipped('no-test-plan-available', {
        nextActions: [{ capability: 'test-planning', reason: 'generation needs a plan first' }]
      });
    }

    const started = Date.now();
    const files = generateTests(plan, { unitRunner: runners.unit.id });
    const result = {
      planId: plan.id,
      written: [],
      files: files.map((file) => ({
        path: file.path,
        runner: file.runner,
        content: file.content
      }))
    };

    const detected = runners.unit.id;
    const response = { metrics: { duration: Date.now() - started } };
    return detected
      ? agentSuccess(result, response)
      : agentPartial(result, 'no unit test runner detected; defaulted to vitest templates', response);
  }
}

function pickImpact(request) {
  const prior = toEntries(request.context?.priorResults);
  for (const key of ['knowledge-validation', 'requirement-impact', 'change-impact']) {
    const value = prior.get(key)?.result;
    if (key === 'knowledge-validation' && value?.trustedImpact) return value.trustedImpact;
    if (key !== 'knowledge-validation' && value) return value;
  }
  return request.input?.impact ?? null;
}

function pickPlan(request) {
  return request.input?.plan ?? toEntries(request.context?.priorResults).get('test-planning')?.result ?? null;
}

function toEntries(priorResults) {
  if (!priorResults) return new Map();
  return priorResults instanceof Map ? priorResults : new Map(Object.entries(priorResults));
}
