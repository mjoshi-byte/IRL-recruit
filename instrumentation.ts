// Runs once when the server starts. Connects to the database and applies setup/upgrades right away,
// so the first person to sign in after a start doesn't wait for it. Not awaited: a database problem
// is logged here and reported again on the first request, instead of keeping the server from starting.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { getDb } = await import("./lib/db-pool");
  const started = Date.now();
  getDb().then(
    () => console.log(`Database ready in ${Date.now() - started}ms.`),
    (e) => console.error("Database setup at startup failed:", e instanceof Error ? e.message : e),
  );
}
