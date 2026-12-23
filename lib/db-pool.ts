// The shared database connection. Kept free of "server-only" and next/headers so the server
// startup hook (instrumentation.ts) can open it and run setup before the first request arrives.
import { connect, type Db } from "./pg.mjs";
import { setup } from "./setup.mjs";

const g = globalThis as unknown as { rlmsDb?: Promise<Db> };

// The project's PostgreSQL database (DATABASE_URL). Schema and upgrades are applied once per server start.
export function getDb() {
  g.rlmsDb ??= (async () => {
    const db = connect();
    try {
      await setup(db);
    } catch (e) {
      await db.close();
      throw e;
    }
    return db;
  })().catch((e) => { g.rlmsDb = undefined; throw e; });
  return g.rlmsDb;
}
