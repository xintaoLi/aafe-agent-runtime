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

import { randomUUID } from 'node:crypto';
import { cardEventPayload, freshCardTaskId } from './cards.js';
import { WELCOME_TEXT } from './help.js';
import { describeWeComError } from './logger.js';
import { notifyTargetFromSource, sourceFromFrame } from './session.js';

const STREAM_PENDING_CONTENT = '处理中';
/**
 * WeCom rejects a card for reasons that are usually scoped to one message — a
 * `task_id` already used, a stream already closed. Losing every later control
 * card for the rest of the process because of a single rejection is worse than
 * trying again, so the capability is disabled only for a cooldown window.
 */
const CARD_DISABLE_COOLDOWN_MS = 5 * 60_000;

export function createWeComGateway({
  botId,
  secret,
  wsUrl,
  WSClient,
  generateReqId = (prefix = 'stream') => `${prefix}-${randomUUID()}`,
  logger = console,
  heartbeatInterval = 30_000,
  maxReconnectAttempts = -1
} = {}) {
  if (!WSClient) throw new Error('wecom-ws-client-missing');

  let templateCardDisabledAt = 0;
  const disableTemplateCard = (reason) => {
    if (!templateCardDisabledAt) logger.warn?.(`wecom-template-card-disabled:${reason}`);
    templateCardDisabledAt = Date.now();
  };
  const templateCardEnabled = () =>
    templateCardDisabledAt === 0
    || Date.now() - templateCardDisabledAt >= CARD_DISABLE_COOLDOWN_MS;

  const client = new WSClient({
    botId,
    secret,
    wsUrl,
    heartbeatInterval,
    maxReconnectAttempts
  });

  let kicked = false;
  const onKicked = [];
  const onAuthenticated = [];

  client.on?.('authenticated', () => {
    logger.info?.('wecom-bot authenticated');
    for (const listener of onAuthenticated) listener();
  });
  client.on?.('error', (error) => {
    logger.error?.(`wecom-bot error:${error instanceof Error ? error.message : error}`);
  });
  client.on?.('disconnected', (reason) => {
    logger.warn?.(`wecom-bot disconnected:${reason ?? ''}`);
  });
  client.on?.('event', (frame) => {
    if (frame?.body?.event?.eventtype === 'disconnected_event') {
      kicked = true;
      for (const listener of onKicked) listener(frame);
    }
  });

  return {
    client,
    get kicked() {
      return kicked;
    },
    connect() {
      client.connect();
      return this;
    },
    disconnect() {
      client.disconnect?.();
    },
    onText(handler) {
      client.on?.('message.text', handler);
    },
    onUnknownMessage(handler) {
      client.on?.('message', (frame) => {
        const type = String(frame?.body?.msgtype ?? '');
        if (['text', 'image', 'file', 'voice', 'video', 'mixed'].includes(type)) return;
        handler(frame);
      });
    },
    onMedia(handler) {
      for (const event of ['message.image', 'message.file', 'message.voice', 'message.video', 'message.mixed']) {
        client.on?.(event, handler);
      }
    },
    onEnterChat(handler) {
      client.on?.('event.enter_chat', handler);
    },
    onCard(handler) {
      const seen = new Set();
      const wrap = (frame) => {
        if (!isTemplateCardEvent(frame)) return;
        const id = frame?.body?.msgid ?? frame?.headers?.req_id;
        if (id) {
          if (seen.has(id)) return;
          seen.add(id);
          if (seen.size > 200) seen.clear();
        }
        handler(frame);
      };
      client.on?.('event.template_card_event', wrap);
      client.on?.('event', wrap);
    },
    onKicked(handler) {
      onKicked.push(handler);
    },
    onAuthenticated(handler) {
      onAuthenticated.push(handler);
    },
    async replyWelcome(frame, content = WELCOME_TEXT) {
      await client.replyWelcome(frame, {
        msgtype: 'text',
        text: { content }
      });
    },
    /**
     * Opens the live message and keeps it as the single surface the user
     * watches. The WeCom stream body carries only `content`, so the status
     * line, the thinking steps and the current output are all rendered into
     * that one markdown field and refreshed in place.
     */
    async replyAck(frame, content, { finish = true, card = null } = {}) {
      const streamId = generateReqId('stream');
      const streamContent = normalizeStreamContent(content, finish);
      if (card && typeof client.replyStreamWithCard === 'function') {
        try {
          await client.replyStreamWithCard(frame, streamId, streamContent, finish, {
            templateCard: card,
            streamFeedback: { id: `stream:${streamId}` },
            cardFeedback: { id: `card:${card.task_id ?? streamId}` }
          });
          logger.event?.('wecom.stream.reply', {
            streamId,
            finish,
            contentBytes: Buffer.byteLength(streamContent),
            withCard: true,
            contentPreview: clipLog(streamContent)
          });
          return { streamId, cardAttached: true };
        } catch (error) {
          logger.warn?.(`wecom-stream-card-failed:${describeWeComError(error)}`);
          disableTemplateCard('stream-with-card');
        }
      }
      if (typeof client.reply === 'function') {
        const body = {
          msgtype: 'stream',
          stream: {
            id: streamId,
            finish,
            content: streamContent,
            feedback: { id: `stream:${streamId}` }
          }
        };
        logger.event?.('wecom.stream.reply', streamLogPayload(body));
        await client.reply(frame, body);
      } else {
        logger.event?.('wecom.stream.reply', {
          streamId,
          finish,
          contentBytes: Buffer.byteLength(streamContent),
          fallback: 'replyStream'
        });
        await client.replyStream(frame, streamId, streamContent, finish, undefined, { id: `stream:${streamId}` });
      }
      void card;
      return { streamId, cardAttached: false };
    },
    async replyCard(frame, card) {
      if (!card) return null;
      if (!templateCardEnabled()) return null;
      const target = notifyTargetFromSource(sourceFromFrame(frame));
      if (!target) throw new Error('wecom-card-chat-missing');
      try {
        // The triggering req_id has normally already been consumed by the
        // stream reply. A second replyTemplateCard on that req_id is invalid;
        // proactive send is the supported fallback and creates a real card
        // message with clickable callbacks.
        return await client.sendMessage(target.chatid, {
          msgtype: 'template_card',
          // A rejected combined response may still have consumed task_id.
          // Proactive cards therefore always get a fresh protocol identity;
          // their callback keys continue to carry the stable AAFE task id.
          template_card: { ...card, task_id: freshCardTaskId('run', card.task_id) },
          chat_type: target.chatType
        });
      } catch (error) {
        logger.warn?.(`wecom-send-card-failed:${describeWeComError(error)}`);
        disableTemplateCard('send');
        return null;
      }
    },
    async updateCard(frame, card, userids) {
      if (!templateCardEnabled() || typeof client.updateTemplateCard !== 'function') return null;
      try {
        return await client.updateTemplateCard(frame, card, userids);
      } catch (error) {
        disableTemplateCard('update');
        throw error;
      }
    },
    /**
     * Non-blocking drops a frame when the previous one is still unacked, which
     * is right for animation but wrong for a stage the user must see.
     */
    async replyProgress(frame, streamId, content, finish = false, {
      blocking = false,
      card = null
    } = {}) {
      const streamContent = normalizeStreamContent(content, finish);
      // The control card rides on the frame that opened the stream. This
      // channel stays text-only so the process text remains selectable.
      void card;
      if (!finish && !blocking && typeof client.replyStreamNonBlocking === 'function') {
        logger.event?.('wecom.stream.reply', {
          streamId,
          finish,
          contentBytes: Buffer.byteLength(streamContent),
          fallback: 'replyStreamNonBlocking'
        });
        await client.replyStreamNonBlocking(frame, streamId, streamContent, finish);
        return { cardAttached: false };
      }
      logger.event?.('wecom.stream.reply', {
        streamId,
        finish,
        contentBytes: Buffer.byteLength(streamContent),
        fallback: 'replyStream'
      });
      await client.replyStream(frame, streamId, streamContent, finish);
      return { cardAttached: false };
    },
    async sendMessage(chatid, body) {
      return client.sendMessage(chatid, body);
    },
    supportsTemplateCard() {
      return templateCardEnabled()
        && typeof client.sendMessage === 'function';
    },
    /**
     * A card-event req_id only accepts `aibot_respond_update_msg`, so text that
     * answers a card click has to be pushed actively instead of replied.
     */
    async sendMarkdown(source, content) {
      const target = notifyTargetFromSource(source);
      if (!target) throw new Error('wecom-card-chat-missing');
      return client.sendMessage(target.chatid, {
        msgtype: 'markdown',
        markdown: { content },
        chat_type: target.chatType
      });
    },
    async downloadFile(url, aeskey) {
      if (!url) throw new Error('wecom-media-url-missing');
      if (typeof client.downloadFile !== 'function') throw new Error('wecom-download-unavailable');
      return client.downloadFile(url, aeskey);
    },
    async uploadMedia(buffer, options) {
      if (typeof client.uploadMedia !== 'function') throw new Error('wecom-upload-unavailable');
      return client.uploadMedia(buffer, options);
    },
    async replyMedia(frame, mediaType, mediaId, videoOptions) {
      if (typeof client.replyMedia !== 'function') throw new Error('wecom-reply-media-unavailable');
      return client.replyMedia(frame, mediaType, mediaId, videoOptions);
    },
    async sendMedia(chatid, mediaType, mediaId, videoOptions) {
      if (typeof client.sendMediaMessage === 'function') {
        return client.sendMediaMessage(chatid, mediaType, mediaId, videoOptions);
      }
      if (typeof client.sendMessage !== 'function') throw new Error('wecom-send-media-unavailable');
      const body = { msgtype: mediaType, [mediaType]: { media_id: mediaId } };
      if (mediaType === 'video' && videoOptions) Object.assign(body.video, videoOptions);
      return client.sendMessage(chatid, body);
    }
  };
}

function isTemplateCardEvent(frame) {
  const event = cardEventPayload(frame);
  return event.eventtype === 'template_card_event'
    || Boolean(event.event_key ?? event.eventKey ?? event.EventKey);
}

function normalizeStreamContent(content, finish) {
  const text = typeof content === 'string' ? content : String(content ?? '');
  if (finish || text.trim()) return text;
  return STREAM_PENDING_CONTENT;
}

function streamLogPayload(body = {}) {
  const stream = body.stream ?? {};
  return {
    streamId: stream.id ?? null,
    finish: Boolean(stream.finish),
    contentBytes: Buffer.byteLength(String(stream.content ?? '')),
    contentPreview: clipLog(stream.content)
  };
}

function clipLog(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
