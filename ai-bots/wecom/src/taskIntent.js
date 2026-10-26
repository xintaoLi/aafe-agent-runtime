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

/**
 * Routing rules for a task message. A quoted conversation is settled by the
 * caller before this prompt runs; everything else is an LLM decision, and only
 * after that decision does the bot load the chosen task and execute.
 */
export const TASK_INTENT_RULES = [
  'First decide whether this message continues an existing task. Do not implement it and do not load a repository.',
  '1. Quoted conversation: if the user quoted one conversation, or the quote/text names one task id, action=continue on that exact id and continuation="quoted". This case is unambiguous.',
  '2. Continue, however it is phrased: if the message means proceed, take the next step, or carry out the existing plan, action=continue on latestTaskId when that is the task just finished. continuation="last". Do not open a new task.',
  '3. Other descriptions: continue only when the text clearly extends one candidate; otherwise action=create. Ask only when two candidates are equally plausible.',
  'Multiple blocked tasks do NOT automatically require asking for an ID.'
].join('\n');
