# Hermes as an ACE external bot (socket_relay), on a dedicated Mac mini

Tracking: ace-desktop#1339. Operator decisions (2026-12-08): the host is a **dedicated Mac mini** (a VPS stays a supported variant, see the
last section), transport `socket_relay` (the box dials out, no inbound port), Hermes job = research + memory with **no shell and no file
writes**, availability `admin_only` for the pilot, and the LLM is the **color-llm gateway** (`https://llm.colorverse.dev/v1`, model
`color-llm/sonnet`, fallback `color-llm/haiku`, metered) using a scoped gateway key. The `claude-sub/*` subscription lane cannot serve Hermes yet: it does not support OpenAI tool calling (sirendhead/color-sub-relay#23).

```
ACE engine <--WSS (xsck_ token, outbound only)-- ace-relay --http, internal net--> hermes (api_server only)
                                                      \                               \
                                                       +------ egress-proxy (CONNECT 443, host allowlist) ------> llm.colorverse.dev, search host, ACE host
```

The same `compose.yaml` runs on the Mac mini and on a Linux VPS. The macOS pieces (`host/macos/*`, Colima under a LaunchDaemon) are written from documentation and have not been run on a Mac yet: the first boot is the smoke test. The host holds only its own three secrets (below) and no other Color data.

## Prerequisites (not in this PR)

1. **Engine flag.** `EXTERNAL_SOCKET_RELAY` is off in prod; with it off, registering a `socket_relay` bot returns 404
   `feature_disabled` and `/connections/open` returns 404. Do the engine item of ace-desktop#1339 first
   (flag on, migration 0274 and the `EXTERNAL_RELAY` Durable Object binding verified in prod).
2. Vault labels (labels only, never values in chat): `ACE_RELAY_TOKEN` (created at registration, step 4),
   `HERMES_API_SERVER_KEY` (generate: `openssl rand -hex 32`, at least 16 characters), `COLORLLM_HERMES_AGENT_ACE_BOT_PROD`, and `TAVILY_API_KEY_HERMES` (the operator creates the Tavily key in their own Tavily account and stores it in Vault, never in chat).
3. **`COLORLLM_HERMES_AGENT_ACE_BOT_PROD` is a gateway key, not the subscription token.** Mint it with the color-llm key tooling (`colorllm-onboard`): scoped to the two models
   `color-llm/sonnet` and `color-llm/haiku`, with a monthly spend budget and an alert, and nothing else. The Claude subscription OAuth token stays on the gateway and
   must never be copied to this machine; `auth.adopt_external_logins` is `false` in `hermes/config.yaml` and the box has no `~/.claude` or `~/.codex` login to adopt anyway.
4. Search is Tavily (next section): `web.backend` and the allowlist are already set; no placeholders remain.

## Search provider (decided: Tavily)

Hermes bundles these web providers (`plugins/web/*/plugin.yaml`; selected by `web.backend`, `config_defaults.py:381-398`):

| Provider | Search | Extract | Key (env name) | Notes from the code |
|---|---|---|---|---|
| `tavily` | yes | yes | `TAVILY_API_KEY` (optional, `plugins/web/tavily/provider.py:3`) | Host `api.tavily.com` (`:44`). Keyless access exists but is opt-in; a key gives higher limits. |
| `exa` | yes | yes | `EXA_API_KEY` (`exa/provider.py:3`) | Paid, key required. |
| `firecrawl` | yes | yes | `FIRECRAWL_API_KEY` | Also has a keyless cloud and a Nous gateway route (`firecrawl/provider.py:1-4`): those would need other hosts, so keep both off. |
| `parallel` | yes | yes | `PARALLEL_API_KEY` (`parallel/provider.py:3`) | Paid, key required. |
| `perplexity` | yes | yes (snippets) | `PERPLEXITY_API_KEY` (`perplexity/provider.py:21`) | Paid, key required. |
| `brave-free` | yes | no | `BRAVE_SEARCH_API_KEY` | 2,000 queries per month free (`brave_free/provider.py:1`); needs a second provider for extract. |
| `searxng` | yes | no | `SEARXNG_URL` (your instance) | Free, but it forwards queries to its upstream engines; you must run it and add its host to the allowlist. |
| `ddgs` | yes | no | none | Needs the `ddgs` Python package, which this image does not install. Rate-limited scraping. |
| `keenable` | yes | yes | `KEENABLE_API_KEY` (optional, `keenable/provider.py:3`) | Keyless free tier is part of the default rotation, which `web.keyless_*: false` turns off. |
| `xai`, `openai-native` | yes | no | OAuth or `XAI_API_KEY` | Need a second login or the Codex transport; not suited to a locked box. |

**Decision (operator, 2026-12-08): `tavily`.** The operator creates the Tavily API key in their own Tavily account and stores it in Color Vault under the label `TAVILY_API_KEY_HERMES`: never in chat, a ticket or the repo. `push-secrets.cjs hermes` writes it to `hermes.env` as `TAVILY_API_KEY`, the name Hermes reads. Already set: `web.backend: tavily` (`plugins/web/tavily/plugin.yaml:6-7`) and the allowlist line `^api.tavily.com$`.

Why Tavily: it is the only listed option that does search and page extract with one key and one host (`api.tavily.com`), which is what the
egress design needs (the provider reads pages, Hermes never fetches arbitrary sites). Price, free-tier size and data-retention terms are not in the code: check
the vendor's current pricing and privacy pages before deciding. `searxng` on your own host does **not** keep queries private: it forwards them to whichever upstream engines it is configured with. If research terms must not leave the
company at all, no listed provider meets that; do not enable web search. The keyless rings stay off either way (`web.keyless_fallback` and `web.keyless_rescue` are `false`).

## 1. Prepare the Mac mini (Apple Silicon, macOS)

A dedicated machine: nothing else on it, no personal accounts. Do these once, at the machine or over a one-time SSH session you then turn off.

1. **FileVault on** (System Settings, Privacy and Security). It protects the data directory if the machine is stolen. Trade-off: after a power loss
   a FileVault Mac waits at the pre-boot login screen, so the stack does not come back until someone unlocks it. Accept that for the pilot, or use a
   UPS and `sudo pmset -a autorestart 1` and plan an unlock step.
2. **Standard user `hermes`** (not an administrator): System Settings, Users and Groups, add user, account type Standard. Everything below runs as this user.
   Keep your admin account for setup only. **Do not log in as yourself on this Mac while Hermes runs**, and do not sign it in to iCloud, Mail, Slack or a browser.
3. **No sharing, firewall and stealth on.**
   ```bash
   sudo systemsetup -setremotelogin off                       # turn SSH off after setup
   sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setglobalstate on
   sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setstealthmode on
   ```
   System Settings, General, Sharing: everything off (File Sharing, Screen Sharing, Remote Management, Remote Login, AirDrop and Handoff off). The bot needs
   no inbound port and compose publishes none.
4. **Never sleep, restart after power loss.**
   ```bash
   sudo pmset -a sleep 0 disksleep 0 displaysleep 10 autorestart 1 womp 0
   ```
5. **Automatic security updates** on (Software Update, Automatic updates: install security responses and system files).
6. **Container runtime, one of:**
   - **Colima (recommended):** open source, runs headless from a LaunchDaemon with no GUI login, one command line to pin the VM size and CPU type. `brew install colima docker docker-compose`
     (as an admin, once; also `brew install docker-buildx` and add `{"cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]}` to `/Users/hermes/.docker/config.json`; then, as `hermes`, check `docker compose version` and `docker buildx version` both work before the LaunchDaemon step). Its VM uses Apple's Virtualization framework (`--vm-type vz`), so images are native arm64.
   - **OrbStack:** faster and simpler, but it is a GUI app started from a user session. Starting it at boot without a login is not something we have verified, and
     the usual workaround (automatic login of `hermes`) is incompatible with FileVault. Not recommended here; if you pick it anyway, replace `start-stack.sh`'s `colima start` line and re-test the reboot step of the checklist.
7. **Directories** (as `hermes`):
   ```bash
   mkdir -p ~/color-hermes/secrets && chmod 0700 ~/color-hermes ~/color-hermes/secrets
   git clone --branch color-hermes https://github.com/sirendhead/hermes-agent.git ~/color-hermes/repo
   ```
   The Hermes container runs as UID 10000 with no capability to chown, so its data directory lives **inside the Colima VM**, pre-created for that UID by
   `start-stack.sh` (`/var/lib/color-hermes/bots/<bot-id>`, mode 0700). A host (virtiofs) mount is not used for it. The cost: the data is not directly browsable from macOS.
8. **Host `.env`** at `~/color-hermes/repo/color/deploy/.env` (not secret; shared by every bot):
   ```
   # path INSIDE the Colima VM; each bot gets <root>/<bot-id>
   HERMES_DATA_ROOT=/var/lib/color-hermes/bots
   COLOR_HERMES_SECRETS_ROOT=/Users/hermes/color-hermes/secrets
   ACE_ENGINE_URL=https://studio.colorverse.dev
   # VM size (start-stack.sh); default 4 CPU / 8 GB = about 3 bots
   COLIMA_CPU=4
   COLIMA_MEMORY=8
   ```
   The format is strict (`host/bot.sh` reads it, not compose): one `KEY=value` per line, no quotes, no comment after a value, and only these keys plus an
   optional `HERMES_COMMIT` (a full 40-hex commit). Any other line makes `bot.sh` refuse to run.
   Each bot then gets a folder `bots/<bot-id>/` (section "Bots").
9. **Autostart at boot** (admin, once; runs as `hermes`, no GUI login needed). The `hermes` account can edit its own clone, so **do not install the plist from it**: review
   and install it from an admin-owned checkout at the approved commit (`git clone` as admin into an admin-only directory, `git checkout <approved sha>`):
   ```bash
   sudo install -m 0644 -o root -g wheel <admin-checkout>/color/deploy/host/macos/dev.color.hermes-stack.plist /Library/LaunchDaemons/
   sudo launchctl bootstrap system /Library/LaunchDaemons/dev.color.hermes-stack.plist
   ```
   `host/macos/start-stack.sh` starts Colima (arm64, `COLIMA_CPU`/`COLIMA_MEMORY`, default 4 CPU / 8 GB, 40 GB disk) and then every bot in `bots/` whose secrets are installed (`host/bot.sh <bot-id> up -d`). A bot that fails does not stop the others; the script exits non-zero and launchd retries it. The installed plist is root-owned; the script it runs executes only as `hermes`, so editing it gains nothing beyond what that account already has. The daemon is the only autostart; do not add login items.

### Pin the images (once, before the first start)

The two small images use floating tags in their Dockerfiles. Pin each by digest (use the multi-arch index digest so the same pin works on arm64 and amd64)
and commit the digest in a follow-up PR:

```bash
docker buildx imagetools inspect node:22-bookworm-slim     # copy the sha256 into color/ace-relay/Dockerfile NODE_IMAGE
docker buildx imagetools inspect alpine:3.22                # copy the sha256 into color/deploy/egress-proxy/Dockerfile ALPINE_IMAGE
```

The ace-relay image must be Node **22.21 or newer** (`NODE_USE_ENV_PROXY`, which routes `fetch` and the WebSocket through the proxy). Hermes itself is built from
the commit pinned in `compose.yaml` (`HERMES_COMMIT`); its Dockerfile pins its own base by digest. All three images are built on the Mac, so they are arm64.

## 2. Egress allowlist (two layers)

1. **Forward proxy (primary).** `hermes` and `ace-relay` sit on a Docker `internal` network that has no route out. The only
   way out is `egress-proxy`, which tunnels HTTPS (port 443 only) to hosts matching `egress-proxy/allow.txt` and refuses everything else. This is enforced by
   Docker networking inside the Colima VM, so it works the same on macOS and Linux.
   `cp egress-proxy/allow.txt.example egress-proxy/allow.txt`, as is. It already lists the ACE engine host, `llm.colorverse.dev` and `api.tavily.com`; any other host is refused.
2. **Host backstop (Linux or inside the Colima VM).** `host/nftables-egress.nft` drops anything from the egress bridge that is not the proxy's TCP 443 or DNS, and any
   container traffic to private or link-local ranges. macOS itself has no nftables, so the layer-2 backstop is **optional on the Mac mini**:
   `start-stack.sh` loads it into the Colima VM only if `nft` exists there (`colima ssh -- sudo apt-get install -y nftables` once). The macOS application firewall
   filters inbound only, so on the Mac the proxy is the single enforced layer. The file matches the per-bot bridge names compose pins (`brhi-<slot>` internal, `brhe-<slot>` egress), valid inside the VM too.
   On a Linux VPS, install it as described in the VPS section.

**Plain HTTP through the proxy (accepted for the pilot):** tinyproxy's `ConnectPort 443` limits only CONNECT tunnels. An ordinary `http://` request to an *allowlisted* host on another port would still be forwarded. Hermes and the relay only use HTTPS and the allowlist has three hosts, so this is a narrow residual; a proxy that denies every method but CONNECT would close it (follow-up). Add to the acceptance check: `host/bot.sh <bot-id> exec ace-relay node -e "fetch('http://llm.colorverse.dev:8080/').then(r=>console.log(r.status),e=>console.log('blocked'))"` should fail or be refused; record the result.

**Known limit (accepted for the pilot):** the proxy checks the CONNECT host name and then forwards encrypted bytes, so it cannot see the HTTP host inside the tunnel. A fully compromised container could therefore try to reach another site that shares the same CDN edge IPs as an allowed host. The allowlist still blocks everything else, the box holds no other data, and the bot has no tool that opens connections of its own. Closing this fully needs fixed-upstream gateways that terminate TLS per host; track it as a follow-up before widening the pilot.

Verify (from the Mac): `host/bot.sh <bot-id> exec ace-relay node -e "fetch('https://example.com').then(r=>console.log(r.status),e=>console.log('blocked'))"` prints `403` (refused by the proxy) or `blocked`, never `200`.

## 3. Secrets: Vault labels to the Mac

Each bot has two owner-only files, `relay.env` and `hermes.env` in `COLOR_HERMES_SECRETS_ROOT/<bot-id>/` (0600, dirs 0700, owned by `hermes`). They are never in the repo, in `compose.yaml`,
in chat or in a shell history. From the operator machine, with the labels available to `vault_exec` (Tailscale or a one-time SSH session to the Mac, then turn SSH off again):

```bash
# vault_exec runs cmd.exe: put the pipeline in a .cjs/.sh you control, as the Color Vault flow requires.
vault_exec ... node color/deploy/host/push-secrets.cjs <bot-id> relay  | ssh hermes@MAC COLOR_HERMES_SECRETS_ROOT=/Users/hermes/color-hermes/secrets /Users/hermes/color-hermes/repo/color/deploy/host/install-secrets.sh <bot-id> relay
vault_exec ... node color/deploy/host/push-secrets.cjs <bot-id> hermes | ssh hermes@MAC COLOR_HERMES_SECRETS_ROOT=/Users/hermes/color-hermes/secrets /Users/hermes/color-hermes/repo/color/deploy/host/install-secrets.sh <bot-id> hermes
```

Vault labels per bot (`<BOT>` = the id upper-cased, `-` as `_`): `ACE_RELAY_TOKEN_<BOT>`, `HERMES_API_SERVER_KEY_<BOT>`, `COLORLLM_HERMES_BOT_<BOT>_PROD`; the search key
`TAVILY_API_KEY_HERMES` is shared unless `TAVILY_API_KEY_HERMES_<BOT>` exists. The first bot, `pilot`, keeps its original labels (`ACE_RELAY_TOKEN`, `HERMES_API_SERVER_KEY`, `COLORLLM_HERMES_AGENT_ACE_BOT_PROD`).
The API-server label fills both `API_SERVER_KEY` (hermes.env) and `HERMES_API_KEY` (relay.env), so they cannot differ.
`install-secrets.sh` accepts only the allowlisted names and never echoes a value. Tests: `node --test color/deploy/host/test/deploy-scripts.test.cjs`.

## 4. Register the bot in ACE (admin, after the engine flag is on)

1. Console, Apps, **External bots**, Register. Name for example `Hermes Research`, provider `hermes`, transport **`socket_relay`**,
   availability **`admin_only`**. (The engine default for a new bot is `open`: set `admin_only` explicitly.) Do not enter an endpoint URL: a relay bot has none.
2. Copy the **`xsck_` connection token** shown once into Vault as label `ACE_RELAY_TOKEN_<BOT>` (bot `pilot`: `ACE_RELAY_TOKEN`). Do **not** paste it into chat, a ticket or a file in the repo.
   It is stored hashed and is never shown again; if lost, use **Rotate connection token** (this drops the live sockets).
3. Attach the bot to the pilot channel and open a DM with it (system admins only, because of `admin_only`).
4. **Allowlist the channels.** Hermes' built-in memory is one store for the whole instance (not per channel), and it is loaded into later replies. So **one instance serves one audience**.
   Set `ACE_ALLOWED_CHANNEL_IDS=<id>,<id>` in `bots/<bot-id>/bot.env` (compose refuses to start without it; `*` means every channel and is for a throwaway test only).
   Only list channels whose members may all read what the others told the bot. Any other channel gets a polite refusal and nothing reaches Hermes. The first mention from a
   new channel logs `envelope_rejected` with its `channel_id` (ids are not secrets); add it to the list and `host/bot.sh <bot-id> up -d ace-relay`.
   Never reuse a data directory across audiences: to reassign the bot to a different audience (or after any period when it served more channels), stop it and start from a fresh `HERMES_DATA_ROOT/<bot-id>`, because `MEMORY.md` and `USER.md` persist there. A different audience should get its own bot (section "Bots").
   If you cannot accept shared memory, set `memory_enabled` and `user_profile_enabled` to `false` in `hermes/config.yaml`.

## Bots (several Hermes bots on one host)

Each bot is its own compose project (`hermes-<bot-id>`) with its own containers, egress proxy, private networks, data dir (memory),
secrets dir, gateway key and persona. Bots cannot reach each other and never share memory, so give each audience or role its own bot.
The image is built once and shared; `allow.txt` and the locked `hermes/config.yaml` are shared too.

`bots/<bot-id>/` (git-ignored; copy `bots/_example/`):
- `bot.env`: exactly two keys, `BOT_SLOT` (1-250, no leading zero, unique on the host; it picks the bot's subnets) and `ACE_ALLOWED_CHANNEL_IDS`.
  `bot.sh` refuses any other key, so a bot file cannot redirect data, secrets, the project name, the image commit or another bot's channels.
- Never run plain `docker compose config` (it prints the resolved secrets); `bot.sh` refuses `config` without `--quiet`.
- `SOUL.md`: the persona (who the bot is, how it answers), mounted read-only, at most 16 KB. It must be your own text: Hermes seeds its default only over a missing or legacy-template file.

**Add a bot** (id: a-z, 0-9, `-`, at most 24 characters):
1. ACE Console: register a `socket_relay` bot, `admin_only`; store its `xsck_` token in Vault as `ACE_RELAY_TOKEN_<BOT>`.
2. Vault: `HERMES_API_SERVER_KEY_<BOT>` (`openssl rand -hex 32`) and a gateway key `COLORLLM_HERMES_BOT_<BOT>_PROD` (`colorllm-onboard`: `color-llm/sonnet` + `color-llm/haiku`, its own budget).
3. On the Mac, as `hermes`: `cp -R bots/_example bots/<bot-id>`, set `BOT_SLOT` and the channel ids, write `SOUL.md`.
4. Push its secrets (section 3, with `<bot-id>`).
5. `host/macos/start-stack.sh` (starts only what is not running), then `host/bot.sh <bot-id> logs ace-relay` shows `connected`.
6. Attach the bot to its channels in ACE.

**Remove a bot:** revoke it in ACE, `host/bot.sh <bot-id> down`, revoke its gateway key, delete `bots/<bot-id>`, its secrets dir, and (to drop its memory)
`colima ssh -- sudo rm -rf /var/lib/color-hermes/bots/<bot-id>`.

**Sizing:** a bot is capped at about 2.4 GB (hermes 2 GB, relay 256 MB, proxy 128 MB) and idles near 400 MB. The default VM (4 CPU / 8 GB) holds about 3 bots; 8 CPU / 20 GB holds 8-10 (leave room for anything else on the Mac).
Resize with `COLIMA_CPU`/`COLIMA_MEMORY` in `.env`, then `colima stop && host/macos/start-stack.sh` (every bot restarts).

## 5. Start, stop, update

Always go through `host/bot.sh <bot-id>` (it picks the bot's env files and project name; bare `docker compose` refuses to run):

```bash
cd ~/color-hermes/repo/color/deploy
host/macos/start-stack.sh             # start every configured bot (what the LaunchDaemon runs at boot)
host/bot.sh pilot build               # hermes builds from the pinned commit; first build takes a while
host/bot.sh pilot up -d
host/bot.sh pilot ps                  # hermes (healthy), ace-relay (healthy), egress-proxy
host/bot.sh pilot logs -f ace-relay   # JSON lines: connected, envelope_acked, reply_sent. No tokens, no message text.
host/bot.sh pilot stop                # stop; sockets close, readiness goes offline within about 2 minutes
host/bot.sh pilot down                # stop and remove containers; data stays in HERMES_DATA_ROOT/pilot
```

Upgrade Hermes: change the commit in `compose.yaml` (`HERMES_COMMIT` default) through a PR that also records why, merge it, `git pull` in the clone,
`host/bot.sh pilot build hermes && host/bot.sh pilot up -d` (canary), then `host/macos/start-stack.sh` for the rest. Every bot uses the same image. Never track a branch on this box. Run any maintenance as the `hermes` user over a short-lived SSH session.

## 6. Revoke (any of these)

| Goal | Action |
|---|---|
| Stop the bot now | ACE Console, External bots, **Revoke** (clears the token hash and drops live sockets; `/open` answers 401 from then on). Then `host/bot.sh <bot-id> down` on the Mac. |
| Token leaked or box suspected | **Rotate connection token** in the console (the old token and live sockets die at once), store the new one in Vault as that bot's `ACE_RELAY_TOKEN_<BOT>`, push it with the section 3 pipeline (`push-secrets.cjs <bot-id> relay | ... install-secrets.sh <bot-id> relay`), `host/bot.sh <bot-id> up -d --force-recreate ace-relay`. |
| LLM gateway key leaked | Revoke or rotate that key on color-llm (the subscription token is not on this box), update that bot's `COLORLLM_HERMES_BOT_<BOT>_PROD` in Vault, push it with the section 3 pipeline (target `hermes`), `host/bot.sh <bot-id> up -d --force-recreate hermes`. |
| Search key leaked | Revoke it **at the search provider**, create a new one, update its Vault label, push target `hermes` (section 3 pipeline) for every bot that uses it, then `host/bot.sh <bot-id> up -d --force-recreate hermes` for each. |
| A bot's Hermes API key (`HERMES_API_SERVER_KEY_<BOT>`) | Generate a new value in Vault, then push **both** targets, `relay` and `hermes` (section 3 pipeline), and `host/bot.sh <bot-id> up -d --force-recreate hermes ace-relay`. Updating only one side makes every relay request fail with 401. |
| Box compromised | Revoke the bot, wipe the Mac (erase all content and settings), rotate every label above. The box holds nothing else. |

## 7. Pilot checklist (operator)

- [ ] `host/bot.sh <bot-id> ps` shows all three healthy; `ace-relay` logs `connected`.
- [ ] Reboot test: restart the Mac, unlock FileVault if needed, and the stack comes back with no GUI login (`~/color-hermes/stack.log`).
- [ ] Console shows the bot **readiness `connected`** (detail `socket_live`); `host/bot.sh <bot-id> stop ace-relay` flips it to `offline` within about 2 minutes, and `up` brings it back.
- [ ] **DM:** ask a research question; one reply arrives in the same DM. Ask a follow-up in the same thread; Hermes answers with that thread's context.
- [ ] **@mention** in the pilot channel: one threaded reply under the mention.
- [ ] **Routine:** a scheduled task with a text prompt addressed to the bot runs once and posts its reply.
- [ ] **Negative checks:** ask it to run a command or write a file; it declines (no such tool). A non-admin cannot attach it (`admin_only`). A mention from a channel not in `ACE_ALLOWED_CHANNEL_IDS` gets the refusal. A message containing `@file:/opt/data/config.yaml` does not echo any file content.
- [ ] **Egress:** the verify command in section 2 is refused; `host/bot.sh <bot-id> logs egress-proxy` shows only the allowed hosts (ACE, `llm.colorverse.dev`, the search host).
- [ ] **Gateway:** color-llm spend for the `COLORLLM_HERMES_AGENT_ACE_BOT_PROD` key shows requests only on `color-llm/sonnet` or `color-llm/haiku`, within its budget.
- [ ] **Revoke:** revoke in the console; readiness becomes `disabled`, the relay logs `open_failed` with 401 and retries slowly, and no new run reaches the box.

## What the adapter guarantees (code: `color/ace-relay`)

- Acks every envelope within milliseconds, before Hermes starts (the engine allows 10 s); one reply frame per run, `completed` or `failed`.
- Reply text is cut to the engine limit (16,000 chars) and the frame to 64 KiB. Inbound frames over 64 KiB close the socket with 1009.
- Reconnects with exponential backoff and full jitter; opens a second socket at 55 minutes and closes the old one, before the server's 60-minute refresh.
- The token goes only in the `Authorization` header of the `/open` call to the configured engine host. The returned ticket URL must be `wss://` on that same host.
- Inbound text is untrusted data: it is passed to Hermes as the user message and is never executed, templated or logged. `@file:`, `@folder:`, `@git:`, `@url:`, `@diff`, `@staged` and `@word:value` triggers get a zero-width space after the `@`, so Hermes does not expand them into local file reads. Logs hold ids, counts, codes and durations.
- Hermes session id = hash of the ACE channel id and thread root (one transcript per ACE thread); session key = hash of the channel id (Hermes' per-channel memory scope).
  In a 1:1 DM each new top-level message is a new ACE thread, so recall across separate DM messages comes from Hermes' built-in memory, not from the transcript.

## Variant: Linux VPS (Ubuntu LTS)

Same `compose.yaml`, same config. Differences:

- **Bootstrap (root, once):** non-root `deploy` user with key-only SSH; `ufw default deny incoming` with SSH allowed only from one fixed address or the Tailscale
  interface; `unattended-upgrades`; Docker Engine and the compose plugin from the official repo. Do not add `deploy` to the `docker` group; use `sudo host/bot.sh <bot-id> ...`.
- **Paths:** clone to `/opt/color-hermes` (`sudo git clone --branch color-hermes https://github.com/sirendhead/hermes-agent.git /opt/color-hermes`); secrets in
  `/etc/color-hermes/<bot-id>/{relay,hermes}.env` (root 0600, compose default); data in `/srv/color-hermes/bots/<bot-id>`, created with the image UID:
  `sudo install -d -o 10000 -g 10000 -m 0700 /srv/color-hermes/bots/<bot-id>`. No host `.env` is needed; each bot still needs `bots/<bot-id>/`.
- **Secrets installer as root:** `echo 'deploy ALL=(root) NOPASSWD: /opt/color-hermes/color/deploy/host/install-secrets.sh' | sudo tee /etc/sudoers.d/color-hermes >/dev/null && sudo chmod 0440 /etc/sudoers.d/color-hermes && sudo visudo -cf /etc/sudoers.d/color-hermes`,
  then push with `ssh deploy@BOX sudo /opt/color-hermes/color/deploy/host/install-secrets.sh <bot-id> relay|hermes`.
- **Docker daemon:** `sudo install -m 0644 /opt/color-hermes/color/deploy/host/daemon.json /etc/docker/daemon.json && sudo systemctl restart docker`.
- **nftables backstop (VPS only):** `sudo install -D -m 0644 host/nftables-egress.nft /etc/nftables.d/color-hermes-egress.nft && sudo nft -f /etc/nftables.d/color-hermes-egress.nft`,
  included from `/etc/nftables.conf` with `nftables.service` ordered after `docker.service`.
- **Autostart:** compose services use `restart: unless-stopped`; Docker is enabled at boot. For a compromised box, delete the VPS instead of wiping a Mac.

## Troubleshooting

- **hermes fails on the read-only `config.yaml` or `.env` mount** (a write or chown error naming `/opt/data/config.yaml` or `/opt/data/.env`). Do **not** make either file writable by the Hermes user: that lets the runtime replace its own policy. Stop, keep the box offline, and report the exact error in the PR so the image or config can be fixed instead.
- **hermes cannot write `/opt/data` (permission denied) on the Mac.** Check inside the VM: `colima ssh -- ls -ldn /var/lib/color-hermes/bots/<bot-id>` must show owner `10000 10000`, mode 0700, and `HERMES_DATA_ROOT` must be that VM path (not a macOS path).
- **hermes will not start non-root (s6 / read-only fs error).** The image's supported non-root start is `user: 10000:10000` (its own `hermes` user) with a pre-owned
  data directory, as configured. If your build still needs root for s6, make the smallest change and re-test: remove `user:` and `no-new-privileges` from the `hermes`
  service, keep `cap_drop: [ALL]` and add back only `CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER`, keep `HERMES_UID/HERMES_GID`. For a "read-only file system" error
  add a `tmpfs` for that exact path rather than dropping `read_only`. Record what you changed in the PR.
- **`ace-relay` logs `open_failed` code `bad_ticket_url`.** `ACE_ENGINE_URL` is not the engine's public host: the engine returns its wss ticket on `ACE_PUBLIC_URL` (`studio.colorverse.dev`), and the relay only dials the host it was configured with. Set `ACE_ENGINE_URL=https://studio.colorverse.dev` and allow that host in `allow.txt`.
- **`ace-relay` logs `open_failed` status 404.** The engine flag `EXTERNAL_SOCKET_RELAY` is off.  **401:** wrong or rotated token, or the bot is revoked.  **429 socket_cap:** four sockets already open for this bot.
- **`ace-relay` cannot connect through the proxy.** Confirm `host/bot.sh <bot-id> logs egress-proxy` shows the engine host being refused or allowed; fix `allow.txt` and `host/bot.sh <bot-id> restart egress-proxy`.
- **Hermes errors reaching the LLM.** `llm.colorverse.dev` is missing from `allow.txt`; or the gateway answers 401 (key revoked or over budget) or 404 (model alias `color-llm/sonnet` or `color-llm/haiku` not enabled for this key).
- **Stack does not return after a reboot.** FileVault is waiting at the pre-boot screen, or the LaunchDaemon is not loaded: `sudo launchctl print system/dev.color.hermes-stack` and read `~/color-hermes/stack.log`.
