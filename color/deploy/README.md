# Hermes as an ACE external bot (socket_relay), on a dedicated VPS

Tracking: ace-desktop#1339. Operator decisions (2026-12-08): new dedicated VPS, transport `socket_relay`
(the box dials out, no inbound port), Hermes job = research + memory with **no shell and no file writes**,
availability `admin_only` for the pilot.

```
ACE engine <--WSS (xsck_ token, outbound only)-- ace-relay --http, internal net--> hermes (api_server only)
                                                      \                               \
                                                       +------ egress-proxy (CONNECT 443, host allowlist) ------> LLM host, search host, ACE host
```

Nothing here runs on a developer machine. The box holds only its own three secrets (below) and no other Color data.

## Prerequisites (not in this PR)

1. **Engine flag.** `EXTERNAL_SOCKET_RELAY` is off in prod; with it off, registering a `socket_relay` bot returns 404
   `feature_disabled` and `/connections/open` returns 404. Do the engine item of ace-desktop#1339 first
   (flag on, migration 0274 and the `EXTERNAL_RELAY` Durable Object binding verified in prod).
2. Three Vault labels exist (labels only, never values in chat): `ACE_RELAY_TOKEN` (created at registration, step 4),
   `HERMES_API_SERVER_KEY` (generate: `openssl rand -hex 32`, at least 16 characters), `HERMES_MODEL_API_KEY`, plus one search-provider key
   label (default `TAVILY_API_KEY`).
3. You know the two provider hosts (LLM, search) and have filled `hermes/config.yaml` (`REPLACE_*`) and `egress-proxy/allow.txt`.

## 1. Bootstrap the VPS (Ubuntu LTS)

Provision a small box (2 vCPU, 4 GB RAM, 40 GB disk is plenty). Do these as root once, from the provider console or the first SSH login.

```bash
# a. non-root admin user, key-only SSH
adduser --disabled-password --gecos "" deploy && usermod -aG sudo deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh      # then put YOUR public key in authorized_keys
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/; s/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
systemctl reload ssh

# b. firewall: deny all inbound except SSH from ONE fixed address or the Tailscale interface
apt-get update && apt-get install -y ufw unattended-upgrades
ufw default deny incoming && ufw default allow outgoing
ufw allow from <YOUR_FIXED_IP> to any port 22 proto tcp        # or: ufw allow in on tailscale0 to any port 22
ufw enable
dpkg-reconfigure -plow unattended-upgrades                      # security updates, automatic

# c. docker engine + compose plugin from the official repo: https://docs.docker.com/engine/install/ubuntu/
```

Notes: the bot needs **no inbound port**: `ufw` stays deny-inbound, and compose publishes none. Do not add the
`deploy` user to the `docker` group on a shared box; use `sudo docker compose`.

Put the repo on the box at `/opt/color-hermes` (a read-only clone is enough):
`sudo git clone --branch color-hermes https://github.com/sirendhead/hermes-agent.git /opt/color-hermes`.
Let the deploy user run only the secrets installer as root, without a password (it is root-owned in the root-owned clone):
`echo 'deploy ALL=(root) NOPASSWD: /opt/color-hermes/color/deploy/host/install-secrets.sh' | sudo tee /etc/sudoers.d/color-hermes >/dev/null && sudo chmod 0440 /etc/sudoers.d/color-hermes && sudo visudo -cf /etc/sudoers.d/color-hermes`.
Then create the data directory with the image's `hermes` UID: `sudo install -d -o 10000 -g 10000 -m 0700 /srv/color-hermes/data`.
Install the hardened Docker daemon settings and restart: `sudo install -m 0644 /opt/color-hermes/color/deploy/host/daemon.json /etc/docker/daemon.json && sudo systemctl restart docker`.

### Pin the images (once, before the first start)

The two small images use floating tags in their Dockerfiles. Pin each by digest and commit the digest in a follow-up PR:

```bash
docker buildx imagetools inspect node:22-bookworm-slim     # copy the sha256 into color/ace-relay/Dockerfile NODE_IMAGE
docker buildx imagetools inspect alpine:3.22                # copy the sha256 into color/deploy/egress-proxy/Dockerfile ALPINE_IMAGE
```

The ace-relay image must be Node **22.21 or newer** (`NODE_USE_ENV_PROXY`, which routes `fetch` and the WebSocket through the
proxy). Hermes itself is built from the commit pinned in `compose.yaml` (`HERMES_COMMIT`); its Dockerfile pins its own base by digest.

## 2. Egress allowlist (two layers)

1. **Forward proxy (primary).** `hermes` and `ace-relay` sit on a Docker `internal` network that has no route out. The only
   way out is `egress-proxy`, which tunnels HTTPS (port 443 only) to hosts matching `egress-proxy/allow.txt` and refuses everything else.
   `cp egress-proxy/allow.txt.example egress-proxy/allow.txt`, then replace `REPLACE_LLM_HOST` and `REPLACE_SEARCH_HOST`.
   Left as is, the placeholders match nothing, so the box fails closed. The ACE engine host is already in the example.
