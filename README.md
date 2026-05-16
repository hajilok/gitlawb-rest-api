# gitlawb-opengateway-proxy

> Tiny zero-dependency Node proxy that exposes the free, no-API-key
> [Gitlawb Opengateway](https://opengateway.gitlawb.com) (Xiaomi MiMo route)
> as a plain OpenAI-compatible REST API on `http://localhost:19911/v1`.

Drop-in target for the **OpenAI SDK**, **Cline**, **Continue**, **Cursor**,
or anything else that speaks OpenAI.

```bash
node server.mjs
# -> point your client at http://localhost:19911/v1
```

## Why?

The upstream gateway at `https://opengateway.gitlawb.com/v1/xiaomi-mimo` is:

- **Free**, no signup, no API key.
- Already OpenAI-compatible.
- Returns `mimo-v2.5-pro`, `mimo-v2.5`, `mimo-v2-pro`, `mimo-v2-omni`,
  `mimo-v2-flash` (and TTS variants).

…but most agent UIs *require* you to enter an API key, force you onto a
preset provider list, or choke on the `reasoning_content` SSE field that
Xiaomi MiMo emits. This proxy smooths all of that over.

## Quick start

```bash
# 1. run it (Node ≥ 18 required)
node server.mjs

# 2. test it
curl -s http://localhost:19911/v1/models
curl -s http://localhost:19911/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"mimo-v2.5-pro","messages":[{"role":"user","content":"hi"}]}'
```

In your client of choice, set:

| | |
|---|---|
| **Base URL** | `http://localhost:19911/v1` |
| **API key**  | any non-empty string (e.g. `none`) |
| **Model**    | `mimo-v2.5-pro` |

## Endpoints

| Method + path | Behaviour |
|---|---|
| `GET  /health`                | Sanity check (returns config) |
| `GET  /v1/models`             | Proxied from upstream `/models` (falls back to a static list if upstream is unreachable) |
| `POST /v1/chat/completions`   | Proxied to upstream; supports `stream: true` |

CORS is wide open (`*`) so the proxy is usable from any local browser tool.

## Environment variables

| Var | Default | Purpose |
|---|---|---|
| `PORT`            | `19911`                                            | Listen port |
| `UPSTREAM_BASE`   | `https://opengateway.gitlawb.com/v1/xiaomi-mimo`   | Override gateway sub-route |
| `MERGE_REASONING` | `0`                                                | `1` = fold `reasoning_content` into `content` as `<think>...</think>` |
| `DROP_KEEPALIVE`  | `1`                                                | Drop upstream's empty keepalive chunks |
| `DEBUG`           | `0`                                                | Verbose request logging |

## Install as a global CLI

```bash
npm install -g .
gitlawb-opengateway-proxy        # starts the server on PORT=19911
```

## Reasoning models — keep `reasoning_content` visible

The proxy passes `reasoning_content` through unchanged by default. If your
client doesn't render that field, run with `MERGE_REASONING=1` so the
reasoning is inlined into `content` as a `<think>...</think>` block instead:

```bash
MERGE_REASONING=1 node server.mjs
```

## See also

- Skill file for AI agents: [`SKILL.md`](./SKILL.md)
- Upstream gateway: https://opengateway.gitlawb.com

## License

MIT
