// Connection to the project's PostgreSQL database (DATABASE_URL).
// Gives the same small interface the app has always used: query(sql, params), exec(sql), transaction(fn), close().
import pg from "pg";

// Match the value shapes the app was written against: whole-number counts as numbers, dates as Date.
pg.types.setTypeParser(20, (v) => { const n = Number(v); return Number.isSafeInteger(n) ? n : BigInt(v); }); // int8
pg.types.setTypeParser(1016, (v) => pg.types.arrayParser.create(v, (x) => Number(x)).parse()); // int8[]
pg.types.setTypeParser(1082, (v) => new Date(v)); // date

const result = (r) => ({ rows: r.rows, fields: r.fields, rowCount: r.rowCount ?? 0, affectedRows: r.rowCount ?? 0 });

function wrap(client) {
  return {
    query: async (sql, params) => result(await client.query(sql, params)),
    // Several statements in one go (no parameters), e.g. a migration file.
    exec: async (sql) => { await client.query(sql); },
  };
}

export function connect(connectionString = process.env.DATABASE_URL, options = {}) {
  if (!connectionString) throw new Error("DATABASE_URL is not set. Create the project database first.");
  const pool = new pg.Pool({ connectionString, max: 10, ...options });
  pool.on("error", (e) => console.error("Database connection error:", e.message));
  return {
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      let broken;
      try {
        await client.query("begin");
        const out = await fn(wrap(client));
        await client.query("commit");
        return out;
      } catch (e) {
        await client.query("rollback").catch((err) => { broken = err; });
        throw e;
      } finally {
        client.release(broken); // a connection that could not roll back is discarded
      }
    },
    close: () => pool.end(),
  };
}
