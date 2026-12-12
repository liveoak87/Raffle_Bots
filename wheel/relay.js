import { DurableObject } from "cloudflare:workers";
import { authorizeBridge } from "./bridgeAuth.mjs";

// One outbound connection per bot. Only the bot owns draw state, Telegram credentials and permissions.
export class BotConnection extends DurableObject {
  pending = new Map();

  async fetch(request) {
    if (!(await authorizeBridge(request, this.env, this.ctx.storage.kv)))
      return new Response(null, { status: 403 });
    const [client, server] = Object.values(new WebSocketPair());
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "Reconnected");
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  connected() {
    return this.ctx.getWebSockets().some((ws) => ws.readyState === 1);
  }

  async call(payload) {
    const socket = this.ctx.getWebSockets().find((ws) => ws.readyState === 1);
    if (!socket || this.pending.size >= 200) return { status: 503, error: "Reconnecting to the bot…" };
    const id = crypto.randomUUID();
    try {
      return await new Promise((resolve) => {
        const timer = setTimeout(
          () => resolve({ status: 504, error: "Connection timed out. Please try again." }),
          25000,
        );
        this.pending.set(id, (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        socket.send(JSON.stringify({ id, payload }));
      });
    } finally {
      this.pending.delete(id);
    }
  }

  webSocketMessage(_ws, message) {
    const { id, reply } = JSON.parse(message);
    this.pending.get(id)?.(reply);
  }

  webSocketClose(ws, code) {
    if (code !== 1006) ws.close();
  }
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    // Include the initial navigation in Worker metrics even if the WebView
    // never runs JavaScript. The fragment with Telegram auth stays client-side.
    if (pathname === "/") return env.ASSETS.fetch(request);
    const conn = env.CONNECTIONS.getByName(env.BOT);
    const json = (data, status) =>
      Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
    if (pathname === "/bridge") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket" || !request.headers.has("Authorization"))
        return json({}, 403);
      return conn.fetch(request);
    }
    if (pathname === "/health") {
      const ok = await conn.connected();
      return json({ ok }, ok ? 200 : 503);
    }
    if (pathname !== "/api" || request.method !== "POST") return json({}, 404);
    if (
      request.headers.get("Origin") !== origin ||
      request.headers.get("Content-Type") !== "application/json"
    )
      return json({}, 403);
    const length = Number(request.headers.get("Content-Length"));
    if (!length || length > 128 * 1024) return json({ error: "This list is too large." }, 413);
    const payload = await request.json().catch(() => null);
    if (typeof payload?.initData !== "string" || !payload.initData)
      return json({ error: "Open this wheel inside Telegram." }, 401);
    const reply = await conn.call(payload);
    return json(reply, reply.status || 200);
  },
};
