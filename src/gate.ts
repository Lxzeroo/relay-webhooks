import { DurableObject } from "cloudflare:workers";

/** Caps how many workspaces can be created, to protect the free plan. */
export class Gate extends DurableObject {
  async allow(who: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS hits (who TEXT, at INTEGER)");
    const now = Date.now();
    sql.exec("DELETE FROM hits WHERE at < ?", now - 86_400_000);
    const mine = sql.exec<{ n: number }>("SELECT COUNT(*) n FROM hits WHERE who=? AND at>?", who, now - 3_600_000).one().n;
    const all = sql.exec<{ n: number }>("SELECT COUNT(*) n FROM hits").one().n;
    if (mine >= 5 || all >= 200) return false;
    sql.exec("INSERT INTO hits VALUES (?,?)", who, now);
    return true;
  }
}
