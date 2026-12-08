import { ackFrame, pongFrame, parseInbound, replyFrame, byteLen, RELAY_MAX_FRAME_BYTES } from './protocol.mjs';
import { errInfo } from './log.mjs';

const REPLY_RESULT_WAIT_MS = 15_000;
const REPLY_CONNECT_WAIT_MS = 60_000;
const GENERIC_FAIL = {
  hermes_timeout: 'The research assistant took too long to answer. Please try again.',
  busy: 'The research assistant is busy right now. Please try again in a minute.',
  invalid: 'The research assistant could not read this request.',
  channel: 'This assistant is not enabled in this channel.',
  default: 'The research assistant could not complete this request.',
};

/**
 * ACE socket_relay client. One live socket (two briefly while rotating before the server's 60 minute refresh).
 * Flow per envelope: ack at once -> queue -> ask Hermes -> one reply frame. Nothing in an inbound frame is ever
 * executed; its text is only handed to `handler` as a string.
 *
 * deps: { cfg, log, handler(invoke, signal) -> string, fetchImpl, WebSocketImpl, random, onHealth(bool) }
 */
export class RelayClient {
  constructor({ cfg, log, handler, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, random = Math.random, onHealth = () => {} }) {
    Object.assign(this, { cfg, log, handler, fetchImpl, WebSocketImpl, random, onHealth });
    this.conns = new Set();
    this.attempt = 0;
    this.stopped = false;
    this.connecting = false;
    this.reconnectTimer = null;
    this.rotateTimer = null;
    this.watchdog = null;
    this.active = 0;
    this.queue = [];
    this.seen = new Map();
    this.waiters = [];
    this.resultWaiters = new Map();
    this.inflight = new Set();
    this.fatalUntil = 0;
  }

  start() {
    this.watchdog = setInterval(() => this._watchdog(), Math.max(250, Math.floor(this.cfg.deadAfterMs / 6)));
    this.watchdog.unref?.();
    this._connect('start');
  }

  async stop(graceMs = 10_000) {
    this.stopped = true;
    clearTimeout(this.reconnectTimer); clearTimeout(this.rotateTimer); clearInterval(this.watchdog);
    const t0 = Date.now();
    while (this.inflight.size && Date.now() - t0 < graceMs) await new Promise((r) => setTimeout(r, 50));
    for (const c of this.conns) { try { c.ws.close(1000, 'shutdown'); } catch { /* ignore */ } }
    this.conns.clear();
    this.onHealth(false);
  }

  // ---- connection lifecycle ------------------------------------------------------------------
  _delay() {
    const cap = Math.min(this.cfg.backoffMaxMs, this.cfg.backoffBaseMs * 2 ** Math.min(this.attempt, 20));
    return Math.floor(this.random() * cap); // full jitter
  }

