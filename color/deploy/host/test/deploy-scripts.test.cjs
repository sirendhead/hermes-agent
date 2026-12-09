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
  const env = { ACE_RELAY_TOKEN_SEO_BOT: 'xsck_a', HERMES_API_SERVER_KEY_SEO_BOT: 'k1', COLORLLM_HERMES_BOT_SEO_BOT_PROD: 'sk-l', TAVILY_API_KEY_HERMES: 'tv', ACE_RELAY_TOKEN: 'pilot-token' };
  const r = push(['seo-bot', 'relay'], env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, 'ACE_RELAY_TOKEN=xsck_a\nHERMES_API_KEY=k1\n');
  const h = push(['seo-bot', 'hermes'], env);
  assert.strictEqual(h.stdout, 'API_SERVER_KEY=k1\nHERMES_COLORLLM_KEY=sk-l\nTAVILY_API_KEY=tv\n');
});

test('push-secrets: a bot id cannot resolve to pilot\'s legacy LLM label; per-bot search key wins', () => {
  const env = { HERMES_API_SERVER_KEY_AGENT_ACE: 'k', COLORLLM_HERMES_AGENT_ACE_BOT_PROD: 'PILOT', COLORLLM_HERMES_BOT_AGENT_ACE_PROD: 'own', TAVILY_API_KEY_HERMES: 'shared', TAVILY_API_KEY_HERMES_AGENT_ACE: 'mine' };
  const r = push(['agent-ace', 'hermes'], env);
  assert.strictEqual(r.stdout, 'API_SERVER_KEY=k\nHERMES_COLORLLM_KEY=own\nTAVILY_API_KEY=mine\n');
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
  fs.copyFileSync(path.join(host, 'lib-env.sh'), path.join(root, 'host', 'lib-env.sh'));
  fs.writeFileSync(path.join(root, 'compose.yaml'), 'services: {}\n');
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/bash\necho "BOT_ID=$BOT_ID BOT_SLOT=$BOT_SLOT CH=$ACE_ALLOWED_CHANNEL_IDS DATA=$HERMES_DATA_ROOT PN=${COMPOSE_PROJECT_NAME:-none} ARGS=$*"\n', { mode: 0o755 });
  const bot = (id, env, soul = 'persona') => { const d = path.join(root, 'bots', id); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'bot.env'), env); if (soul !== null) fs.writeFileSync(path.join(d, 'SOUL.md'), soul); };
  const run = (...args) => spawnSync('bash', [path.join(root, 'host', 'bot.sh'), ...args], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, BOT_ID: 'spoofed', ACE_ALLOWED_CHANNEL_IDS: '*', HERMES_DATA_ROOT: '/evil', COMPOSE_PROJECT_NAME: 'hermes-other' }, encoding: 'utf8' });
  return { root, bot, run };
}

test('bot.sh: values come only from its files; shell env cannot override; project pinned', () => {
  const f = deployFixture();
  f.bot('pilot', '# comment\nBOT_SLOT=1\nACE_ALLOWED_CHANNEL_IDS=ch_1,ch_2\n');
  fs.writeFileSync(path.join(f.root, '.env'), 'HERMES_DATA_ROOT=/x/bots\n');
  const r = f.run('pilot', 'up', '-d');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^BOT_ID=pilot BOT_SLOT=1 CH=ch_1,ch_2 DATA=\/x\/bots PN=none ARGS=compose -p hermes-pilot /);
  assert.match(r.stdout, /--env-file \/dev\/null up -d$/m);
});

test('bot.sh: strict files: unknown keys, quotes, inline comments, bad roots are refused', () => {
  const f = deployFixture();
  f.bot('a', 'BOT_SLOT=1\nACE_ALLOWED_CHANNEL_IDS=ch_1\nHERMES_DATA_ROOT=/other\n');
  f.bot('b', 'BOT_SLOT="2"\nACE_ALLOWED_CHANNEL_IDS=ch_1\n');
  f.bot('c', 'BOT_SLOT=3 # three\nACE_ALLOWED_CHANNEL_IDS=ch_1\n');
  f.bot('d', 'BOT_SLOT=4\nACE_ALLOWED_CHANNEL_IDS=ch 1\n');
  assert.match(f.run('a', 'ps').stderr, /line not allowed/);
  assert.match(f.run('b', 'ps').stderr, /line not allowed/);
  assert.match(f.run('c', 'ps').stderr, /line not allowed/);
  assert.match(f.run('d', 'ps').stderr, /ACE_ALLOWED_CHANNEL_IDS/);
  fs.writeFileSync(path.join(f.root, '.env'), 'HERMES_DATA_ROOT=/var/../etc\n');
  f.bot('e', 'BOT_SLOT=5\nACE_ALLOWED_CHANNEL_IDS=ch_1\n');
  assert.match(f.run('e', 'ps').stderr, /root path/);
});

test('bot.sh: plain config is refused (it would print secrets); --quiet is allowed', () => {
  const f = deployFixture();
  f.bot('p', 'BOT_SLOT=1\nACE_ALLOWED_CHANNEL_IDS=ch_1\n');
  assert.match(f.run('p', 'config').stderr, /config --quiet/);
  assert.strictEqual(f.run('p', 'config', '--quiet').status, 0);
});

test('bot.sh: refuses bad id, missing persona, bad or duplicate slot', () => {
  const f = deployFixture();
  const C = 'ACE_ALLOWED_CHANNEL_IDS=ch_1\n';
  f.bot('a', 'BOT_SLOT=3\n' + C);
  f.bot('b', 'BOT_SLOT=3\n' + C);
  f.bot('nosoul', 'BOT_SLOT=4\n' + C, null);
  f.bot('zero', 'BOT_SLOT=0\n' + C);
  f.bot('lead', 'BOT_SLOT=03\n' + C);
  assert.strictEqual(f.run('../a', 'ps').status, 2);
  assert.match(f.run('a', 'up', '-d').stderr, /also used by b/);
  assert.strictEqual(f.run('a', 'down').status, 0, 'a duplicate slot must not block down');
  assert.match(f.run('nosoul', 'ps').stderr, /SOUL\.md/);
  assert.match(f.run('zero', 'ps').stderr, /1-250/);
  assert.match(f.run('lead', 'ps').stderr, /leading zero/);
});
