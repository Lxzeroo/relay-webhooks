import { randomHex, sha256 } from "./lib";
import type { Env, Result } from "./workspace";
export { Workspace } from "./workspace";
export { Gate } from "./gate";

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
const reply = (r: Result<unknown>, status = 200) => (r.ok ? json(r.data, status) : json({ error: r.error }, r.status));
const stubFor = async (env: Env, key: string) => env.WORKSPACE.get(env.WORKSPACE.idFromName(await sha256(key)));

async function readText(request: Request, max = 20_000): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > max) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.split("/").filter(Boolean);
    const method = request.method;

    // Test inbox: /inbox/<workspace hash in hex>/<endpoint id>
    if (path[0] === "inbox" && method === "POST" && path.length === 3) {
      const body = await readText(request);
      if (body === null || !/^[0-9a-f]{64}$/.test(path[1])) return new Response(null, { status: 400 });
      const ws = env.WORKSPACE.get(env.WORKSPACE.idFromString(path[1]));
      return new Response(null, { status: await ws.receive(path[2], [...request.headers], body) });
    }
    if (path[0] !== "api") return json({ error: "Not found." }, 404);

    if (path[1] === "workspaces" && method === "POST" && path.length === 2) {
      const who = await sha256(request.headers.get("cf-connecting-ip") ?? "local");
      if (!(await env.GATE.get(env.GATE.idFromName("gate")).allow(who)))
        return json({ error: "Too many new workspaces. Try again in an hour." }, 429);
      const apiKey = "rk_" + randomHex(24);
      await (await stubFor(env, apiKey)).init();
      return json({ apiKey }, 201);
    }

    const key = request.headers.get("authorization")?.match(/^Bearer (rk_[0-9a-f]{48})$/)?.[1];
    if (!key) return json({ error: "Send your API key as: Authorization: Bearer rk_..." }, 401);
    const id = env.WORKSPACE.idFromName(await sha256(key));
    const ws = env.WORKSPACE.get(id);

    let body: Record<string, unknown> = {};
    if (method === "POST" || method === "PATCH") {
      const text = await readText(request);
      if (text === null) return json({ error: "Request is too large." }, 413);
      let input: unknown;
      try { input = JSON.parse(text || "{}"); } catch { return json({ error: "Body must be valid JSON." }, 400); }
      if (!input || typeof input !== "object" || Array.isArray(input))
        return json({ error: "Body must be a JSON object." }, 400);
      body = input as Record<string, unknown>;
    }

    if (method === "GET" && path[1] === "state" && path.length === 2) return reply(await ws.state());
    if (method === "POST" && path[1] === "endpoints" && path.length === 2) {
      const input = body.inbox === true ? { inboxBase: `${url.origin}/inbox/${id.toString()}` } : { url: String(body.url ?? "") };
      return reply(await ws.createEndpoint(input), 201);
    }
    if (method === "PATCH" && path[1] === "endpoints" && path.length === 3)
      return reply(await ws.setInboxMode(path[2], String(body.mode)));
    if (method === "POST" && path[1] === "events" && path.length === 2)
      return reply(await ws.publish(body, request.headers.get("idempotency-key")), 202);
    if (method === "POST" && path[1] === "events" && path[3] === "retry" && path.length === 4) {
      const scheduledAt = body.scheduledAt;
      if (typeof scheduledAt !== "number" || !Number.isSafeInteger(scheduledAt) || scheduledAt <= 0)
        return json({ error: "Send the scheduledAt timestamp from the latest delivery status." }, 400);
      return reply(await ws.retryNow(path[2], scheduledAt), 202);
    }
    if (method === "POST" && path[1] === "events" && path[3] === "resend" && path.length === 4)
      return reply(await ws.resend(path[2]), 202);
    return json({ error: "Not found." }, 404);
  },
};
