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

import { parseWeComUnknownMessage } from './media.js';

/**
 * WeCom hands us the quoted message as a content snapshot under `body.quote`
 * and never its msgid, so a reference can only be followed by reading what the
 * quote says. That is enough here: every task reply the bot sends carries its
 * Task ID in the footer, so quoting one of them yields the id verbatim.
 */

const MEDIA_LABEL = Object.freeze({
  image: '图片',
  file: '文件',
  video: '视频',
  voice: '语音'
});

/**
 * Anchored to the generated shape (`task-` + 14 digits + 8 hex) rather than the
 * loose id pattern the command parser accepts, because this one runs over free
 * text where `[Tt][A-Za-z0-9._-]{1,127}` would match most words.
 */
const TASK_ID_IN_TEXT = /\btask-(?:\d{14}|wecom-[0-9a-f]{16})-[0-9a-f]{8}\b/i;
const TASK_ID_IN_TEXT_ALL = /\btask-(?:\d{14}|wecom-[0-9a-f]{16})-[0-9a-f]{8}\b/gi;

/**
 * The 8-hex tail of a Task ID, which is what people actually retype after
 * reading a footer on a phone. All-digit runs are skipped because a date or a
 * ticket number looks identical, and the caller still has to find exactly one
 * task ending in it before the reference counts.
 */
const TASK_SUFFIX_IN_TEXT = /(?<![0-9a-z_-])#?([0-9a-f]{8})(?![0-9a-z_-])/gi;
const UNAVAILABLE_QUOTE = /^\s*[\[【]?(?:该消息类型)?(?:暂不|不)(?:能|可)(?:展示|显示|解析)[\]】]?\s*$/i;

/**
 * @returns {{ present: boolean, unavailable: boolean, msgtype: string|null, text: string, note: string|null, assets: object[] }}
 */
export function parseWeComQuote(frame = {}) {
  const quote = frame?.body?.quote;
  if (!quote || typeof quote !== 'object') {
    return { present: false, unavailable: false, msgtype: null, text: '', note: null, assets: [] };
  }
  const msgtype = nonEmpty(quote.msgtype);
  const rawText = quoteText(quote);
  const assets = quoteAssets(quote);
  // A merged chat record is rendered by the desktop client, but the AIBot
  // callback currently degrades its quote to a text placeholder. Treating the
  // placeholder as evidence caused the Agent to invent a target from unrelated
  // repository failures. Preserve the fact that a quote exists, but never pass
  // the placeholder itself to intent routing or task creation.
  const unavailable = UNAVAILABLE_QUOTE.test(rawText);
  const text = unavailable ? '' : rawText;
  const messageId = nonEmpty(quote.msgid ?? quote.message_id ?? quote.messageId ?? quote.origin_msgid ?? quote.original_msgid);
  return {
    present: true,
    unavailable,
    msgtype,
    messageId,
    text,
    note: unavailable ? '企微未向机器人提供被引用消息的正文' : quoteNote(msgtype, text, assets),
    assets
  };
}

/**
 * Whether a request can be acted on without reading an unavailable quote.
 * URLs, stack traces/error codes and a concrete multi-clause symptom are
 * standalone evidence; deictic requests such as “分析这里” are not.
 */
export function hasStandaloneAnalysisContext(text) {
  const value = String(text ?? '').trim();
  if (/https?:\/\/\S+/i.test(value)) return true;
  if (/\b(?:error|exception|traceback|enoent|econn\w*|[45]\d\d)\b|报错[:：]|错误码[:：]/i.test(value)) return true;
  return value.length >= 80 && /(?:现象|问题|导致|无法|失败|异常|期望|实际)/.test(value);
}

export function scanTaskId(text) {
  const match = String(text ?? '').match(TASK_ID_IN_TEXT);
  return match ? match[0] : null;
}

/**
 * Partial references, newest first in the order they were written. These are
 * only candidates: a suffix is a reference when one task and no other ends in
 * it, which is a decision for whoever holds the task list.
 *
 * @returns {string[]}
 */
/**
 * Every Task ID in the message, in the order they were typed. One message may
 * point at more than one task, and taking only the first would silently apply
 * the instruction to whichever the user happened to write down first.
 */
export function scanTaskIds(text) {
  const found = [];
  for (const match of String(text ?? '').matchAll(TASK_ID_IN_TEXT_ALL)) {
    const id = match[0].toLowerCase();
    if (!found.includes(id)) found.push(id);
  }
  return found;
}

export function scanTaskSuffixes(text) {
  const found = [];
  for (const match of String(text ?? '').matchAll(TASK_SUFFIX_IN_TEXT)) {
    const suffix = match[1].toLowerCase();
    if (/^\d+$/.test(suffix) || found.includes(suffix)) continue;
    found.push(suffix);
  }
  return found;
}

/**
 * A voice quote arrives already transcribed, and a mixed one is a list, so both
 * reduce to text. Images and files carry no words and only contribute a label.
 */
function quoteText(quote) {
  const parts = [];
  if (quote.text?.content) parts.push(String(quote.text.content));
  if (quote.voice?.content) parts.push(String(quote.voice.content));
  for (const item of quote.mixed?.msg_item ?? []) {
    if (item?.text?.content) parts.push(String(item.text.content));
  }
  // Merged chat records are not included in the SDK's QuoteContent union, but
  // current clients can still place their raw card snapshot under body.quote.
  // Reuse the conservative unknown-message extractor so title, summary, URL
  // and nested text reach the task without protocol credentials.
  if (!parts.length && !['text', 'image', 'mixed', 'voice', 'file', 'video'].includes(String(quote.msgtype ?? ''))) {
    const parsed = parseWeComUnknownMessage({ body: quote });
    if (parsed.text) parts.push(parsed.text);
  }
  return parts.join('\n').trim();
}

function quoteAssets(quote) {
  const assets = [];
  if (quote.image?.url) assets.push(toQuoteAsset('image', quote.image));
  if (quote.file?.url) assets.push(toQuoteAsset('file', quote.file));
  if (quote.video?.url) assets.push(toQuoteAsset('video', quote.video));
  for (const item of quote.mixed?.msg_item ?? quote.mixed?.msgItem ?? []) {
    if (item?.msgtype === 'image' && item.image?.url) assets.push(toQuoteAsset('image', item.image));
    if (item?.msgtype === 'file' && item.file?.url) assets.push(toQuoteAsset('file', item.file));
    if (item?.msgtype === 'video' && item.video?.url) assets.push(toQuoteAsset('video', item.video));
  }
  return assets;
}

function toQuoteAsset(type, value = {}) {
  return {
    type,
    url: value.url,
    aeskey: value.aeskey ?? value.aes_key ?? null,
    filename: value.filename ?? value.name ?? null
  };
}

function quoteNote(msgtype, text, assets = []) {
  if (assets.length) {
    const images = assets.filter((item) => item.type === 'image').length;
    const files = assets.length - images;
    return `引用消息包含${images ? `${images}张图片` : ''}${images && files ? '、' : ''}${files ? `${files}个文件` : ''}`;
  }
  const label = MEDIA_LABEL[msgtype];
  if (label && !text) return `引用了一条${label}消息`;
  if (!text) return '引用了一条消息';
  return null;
}

function nonEmpty(value) {
  const text = String(value ?? '').trim();
  return text || null;
}