2. **nftables backstop (host).** `host/nftables-egress.nft` drops anything from the egress bridge that is not the proxy's TCP 443 or DNS, and any
   container traffic to private or link-local ranges. Install it after Docker is up:
   `sudo install -D -m 0644 host/nftables-egress.nft /etc/nftables.d/color-hermes-egress.nft && sudo nft -f /etc/nftables.d/color-hermes-egress.nft`,
   and include it from `/etc/nftables.conf` with `nftables.service` ordered after `docker.service`.

**Known limit (accepted for the pilot):** the proxy checks the CONNECT host name and then forwards encrypted bytes, so it cannot see the HTTP host inside the tunnel. A fully compromised container could therefore try to reach another site that shares the same CDN edge IPs as an allowed host. The allowlist still blocks everything else, the box holds no other data, and the bot has no tool that opens connections of its own. Closing this fully needs fixed-upstream gateways that terminate TLS per host; track it as a follow-up before widening the pilot.

Because Hermes reaches only the provider hosts, use **one** keyed search provider for both search and extract (`web.backend` in the
config) so the provider reads pages and Hermes never fetches arbitrary sites. A direct fetch of a random page is refused by design.

Verify (from the box): `docker compose exec ace-relay node -e "fetch('https://example.com').then(r=>console.log(r.status),e=>console.log('blocked'))"` prints `403` (refused by the proxy) or `blocked`, never `200`.

## 3. Secrets: Vault labels to the box

Secrets exist in two root-only files on the box, `/etc/color-hermes/relay.env` and `/etc/color-hermes/hermes.env` (0600 root:root). They are never in
the repo, in `compose.yaml`, in chat or in a shell history. From the operator machine, with the labels available to `vault_exec`:

```bash
# vault_exec runs cmd.exe: put the pipeline in a .cjs/.sh you control, as the Color Vault flow requires.
vault_exec ... node color/deploy/host/push-secrets.cjs relay  | ssh deploy@BOX sudo /opt/color-hermes/color/deploy/host/install-secrets.sh relay
vault_exec ... node color/deploy/host/push-secrets.cjs hermes | ssh deploy@BOX sudo /opt/color-hermes/color/deploy/host/install-secrets.sh hermes
```

`HERMES_API_SERVER_KEY` fills both `API_SERVER_KEY` (hermes.env) and `HERMES_API_KEY` (relay.env), so they cannot differ.
`install-secrets.sh` accepts only the allowlisted names and never echoes a value. `.env.example` lists the variable names.

## 4. Register the bot in ACE (admin, after the engine flag is on)

1. Console, Apps, **External bots**, Register. Name for example `Hermes Research`, provider `hermes`, transport **`socket_relay`**,
   availability **`admin_only`**. (The engine default for a new bot is `open`: set `admin_only` explicitly.) Do not enter an endpoint URL: a relay bot has none.
2. Copy the **`xsck_` connection token** shown once into Vault as label `ACE_RELAY_TOKEN`. Do **not** paste it into chat, a ticket or a file in the repo.
   It is stored hashed and is never shown again; if lost, use **Rotate connection token** (this drops the live sockets).
3. Attach the bot to the pilot channel and open a DM with it (system admins only, because of `admin_only`).
4. **Allowlist the channels.** Hermes' built-in memory is one store for the whole instance (not per channel), and it is loaded into later replies. So **one instance serves one audience**.
   Create `color/deploy/.env` next to `compose.yaml` with `ACE_ALLOWED_CHANNEL_IDS=<id>,<id>` (compose refuses to start without it; `*` means every channel and is for a throwaway test only).
   Only list channels whose members may all read what the others told the bot. Any other channel gets a polite refusal and nothing reaches Hermes. The first mention from a
   new channel logs `envelope_rejected` with its `channel_id` (ids are not secrets); add it to the list and `docker compose up -d ace-relay`.
   Never reuse a data directory across audiences: to reassign the bot to a different audience (or after any period when it served more channels), stop the stack and start from a fresh `/srv/color-hermes/data`, because `MEMORY.md` and `USER.md` persist there.
   If you cannot accept shared memory, set `memory_enabled` and `user_profile_enabled` to `false` in `hermes/config.yaml`.

## 5. Start, stop, update

```bash
cd /opt/color-hermes/color/deploy
sudo docker compose build               # hermes builds from the pinned commit; first build takes a while
sudo docker compose up -d
sudo docker compose ps                  # hermes (healthy), ace-relay (healthy), egress-proxy
sudo docker compose logs -f ace-relay   # JSON lines: connected, envelope_acked, reply_sent. No tokens, no message text.
sudo docker compose stop                # stop; sockets close, readiness goes offline within about 2 minutes
sudo docker compose down                # stop and remove containers; data stays in /srv/color-hermes/data
```

Upgrade Hermes: change the commit in `compose.yaml` (`HERMES_COMMIT` default) through a PR that also records why, merge it, `git pull` on the box,
`sudo docker compose build hermes && sudo docker compose up -d`. Never track a branch on this box.

