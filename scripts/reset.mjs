// Wipes every lead, account and log in the database DATABASE_URL points at, so the app re-creates it with demo
// data the next time it starts. Stop the app first. Usage: node scripts/reset.mjs --yes
import { connect } from "../lib/pg.mjs";

if (!process.argv.includes("--yes")) {
  console.error("This deletes all app data in the database. Run again with --yes to confirm: node scripts/reset.mjs --yes");
  process.exit(1);
}
const db = connect();
await db.exec("drop schema if exists auth cascade; drop schema if exists public cascade; create schema public;");
await db.close();
console.log("Database cleared. It is re-created with demo data the next time the app starts.");
