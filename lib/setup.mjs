import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { candidate } from "./demo-data.mjs";
import { unusablePasswordHash } from "./signin.mjs";

// Run fn as a signed-in user, with Row Level Security applied. activeRole picks one of the user's roles.
export async function becomeUser(tx, userId, activeRole = "") {
  // One round trip: set_config('role', …, true) is the same as SET LOCAL ROLE.
  await tx.query("select set_config('request.jwt.claim.sub', $1, true), set_config('rlms.active_role', $2, true), set_config('role', 'authenticated', true)", [userId, activeRole]);
}

export function asUser(db, userId, fn, activeRole) {
  return db.transaction(async (tx) => {
    await becomeUser(tx, userId, activeRole);
    return fn(tx);
  });
}

// People sign in with their email + the mobile number on their profile; the old password column only
// gets an unusable placeholder (kept so the change can be reverted).
export async function insertAuthUser(tx, id, email) {
  await tx.query("insert into auth.users (id, email, password_hash) values ($1, $2, $3)",
    [id, email.trim().toLowerCase(), unusablePasswordHash()]);
}

// How long setup() waits for the setup lock (or any table lock an upgrade needs), and how long one
// upgrade step may run, before it stops with a clear error instead of hanging the server start.
export const SETUP_LOCK_TIMEOUT_MS = 2 * 60_000;
export const SETUP_STATEMENT_TIMEOUT_MS = 10 * 60_000;

