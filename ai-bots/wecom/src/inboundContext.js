/*
 * Short-lived context for native WeCom cards that arrive immediately before
 * an instruction such as "分析这里的问题". A merged chat record is a separate
 * callback, not a quote attached to the following text message.
 */

const CONTEXTUAL_REQUEST = /(?:这里|这个|这些|上述|上面|刚才|前面|聊天记录|群消息|分析|看看|看下|排查|问题|原因)/i;

export function createInboundContextBuffer({ ttlMs = 5 * 60_000, now = Date.now } = {}) {
  const entries = new Map();
  // A group message belongs to the conversation: one member can forward the
  // record and another can ask the bot to inspect it. Single-chat context must
  // remain isolated by user.
  const keyOf = (source) => source?.chattype === 'group'
    ? `group:${source?.conversationId ?? ''}`
    : `single:${source?.conversationId ?? ''}:${source?.userId ?? ''}`;
  return {
    put(source, context) {
      entries.set(keyOf(source), { ...context, expiresAt: now() + ttlMs });
    },
    takeFor(source, instruction) {
      const key = keyOf(source);
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return null;
      }
      if (!CONTEXTUAL_REQUEST.test(String(instruction ?? ''))) return null;
      entries.delete(key);
      return entry;
    }
  };
}

export function mergeInboundContext(frame, context) {
  const instruction = String(frame?.body?.text?.content ?? '').trim();
  const text = [
    `用户先发送了一条企业微信${context.type || '未知'}消息，随后要求：${instruction}`,
    '',
    '前置消息内容：',
    context.text
  ].join('\n');
  return { ...frame, body: { ...frame.body, text: { ...frame.body?.text, content: text } } };
}
