import { exports } from "cloudflare:workers";
import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newSecret, sign, urlProblem, verify } from "../src/lib";

const call = async (path: string, method = "GET", key?: string, body?: unknown, extra: Record<string, string> = {}) => {
  const res = await (exports as any).default.fetch("https://relay.test/api/" + path, {
    method, headers: { ...(key && { authorization: "Bearer " + key }), ...extra }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as any };
};
let ip = 0;
async function setup() {
  const key = (await call("workspaces", "POST", undefined, undefined, { "cf-connecting-ip": `test-${ip++}` })).body.apiKey as string;
  const ep = (await call("endpoints", "POST", key, { url: "https://receiver.example.com/h" })).body;
  const send = (idem?: string, data: unknown = { n: 1 }) => call("events", "POST", key, { endpointId: ep.id, type: "order.paid", data }, idem ? { "idempotency-key": idem } : {});
  const event = async () => (await call("state", "GET", key)).body.events[0];
  const reached = (tries: number) => vi.waitFor(async () => expect((await event()).tries).toBe(tries), { timeout: 3000, interval: 20 });
  const retryNow = async (e?: { id: string; next_at: number }) => {
    const pending = e ?? await event();
    return call(`events/${pending.id}/retry`, "POST", key, { scheduledAt: pending.next_at });
  };
  return { key, ep, send, event, reached, retryNow };
}
const receiver = (...codes: number[]) => vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: codes.shift() ?? 200 }));
afterEach(async () => { await reset(); vi.restoreAllMocks(); });

describe("signing", () => {
  it("accepts a real signature and rejects changed or stale ones", async () => {
    const secret = newSecret(), ts = Math.floor(Date.now() / 1000);
    const h = new Headers({ "webhook-id": "msg_1", "webhook-timestamp": String(ts), "webhook-signature": await sign(secret, "msg_1", ts, "{}") });
    expect(await verify(secret, h, "{}")).toBe(true);
    expect(await verify(secret, h, "{ }")).toBe(false);
    expect(await verify(newSecret(), h, "{}")).toBe(false);
    expect(await verify(secret, h, "{}", Date.now() + 600_000)).toBe(false);
  });
});

describe("destinations", () => {
  it("blocks unsafe URLs", () => {
    for (const u of ["http://a.com", "https://127.0.0.1", "https://[::1]", "https://localhost", "https://localhost.", "https://db.internal", "https://2130706433", "https://a.com:8080", "https://u:p@a.com", "nope"])
      expect(urlProblem(u), u).not.toBeNull();
    expect(urlProblem("https://example.com/hooks")).toBeNull();
  });
});

