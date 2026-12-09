// node --test color/deploy/host/test/deploy-scripts.test.cjs   (needs bash; the docker CLI is stubbed)
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const host = path.resolve(__dirname, '..');
const push = (args, env) => spawnSync(process.execPath, [path.join(host, 'push-secrets.cjs'), ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });

test('push-secrets: per-bot labels, shared search key, never prints other values', () => {
  const env = { ACE_RELAY_TOKEN_SEO_BOT: 'xsck_a', HERMES_API_SERVER_KEY_SEO_BOT: 'k1', COLORLLM_HERMES_SEO_BOT_PROD: 'sk-l', TAVILY_API_KEY_HERMES: 'tv', ACE_RELAY_TOKEN: 'pilot-token' };
  const r = push(['seo-bot', 'relay'], env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, 'ACE_RELAY_TOKEN=xsck_a\nHERMES_API_KEY=k1\n');
  const h = push(['seo-bot', 'hermes'], env);
  assert.strictEqual(h.stdout, 'API_SERVER_KEY=k1\nHERMES_COLORLLM_KEY=sk-l\nTAVILY_API_KEY=tv\n');
});

test('push-secrets: pilot keeps its original labels', () => {
  const r = push(['pilot', 'hermes'], { HERMES_API_SERVER_KEY: 'k', COLORLLM_HERMES_AGENT_ACE_BOT_PROD: 'l', TAVILY_API_KEY_HERMES: 't' });
  assert.strictEqual(r.stdout, 'API_SERVER_KEY=k\nHERMES_COLORLLM_KEY=l\nTAVILY_API_KEY=t\n');
});

test('push-secrets: rejects bad ids/targets and reports missing labels by name only', () => {
  assert.strictEqual(push(['../x', 'relay'], {}).status, 2);
  assert.strictEqual(push(['seo', 'other'], {}).status, 2);
  const r = push(['seo', 'relay'], { HERMES_API_SERVER_KEY_SEO: 'secretvalue' });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /ACE_RELAY_TOKEN_SEO/);
  assert.doesNotMatch(r.stderr + r.stdout, /secretvalue/);
});

function deployFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbots-'));
  fs.mkdirSync(path.join(root, 'host'));
  fs.copyFileSync(path.join(host, 'bot.sh'), path.join(root, 'host', 'bot.sh'));
  fs.writeFileSync(path.join(root, 'compose.yaml'), 'services: {}\n');
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/bash\necho "BOT_ID=$BOT_ID BOT_SLOT=$BOT_SLOT ARGS=$*"\n', { mode: 0o755 });
  const bot = (id, env, soul = 'persona') => { const d = path.join(root, 'bots', id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'bot.env'), env); if (soul !== null) fs.writeFileSync(path.join(d, 'SOUL.md'), soul); };
  const run = (...args) => spawnSync('bash', [path.join(root, 'host', 'bot.sh'), ...args], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, BOT_ID: 'spoofed' }, encoding: 'utf8' });
  return { root, bot, run };
}

test('bot.sh: pins BOT_ID to the folder, passes both env files, forwards args', () => {
  const f = deployFixture();
  f.bot('pilot', 'BOT_SLOT=1\nBOT_ID=evil\nACE_ALLOWED_CHANNEL_IDS=ch_1\n');
  fs.writeFileSync(path.join(f.root, '.env'), 'HERMES_DATA_ROOT=/x\n');
  const r = f.run('pilot', 'up', '-d');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^BOT_ID=pilot BOT_SLOT=1 /);
  assert.match(r.stdout, /--env-file \S*[\/]\.env --env-file \S*bots[\/]pilot[\/]bot\.env up -d/);
});

test('bot.sh: refuses bad id, missing persona, bad or duplicate slot', () => {
  const f = deployFixture();
  f.bot('a', 'BOT_SLOT=3\n');
  f.bot('b', 'BOT_SLOT=3\n');
  f.bot('nosoul', 'BOT_SLOT=4\n', null);
  f.bot('zero', 'BOT_SLOT=0\n');
  assert.strictEqual(f.run('../a', 'ps').status, 2);
  assert.match(f.run('a', 'ps').stderr, /also used by b/);
  assert.match(f.run('nosoul', 'ps').stderr, /SOUL\.md/);
  assert.match(f.run('zero', 'ps').stderr, /1-250/);
});