// demo: seed the demo accounts and sample leads (instead of just the Super Admins) when the database is new.
export async function setup(db, root = process.cwd(),
  { demo = SEED_DEMO, lockTimeoutMs = SETUP_LOCK_TIMEOUT_MS, statementTimeoutMs = SETUP_STATEMENT_TIMEOUT_MS } = {}) {
  const sql = (p) => readFileSync(join(/*turbopackIgnore: true*/ root, p), "utf8");
  const has = async (q, query) => (await q.query(`select ${query} as yes`)).rows[0].yes;
  // One transaction: a failed setup or upgrade leaves nothing half-built. The lock makes a second server
  // starting at the same moment wait for this one, then see the finished schema. The timeouts (for this
  // transaction only) stop a stuck upgrade elsewhere from freezing this start forever.
  await db.transaction(async (tx) => {
    await tx.query("select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
      [`${Math.round(lockTimeoutMs)}ms`, `${Math.round(statementTimeoutMs)}ms`]);
    await tx.query("select pg_advisory_xact_lock(hashtext('rlms_setup'))").catch((e) => {
      throw e.code === "55P03" ? lockError(lockTimeoutMs, e) : e;
    });
    await upgrade(tx);
  }).catch((e) => {
    if (e.code === "55P03") throw timeoutError(`waited over ${seconds(lockTimeoutMs)} for a table another connection has locked`, e);
    if (e.code === "57014") throw timeoutError(`an upgrade step ran for over ${seconds(statementTimeoutMs)}`, e);
    throw e;
  });

  async function upgrade(tx) {
    const login = (await tx.query("select current_user as u")).rows[0].u;
    const ready = await has(tx, "to_regclass('public.profiles') is not null");
    if (!ready) {
      await tx.exec(sql("db/local_auth.sql")).catch((e) => {
        throw e.code === "42501" ? roleError(login, e) : e;
      });
      await tx.exec(sql("supabase/migrations/0001_schema.sql"));
    }
    // Every request switches to "authenticated", so a login that cannot would fail on each page instead.
    if (!(await has(tx, "exists (select 1 from pg_roles where rolname = 'authenticated') and pg_has_role(current_user, 'authenticated', 'SET')"))) {
      throw roleError(login);
    }
    await tx.exec(sql("supabase/migrations/0002_rename.sql")); // safe to repeat
    if (!(await has(tx, "exists (select 1 from information_schema.columns where table_name = 'profiles' and column_name = 'extra_role')"))) {
      await tx.exec(sql("supabase/migrations/0003_double_roles.sql"));
    }
    if (!(await has(tx, "to_regclass('public.field_options') is not null"))) {
      await tx.exec(sql("supabase/migrations/0004_sheet_schema.sql"));
    }
    if (!(await has(tx, "exists (select 1 from information_schema.columns where table_name = 'profiles' and column_name = 'avatar')"))) {
      await tx.exec(sql("supabase/migrations/0005_photos_statuses.sql"));
    }
    if (await has(tx, "exists (select 1 from information_schema.columns where table_name = 'profiles' and column_name = 'manager_id')")) {
      await tx.exec(sql("supabase/migrations/0006_shared_recruiters.sql"));
    }
    if (await has(tx, "to_regprocedure('public.remove_status(text,text)') is null")) {
      await tx.exec(sql("supabase/migrations/0007_delete_status.sql"));
    }
    if (!(await has(tx, "to_regclass('public.role_shifts') is not null"))) {
      await tx.exec(sql("supabase/migrations/0008_control_central.sql"));
    }
    if (await has(tx, "to_regprocedure('public.add_reason(text)') is null")) {
      await tx.exec(sql("supabase/migrations/0009_reasons.sql"));
    }
    if (!(await has(tx, "exists (select 1 from information_schema.columns where table_name = 'leads' and column_name = 'shift')"))) {
      await tx.exec(sql("supabase/migrations/0010_lead_shift.sql"));
    }
    if (await has(tx, "to_regprocedure('public.update_lead_details(uuid,text,text,text,text,text,text,text,text)') is null")) {
      await tx.exec(sql("supabase/migrations/0011_edit_lead_details.sql"));
    }
    if (await has(tx, "to_regclass('public.lead_requests') is null")) {
      await tx.exec(sql("supabase/migrations/0012_lead_requests.sql"));
    }
    if (await has(tx, "to_regclass('public.lead_additions') is null")) {
      await tx.exec(sql("supabase/migrations/0013_new_candidates.sql"));
    }
    if (await has(tx, "to_regclass('public.lead_deletions') is null")) {
      await tx.exec(sql("supabase/migrations/0014_lead_deletion.sql"));
    }
    if (await has(tx, "pg_get_function_arguments('public.add_status(text,text)'::regprocedure) not like '%DEFAULT%'")) {
      await tx.exec(sql("supabase/migrations/0015_status_auto_stage.sql"));
    }
    if (await has(tx, "to_regprocedure('public.delete_user(uuid)') is null")) {
      await tx.exec(sql("supabase/migrations/0016_delete_user.sql"));
    }
    if (await has(tx, "pg_get_functiondef('public.delete_user(uuid)'::regprocedure) like '%Reassign their%'")) {
      await tx.exec(sql("supabase/migrations/0017_delete_user_unassign.sql"));
    }
    if (await has(tx, "to_regprocedure('public.unassign_leads_of(uuid)') is null")) {
      await tx.exec(sql("supabase/migrations/0018_unassign_on_change.sql"));
    }
    if (await has(tx, "to_regprocedure('public.delete_leads(uuid[],text)') is null")) {
      await tx.exec(sql("supabase/migrations/0019_bulk_lead_deletion.sql"));
    }
    if (await has(tx, "pg_get_functiondef('public.update_my_profile(text,text)'::regprocedure) not like '%require_mobile%'")) {
      await tx.exec(sql("supabase/migrations/0020_mobile_sign_in.sql"));
    }
    if (!ready) await (demo ? seed(tx) : seedSuperAdmins(tx));
    // Sign-in needs a mobile number: give the listed Super Admins theirs if an existing database lacks it.
    for (const { email, phone } of SUPER_ADMINS) {
      if (phone) await tx.query(`update profiles set phone = $2 where email = $1
        and length(regexp_replace(coalesce(phone, ''), '\\D', '', 'g')) < 10`, [email, phone]);
    }
  }
}

const seconds = (ms) => `${Math.round(ms / 1000)} seconds`;
const STUCK_HELP = `If it never finishes, a database admin can find the stuck connection with ` +
  `select pid, state, query_start, query from pg_stat_activity where datname = current_database(); ` +
  `end it with select pg_terminate_backend(<pid>); and then restart the app.`;