describe("delivery", () => {
  it("signs, retries and delivers to the built-in inbox locally", async () => {
    const externalFetch = receiver(), t = await setup();
    const inbox = (await call("endpoints", "POST", t.key, { inbox: true })).body;
    expect((await call(`endpoints/${inbox.id}`, "PATCH", t.key, { mode: "fail" })).status).toBe(200);
    expect((await call("events", "POST", t.key, { endpointId: inbox.id, type: "demo", data: true })).status).toBe(202);
    await t.reached(1);
    expect(await t.event()).toMatchObject({ status: "pending", received: [{ valid: 1, answered: 500 }] });
    expect((await call("state", "GET", t.key)).body.overview).toEqual({
      total: 1, queued: 0, retrying: 1, delivered: 0, failed: 0, nextRetryAt: expect.any(Number),
    });

    await call(`endpoints/${inbox.id}`, "PATCH", t.key, { mode: "accept" });
    expect((await t.retryNow()).status).toBe(202);
    await t.reached(2);
    expect(await t.event()).toMatchObject({
      status: "delivered",
      received: [{ valid: 1, answered: 500 }, { valid: 1, answered: 200 }],
    });
    expect(externalFetch).not.toHaveBeenCalled();
    expect((await call("state", "GET", t.key)).body.overview).toEqual({
      total: 1, queued: 0, retrying: 0, delivered: 1, failed: 0, nextRetryAt: null,
    });
  });

  it("retries after a failure, then delivers", async () => {
    const spy = receiver(500, 200), t = await setup();
    await t.send(); await t.reached(1);
    expect(await t.event()).toMatchObject({ status: "pending", tries: 1 });
    expect((await t.retryNow()).status).toBe(202); await t.reached(2);
    expect(await t.event()).toMatchObject({ status: "delivered", tries: 2 });
    const [a, b] = spy.mock.calls.map((c) => new Headers((c[1] as RequestInit).headers).get("webhook-id"));
    expect(a).toBe(b);
  });
  it("queues only one attempt when Retry now is requested twice for the same schedule", async () => {
    const spy = receiver(500, 500, 200), t = await setup();
    await t.send();
    await t.reached(1);
    const waiting = await t.event();
    expect(waiting.canRetry).toBe(true);
    const actions = await Promise.all([t.retryNow(waiting), t.retryNow(waiting)]);
    expect(actions.map(action => action.status).sort()).toEqual([202, 409]);
    await t.reached(2);
    expect((await t.retryNow(waiting)).status).toBe(409);
    expect(await t.event()).toMatchObject({ id: waiting.id, tries: 2, canRetry: true });

    expect((await t.retryNow()).status).toBe(202);
    await t.reached(3);
    expect(await t.event()).toMatchObject({ id: waiting.id, status: "delivered", canRetry: false });
    expect(spy).toHaveBeenCalledTimes(3);
  });
  it("gives up after 6 attempts and can be resent", async () => {
    receiver(500, 500, 500, 500, 500, 500, 200);
    const t = await setup(); await t.send();
    await t.reached(1);
    for (let i = 2; i <= 6; i++) { expect((await t.retryNow()).status).toBe(202); await t.reached(i); }
    const e = await t.event();
    expect(e).toMatchObject({ status: "failed", tries: 6 });
    expect((await call(`events/${e.id}/resend`, "POST", t.key)).status).toBe(202);
    await vi.waitFor(async () => expect(await t.event()).toMatchObject({ status: "delivered" }));
  });
  it("does not create duplicates", async () => {
    receiver();
    const t = await setup();
    const [a, b] = await Promise.all([t.send("k1"), t.send("k1")]);
    expect(a.body.id).toBe(b.body.id);
    expect((await t.send("k1", { n: 2 })).status).toBe(409);
    expect((await call("state", "GET", t.key)).body.events).toHaveLength(1);
  });
});

describe("access", () => {
  it("reuses a saved external destination when its URL is entered again", async () => {
    const t = await setup();
    const a = await call("endpoints", "POST", t.key, { url: "https://example.com" });
    const b = await call("endpoints", "POST", t.key, { url: "https://example.com/" });
    expect(b.body.id).toBe(a.body.id);
    expect((await call("state", "GET", t.key)).body.endpoints).toHaveLength(2);
  });

  it("enforces request limits by UTF-8 byte count and requires a JSON object", async () => {
    const t = await setup();
    expect((await t.send(undefined, "🌱".repeat(5100))).status).toBe(413);
    expect((await call("endpoints", "POST", t.key, [])).body).toEqual({ error: "Body must be a JSON object." });
  });

  it("rejects missing, unknown and other people's keys", async () => {
    expect((await call("state")).status).toBe(401);
    expect((await call("state", "GET", "rk_" + "0".repeat(48))).status).toBe(401);
    const a = await setup(), b = await setup();
    expect((await call("events", "POST", b.key, { endpointId: a.ep.id, type: "x", data: 1 })).status).toBe(404);
  });
  it("limits events per minute", async () => {
    receiver();
    const t = await setup();
    for (let i = 0; i < 30; i++) expect((await t.send()).status).toBe(202);
    expect((await t.send()).status).toBe(429);
  });
});
