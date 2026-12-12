import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

// Generate a fresh, short-lived proof on every connection attempt. Only the
// bot host has the signing key. Older dev deployments use a shared secret.
export function bridgeAuthorization(host: string, keyFile?: string, secret?: string) {
  if (!keyFile) {
    if (!secret) throw new Error("Wheel bridge credentials missing");
    return () => "Bearer " + secret;
  }
  const key = createPrivateKey(readFileSync(keyFile));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 bridge key");
  return () => {
    const time = Date.now();
    const message = Buffer.from(`wheel-bridge-v1\n${host}\n${time}`);
    return `Ed25519 ${time}.${sign(null, message, key).toString("base64")}`;
  };
}
