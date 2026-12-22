import { DurableObject } from "cloudflare:workers";
import { MAX_ATTEMPTS, RETRY_DELAYS_MS, newSecret, randomHex, sha256, sign, urlProblem, verify } from "./lib";

export interface Env {
  WORKSPACE: DurableObjectNamespace<Workspace>;
  GATE: DurableObjectNamespace<import("./gate").Gate>;
}

const TTL_MS = 7 * 24 * 3600_000;
const MAX_ENDPOINTS = 5;
const MAX_EVENTS = 500;
const PER_MINUTE = 30;
const MAX_BODY = 16_000;

export type Result<T> = { ok: true; data: T } | { ok: false; status: number; error: string };
const fail = (status: number, error: string) => ({ ok: false as const, status, error });
const ok = <T>(data: T) => ({ ok: true as const, data });

type EndpointRow = { id: string; url: string; secret: string; inbox: number; mode: string; created: number };
type EventRow = { id: string; endpoint_id: string; type: string; body: string; status: string; tries: number; next_at: number | null; created: number };

export class Workspace extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='meta'").toArray().length > 0;
  }

  async init(): Promise<void> {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (expires INTEGER);
      CREATE TABLE IF NOT EXISTS endpoints (id TEXT PRIMARY KEY, url TEXT, secret TEXT, inbox INTEGER, mode TEXT, created INTEGER);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, endpoint_id TEXT, type TEXT, body TEXT, status TEXT, tries INTEGER, next_at INTEGER, created INTEGER, idem TEXT UNIQUE, idem_hash TEXT);
      CREATE TABLE IF NOT EXISTS attempts (event_id TEXT, at INTEGER, code INTEGER, error TEXT, ms INTEGER);
      CREATE TABLE IF NOT EXISTS received (event_id TEXT, at INTEGER, valid INTEGER, answered INTEGER);
    `);
    const expires = Date.now() + TTL_MS;
    this.sql.exec("INSERT INTO meta VALUES (?)", expires);
    await this.ctx.storage.setAlarm(expires);
  }

  async createEndpoint(input: { url?: string; inboxBase?: string }): Promise<Result<EndpointRow>> {
    if (!this.exists()) return fail(401, "Unknown or expired API key.");
    const id = "ep_" + randomHex(8);
    let url = input.url ?? "";
    const inbox = input.inboxBase ? 1 : 0;
    if (inbox) url = `${input.inboxBase}/${id}`;
    else {
      const problem = urlProblem(url);
      if (problem) return fail(400, problem);
      const canonical = new URL(url).href;
      const prior = this.sql.exec<EndpointRow>("SELECT * FROM endpoints WHERE inbox=0 AND url IN (?,?) ORDER BY created LIMIT 1", url, canonical)
        .toArray()[0];
      if (prior) return ok(prior);
      url = canonical;
    }
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM endpoints").one().n;
    if (count >= MAX_ENDPOINTS) return fail(409, `A workspace can have ${MAX_ENDPOINTS} endpoints.`);
    const row: EndpointRow = { id, url, secret: newSecret(), inbox, mode: "accept", created: Date.now() };
    this.sql.exec("INSERT INTO endpoints VALUES (?,?,?,?,?,?)", row.id, row.url, row.secret, row.inbox, row.mode, row.created);
    return ok(row);
  }

  async setInboxMode(id: string, mode: string): Promise<Result<{ mode: string }>> {
    if (!this.exists()) return fail(401, "Unknown or expired API key.");
    if (mode !== "accept" && mode !== "fail") return fail(400, 'Mode must be "accept" or "fail".');
    const r = this.sql.exec("UPDATE endpoints SET mode=? WHERE id=? AND inbox=1 RETURNING id", mode, id).toArray();
    return r.length ? ok({ mode }) : fail(404, "No test inbox with that ID.");
  }

  async publish(input: { endpointId?: unknown; type?: unknown; data?: unknown }, idem: string | null): Promise<Result<{ id: string; duplicate: boolean }>> {
    if (!this.exists()) return fail(401, "Unknown or expired API key.");
    const { endpointId, type, data } = input;
    if (typeof endpointId !== "string" || typeof type !== "string" || !/^[\w.-]{1,64}$/.test(type) || data === undefined)
      return fail(400, "Send endpointId, type (letters, numbers, . _ -) and data.");
    const payload = JSON.stringify(data);
    if (new TextEncoder().encode(payload).length > MAX_BODY) return fail(413, "data must be 16 KB or smaller.");
    if (idem && idem.length > 128) return fail(400, "Idempotency-Key is too long.");
    const hash = await sha256(JSON.stringify([endpointId, type, payload]));

    // No awaits from here to the insert, so two identical requests cannot both get through.
    if (idem) {
      const prior = this.sql.exec<{ id: string; idem_hash: string }>("SELECT id, idem_hash FROM events WHERE idem=?", idem).toArray()[0];
      if (prior) return prior.idem_hash === hash ? ok({ id: prior.id, duplicate: true }) : fail(409, "This Idempotency-Key was already used for a different event.");
    }
    if (!this.sql.exec("SELECT 1 FROM endpoints WHERE id=?", endpointId).toArray().length) return fail(404, "No endpoint with that ID.");
    const now = Date.now();
    const recent = this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM events WHERE created > ?", now - 60_000).one().n;
    if (recent >= PER_MINUTE) return fail(429, `Limit is ${PER_MINUTE} events a minute. Try again shortly.`);
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) n FROM events").one().n >= MAX_EVENTS) return fail(429, `This workspace has reached ${MAX_EVENTS} events.`);

    const id = "msg_" + randomHex(12);
    const body = JSON.stringify({ type, timestamp: new Date(now).toISOString(), data });
    this.sql.exec("INSERT INTO events VALUES (?,?,?,?,'pending',0,?,?,?,?)", id, endpointId, type, body, now, now, idem, hash);
    await this.schedule();
    return ok({ id, duplicate: false });
  }

  async resend(id: string): Promise<Result<{ id: string }>> {
    if (!this.exists()) return fail(401, "Unknown or expired API key.");
    const r = this.sql.exec("UPDATE events SET status='pending', tries=0, next_at=? WHERE id=? AND status!='pending' RETURNING id", Date.now(), id).toArray();
    if (!r.length) return fail(409, "Only delivered or failed events can be resent.");
    await this.schedule();
    return ok({ id });
  }

  async retryNow(id: string, scheduledAt: number): Promise<Result<{ id: string }>> {
    if (!this.exists()) return fail(401, "Unknown or expired API key.");
    const now = Date.now();
    const result = this.sql.exec(`
      UPDATE events SET next_at=?
      WHERE id=? AND status='pending' AND tries>0 AND next_at=? AND next_at>?
      RETURNING id
    `, now, id, scheduledAt, now).toArray();
    if (!result.length) return fail(409, "That retry is no longer waiting. Check the latest delivery status.");
    await this.schedule();
    return ok({ id });
  }

  async state(): Promise<Result<unknown>> {
    if (!this.exists()) return fail(401, "Unknown or expired API key.");
    const now = Date.now();
    const events = this.sql.exec<EventRow>("SELECT id, endpoint_id, type, body, status, tries, next_at, created FROM events ORDER BY created DESC LIMIT 50").toArray();
    const overview = this.sql.exec<{
      total: number; queued: number; retrying: number; delivered: number; failed: number; nextRetryAt: number | null;
    }>(`
      SELECT COUNT(*) total,
        COUNT(CASE WHEN status='pending' AND tries=0 THEN 1 END) queued,
        COUNT(CASE WHEN status='pending' AND tries>0 THEN 1 END) retrying,
        COUNT(CASE WHEN status='delivered' THEN 1 END) delivered,
        COUNT(CASE WHEN status='failed' THEN 1 END) failed,
        MIN(CASE WHEN status='pending' AND tries>0 THEN next_at END) nextRetryAt
      FROM events
    `).one();
    return ok({
      expires: this.sql.exec<{ expires: number }>("SELECT expires FROM meta").one().expires,
      maxAttempts: MAX_ATTEMPTS,
      overview,
      endpoints: this.sql.exec("SELECT * FROM endpoints ORDER BY created").toArray(),
      events: events.map((e) => ({
        ...e,
        canRetry: e.status === "pending" && e.tries > 0 && e.next_at !== null && e.next_at > now,
        attempts: this.sql.exec("SELECT at, code, error, ms FROM attempts WHERE event_id=? ORDER BY at", e.id).toArray(),
        received: this.sql.exec("SELECT at, valid, answered FROM received WHERE event_id=? ORDER BY at", e.id).toArray(),
      })),
    });
  }

  /** The built-in test receiver. It checks the signature the same way your own server would. */
  async receive(endpointId: string, headers: [string, string][], body: string): Promise<number> {
    if (!this.exists()) return 404;
    const ep = this.sql.exec<EndpointRow>("SELECT * FROM endpoints WHERE id=? AND inbox=1", endpointId).toArray()[0];
    if (!ep) return 404;
    const h = new Headers(headers);
    if (!(await verify(ep.secret, h, body))) return 401;
    const eventId = h.get("webhook-id") ?? "";
    if (!this.exists()) return 404;
    const match = this.sql.exec("SELECT 1 FROM events WHERE id=? AND endpoint_id=? AND body=?", eventId, endpointId, body);
    if (!match.toArray().length) return 404;
    const status = ep.mode === "fail" ? 500 : 200;
    this.sql.exec("INSERT INTO received VALUES (?,?,1,?)", eventId, Date.now(), status);
    return status;
  }

  async alarm(): Promise<void> {
    if (!this.exists()) return;
    if (Date.now() >= this.sql.exec<{ expires: number }>("SELECT expires FROM meta").one().expires) {
      await this.ctx.storage.deleteAll();
      return;
    }
    const due = this.sql.exec<EventRow>("SELECT * FROM events WHERE status='pending' AND next_at<=? ORDER BY next_at LIMIT 5", Date.now()).toArray();
    await Promise.all(due.map((e) => this.deliver(e)));
    await this.schedule();
  }

  /** At-least-once: if the object restarts mid-send, the event is sent again with the same webhook-id. */
  private async deliver(e: EventRow): Promise<void> {
    const ep = this.sql.exec<EndpointRow>("SELECT * FROM endpoints WHERE id=?", e.endpoint_id).one();
    const started = Date.now();
    const ts = Math.floor(started / 1000);
    let code: number | null = null;
    let error: string | null = null;
    try {
      const headers = new Headers({
        "content-type": "application/json",
        "user-agent": "Relay-Webhooks/1.0",
        "webhook-id": e.id,
        "webhook-timestamp": String(ts),
        "webhook-signature": await sign(ep.secret, e.id, ts, e.body),
      });
      if (ep.inbox) {
        code = await this.receive(ep.id, [...headers], e.body);
      } else {
        const res = await fetch(ep.url, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000), headers, body: e.body,
        });
        code = res.status;
        await res.body?.cancel();
      }
      if (code < 200 || code >= 300) error = `Receiver answered ${code}`;
    } catch (err) {
      error = err instanceof Error && err.name === "TimeoutError" ? "No answer within 10 seconds" : "Could not connect";
    }
    const tries = e.tries + 1;
    const status = !error ? "delivered" : tries >= MAX_ATTEMPTS ? "failed" : "pending";
    const next = status === "pending" ? Date.now() + RETRY_DELAYS_MS[tries - 1] : null;
    this.sql.exec("INSERT INTO attempts VALUES (?,?,?,?,?)", e.id, started, code, error, Date.now() - started);
    this.sql.exec("UPDATE events SET status=?, tries=?, next_at=? WHERE id=?", status, tries, next, e.id);
  }

  private async schedule(): Promise<void> {
    const next = this.sql.exec<{ t: number | null }>("SELECT MIN(next_at) t FROM events WHERE status='pending'").one().t;
    const expires = this.sql.exec<{ expires: number }>("SELECT expires FROM meta").one().expires;
    await this.ctx.storage.setAlarm(Math.min(next ?? expires, expires));
  }
}