  _scheduleReconnect(minMs = 0) {
    if (this.stopped || this.reconnectTimer) return;
    const d = Math.max(minMs, this._delay());
    this.attempt += 1;
    this.log.info('reconnect_scheduled', { in_ms: d, attempt: this.attempt });
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this._connect('reconnect'); }, d);
    this.reconnectTimer.unref?.();
  }

  /** POST /open with the Bearer token -> single-use ticket URL. The token only ever travels in this one request. */
  async _openTicket() {
    const res = await this.fetchImpl(`${this.cfg.engineUrl}/api/external-agents/connections/open`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${this.cfg.token}` },
    });
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'));
      try { await res.body?.cancel(); } catch { /* ignore */ }
      const e = new Error('socket_cap'); e.code = 'socket_cap'; e.retryAfterMs = Number.isFinite(ra) ? ra * 1000 : 5000; throw e;
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      const e = new Error(`open_${res.status}`); e.code = `open_${res.status}`; e.status = res.status; throw e;
    }
    const j = await res.json();
    const target = new URL(String(j?.url ?? ''));
    const engine = new URL(this.cfg.engineUrl);
    const schemeOk = target.protocol === 'wss:' || (this.cfg.devLoopback && target.protocol === 'ws:');
    if (!schemeOk || target.host !== engine.host || !target.searchParams.get('ticket')) {
      const e = new Error('bad_ticket_url'); e.code = 'bad_ticket_url'; throw e;
    }
    this.log.addSecret(target.searchParams.get('ticket'));
    return target.toString();
  }

  async _connect(reason) {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    try {
      const url = await this._openTicket();
      this._attach(url, reason);
    } catch (e) {
      const status = e.status;
      const slow = status === 401 || status === 404 || status === 403 || e.code === 'bad_ticket_url';
      this.log.warn('open_failed', { code: e.code ?? errInfo(e).err, status });
      this._scheduleReconnect(e.retryAfterMs ?? (slow ? 60_000 : 0));
    } finally { this.connecting = false; }
  }

  _attach(url, reason) {
    const ws = new this.WebSocketImpl(url);
    const conn = { ws, helloAt: null, openedAt: Date.now(), lastSeen: Date.now() };
    this.conns.add(conn);
    ws.onmessage = (ev) => this._onMessage(conn, ev.data);
    ws.onerror = () => this.log.warn('socket_error', { reason });
    ws.onclose = (ev) => this._onClose(conn, ev?.code);
  }

  _onClose(conn, code) {
    const wasLive = this.conns.delete(conn);
    if (!wasLive) return;
    const lived = Date.now() - conn.openedAt;
    this.log.info('socket_closed', { code, lived_ms: lived, live_sockets: this.conns.size });
    if (conn.helloAt && lived > 5_000) this.attempt = 0;
    if (!this.conns.size) {
      this.onHealth(false);
      clearTimeout(this.rotateTimer);
      if (conn.fatal) this._scheduleReconnect(60_000); else this._scheduleReconnect();
    }
  }

  _watchdog() {
    const now = Date.now();
    for (const c of [...this.conns]) {
      if (now - c.lastSeen > this.cfg.deadAfterMs) {
        this.log.warn('socket_silent', { silent_ms: now - c.lastSeen });
        try { c.ws.close(4000, 'silent'); } catch { /* ignore */ }
        this._onClose(c, 4000);
      }
    }
  }

  _live() { return [...this.conns].filter((c) => c.helloAt && c.ws.readyState === 1); }

  _rotate() {
    if (this.stopped || !this._live().length) return;
    this.log.info('rotate_start', {});
    this._connect('rotate');
    this.rotateTimer = setTimeout(() => this._rotate(), 60_000); // retried if the new socket did not come up
    this.rotateTimer.unref?.();
  }

  // ---- inbound frames ------------------------------------------------------------------------
  _onMessage(conn, data) {
    conn.lastSeen = Date.now();
    if (typeof data !== 'string') { this.log.warn('frame_ignored', { why: 'binary' }); return; }
    const m = parseInbound(data);
    switch (m.kind) {
      case 'oversize':
        this.log.warn('frame_oversize', { limit_bytes: RELAY_MAX_FRAME_BYTES });
        try { conn.ws.close(1009, 'frame_too_large'); } catch { /* ignore */ }
        this._onClose(conn, 1009);
        return;
      case 'ping': this._send(conn, pongFrame()); return;
      case 'hello': this._onHello(conn); return;
      case 'disconnect':
        this.log.info('server_disconnect', { reason: m.reason });
        if (m.reason === 'revoked' || m.reason === 'token_rotated') { conn.fatal = true; this.log.error('binding_unusable', { reason: m.reason }); }
        return; // the close that follows triggers the reconnect
      case 'reply_result': this._onReplyResult(m); return;
      case 'error': this.log.warn('server_error_frame', { code: m.code }); return;
      case 'envelope': this._onEnvelope(conn, m); return;
      case 'invalid_envelope':
        this._send(conn, ackFrame(m.envelopeId));
        this._enqueue({ ...m, kind: 'invalid' });
        return;
      default: this.log.debug('frame_ignored', { why: m.reason });
    }
  }

  _onHello(conn) {
    conn.helloAt = Date.now();
    this.onHealth(true);
    this.log.info('connected', { live_sockets: this._live().length });
    for (const o of this.conns) if (o !== conn && o.helloAt && o.helloAt < conn.helloAt) { try { o.ws.close(1000, 'rotated'); } catch { /* ignore */ } }
    clearTimeout(this.rotateTimer);
    this.rotateTimer = setTimeout(() => this._rotate(), this.cfg.rotateAfterMs);
    this.rotateTimer.unref?.();
    for (const w of this.waiters.splice(0)) w();
  }

  _send(conn, frame) {
    if (byteLen(frame) > RELAY_MAX_FRAME_BYTES) { this.log.error('frame_too_large_outbound', {}); return false; }
    try { conn.ws.send(frame); return true; } catch (e) { this.log.warn('send_failed', errInfo(e)); return false; }
  }

  _onEnvelope(conn, m) {
    // The ack goes out first and synchronously: the engine gives us 10 s, and Hermes may take minutes.
    this._send(conn, ackFrame(m.envelopeId));
    if (this.seen.has(m.envelopeId)) { this.log.warn('envelope_duplicate', { envelope_id: m.envelopeId }); return; }
    this.seen.set(m.envelopeId, Date.now());
    if (this.cfg.allowedChannels && !this.cfg.allowedChannels.has(m.channelId)) {
      // Not an error in the adapter: the operator has not allowlisted this channel for this instance's shared memory.
      this.log.warn('envelope_rejected', { envelope_id: m.envelopeId, channel_id: m.channelId, why: 'channel_not_allowed' });
      this._enqueue({ ...m, kind: 'rejected' });
      return;
    }
    if (this.seen.size > 500) for (const k of [...this.seen.keys()].slice(0, 250)) this.seen.delete(k);
    this.log.info('envelope_acked', { envelope_id: m.envelopeId, text_chars: m.text.length });
    this._enqueue({ ...m, kind: 'invoke' });
  }

  _enqueue(job) {
    if (this.active >= this.cfg.maxConcurrent && this.queue.length >= this.cfg.maxQueue) {
      this.log.warn('queue_full', { run_id: job.runId });
      this._track(this._reply(job.runId, 'failed', GENERIC_FAIL.busy));
      return;
    }
    this.queue.push(job);
    this._pump();
  }

  _pump() {
    while (this.active < this.cfg.maxConcurrent && this.queue.length) {
      const job = this.queue.shift();
      this.active += 1;
      this._track(this._run(job).finally(() => { this.active -= 1; this._pump(); }));
    }
  }

  _track(p) { this.inflight.add(p); p.finally(() => this.inflight.delete(p)); }

  async _run(job) {
    if (job.kind === 'rejected') { await this._reply(job.runId, 'failed', GENERIC_FAIL.channel); return; }
    if (job.kind === 'invalid') { await this._reply(job.runId, 'failed', GENERIC_FAIL.invalid); return; }
    const t0 = Date.now();
    const budget = job.expiresAtMs ? Math.max(5_000, Math.min(this.cfg.hermesTimeoutMs, job.expiresAtMs - t0 - 5_000)) : this.cfg.hermesTimeoutMs;
    try {
      const text = await this.handler(job, AbortSignal.timeout(budget));
      this.log.info('hermes_done', { run_id: job.runId, ms: Date.now() - t0 });
      await this._reply(job.runId, 'completed', text);
    } catch (e) {
      const code = e?.code ?? 'hermes_error';
      this.log.warn('hermes_failed', { run_id: job.runId, code, ms: Date.now() - t0 });
      await this._reply(job.runId, 'failed', code === 'hermes_timeout' ? GENERIC_FAIL.hermes_timeout : GENERIC_FAIL.default);
    }
  }

  // ---- outbound reply ------------------------------------------------------------------------
  async _waitLive(ms) {
    if (this._live().length) return true;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.waiters = this.waiters.filter((w) => w !== done); resolve(false); }, ms);
      const done = () => { clearTimeout(t); resolve(true); };
      this.waiters.push(done);
    });
  }

  async _reply(runId, status, text) {
    let frame = replyFrame(runId, status, text);
    if (status === 'completed' && !JSON.parse(frame).text) frame = replyFrame(runId, 'failed', GENERIC_FAIL.default);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!(await this._waitLive(REPLY_CONNECT_WAIT_MS))) { this.log.error('reply_dropped', { run_id: runId, why: 'no_socket' }); return; }
      const conn = this._live()[0];
      const resultP = new Promise((resolve) => {
        const t = setTimeout(() => { this.resultWaiters.delete(runId); resolve({ ok: false, code: 'no_reply_result' }); }, REPLY_RESULT_WAIT_MS);
        this.resultWaiters.set(runId, (r) => { clearTimeout(t); resolve(r); });
      });
      if (!this._send(conn, frame)) { this.resultWaiters.delete(runId); continue; }
      const r = await resultP;
      this.log.info('reply_sent', { run_id: runId, status, ok: r.ok, code: r.code });
      // post_failed = nothing was posted and the engine released the run: a retry can land.
      if (r.ok || r.code !== 'post_failed') return;
      await new Promise((res) => setTimeout(res, 2_000));
    }
  }

  _onReplyResult(m) {
    const w = m.runId && this.resultWaiters.get(m.runId);
    if (w) { this.resultWaiters.delete(m.runId); w({ ok: m.ok, code: m.code }); }
  }
}
