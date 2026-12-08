// Mock ACE engine: the /open endpoint, single-use tickets and a relay that behaves like the ExternalRelay DO
// as far as the adapter can observe it (hello, envelope + ack window, ping, reply -> reply_result).
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { acceptUpgrade } from './mock-ws.mjs';

export const TOKEN = 'xsck_' + 'a1'.repeat(32);

export async function startEngine({ token = TOKEN } = {}) {
  const tickets = new Set();
  const state = { conns: [], opens: 0, replies: [], acks: [], frames: [], badOpen: 0, replyResult: (frame) => ({ type: 'reply_result', run_id: frame.run_id, ok: true, status: frame.status }) };
  const waiters = [];

  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/external-agents/connections/open') {
      state.opens += 1;
      if (req.headers.authorization !== `Bearer ${token}`) { state.badOpen += 1; res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"Unauthorized","code":"invalid_token"}'); return; }
      const ticket = randomBytes(16).toString('hex'); tickets.add(ticket);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${server.address().port}/api/external-agents/connections/ws?ticket=${ticket}`, expires_in: 30, max_sockets: 4 }));
      return;
    }
    res.writeHead(404); res.end();
  });

  server.on('upgrade', (req, socket) => {
    const u = new URL(req.url, 'http://x'); const ticket = u.searchParams.get('ticket');
    if (u.pathname !== '/api/external-agents/connections/ws' || !tickets.delete(ticket)) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    const ws = acceptUpgrade(req, socket);
    const conn = { ws, ticket, closed: false };
    state.conns.push(conn);
    ws.on('close', () => { conn.closed = true; });
    ws.on('text', (raw) => {
      const f = JSON.parse(raw);
      state.frames.push({ at: Date.now(), f });
      if (f.type === 'reply') { state.replies.push(f); ws.send(JSON.stringify(state.replyResult(f))); }
      else if (typeof f.envelope_id === 'string') { state.acks.push({ id: f.envelope_id, at: Date.now() }); }
      for (const w of waiters.splice(0)) w();
    });
    ws.send(JSON.stringify({ type: 'hello', connection_id: 'c1', max_sockets: 4, ping_interval_s: 30, ack_window_ms: 10000 }));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const api = {
    state, url: `http://127.0.0.1:${server.address().port}`, token,
    live: () => state.conns.filter((c) => !c.closed),
    async until(cond, ms = 5000) {
      const t0 = Date.now();
      while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition'); await new Promise((r) => setTimeout(r, 10)); }
    },
    envelope(id, text, { channel = 'chan1', thread = 'thr1', expiresAt } = {}) {
      return { envelope_id: id, type: 'agent.invoke', payload: { runId: id, traceId: 't', channel: { id: channel, slug: 'general' }, thread: { parentId: thread }, message: { id: 'm1', text, author: { name: 'Dana' } }, reply: { frame: 'reply', maxChars: 16000 }, expiresAt: expiresAt ?? new Date(Date.now() + 1800_000).toISOString() } };
    },
    sentAt: new Map(),
    deliver(env, conn = api.live()[0]) { api.sentAt.set(env.envelope_id, Date.now()); conn.ws.send(JSON.stringify(env)); },
    close: () => { for (const c of state.conns) c.ws.drop(); server.close(); },
  };
  return api;
}
