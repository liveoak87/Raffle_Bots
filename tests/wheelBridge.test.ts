import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { bridgeAuthorization } from "../src/wheelBridge";
import { authorizeBridge } from "../wheel/bridgeAuth.mjs";

const dir = mkdtempSync(join(tmpdir(), "wheel-auth-"));
const file = join(dir, "test.pem");
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
const env = {
  BRIDGE_PUBLIC_KEY: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  BRIDGE_SECRET: "dev",
};
const host = "wheel.example.org";
const sign = bridgeAuthorization(host, file);
const req = (authorization: string) => new Request("https://" + host + "/bridge", { headers: { authorization } });
const storage = () => {
  const map = new Map<string, number>();
  return { get: map.get.bind(map), put: map.set.bind(map) };
};
afterAll(() => rmSync(dir, { recursive: true }));
afterEach(() => vi.useRealTimers());

describe("wheel bot connection", () => {
  it("accepts a signed connection once, rejects concurrent replays, and allows a fresh reconnect", async () => {
    vi.useFakeTimers();
    const kv = storage(), first = req(sign());
    const results = await Promise.all([authorizeBridge(first, env, kv), authorizeBridge(first, env, kv)]);
    expect(results.sort()).toEqual([false, true]);
    vi.advanceTimersByTime(1000);
    expect(await authorizeBridge(req(sign()), env, kv)).toBe(true);
    expect(await authorizeBridge(first, env, kv)).toBe(false);
  });

  it("rejects stale, future, wrong-domain and invalid proofs without blocking the real bot", async () => {
    vi.useFakeTimers();
    const kv = storage(), now = Date.now();
    const proof = sign();
    for (const bad of ["", "Bearer dev", proof.slice(0, -1), bridgeAuthorization("dev.example.org", file)(),
      proof.replace(String(now), String(now + 1))]) {
      expect(await authorizeBridge(req(bad), env, kv)).toBe(false);
    }
    for (const offset of [31000, -31000]) {
      vi.setSystemTime(now + offset);
      expect(await authorizeBridge(req(proof), env, kv)).toBe(false);
    }
    vi.setSystemTime(now);
    expect(await authorizeBridge(req(proof), env, kv)).toBe(true);
  });

  it("keeps the existing dev bot working and fails closed without credentials", async () => {
    const auth = bridgeAuthorization(host, undefined, "dev")();
    expect(await authorizeBridge(req(auth), { BRIDGE_SECRET: "dev" }, storage())).toBe(true);
    expect(await authorizeBridge(req(auth), {}, storage())).toBe(false);
    expect(() => bridgeAuthorization(host)).toThrow();
  });
});
