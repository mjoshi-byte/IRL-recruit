// Stop the app first. Run once on a PC: node scripts/setup-super-admins.mjs
// Makes the SUPER_ADMINS in lib/setup.mjs the Super Admins (creating them if missing, and filling in their mobile number,
// which they sign in with, where none is saved) and deletes every other account. Leads held by deleted accounts become unassigned; no lead is deleted.
import { randomUUID } from "node:crypto";
import { connect } from "../lib/pg.mjs";
import { SUPER_ADMINS as KEEP, becomeUser, insertAuthUser, setup } from "../lib/setup.mjs";

if (!KEEP.length) throw new Error("Set SUPER_ADMINS_JSON first.");
const db = connect();
await setup(db);
await db.transaction(async (tx) => {
  for (const k of KEEP) {
    let { rows: [u] } = await tx.query("select id from auth.users where email = $1", [k.email]);
    if (!u) {
      u = { id: randomUUID() };
      await insertAuthUser(tx, u.id, k.email);
    }
    const { rowCount } = await tx.query(`update profiles set role = 'super_admin', extra_role = null, status = 'active',
      phone = case when length(regexp_replace(coalesce(phone, ''), '\\D', '', 'g')) >= 10 then phone else $2 end where id = $1`, [u.id, k.phone ?? null]);
    if (!rowCount) await tx.query("insert into profiles (id, name, email, phone, role) values ($1,$2,$3,$4,'super_admin')", [u.id, k.name, k.email, k.phone ?? null]);
  }
  const { rows: [me] } = await tx.query("select id from profiles where email = $1", [KEEP[0].email]);
  const { rows: others } = await tx.query("select id, email from profiles where email <> all($1)", [KEEP.map((k) => k.email)]);
  await becomeUser(tx, me.id, "super_admin");
  for (const o of others) await tx.query("select delete_user($1)", [o.id]);
  await tx.exec("reset role");
  console.log(`Super Admins: ${KEEP.map((k) => k.email).join(", ")}`);
  console.log(`Deleted ${others.length} other account(s): ${others.map((o) => o.email).join(", ") || "none"}`);
});
await db.close();