// Another server holds the setup lock: it is still upgrading (or is stuck doing so).
function lockError(ms, cause) {
  return Object.assign(new Error(
    `Database setup stopped: another server is still upgrading the database (it has held the setup lock for over ${seconds(ms)}). ` +
    `Nothing was changed. Wait for that server to finish, then restart this one. ${STUCK_HELP}`, { cause }), { code: "RLMS_SETUP_LOCKED" });
}

function timeoutError(what, cause) {
  return Object.assign(new Error(
    `Database setup stopped: ${what} (${cause.message}). Nothing was changed. Restart the app to try again. ${STUCK_HELP}`,
    { cause }), { code: "RLMS_SETUP_TIMEOUT" });
}

// Demo accounts and sample leads are only for development, the walkthrough and scripts/test.mjs. The
// published app (Replit sets REPLIT_DEPLOYMENT there) starts with just the real Super Admins instead.
// SEED_DEMO_DATA=1 / =0 forces either way.
export const SEED_DEMO = process.env.SEED_DEMO_DATA ? process.env.SEED_DEMO_DATA === "1" : !process.env.REPLIT_DEPLOYMENT;

// The team's real Super Admins: the only accounts a fresh live database starts with. They sign in with
// their email + this mobile number. One without a mobile cannot sign in until another Super Admin adds it.
function readAdmins() {
  let accounts;
  try { accounts = JSON.parse(process.env.SUPER_ADMINS_JSON || '[]'); }
  catch { throw new Error('Invalid SUPER_ADMINS_JSON'); }
  if (!Array.isArray(accounts) || !accounts.every(a => a && typeof a.name === 'string' && a.name.trim() && typeof a.email === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a.email) && typeof a.phone === 'string' && /^\d{10,15}$/.test(a.phone))) throw new Error('Invalid Super Admin configuration');
  return accounts.map(a => ({name:a.name, email:a.email.toLowerCase(), phone:a.phone}));
}
export const SUPER_ADMINS = readAdmins();

async function seedSuperAdmins(tx) {
  if (!SUPER_ADMINS.length) throw new Error("Set SUPER_ADMINS_JSON before initializing a non-demo database.");
  for (const { email, name, phone = null } of SUPER_ADMINS) {
    const id = randomUUID();
    await insertAuthUser(tx, id, email);
    await tx.query("insert into profiles (id, name, email, phone, role) values ($1,$2,$3,$4,'super_admin')", [id, name, email, phone]);

  }
}

// The production database login may not be allowed to create roles. Say exactly what to run, once.
function roleError(login, cause) {
  const ident = `"${login.replaceAll('"', '""')}"`;
  return new Error(
    `Database setup stopped: the database login ${ident} cannot create or switch to the "authenticated" role ` +
    `the app runs every request as${cause ? ` (${cause.message})` : ""}. Nothing was changed. ` +
    `Fix it once by running, as a database admin on this database: ` +
    `create role authenticated nologin; grant authenticated to ${ident}; ` +
    `(skip the create if the role already exists), then restart the app. See "Database login and the authenticated role" in README.md.`,
    { cause });
}

// Demo accounts (development only): each signs in with its email + mobile. The login page's demo
// buttons fill these in. The seed never re-runs against existing data — see scripts/reset.mjs.
export const DEMO_ACCOUNTS = [
  { key: "super", name: "Sanjay Mehra", email: "superadmin@example.com", role: "super_admin", phone: "+91 98000 00001", button: "Super Admin" },
  { key: "asha", name: "Asha Kulkarni", email: "admin@example.com", role: "admin", phone: "+91 98000 00002", button: "Admin" },
  { key: "vikram", name: "Vikram Rao", email: "admin2@example.com", role: "admin", phone: "+91 98000 00003" },
  { key: "niveditha", name: "Niveditha", email: "niveditha@example.com", role: "recruiter", phone: "+91 98000 00011", button: "Niveditha" },
  { key: "tanu", name: "Tanu", email: "tanu@example.com", role: "recruiter", phone: "+91 98000 00012", button: "Tanu" },
  { key: "rahul", name: "Rahul Nair", email: "rahul@example.com", role: "recruiter", phone: "+91 98000 00013" },
  { key: "farah", name: "Farah Khan", email: "farah@example.com", role: "recruiter", phone: "+91 98000 00014" },
  { key: "joseph", name: "Joseph Mathew", email: "joseph@example.com", role: "recruiter", phone: "+91 98000 00015" },
  { key: "meena", name: "Meena Iyer", email: "interviewer@example.com", role: "interviewer", phone: "+91 98000 00021", button: "Interviewer" },
];

