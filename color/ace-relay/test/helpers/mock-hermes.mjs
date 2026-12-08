// Mock OpenAI-compatible Hermes api_server. Records every request; behaviour is switchable per test.
import http from 'node:http';

export const HERMES_KEY = 'hk-' + 'b2'.repeat(20);

export async function startHermes() {
  const h = { calls: [], delayMs: 0, status: 200, reply: 'Hermes says hello', finish: 'stop', raw: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      h.calls.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      const respond = () => {
        if (req.headers.authorization !== `Bearer ${HERMES_KEY}`) { res.writeHead(401); res.end('{}'); return; }
        if (h.status !== 200) { res.writeHead(h.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'SECRET-UPSTREAM-DETAIL' } })); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(h.raw ?? JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: h.reply }, finish_reason: h.finish }] }));
      };
      h.delayMs ? setTimeout(respond, h.delayMs) : respond();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  h.url = `http://127.0.0.1:${server.address().port}`;
  h.close = () => server.close();
  return h;
}
