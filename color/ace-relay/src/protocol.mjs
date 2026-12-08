// Frame shapes verified against agent-chat-engine origin/master (ace-desktop#1339):
//   src/worker/lib/external-socket-relay.ts   limits, envelope type
//   src/worker/durable-objects/external-relay.ts   frames in both directions
//   src/worker/lib/external-reply-validate.ts   reply text rules
//   src/worker/engine/external-agent-dispatch.ts   payload shape (camelCase)
export const RELAY_MAX_FRAME_BYTES = 64 * 1024;
export const RELAY_ACK_WINDOW_MS = 10_000;
export const RELAY_PING_INTERVAL_MS = 30_000;
export const RELAY_DEAD_AFTER_MS = 90_000;
export const REPLY_MAX_CHARS = 16_000;
const ENVELOPE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_INPUT_CHARS = 20_000; // engine caps the human text at 4000 chars plus a short fence

/** The engine strips control characters before it validates a reply; do the same so lengths agree. */
export function stripControl(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

export const byteLen = (s) => Buffer.byteLength(s, 'utf8');

/** Classify one inbound text frame. Never throws; anything unexpected is {kind:'unknown'}. */
export function parseInbound(raw) {
  if (typeof raw !== 'string') return { kind: 'unknown', reason: 'not_text' };
  if (byteLen(raw) > RELAY_MAX_FRAME_BYTES) return { kind: 'oversize' };
  let f;
  try { f = JSON.parse(raw); } catch { return { kind: 'unknown', reason: 'bad_json' }; }
  if (!f || typeof f !== 'object' || Array.isArray(f)) return { kind: 'unknown', reason: 'not_object' };
  switch (f.type) {
    case 'ping': return { kind: 'ping' };
    case 'hello': return { kind: 'hello', frame: f };
    case 'disconnect': return { kind: 'disconnect', reason: typeof f.reason === 'string' ? f.reason.slice(0, 32) : 'unknown' };
    case 'reply_result': return { kind: 'reply_result', runId: typeof f.run_id === 'string' ? f.run_id : null, ok: f.ok === true, code: typeof f.code === 'string' ? f.code.slice(0, 48) : undefined };
    case 'error': return { kind: 'error', code: typeof f.code === 'string' ? f.code.slice(0, 48) : 'unknown' };
    case 'agent.invoke': return parseEnvelope(f);
    default: return { kind: 'unknown', reason: 'type' };
  }
}

function parseEnvelope(f) {
  if (typeof f.envelope_id !== 'string' || !ENVELOPE_ID_RE.test(f.envelope_id)) return { kind: 'unknown', reason: 'envelope_id' };
  const p = f.payload;
  const text = p?.message?.text;
  const channelId = p?.channel?.id;
  const threadId = p?.thread?.parentId;
  const ok = p && typeof p === 'object' && typeof text === 'string' && text.length > 0 && text.length <= MAX_INPUT_CHARS
    && typeof channelId === 'string' && channelId.length > 0 && channelId.length <= 128
    && typeof threadId === 'string' && threadId.length > 0 && threadId.length <= 128;
  const runId = typeof p?.runId === 'string' && ENVELOPE_ID_RE.test(p.runId) ? p.runId : f.envelope_id;
  const expiresAtMs = typeof p?.expiresAt === 'string' ? Date.parse(p.expiresAt) : NaN;
  if (!ok) return { kind: 'invalid_envelope', envelopeId: f.envelope_id, runId };
  return {
    kind: 'envelope',
    envelopeId: f.envelope_id,
    runId,
    text, // untrusted: forwarded to Hermes as the user message and nothing else
    channelId,
    threadId,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
  };
}

export const ackFrame = (envelopeId) => JSON.stringify({ envelope_id: envelopeId });
export const pongFrame = () => JSON.stringify({ type: 'pong' });

/**
 * One reply frame: {type:'reply', run_id, status:'completed'|'failed', text}. The text is stripped, trimmed and cut to
 * the engine's 16,000-char limit, then cut further until the whole JSON frame fits in 64 KiB (multibyte text and JSON
 * escapes can expand it). A completed reply must have text; an empty one is turned into a failed reply by the caller.
 */
export function replyFrame(runId, status, text) {
  let t = stripControl(text).trim();
  if (t.length > REPLY_MAX_CHARS) t = t.slice(0, REPLY_MAX_CHARS - 1).trimEnd() + '\u2026';
  const build = (s) => JSON.stringify({ type: 'reply', run_id: runId, status, text: s });
  let frame = build(t);
  while (byteLen(frame) > RELAY_MAX_FRAME_BYTES - 512 && t.length > 0) {
    t = t.slice(0, Math.floor(t.length * 0.85)).trimEnd();
    frame = build(t);
  }
  return frame;
}
