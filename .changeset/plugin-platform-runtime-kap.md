---
"@moonshot-ai/kap-server": minor
---

Add `POST /api/v1/plugins/{plugin_id}/backend:call` and `ctx.backend.call`, binary `net:fetch` (`body_base64` up to 25 MB, `redirect: "manual"`, and abort cancellation), loopback external OAuth routes (`auth:begin`, `auth:complete`, `auth:cancel`), guarded read-only workspace routes (`workspace:list-files`, `workspace:read-text`, `workspace:git-status`), single-request self-contained circular ESM bundling in `host.html`, multi-slot `keepAlive` and `ctx.i18n.t` sandbox bridge support, and shared pooled plugin MCP execution with optional `session_id`.
