export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function randomHex(bytes = 16): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256(text: string): Promise<string> {
  return b64(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

export const newSecret = () => "whsec_" + b64(crypto.getRandomValues(new Uint8Array(32)));

/** Signature in the Standard Webhooks format: v1,base64(HMAC-SHA256(id.timestamp.body)) */
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", unb64(secret.replace(/^whsec_/, "")), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return "v1," + b64(await crypto.subtle.sign("HMAC", key, enc.encode(`${id}.${timestamp}.${body}`)));
}

export async function verify(secret: string, headers: Headers, body: string, now = Date.now()): Promise<boolean> {
  const id = headers.get("webhook-id");
  const ts = Number(headers.get("webhook-timestamp"));
  const given = headers.get("webhook-signature");
  if (!id || !ts || !given || Math.abs(now / 1000 - ts) > 300) return false;
  const expected = await sign(secret, id, ts, body);
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/** Returns a reason when a destination is not allowed, otherwise null. */
export function urlProblem(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return "Enter a full URL, such as https://example.com/hooks."; }
  if (u.protocol !== "https:") return "The URL must start with https://.";
  if (u.username || u.password) return "Remove the username and password from the URL.";
  if (u.port) return "Custom ports are not allowed.";
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") || /^\d+(\.\d+){3}$/.test(h)) return "Use a domain name, not an IP address.";
  if (!h.includes(".") || /(^|\.)(localhost|local|internal)$/.test(h)) return "That address is private.";
  return null;
}