## 6. Revoke (any of these)

| Goal | Action |
|---|---|
| Stop the bot now | ACE Console, External bots, **Revoke** (clears the token hash and drops live sockets; `/open` answers 401 from then on). Then `docker compose down` on the box. |
| Token leaked or box suspected | **Rotate connection token** in the console (the old token and live sockets die at once), store the new one in Vault as `ACE_RELAY_TOKEN`, re-run `push-secrets.cjs relay`, `docker compose up -d --force-recreate ace-relay`. |
| LLM or search key leaked | Rotate the provider key, update its Vault label, re-run `push-secrets.cjs hermes`, `docker compose up -d --force-recreate hermes`. |
| Shared Hermes API key (`HERMES_API_SERVER_KEY`) | Generate a new value in Vault, then re-run **both** `push-secrets.cjs relay` and `push-secrets.cjs hermes` and `docker compose up -d --force-recreate hermes ace-relay`. Updating only one side makes every relay request fail with 401. |
| Box compromised | Revoke the bot, delete the VPS, rotate every label above. The box holds nothing else. |

## 7. Pilot checklist (operator)

- [ ] `docker compose ps` shows all three healthy; `ace-relay` logs `connected`.
- [ ] Console shows the bot **readiness `connected`** (detail `socket_live`); `docker compose stop ace-relay` flips it to `offline` within about 2 minutes, and `up` brings it back.
- [ ] **DM:** ask a research question; one reply arrives in the same DM. Ask a follow-up in the same thread; Hermes answers with that thread's context.
- [ ] **@mention** in the pilot channel: one threaded reply under the mention.
- [ ] **Routine:** a scheduled task with a text prompt addressed to the bot runs once and posts its reply.
- [ ] **Negative checks:** ask it to run a command or write a file; it declines (no such tool). A non-admin cannot attach it (`admin_only`). A mention from a channel not in `ACE_ALLOWED_CHANNEL_IDS` gets the refusal. A message containing `@file:/opt/data/config.yaml` does not echo any file content.
- [ ] **Egress:** the verify command in section 2 is refused; `docker compose logs egress-proxy` shows only the three allowed hosts.
- [ ] **Revoke:** revoke in the console; readiness becomes `disabled`, the relay logs `open_failed` with 401 and retries slowly, and no new run reaches the box.

## What the adapter guarantees (code: `color/ace-relay`)

- Acks every envelope within milliseconds, before Hermes starts (the engine allows 10 s); one reply frame per run, `completed` or `failed`.
- Reply text is cut to the engine limit (16,000 chars) and the frame to 64 KiB. Inbound frames over 64 KiB close the socket with 1009.
- Reconnects with exponential backoff and full jitter; opens a second socket at 55 minutes and closes the old one, before the server's 60-minute refresh.
- The token goes only in the `Authorization` header of the `/open` call to the configured engine host. The returned ticket URL must be `wss://` on that same host.
- Inbound text is untrusted data: it is passed to Hermes as the user message and is never executed, templated or logged. `@file:`, `@folder:`, `@git:`, `@url:`, `@diff`, `@staged` and `@word:value` triggers get a zero-width space after the `@`, so Hermes does not expand them into local file reads. Logs hold ids, counts, codes and durations.
- Hermes session id = hash of the ACE channel id and thread root (one transcript per ACE thread); session key = hash of the channel id (Hermes' per-channel memory scope).
  In a 1:1 DM each new top-level message is a new ACE thread, so recall across separate DM messages comes from Hermes' built-in memory, not from the transcript.

## Troubleshooting

- **hermes fails on the read-only `config.yaml` or `.env` mount** (a write or chown error naming `/opt/data/config.yaml` or `/opt/data/.env`). Do **not** make either file writable by the Hermes user: that lets the runtime replace its own policy. Stop, keep the box offline, and report the exact error in the PR so the image or config can be fixed instead.
- **hermes will not start non-root (s6 / read-only fs error).** The image's supported non-root start is `user: 10000:10000` (its own `hermes` user) with a pre-owned
  data directory, as configured. If your build still needs root for s6, make the smallest change and re-test: remove `user:` and `no-new-privileges` from the `hermes`
  service, keep `cap_drop: [ALL]` and add back only `CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER`, keep `HERMES_UID/HERMES_GID`. For a "read-only file system" error
  add a `tmpfs` for that exact path rather than dropping `read_only`. Record what you changed in the PR.
- **`ace-relay` logs `open_failed` status 404.** The engine flag `EXTERNAL_SOCKET_RELAY` is off.  **401:** wrong or rotated token, or the bot is revoked.  **429 socket_cap:** four sockets already open for this bot.
- **`ace-relay` cannot connect through the proxy.** Confirm `docker compose logs egress-proxy` shows the engine host being refused or allowed; fix `allow.txt` and `docker compose restart egress-proxy`.
- **Hermes errors reaching the LLM.** The LLM host is missing from `allow.txt`, or `model.base_url` differs from the allowed host.
