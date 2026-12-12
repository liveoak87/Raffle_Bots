function bytes(base64) {
  return Uint8Array.from(atob(base64), (s) => s.charCodeAt(0));
}

// Called inside the single bot Durable Object before replacing any socket.
export async function authorizeBridge(request, env, kv) {
  const header = request.headers.get("Authorization");
  if (!env.BRIDGE_PUBLIC_KEY) {
    return !!env.BRIDGE_SECRET && header === "Bearer " + env.BRIDGE_SECRET;
  }
  const proof = /^Ed25519 (\d{13})\.([A-Za-z0-9+/]{86}==)$/.exec(header || "");
  if (!proof) return false;
  const time = Number(proof[1]);
  if (Math.abs(Date.now() - time) > 30000) return false;
  const host = new URL(request.url).host;
  const message = new TextEncoder().encode(`wheel-bridge-v1\n${host}\n${time}`);
  const key = await crypto.subtle.importKey("spki", bytes(env.BRIDGE_PUBLIC_KEY), "Ed25519", false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", key, bytes(proof[2]), message))) return false;
  // Synchronous storage makes the replay check atomic across reconnects.
  if (time <= (kv.get("lastProof") ?? 0)) return false;
  kv.put("lastProof", time);
  return true;
}
