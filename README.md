# Voice Web Bridge Proxy (Node.js)

Self-contained TypeScript + Express + `ws` relay server for **Voice Web Bridge**.

It lets small Minecraft servers enable the browser voice client **without opening extra ports or hosting Nginx**:
1. The Minecraft server plugin connects outbound to `/bridge-ws` over a single WebSocket (`ws://` or `wss://`).
2. Players receive a link to the exact same `voicechat.html` page hosted by this proxy (`https://voice.example.com/voicechat.html?id=<serverId>.<sessionUuid>`).
3. The proxy validates every message against the real Voice Web Bridge protocol (strict JSON allowlist + RFC 6716 Opus packet validation + rate/size limits) and multiplexes browser clients over that server's single WebSocket tunnel.

> This directory is intentionally self-contained so it can be extracted cleanly into its own repository.

## Quick start

```bash
cd proxy
npm install
cp .env.example .env   # edit PUBLIC_URL, WEBPAGE_DIR, etc.
npm run build
npm start
```

For local development with auto-reload:

```bash
npm run dev
```

## Running behind Nginx

See [`nginx.conf.example`](nginx.conf.example):
- Serves browsers over **HTTPS / WSS** (required by browsers for microphone `getUserMedia`).
- Allows Minecraft plugins to connect to `/bridge-ws` over either **`wss://`** (HTTPS) or **`ws://`** (plain HTTP).
- Set `PUBLIC_URL=https://voice.example.com` and `TRUST_PROXY=true` in `.env` so player links always use `https://` even when a plugin connects via plain `ws://`.

## Endpoints

| Path | Protocol | Purpose |
|---|---|---|
| `/`, `/voicechat.html`, `/app.js`, `/styles.css`, `/lib/*` | HTTP GET | Strict allowlist static serving of the browser voice client |
| `/health` | HTTP GET | JSON health check (`status`, `servers`, `clients`, `uptimeSeconds`) |
| `/bridge-ws` | WebSocket (`ws://` or `wss://`) | Single multiplexed tunnel from a Minecraft server plugin |
| `/voice-ws?id=<serverId>.<sessionUuid>` | WebSocket (`wss://`) | Browser voice client connection |

## Protocol validation & abuse protection

Because the proxy is designed to be public and token-free, it validates all traffic strictly so it cannot be misused as a generic tunnel:

- **Browser → Plugin text:** only `config`, `mic_state`, and `request_players` with exact schemas (re-serialized cleanly, max 256 B, rate-limited).
- **Plugin → Browser text:** only `info`, `error`, `welcome`, `players`, `control`, and `speaker` with exact schemas and bounded string/array lengths (re-serialized cleanly).
- **Browser → Plugin binary:** valid RFC 6716 mono Opus packets (`1..1500` B, <= 60 ms duration, per-client frame + byte-rate caps).
- **Plugin → Browser binary:** valid `[0x02][16-byte non-zero speaker UUID][RFC 6716 Opus packet]` envelopes (`18..1517` B), supporting both single-client (`0x04`) and fan-out (`0x05 MULTI_BINARY`) opcodes.
- **Anti-hijacking without auth:** plugins automatically persist a random `(serverId, serverSecret)` pair locally; the proxy verifies `serverSecret` on reconnect and holds a 5-minute grace window on disconnect so another server cannot steal an active ID while legitimate reconnects keep existing chat links working.
- **Backpressure:** audio frames are dropped for lagging browser sockets (`bufferedAmount > CLIENT_MAX_BUFFERED_BYTES`) rather than stalling the tunnel.

## Tests

```bash
npm test
npm run typecheck
npm run build
```

## Extracting to a separate repository

1. Copy/split `proxy/` into its own repository.
2. Copy the `webpage/` assets (`voicechat.html`, `app.js`, `styles.css`, `lib/`) into a folder (or git submodule) and point `WEBPAGE_DIR` to it.
