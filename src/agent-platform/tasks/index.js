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

export { TaskManager, buildTaskPrompt, compactTaskContext, composeExecutionPrompt } from './TaskManager.js';
export {
  buildRepoAuthPromptSection,
  resolveWorkspaceRepoAuth,
  resolveWorkspaceRepoEnv,
  workspaceConfigDirs
} from './workspaceRepoEnv.js';
export { TaskScheduler } from './TaskScheduler.js';
export { TaskStore, createTaskId } from './TaskStore.js';
export { compileTaskMemory, taskMemoryToRecords } from './TaskStateCompiler.js';
export { retrieveContextMemories, scoreMemory } from './MemoryRetriever.js';
export { runProgressiveCompaction } from './ProgressiveCompactor.js';
export { compressDeterministic } from './DeterministicCompressor.js';
export { TASK_SNAPSHOT_SCHEMA_VERSION, createTaskSnapshot, applyTaskSnapshotPatch } from './TaskSnapshot.js';
export { TASK_STORE_METHODS, assertTaskStoreContract } from './TaskStoreContract.js';
export { SqliteTaskStore, migrateTaskStore } from './SqliteTaskStore.js';
export {
  parseTapdAssociation,
  resolveEffectiveTapd,
  buildTapdPromptSection,
  isTapdAssociatedBranch,
  isPlatformTaskIdBranch
} from './tapdPolicy.js';
export {
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  isTaskStatus,
  isTerminalTaskStatus,
  canTransitionTask,
  assertTaskTransition
} from './TaskState.js';

import { TaskManager } from './TaskManager.js';

export function createTaskManager(options = {}) {
  return new TaskManager(options);
}

export async function initializeTaskManager(options = {}) {
  const manager = new TaskManager(options);
  const recovered = await manager.initialize(options);
  return { manager, recovered };
}