async function seed(tx) {
  const as = (id) => tx.query("select set_config('request.jwt.claim.sub', $1, true)", [id]);
  const ids = {};
  for (const { key, name, email, role, phone } of DEMO_ACCOUNTS) {
    ids[key] = randomUUID();
    await insertAuthUser(tx, ids[key], email);
    if (role === "super_admin") {
      await tx.query("insert into profiles (id, name, email, phone, role) values ($1,$2,$3,$4,$5)", [ids[key], name, email, phone, role]);
      await as(ids[key]);
    } else {
      await tx.query("select create_user($1,$2,$3,$4,$5)", [ids[key], name, email, phone, role]);
    }
  }

  // 10 Pune leads are pre-assigned to Rahul; the sample spreadsheet supplies the 30 new Pune leads.
  // Niveditha and Tanu start empty so the walkthrough shows exactly what they receive.
  const groups = [["Pune", 10], ["Mumbai", 24], ["Bangalore", 20], ["Hyderabad", 14], ["Delhi", 16]];
  let n = 0;
  const leads = groups.flatMap(([loc, count]) => Array.from({ length: count }, () => candidate(n++, loc)));
  await tx.query("select import_leads($1, $2::jsonb)", ["seed-leads.xlsx", JSON.stringify(leads)]);

  const assignTo = [["Pune", "rahul", 10, "asha"], ["Mumbai", "rahul", 9, "asha"], ["Mumbai", "farah", 9, "vikram"],
  ["Bangalore", "farah", 8, "vikram"], ["Bangalore", "joseph", 8, "vikram"], ["Delhi", "joseph", 10, "vikram"], ["Hyderabad", "rahul", 6, "asha"]];
  for (const [loc, who, count, by] of assignTo) {
  await as(ids[by]);
  const free = await tx.query(`select id from leads l where location = $1 and not exists
    (select 1 from lead_assignments a where a.lead_id = l.id) order by lead_no limit $2`, [loc, count]);
  await tx.query("select assign_leads($1::jsonb)", [JSON.stringify(free.rows.map((r) => ({ lead_id: r.id, recruiter_id: ids[who] })))]);
  }

  const outcomes = [
  ["Contacted", "Connected", "Spoke briefly, shared the job description."],
  ["Interested", "Connected", "Keen on the role, wants to discuss salary."],
  ["Follow-up Required", "Call back later", "Asked for a call back in the evening."],
  ["Not Interested", "Connected", "Not looking for a change right now."],
  ["No Response", "Not answered", "Called twice, no answer."],
  ["Converted / Successful", "Connected", "Accepted the offer and confirmed joining date."],
  ["Invalid Number", "Wrong number", "Number belongs to someone else."],
  ];
  const day = (offset) => new Date(Date.now() + offset * 864e5).toLocaleDateString("en-CA");
  let k = 0;
  for (const who of ["rahul", "farah", "joseph"]) {
  await as(ids[who]);
  const mine = await tx.query(`select a.lead_id from lead_assignments a join leads l on l.id = a.lead_id
    where a.recruiter_id = $1 order by l.lead_no`, [ids[who]]);
  for (let i = 0; i < mine.rows.length; i++) {
    if (i % 3 === 2) continue; // leave a third untouched
    const [status, outcome, note] = outcomes[k++ % outcomes.length];
    await tx.query("select update_lead_status($1,$2,$3,$4,$5,$6)", [mine.rows[i].lead_id, status, note, outcome,
    status === "Follow-up Required" ? day((k % 6) - 2) : null, ({ "Not Interested": "Not interested", "Invalid Number": "Not reachable" })[status] ?? null]);
  }
  }
  await as("");
}