// Database tests: the demo workflow plus permission checks, on a throwaway database created next to the
// app's own (same PostgreSQL server as DATABASE_URL) and dropped afterwards. The app's data is never touched.
// Three tests start from older schemas (as the live database was) and check setup() upgrades them to exactly
// the schema a new database gets, keeps every row, and changes nothing when run again (also when two servers run it at the same moment).
// One more checks a server stuck mid-upgrade makes the next one stop with a clear error instead of waiting forever.
// The last test also starts a scratch PostgreSQL server (initdb) to run setup as a non-superuser login.
import { connect } from "../lib/pg.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, asUser, becomeUser, insertAuthUser, DEMO_ACCOUNTS, SUPER_ADMINS } from "../lib/setup.mjs";
import { candidate } from "../lib/demo-data.mjs";
import { checkSignIn, MAX_ATTEMPTS, WRONG, NO_MOBILE, INACTIVE } from "../lib/signin.mjs";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
const testName = `rlms_test_${process.pid}_${Date.now()}`;
const testUrl = new URL(process.env.DATABASE_URL);
testUrl.pathname = `/${testName}`;
const server = connect(process.env.DATABASE_URL, { max: 1 });
await server.exec(`create database ${testName}`);
const db = connect(testUrl.toString());
try {
await setup(db, undefined, { demo: true }); // the published app never seeds this; see the last test
const id = async (email) => (await db.query("select id from profiles where email=$1", [email])).rows[0].id;
const [sup, admin, admin2, niv, tanu, farah, meena] = await Promise.all(
  ["superadmin", "admin", "admin2", "niveditha", "tanu", "farah", "interviewer"].map((e) => id(`${e}@example.com`)));
const q = (user, sql, p) => asUser(db, user, async (tx) => (await tx.query(sql, p)).rows);
const count = async (user, table) => (await q(user, `select count(*)::int n from ${table}`))[0].n;
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok -", name); };
const denied = (user, sql, p, re) => assert.rejects(q(user, sql, p), re);

await test("admin imports 30 Pune leads; duplicates and invalid rows are skipped", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => candidate(500 + i, "Pune"));
  rows.push(candidate(500, "Pune"), candidate(0, "Pune"), { ...candidate(700, "Pune"), phone: "1" });
  const [r] = await q(admin, "select import_leads('p.xlsx', $1::jsonb) r", [JSON.stringify(rows)]);
  assert.deepEqual(r.r, { imported: 30, duplicates: 2, invalid: 1 });
});

const freePune = (await q(admin, `select l.id from leads l where location='Pune' and not exists
  (select 1 from lead_assignments a where a.lead_id=l.id and a.assignment_status='active') order by lead_no`)).map((r) => r.id);
const plan = freePune.map((lead_id, i) => ({ lead_id, recruiter_id: i < 15 ? niv : tanu }));

await test("admin splits 15 + 15; repeating the assignment is refused", async () => {
  assert.equal(freePune.length, 30);
  await q(admin, "select assign_leads($1::jsonb)", [JSON.stringify(plan)]);
  await denied(admin, "select assign_leads($1::jsonb)", [JSON.stringify(plan)], /already assigned/);
});
await test("each recruiter sees only their own 15 leads", async () => {
  assert.equal(await count(niv, "leads"), 15);
  assert.equal(await count(tanu, "leads"), 15);
  assert.equal(await count(niv, "lead_assignments"), 15);
  assert.equal(await count(niv, "profiles"), 1);
  assert.equal(await count(niv, "upload_batches"), 0);
});
await test("recruiter cannot touch another's lead or write tables directly", async () => {
  await denied(niv, "select update_lead_status($1,'Contacted','x')", [freePune[20]], /not assigned to you/);
  await denied(niv, "update leads set status='Contacted'", [], /permission denied/);
  await denied(niv, "insert into lead_assignments (lead_id,recruiter_id,assigned_by) values ($1,$2,$2)", [freePune[20], niv], /permission denied/);
  await denied(niv, "select log_it('a','b')", [], /permission denied/);
  await denied(niv, "select assign_leads('[]'::jsonb)", [], /permission/);
  await denied(niv, "select * from auth.users", [], /permission denied/);
});
await test("status update is saved and visible to admin and super admin", async () => {
  await q(niv, "select update_lead_status($1,'Contacted','Spoke today','Connected','2099-01-01')", [freePune[0]]);
  for (const u of [admin, sup]) {
    const [a] = await q(u, "select * from lead_activities where lead_id=$1", [freePune[0]]);
    assert.equal(a.recruiter_id, niv);
    assert.equal(a.feedback, "Spoke today");
  }
  await denied(niv, "select update_lead_status($1,'Contacted','  ')", [freePune[0]], /Feedback is required/);
});
await test("admin limits: no admin/super accounts, no other team, no settings", async () => {
  for (const role of ["admin", "super_admin"]) {
    await denied(admin, "select create_user($1,'x','x@example.com','+91 90000 00000',$2)", [randomUUID(), role], /cannot give Admin or Super Admin/);
  }
  for (const target of [sup, admin2]) {
    await denied(admin, "select set_user_status($1,'inactive')", [target], /only manage Recruiters/);
  }
  await denied(admin, "select save_settings('x', true)", [], /permission/);
  assert.equal((await q(admin, "select * from profiles where role in ('admin','super_admin')")).length, 1); // only self
});
await test("every admin works with every recruiter", async () => {
  const visible = (u) => q(u, "select id from profiles where role = 'recruiter'").then((r) => r.length);
  assert.equal(await visible(admin), 5);
  assert.equal(await visible(admin2), 5);
  const [lead] = await q(admin2, `select l.id from leads l where not exists
    (select 1 from lead_assignments a where a.lead_id = l.id and a.assignment_status = 'active') limit 1`);
  await q(admin, "select assign_leads($1::jsonb)", [JSON.stringify([{ lead_id: lead.id, recruiter_id: farah }])]);
  await q(admin2, "select reassign_leads($1::uuid[], $2)", [[lead.id], niv]);
  await q(admin, "select reassign_leads($1::uuid[], $2)", [[lead.id], farah]);
  await q(niv, "select update_lead_status($1,'Contacted','hello')", [freePune[2]]);
  assert.equal((await q(admin2, "select * from lead_activities where lead_id=$1", [freePune[2]])).length, 1);
});
await test("super admin creates an admin; admin creates a recruiter every admin can see", async () => {
  for (const [by, role, email] of [[sup, "admin", "new-admin"], [admin, "recruiter", "new-rec"]]) {
    await db.transaction(async (tx) => {
      const nid = randomUUID();
      await insertAuthUser(tx, nid, `${email}@example.com`);
      await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [by]);
      await tx.exec("set local role authenticated");
      await tx.query("select create_user($1,'New',$2,'+91 90000 00000',$3)", [nid, `${email}@example.com`, role]);
    });
  }
  assert.equal((await q(admin2, "select * from profiles where email='new-rec@example.com'")).length, 1);
});
await test("reassigning moves visibility and keeps history", async () => {
  await q(admin, "select reassign_leads($1::uuid[], $2)", [[freePune[0]], tanu]);
  assert.equal(await count(niv, "leads"), 14);
  assert.equal(await count(tanu, "leads"), 16);
  assert.equal((await q(niv, "select * from lead_activities where lead_id=$1", [freePune[0]])).length, 0);
  assert.equal((await q(sup, "select * from lead_assignments where lead_id=$1", [freePune[0]])).length, 2);
});
await test("deactivated users and interviewers see no leads", async () => {
  assert.equal(await count(meena, "leads"), 0);
  await q(admin, "select set_user_status($1,'inactive')", [tanu]);
  assert.equal(await count(tanu, "leads"), 0);
  assert.equal(await count(tanu, "profiles"), 0);
  await denied(tanu, "select update_lead_status($1,'Contacted','x')", [freePune[0]], /permission/);
});
await test("super admin sees every log; admin sees a subset", async () => {
  assert.ok((await count(sup, "activity_logs")) > (await count(admin, "activity_logs")));
});
const as = (user, role, sql, p) => asUser(db, user, async (tx) => (await tx.query(sql, p)).rows, role);
const rahul = await id("rahul@example.com");
const edit = "select update_user($1,$2,$3,'+91 98000 00013',$4,$5)";

await test("admin can add Interviewer as a second role, but nothing higher", async () => {
  await q(admin, edit, [rahul, "Rahul Nair", "rahul@example.com", "recruiter", "interviewer"]);
  for (const role of ["admin", "super_admin"]) {
    await denied(admin, edit, [rahul, "Rahul Nair", "rahul@example.com", "recruiter", role], /cannot give Admin or Super Admin/);
  }
});
await test("a double role works in one workspace at a time", async () => {
  await q(sup, edit, [rahul, "Rahul Nair", "rahul@example.com", "recruiter", "admin"]);
  const n = async (role) => (await as(rahul, role, "select count(*)::int n from leads"))[0].n;
  const asRecruiter = await n("recruiter");
  assert.ok(asRecruiter > 0 && asRecruiter < (await n("admin")));
  // Claiming a role they do not hold falls back to their main one.
  assert.equal(await n("super_admin"), asRecruiter);
  await assert.rejects(as(rahul, "super_admin", "select save_settings('x', true)"), /permission/);
});
await test("an admin cannot change someone who is also an admin", async () => {
  await denied(admin, "select set_user_status($1,'inactive')", [rahul], /only manage Recruiters/);
  await denied(admin, edit, [rahul, "x", "taken-over@example.com", "recruiter", null], /only manage Recruiters/);
});
await test("a sheet's dropdowns become the choices, and drive the rules", async () => {
  const options = { calling_status: ["Yes - Interested", "Call Back Later", "No", "Selected"], source: ["Naukri"], role: ["Tester"] };
  const row = { ...candidate(900, "Pune"), source: "Naukri", job_role: "Tester", calling_status: "" };
  await q(sup, "select import_leads('s.xlsx', $1::jsonb, $2::jsonb)", [JSON.stringify([row]), JSON.stringify(options)]);
  const stages = await q(sup, "select value, stage from field_options where field='calling_status' order by position");
  const found = Object.fromEntries(stages.map((s) => [s.value, s.stage]));
  assert.deepEqual(options.calling_status.map((v) => found[v]), ["interested", "follow_up", "closed", "converted"]);
  assert.equal(found["Contacted"], "open"); // the existing list is kept
  const [lead] = await q(sup, "select id, status from leads where phone = $1", [row.phone]);
  assert.equal(lead.status, "New");
  await q(sup, "select assign_leads($1::jsonb)", [JSON.stringify([{ lead_id: lead.id, recruiter_id: niv }])]);
  const update = "select update_lead_status($1,$2,'x',null,null,$3,$4)";
  await denied(niv, update, [lead.id, "Made Up", null, null], /from the list/);
  await denied(niv, update, [lead.id, "No", "", null], /reason for NO/);
  await denied(niv, update, [lead.id, "Call Back Later", null, null], /follow-up date/);
  await denied(niv, update, [lead.id, "Selected", null, "Made Up Source"], /source from the list/);
  await q(niv, update, [lead.id, "No", "Not interested", "Naukri"]);
  const [after] = await q(admin, "select status, reason from leads where id=$1", [lead.id]);
  assert.deepEqual(after, { status: "No", reason: "Not interested" });
  await denied(niv, "select save_status_stages('{}')", [], /permission/);
  await denied(niv, "insert into field_options (field, value) values ('source','x')", [], /permission denied/);
});
await test("admins add recruiters and interviewers, never admins", async () => {
  const make = (role, extra, email) => db.transaction(async (tx) => {
    const nid = randomUUID();
    await insertAuthUser(tx, nid, email);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [admin]);
    await tx.exec("set local role authenticated");
    await tx.query("select create_user($1,'N',$2,'+91 90000 00000',$3,$4)", [nid, email, role, extra]);
    return nid;
  });
  const who = await make("interviewer", null, "i2@example.com");
  await q(admin, "select set_user_status($1,'inactive')", [who]);
  await assert.rejects(make("admin", null, "a2@example.com"), /cannot give Admin/);
  await assert.rejects(make("interviewer", "super_admin", "a3@example.com"), /cannot give Admin/);
});
await test("admins and super admin manage calling statuses; recruiters cannot", async () => {
  await q(admin, "select add_status('Ringing','open')");
  await q(sup, "select add_status('Joined Elsewhere','closed')");
  await denied(admin, "select add_status('ringing','open')", [], /already exists/);
  await q(admin, "select add_status('Panel Reject')"); // no meaning given: it is worked out from the wording
  assert.equal((await q(sup, "select stage from field_options where field='calling_status' and value='Panel Reject'"))[0].stage, "closed");
  await denied(niv, "select add_status('x','open')", [], /permission/);
  await denied(niv, "select remove_status('Ringing')", [], /permission/);
  await q(admin, "select remove_status('Ringing')");
  await denied(niv, "select remove_status('No')", [], /permission/);
  await denied(admin, "select remove_status('No','No')", [], /another status/);
  const count = async (s) => (await q(admin, "select count(*)::int n from leads where status=$1", [s]))[0].n;
  const [no, selected] = [await count("No"), await count("Selected")];
  assert.ok(no > 0);
  await q(admin, "select remove_status('No','Selected')");
  assert.equal(await count("Selected"), selected + no);
  const contacted = await count("Contacted");
  const blank = await count("New");
  assert.ok(contacted > 0);
  await q(sup, "select remove_status('Contacted')");
  assert.equal(await count("New"), blank + contacted);
});
await test("roles and shifts: admins manage them, a lead's shift follows its role, recruiters cannot", async () => {
  await q(admin, "select add_shift('Day')");
  await q(sup, "select add_shift('Night')");
  await denied(admin, "select add_shift('day')", [], /already exists/);
  await denied(niv, "select add_shift('Evening')", [], /permission/);
  await denied(niv, "select set_role_shift('Tester','Day')", [], /permission/);
  await denied(niv, "select add_role('Hacker')", [], /permission/);
  await denied(niv, "select remove_role('Tester')", [], /permission/);
  await q(admin, "select add_role('Cook','Night')");
  await denied(admin, "select add_role('cook')", [], /already exists/);
  await denied(admin, "select set_role_shift('Cook','Dawn')", [], /from the list/);
  const shiftOf = async (u, role) => (await q(u, "select rs.shift from role_shifts rs where rs.role = $1", [role]))[0]?.shift;
  assert.equal(await shiftOf(niv, "Cook"), "Night"); // everyone can read it
  const { role } = (await q(sup, "select o.value as role from field_options o where o.field = 'role' and exists (select 1 from leads where job_role = o.value) limit 1"))[0];
  await q(admin, "select set_role_shift($1,'Day')", [role]);
  const seen = await q(sup, "select count(*)::int n from leads l join role_shifts rs on lower(rs.role) = lower(l.job_role) where l.job_role = $1 and rs.shift = 'Day'", [role]);
  assert.ok(seen[0].n > 0);
  await q(sup, "select rename_role($1,'Renamed Role')", [role]);
  assert.equal(await shiftOf(sup, "Renamed Role"), "Day");
  assert.equal((await q(sup, "select count(*)::int n from leads where job_role = $1", [role]))[0].n, 0);
  await q(admin, "select remove_shift('Day')");
  assert.equal(await shiftOf(sup, "Renamed Role"), undefined);
  const had = (await q(sup, "select count(*)::int n from leads where job_role = 'Renamed Role'"))[0].n;
  await q(admin, "select remove_role('Renamed Role', 'Cook')");
  assert.equal((await q(sup, "select count(*)::int n from leads where job_role = 'Cook'"))[0].n, had);
  await q(admin, "select remove_role('Cook')");
});
await test("reasons: admins manage the list; recruiters must choose from it", async () => {
  await denied(niv, "select add_reason('x')", [], /permission/);
  await q(admin, "select add_reason('Salary too low')");
  await denied(sup, "select add_reason('salary too low')", [], /already exists/);
  const [mine] = await q(niv, "select l.id from leads l where not exists (select 1 from field_options where field = 'calling_status' and value = l.status and stage = 'closed') limit 1");
  await denied(niv, "select update_lead_status($1,'Interested','n',null,null,'Made up reason')", [mine.id], /from the list/);
  await q(niv, "select update_lead_status($1,'Interested','n',null,null,'Salary too low')", [mine.id]);
  assert.equal((await q(niv, "select reason from leads where id = $1", [mine.id]))[0].reason, "Salary too low");
  await denied(niv, "select remove_reason('Salary too low')", [], /permission/);
  await q(sup, "select remove_reason('Salary too low')");
  await q(niv, "select update_lead_status($1,'Interested','again',null,null,'Salary too low')", [mine.id]); // unchanged value is kept
});
await test("a recruiter picks a lead's shift only when its role has no fixed shift", async () => {
  await q(admin, "select add_shift('Evening')");
  const [lead] = await q(niv, "select id, job_role from leads where job_role is not null limit 1");
  await q(admin, "select add_role($1)", [lead.job_role]).catch(() => {}); // already in the list is fine
  await q(admin, "select set_role_shift($1,'Evening')", [lead.job_role]);
  await denied(niv, "select set_lead_shift($1,'Evening')", [lead.id], /fixed/);
  await q(admin, "select set_role_shift($1,null)", [lead.job_role]);
  await q(niv, "select set_lead_shift($1,'Evening')", [lead.id]);
  assert.equal((await q(niv, "select shift from leads where id = $1", [lead.id]))[0].shift, "Evening");
  await denied(niv, "select set_lead_shift($1,'Nope')", [lead.id], /from the list/);
  await denied(admin, "select set_lead_shift($1,'Evening')", [lead.id], /permission/);
  const [other] = await q(rahul, "select id from leads limit 1");
  await denied(niv, "select set_lead_shift($1,'Evening')", [other.id], /not assigned/);
});
await test("role and email changes by a recruiter go through an admin", async () => {
  for (const r of ["Waiter", "Chef", "Driver"]) await q(admin, "select add_role($1)", [r]).catch(() => {});
  const [lead] = await q(niv, "select l.id, l.job_role, l.email from leads l where l.email is not null and exists (select 1 from field_options where field='role' and value=l.job_role) limit 1");
  const [other] = await q(admin, "select value from field_options where field='role' and value <> $1 limit 1", [lead.job_role]);
  // a recruiter cannot change the role or write the email directly
  await denied(niv, "select update_lead_status($1,'Interested','n',null,null,null,null,$2)", [lead.id, other.value], /role change request/);
  await denied(niv, "update leads set email='x@y.zz'", [], /permission denied/);
  await denied(niv, "select update_lead_details($1,'A','a@b.co','9876543210',null,null,null,null,null)", [lead.id], /permission/);
  await denied(niv, "select set_lead_email($1,'new@x.com')", [lead.id], /not allowed/);
  // role request: pending, visible to the asker and admins only, one at a time
  await denied(niv, "select request_role_change($1,$2,'')", [lead.id, other.value], /Say why/);
  await denied(niv, "select request_role_change($1,$2,'why')", [lead.id, lead.job_role], /already has that role/);
  await denied(niv, "select request_role_change($1,'Not a role','why')", [lead.id], /from the list/);
  await q(niv, "select request_role_change($1,$2,'Candidate is a better fit')", [lead.id, other.value]);
  await denied(niv, "select request_role_change($1,$2,'again')", [lead.id, other.value], /already waiting/);
  assert.equal((await q(niv, "select count(*)::int n from lead_requests"))[0].n, 1);
  assert.equal((await q(farah, "select count(*)::int n from lead_requests"))[0].n, 0);
  await denied(farah, "select request_role_change($1,$2,'x')", [lead.id, other.value], /not assigned to you/);
  assert.equal((await q(admin, "select count(*)::int n from lead_requests where status='pending'"))[0].n, 1);
  const [req] = await q(admin, "select id from lead_requests where kind='role'");
  await denied(niv, "select decide_request($1,true)", [req.id], /permission/);
  await q(admin, "select decide_request($1,true,'ok')", [req.id]);
  assert.equal((await q(sup, "select job_role from leads where id=$1", [lead.id]))[0].job_role, other.value);
  await denied(admin, "select decide_request($1,true)", [req.id], /already been decided/);
  // the admin can approve with a different role than the one asked for
  const roles = (await q(admin, "select value from field_options where field='role' order by position")).map((r) => r.value);
  const third = roles.find((r) => r !== other.value && r !== lead.job_role);
  await q(niv, "select request_role_change($1,$2,'Try another')", [lead.id, lead.job_role]);
  const [req2] = await q(admin, "select id from lead_requests where status='pending'");
  await denied(admin, "select decide_request($1,true,null,'Made up')", [req2.id], /from the list/);
  await q(sup, "select decide_request($1,true,null,$2)", [req2.id, third]);
  assert.equal((await q(sup, "select job_role from leads where id=$1", [lead.id]))[0].job_role, third);
  // email: needs permission first, works once
  await q(niv, "select request_email_change($1,'Wrong email on the sheet')", [lead.id]);
  await denied(niv, "select request_email_change($1,'again')", [lead.id], /already have an email request/);
  await denied(niv, "select set_lead_email($1,'new@example.org')", [lead.id], /not allowed/);
  const [req3] = await q(admin, "select id from lead_requests where kind='email' and status='pending'");
  await q(admin, "select decide_request($1,true)", [req3.id]);
  await denied(niv, "select set_lead_email($1,'not-an-email')", [lead.id], /not valid/);
  await q(niv, "select set_lead_email($1,'  New.Mail@Example.org ')", [lead.id]);
  assert.equal((await q(sup, "select email from leads where id=$1", [lead.id]))[0].email, "new.mail@example.org");
  await denied(niv, "select set_lead_email($1,'second@example.org')", [lead.id], /not allowed/);
  // a rejected request changes nothing
  await q(niv, "select request_email_change($1,'One more')", [lead.id]);
  const [req4] = await q(admin, "select id from lead_requests where status='pending'");
  await q(admin, "select decide_request($1,false,'Not needed')", [req4.id]);
  await denied(niv, "select set_lead_email($1,'third@example.org')", [lead.id], /not allowed/);
  const logs = (await q(sup, "select action from activity_logs where lead_id=$1", [lead.id])).map((r) => r.action);
  for (const a of ["Role change requested", "Role change approved", "Email change allowed", "Email changed", "Email change rejected"]) assert.ok(logs.includes(a), a);
});

await test("a recruiter's new candidate needs approval before it becomes their lead", async () => {
  await denied(niv, "select add_source('x')", [], /permission/);
  await q(admin, "select add_source('Walk-in')");
  await denied(sup, "select add_source('walk-in')", [], /already exists/);
  const [loc] = await q(admin, "select value from field_options where field='location' limit 1");
  const [role] = await q(admin, "select value from field_options where field='role' limit 1");
  const ask = "select request_new_lead($1,$2,$3,$4,null,null,$5,$6,'note')";
  const args = (over = {}) => [over.name ?? "Asha New", over.phone ?? "9123456780", over.email ?? "asha.new@example.com", loc.value, over.source ?? "Walk-in", role.value];
  await denied(farah, ask, args({ phone: "12" }), /10 to 15 digits/);
  await denied(farah, ask, args({ source: "Made up" }), /source from the list/);
  await denied(farah, ask, args({ phone: (await q(sup, "select phone from leads limit 1"))[0].phone }), /already in the system/);
  await q(farah, ask, args());
  await denied(niv, ask, args(), /already been requested/);
  await denied(admin, ask, args({ phone: "9123456781" }), /permission/);
  const [req] = await q(farah, "select id from lead_additions");
  assert.equal((await q(niv, "select count(*)::int n from lead_additions"))[0].n, 0);
  const before = (await q(farah, "select count(*)::int n from leads"))[0].n;
  await denied(farah, "select add_approved_lead($1)", [req.id], /has not approved/);
  await denied(farah, "select decide_addition($1,true)", [req.id], /permission/);
  await denied(farah, "insert into leads (candidate_name, phone, location, uploaded_by) values ('x','9000000000','Pune',$1)", [farah], /permission denied/);
  await q(admin, "select decide_addition($1,true,'ok')", [req.id]);
  await denied(niv, "select add_approved_lead($1)", [req.id], /not found/);
  await q(farah, "select add_approved_lead($1)", [req.id]);
  assert.equal((await q(farah, "select count(*)::int n from leads"))[0].n, before + 1);
  const [mine] = await q(farah, "select recruiter_id from lead_assignments a join leads l on l.id=a.lead_id where l.phone_key='3456780' or l.phone like '%9123456780'");
  assert.equal(mine.recruiter_id, farah);
  await denied(farah, "select add_approved_lead($1)", [req.id], /has not approved/);
  await q(farah, ask, args({ phone: "9123456782", email: "two@example.com" }));
  const [req2] = await q(admin, "select id from lead_additions where status='pending'");
  await q(sup, "select decide_addition($1,false,'no')", [req2.id]);
  await denied(farah, "select add_approved_lead($1)", [req2.id], /has not approved/);
});

await test("only the super admin deletes a lead; an admin asks and the super admin decides", async () => {
  const [a, b, c] = await q(sup, "select id, phone from leads where phone like '%' order by lead_no desc limit 3");
  await denied(admin, "select delete_lead($1)", [a.id], /permission/);
  await denied(niv, "select delete_lead($1)", [a.id], /permission/);
  await denied(admin, "delete from leads where id=$1", [a.id], /permission denied/);
  await denied(sup, "select request_lead_deletion($1,'x')", [a.id], /permission/);
  await denied(niv, "select request_lead_deletion($1,'x')", [a.id], /permission/);
  await denied(admin, "select request_lead_deletion($1,'')", [a.id], /Say why/);
  await q(admin, "select request_lead_deletion($1,'Duplicate candidate')", [a.id]);
  await denied(admin, "select request_lead_deletion($1,'again')", [a.id], /already waiting/);
  assert.equal((await q(admin2, "select count(*)::int n from lead_deletions"))[0].n, 0); // another admin does not see it
  assert.equal((await q(niv, "select count(*)::int n from lead_deletions"))[0].n, 0);
  const [req] = await q(sup, "select id from lead_deletions where status='pending'");
  await denied(admin, "select decide_deletion($1,true)", [req.id], /permission/);
  assert.equal((await q(sup, "select count(*)::int n from leads where id=$1", [a.id]))[0].n, 1); // still there
  await q(sup, "select decide_deletion($1,true,'ok')", [req.id]);
  assert.equal((await q(sup, "select count(*)::int n from leads where id=$1", [a.id]))[0].n, 0);
  await denied(sup, "select decide_deletion($1,true)", [req.id], /already been decided/);
  const [kept] = await q(sup, "select status, candidate_name from lead_deletions where id=$1", [req.id]);
  assert.equal(kept.status, "approved"); assert.ok(kept.candidate_name);
  // rejecting keeps the lead
  await q(admin, "select request_lead_deletion($1,'Not needed')", [b.id]);
  const [req2] = await q(sup, "select id from lead_deletions where status='pending'");
  await q(sup, "select decide_deletion($1,false,'Keep it')", [req2.id]);
  assert.equal((await q(sup, "select count(*)::int n from leads where id=$1", [b.id]))[0].n, 1);
  // the super admin deletes directly
  await q(sup, "select delete_lead($1,'Test data')", [c.id]);
  assert.equal((await q(sup, "select count(*)::int n from leads where id=$1", [c.id]))[0].n, 0);
  const logs = (await q(sup, "select action from activity_logs")).map((r) => r.action);
  for (const x of ["Lead deletion requested", "Lead deleted", "Lead deletion rejected"]) assert.ok(logs.includes(x), x);
  await denied(sup, "select remove_lead($1,'')", [b.id], /permission denied/);
});

await test("only the super admin deletes a user; admins just switch accounts on and off", async () => {
  const mk = (email, role) => db.transaction(async (tx) => {
    const nid = randomUUID();
    await insertAuthUser(tx, nid, email);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [sup]);
    await tx.exec("set local role authenticated");
    await tx.query("select create_user($1,'Temp Person',$2,'+91 90000 00000',$3,null)", [nid, email, role]);
    return nid;
  });
  const temp = await mk("temp.person@example.com", "recruiter");
  await denied(admin, "select delete_user($1)", [temp], /permission/);
  await denied(niv, "select delete_user($1)", [temp], /permission/);
  await q(admin, "select set_user_status($1,'inactive')", [temp]); // admins can still switch accounts off and on
  await q(admin, "select set_user_status($1,'active')", [temp]);
  await denied(sup, "select delete_user($1)", [sup], /own account/);
  // someone with history is deleted; the history stays and names become "Deleted user"
  const [lead] = await q(sup, "select l.id from leads l where not exists (select 1 from lead_assignments a where a.lead_id=l.id and a.assignment_status='active') limit 1");
  await q(sup, "select assign_leads($1::jsonb)", [JSON.stringify([{ lead_id: lead.id, recruiter_id: temp }])]);
  await q(temp, "select update_lead_status($1,'Interested','temp note')", [lead.id]);
  // deleting them while they hold the lead unassigns it
  await q(sup, "select delete_user($1)", [temp]);
  assert.equal((await q(sup, "select count(*)::int n from lead_assignments where lead_id=$1 and assignment_status='active'", [lead.id]))[0].n, 0);
  assert.equal((await q(sup, "select count(*)::int n from lead_assignments where lead_id=$1 and recruiter_id is null and assignment_status='reassigned'", [lead.id]))[0].n, 1);
  assert.equal((await q(sup, "select count(*)::int n from leads where id=$1", [lead.id]))[0].n, 1); // the lead stays
  assert.match((await q(sup, "select description from activity_logs where action='User deleted' order by created_at desc limit 1"))[0].description, /1 lead\(s\) unassigned/);
  assert.equal((await q(sup, "select count(*)::int n from profiles where id=$1", [temp]))[0].n, 0);
  assert.equal((await q(sup, "select count(*)::int n from lead_activities where lead_id=$1 and recruiter_id is null and feedback='temp note'", [lead.id]))[0].n, 1);
  assert.ok((await q(sup, "select count(*)::int n from activity_logs where action='User deleted'"))[0].n >= 1);
  await denied(sup, "select delete_user($1)", [temp], /not found/);
  // the last Super Admin cannot be deleted
  await denied(admin, "select delete_user($1)", [sup], /permission/);
});

await test("taking the Recruiter role away, or deactivating a recruiter, unassigns their leads", async () => {
  const mk = (email) => db.transaction(async (tx) => {
    const nid = randomUUID();
    await insertAuthUser(tx, nid, email);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [sup]);
    await tx.exec("set local role authenticated");
    await tx.query("select create_user($1,'Temp Person',$2,'+91 90000 00000','recruiter',null)", [nid, email]);
    return nid;
  });
  const free = () => q(sup, "select l.id from leads l where not exists (select 1 from lead_assignments a where a.lead_id=l.id and a.assignment_status='active') limit 2");
  const held = async (id) => (await q(sup, "select count(*)::int n from lead_assignments where recruiter_id=$1 and assignment_status='active'", [id]))[0].n;
  // role change: an Interviewer-only account no longer holds leads
  const a = await mk("role.change@example.com");
  const [l1, l2] = await free();
  await q(sup, "select assign_leads($1::jsonb)", [JSON.stringify([{ lead_id: l1.id, recruiter_id: a }])]);
  assert.equal(await held(a), 1);
  await q(sup, "select update_user($1,'Temp Person','role.change@example.com','+91 90000 00000','interviewer',null)", [a]);
  assert.equal(await held(a), 0);
  assert.equal((await q(sup, "select count(*)::int n from lead_assignments where lead_id=$1 and assignment_status='active'", [l1.id]))[0].n, 0);
  assert.match((await q(sup, "select description from activity_logs where action='Role changed' order by created_at desc limit 1"))[0].description, /1 lead\(s\) unassigned/);
  // keeping the Recruiter role (as the second role) keeps the leads
  const b = await mk("keeps.role@example.com");
  await q(sup, "select assign_leads($1::jsonb)", [JSON.stringify([{ lead_id: l2.id, recruiter_id: b }])]);
  await q(sup, "select update_user($1,'Temp Person','keeps.role@example.com','+91 90000 00000','admin','recruiter')", [b]);
  assert.equal(await held(b), 1);
  // deactivating unassigns; switching back on does not bring them back
  await q(sup, "select set_user_status($1,'inactive')", [b]);
  assert.equal(await held(b), 0);
  assert.match((await q(sup, "select description from activity_logs where action='User deactivated' order by created_at desc limit 1"))[0].description, /1 lead\(s\) unassigned/);
  await q(sup, "select set_user_status($1,'active')", [b]);
  assert.equal(await held(b), 0);
});

await test("many leads are deleted at once; an admin's batch becomes requests the Super Admin decides together", async () => {
  const pick = (n) => q(sup, `select id from leads order by lead_no desc limit ${n}`);
  const total = await count(sup, "leads");
  const [a, b, c, d] = (await pick(4)).map((r) => r.id);
  await denied(rahul, "select delete_leads($1::uuid[],null)", [[a]], /permission/);
  await denied(admin, "select delete_leads($1::uuid[],null)", [[a]], /permission/);
  await denied(sup, "select delete_leads($1::uuid[],null)", [[]], /at least one/);
  await denied(admin, "select request_leads_deletion($1::uuid[],'')", [[a, b]], /Say why/);
  assert.equal((await q(admin, "select request_leads_deletion($1::uuid[],'old batch') n", [[a, b, c]]))[0].n, 3);
  assert.equal(await count(sup, "leads"), total); // nothing is deleted until the Super Admin approves
  await denied(admin, "select request_leads_deletion($1::uuid[],'again')", [[a, b]], /already have/);
  assert.equal((await q(admin, "select request_leads_deletion($1::uuid[],'again') n", [[b, d]]))[0].n, 1); // only the lead without a waiting request
  await denied(admin, "select decide_deletions($1::uuid[],true,null)", [[a]], /permission/);
  const waiting = (await q(sup, "select id from lead_deletions where status='pending' order by created_at")).map((r) => r.id);
  assert.equal(waiting.length, 4);
  assert.equal((await q(sup, "select decide_deletions($1::uuid[],false,'keep') n", [waiting.slice(0, 1)]))[0].n, 1); // reject one
  assert.equal((await q(sup, "select decide_deletions($1::uuid[],true,null) n", [waiting]))[0].n, 3); // the rest, skipping the one already decided
  assert.equal(await count(sup, "leads"), total - 3);
  assert.equal((await q(sup, "select delete_leads($1::uuid[],'clean up') n", [[(await pick(1))[0].id]]))[0].n, 1);
  assert.equal(await count(sup, "leads"), total - 4);
});

await test("a profile photo must be a small JPEG and only sets your own", async () => {
  await q(niv, "select set_my_avatar($1)", ["data:image/jpeg;base64,abcd"]);
  assert.equal((await q(niv, "select avatar from profiles"))[0].avatar, "data:image/jpeg;base64,abcd");
  await denied(niv, "select set_my_avatar('data:image/svg+xml;base64,abcd')", [], /check constraint/);
  await denied(niv, "select set_my_avatar($1)", ["data:image/jpeg;base64," + "a".repeat(200001)], /check constraint/);
});
// Sign-in is email + the mobile number on the profile (lib/signin.mjs, which the login server action calls).
const newUser = (email, phone) => db.transaction(async (tx) => {
  const nid = randomUUID();
  await insertAuthUser(tx, nid, email);
  await becomeUser(tx, sup);
  await tx.query("select create_user($1,'Sign In Person',$2,$3,'recruiter',null)", [nid, email, phone]);
  return nid;
});
const lastLogin = async (uid) => (await db.query("select last_login from profiles where id=$1", [uid])).rows[0].last_login;
await test("sign-in accepts an active user's email and mobile, whatever the mobile's formatting", async () => {
  assert.ok(await lastLogin(niv) === null);
  assert.deepEqual(await checkSignIn(db, "niveditha@example.com", "9800000011"), { ok: true, id: niv });
  assert.ok(await lastLogin(niv) !== null);
  for (const typed of ["+91 98000 00011", "098000-00011", "(+91) 9800 000 011", "919800000011"]) {
    assert.deepEqual(await checkSignIn(db, "  Niveditha@Example.com ", typed), { ok: true, id: niv }, typed);
  }
  // every demo account's mobile matches (some were deactivated by earlier tests, which only that message reveals)
  for (const a of DEMO_ACCOUNTS) {
    const r = await checkSignIn(db, a.email, a.phone);
    assert.ok(r.ok || r.error === INACTIVE, `${a.email}: ${r.error}`);
  }
});
await test("a wrong mobile or an unknown email gets one message that does not say which was wrong", async () => {
  const joseph = await id("joseph@example.com");
  assert.deepEqual(await checkSignIn(db, "joseph@example.com", "9800000011"), { ok: false, error: WRONG }); // Niveditha's number
  assert.deepEqual(await checkSignIn(db, "joseph@example.com", "00015"), { ok: false, error: WRONG }); // only the last digits
  assert.deepEqual(await checkSignIn(db, "joseph@example.com", ""), { ok: false, error: WRONG });
  assert.deepEqual(await checkSignIn(db, "nobody@example.com", "9800000015"), { ok: false, error: WRONG });
  assert.equal((await db.query("select failed_attempts n from auth.users where id=$1", [joseph])).rows[0].n, 3);
  assert.equal((await checkSignIn(db, "joseph@example.com", "9800000015")).ok, true); // a success clears the wrong attempts
  assert.equal((await db.query("select failed_attempts n from auth.users where id=$1", [joseph])).rows[0].n, 0);
});
await test("a deactivated user cannot sign in, even with the right mobile", async () => {
  const uid = await newUser("inactive.signin@example.com", "91234 00001");
  await q(sup, "select set_user_status($1,'inactive')", [uid]);
  assert.deepEqual(await checkSignIn(db, "inactive.signin@example.com", "9123400001"), { ok: false, error: INACTIVE });
  assert.deepEqual(await checkSignIn(db, "inactive.signin@example.com", "9123400009"), { ok: false, error: WRONG });
  assert.equal(await lastLogin(uid), null);
  await q(sup, "select set_user_status($1,'active')", [uid]);
  assert.equal((await checkSignIn(db, "inactive.signin@example.com", "9123400001")).ok, true);
});
await test("a user with no saved mobile is told to ask an Admin to add one", async () => {
  const uid = randomUUID(); // made the way accounts were before a mobile was required
  await db.transaction(async (tx) => {
    await insertAuthUser(tx, uid, "no.mobile@example.com");
    await tx.query("insert into profiles (id, name, email, role) values ($1,'No Mobile','no.mobile@example.com','recruiter')", [uid]);
  });
  assert.deepEqual(await checkSignIn(db, "no.mobile@example.com", ""), { ok: false, error: NO_MOBILE });
  assert.deepEqual(await checkSignIn(db, "no.mobile@example.com", "9000000000"), { ok: false, error: NO_MOBILE });
  assert.match(NO_MOBILE, /Ask an Admin/);
  // Once an Admin adds it, they can sign in.
  await q(admin, "select update_user($1,'No Mobile','no.mobile@example.com','90000 12345','recruiter',null)", [uid]);
  assert.equal((await checkSignIn(db, "no.mobile@example.com", "9000012345")).ok, true);
});
await test(`${MAX_ATTEMPTS} wrong mobiles lock the account, even against the right one, until the lock runs out`, async () => {
  const uid = await newUser("lockout-test@example.com", "+91 91234 00002");
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    assert.deepEqual(await checkSignIn(db, "lockout-test@example.com", "9999999999"), { ok: false, error: WRONG });
  }
  assert.match((await checkSignIn(db, "lockout-test@example.com", "9999999999")).error, /Too many attempts. Try again in 15 minutes/);
  assert.match((await checkSignIn(db, "lockout-test@example.com", "9123400002")).error, /Too many attempts/);
  assert.equal(await lastLogin(uid), null);
  await db.query("update auth.users set locked_until = now() - interval '1 second' where id=$1", [uid]); // 15 minutes later
  assert.deepEqual(await checkSignIn(db, "lockout-test@example.com", "9123400002"), { ok: true, id: uid });
});
await test("a mobile number of 10 to 15 digits is required to add or edit a user, and on My Profile", async () => {
  for (const phone of ["", "  ", "98000", "1234567890123456", null]) {
    await assert.rejects(newUser(`bad.${randomUUID()}@example.com`, phone), /Mobile number must have 10 to 15 digits/, String(phone));
  }
  const uid = await newUser("good.mobile@example.com", " +91 (98000) 12-345 ");
  assert.equal((await q(sup, "select phone from profiles where id=$1", [uid]))[0].phone, "+91 (98000) 12-345");
  await denied(admin, "select update_user($1,'Sign In Person','good.mobile@example.com','','recruiter',null)", [uid], /10 to 15 digits/);
  await denied(uid, "select update_my_profile('Sign In Person','')", [], /10 to 15 digits/);
  await q(uid, "select update_my_profile('Sign In Person','91234 00003')");
  assert.equal((await checkSignIn(db, "good.mobile@example.com", "9123400003")).ok, true);
  // No password is stored: the old column only holds a value no password check accepts.
  const { rows } = await db.query("select password_hash from auth.users where id=$1", [uid]);
  assert.ok(!rows[0].password_hash.includes(":"));
});
// update_lead_details($1 lead, $2 name, $3 email, $4 phone, $5 city, $6 state, $7 location, $8 source, $9 role)
await test("admin edits a lead's own details; recruiters cannot", async () => {
  const [a, b] = await q(admin, "select id, phone, location from leads limit 2");
  const other = (await q(admin, "select value from field_options where field='location' and value <> $1 limit 1", [a.location]))[0].value;
  await q(admin, "select update_lead_details($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [a.id, "Renamed Candidate", "new@example.com", "9876543210", null, null, other, null, null]);
  const [after] = await q(admin, "select candidate_name, email, phone, location from leads where id=$1", [a.id]);
  assert.deepEqual(after, { candidate_name: "Renamed Candidate", email: "new@example.com", phone: "9876543210", location: other });
  await denied(niv, "select update_lead_details($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [b.id, "x", null, "9876543211", null, null, other, null, null], /permission/);
});
await test("editing a lead validates the phone, the email, and the dropdown lists", async () => {
  const [a, b] = await q(admin, "select id, phone, location from leads limit 2");
  await denied(admin, "select update_lead_details($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [a.id, "Name", null, "123", null, null, a.location, null, null], /10 to 15 digits/);
  await denied(admin, "select update_lead_details($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [a.id, "Name", "not-an-email", "9000000222", null, null, a.location, null, null], /not valid/);
  await denied(admin, "select update_lead_details($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [a.id, "Name", null, b.phone, null, null, a.location, null, null], /already uses that phone/);
  await denied(admin, "select update_lead_details($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [a.id, "Name", null, "9000000333", null, null, "Nowhereville", null, null], /from the list/);
});
// The live database was created long ago and is brought up to date by setup()'s detection checks, one
// migration at a time. These tests start from older schemas, like the live one was, instead of from scratch.
const migrations = readdirSync("supabase/migrations").filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const schemaOf = async (d) => snapshot(d, schemaQueries());
const freshSchema = await schemaOf(db);

await test("a database left at migration 0010 with data upgrades cleanly and keeps every row", async () => {
  await withDatabase("old", async (old) => {
    await buildOldSchema(old, "0010");
    const ids = await addOldData(old);
    const oldColumns = await dataQueries(old); // compare only the columns the old schema had
    const before = await snapshot(old, oldColumns);
    await setup(old, undefined, { demo: true }); // demo must not seed into an existing database
    const afterUpgrade = await snapshot(old, oldColumns);
    for (const [table, rows] of Object.entries(before)) {
      assert.deepEqual(afterUpgrade[table], rows, `${table} changed during the upgrade`);
    }
    assert.deepEqual(await schemaOf(old), freshSchema, "an upgraded schema must match a new one");
    // The upgraded data works with features added after 0010.
    const oq = (user, sql, p) => asUser(old, user, async (tx) => (await tx.query(sql, p)).rows);
    assert.equal((await oq(ids.rec, "select count(*)::int n from leads"))[0].n, 2);
    const [lead] = await oq(ids.rec, "select id, shift, status, reason from leads where shift is not null");
    assert.deepEqual({ shift: lead.shift, status: lead.status, reason: lead.reason }, { shift: "Night", status: "Not Interested", reason: "Too far" });
    await oq(ids.rec, "select request_email_change($1,'Typo in the sheet')", [lead.id]);
    await oq(ids.admin, "select request_lead_deletion($1,'Duplicate')", [ids.leads[4]]);
    assert.equal((await oq(ids.sup, "select delete_leads($1::uuid[],'old') n", [[ids.leads[3]]]))[0].n, 1);
    await oq(ids.sup, "select delete_user($1)", [ids.rec]);
    assert.equal((await oq(ids.sup, "select count(*)::int n from lead_activities where recruiter_id is null"))[0].n, 1);
    // A second run changes nothing: not the schema, not a single row.
    const schema = await schemaOf(old);
    const data = await snapshot(old, await dataQueries(old));
    await setup(old, undefined, { demo: true });
    assert.deepEqual(await schemaOf(old), schema, "a second setup() changed the schema");
    assert.deepEqual(await snapshot(old, await dataQueries(old)), data, "a second setup() changed the data");
  });
});

await test("a database at every earlier migration level upgrades to the same schema as a new one", async () => {
  await withDatabase("levels", async (d) => {
    for (const last of migrations.slice(0, -1).map((f) => f.slice(0, 4))) {
      await d.exec("drop schema if exists public cascade; drop schema if exists auth cascade; create schema public;");
      await buildOldSchema(d, last);
      await setup(d, undefined, { demo: false });
      assert.deepEqual(await schemaOf(d), freshSchema, `upgrading from ${last} differs from a new database`);
      assert.equal((await d.query("select count(*)::int n from auth.users")).rows[0].n, 0, `upgrading from ${last} seeded accounts`);
    }
  });
});

await test("an upgrade that fails part-way leaves the old database exactly as it was, then a fixed one upgrades it", async () => {
  // setup() runs every migration in one transaction. Break the newest migration after its own statements
  // (and every earlier pending migration) have run, and nothing at all may stay behind.
  const root = mkdtempSync(join(tmpdir(), "rlms-broken-"));
  try {
    cpSync("db", join(root, "db"), { recursive: true });
    cpSync("supabase/migrations", join(root, "supabase/migrations"), { recursive: true });
    const newest = join(root, "supabase/migrations", migrations.at(-1));
    writeFileSync(newest, readFileSync(newest, "utf8") +
      "\n;do $$ begin raise exception 'deliberate failure in the newest migration'; end $$;\n");
    await withDatabase("failed", async (d) => {
      await buildOldSchema(d, "0010");
      const ids = await addOldData(d);
      const schema = await schemaOf(d);
      const oldColumns = await dataQueries(d);
      const data = await snapshot(d, oldColumns);
      await assert.rejects(setup(d, root, { demo: true }), /deliberate failure in the newest migration/);
      assert.deepEqual(await schemaOf(d), schema, "a failed upgrade changed the schema");
      assert.deepEqual(await snapshot(d, await dataQueries(d)), data, "a failed upgrade changed the data");
      // The good files then upgrade it normally, keeping every row.
      await setup(d, undefined, { demo: true });
      assert.deepEqual(await schemaOf(d), freshSchema, "upgrading after a failed attempt differs from a new database");
      const after = await snapshot(d, oldColumns);
      for (const [table, rows] of Object.entries(data)) assert.deepEqual(after[table], rows, `${table} changed during the upgrade`);
      const [{ n }] = await asUser(d, ids.rec, async (tx) => (await tx.query("select count(*)::int n from leads")).rows);
      assert.equal(n, 2);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("two servers upgrading the same old database at once both finish, one after the other", async () => {
  // A publish can start two instances together. setup()'s lock must make the second wait for the first and
  // then find nothing left to do, instead of running the same migrations again and stopping the app.
  const counts = async (d) => Object.fromEntries(Object.entries(await snapshot(d, await dataQueries(d))).map(([t, [v]]) => [t, v.split(" ")[0]]));
  let expected; // row counts after a single, unhurried upgrade of the same old data
  await withDatabase("race_ref", async (ref) => {
    await buildOldSchema(ref, "0010");
    await addOldData(ref);
    await setup(ref, undefined, { demo: true });
    expected = await counts(ref);
  });
  await withDatabase("race", async (d, url) => {
    await buildOldSchema(d, "0010");
    await addOldData(d);
    const oldColumns = await dataQueries(d);
    const before = await snapshot(d, oldColumns);
    const [a, b] = [connect(url, { max: 1 }), connect(url, { max: 1 })];
    try {
      // Hold the setup lock so both start before either can begin, then let them go together.
      const runs = await d.transaction(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtext('rlms_setup'))");
        const started = [setup(a, undefined, { demo: true }), setup(b, undefined, { demo: true })];
        started.forEach((p) => p.catch(() => {})); // reported below, after the lock is released
        for (let i = 0; ; i++) {
          const { rows } = await tx.query(`select count(*)::int n from pg_locks where locktype = 'advisory' and not granted
            and database = (select oid from pg_database where datname = current_database())`);
          if (rows[0].n === 2) break;
          if (i >= 100) assert.fail(`both setup() calls must wait on the setup lock before changing anything; ${rows[0].n} waited`);
          await new Promise((r) => setTimeout(r, 50));
        }
        return started;
      });
      const results = await Promise.allSettled(runs);
      for (const r of results) if (r.status === "rejected") throw r.reason;
    } finally {
      await a.close();
      await b.close();
    }
    assert.deepEqual(await schemaOf(d), freshSchema, "a schema upgraded by two servers at once must match a new one");
    const after = await snapshot(d, oldColumns);
    for (const [table, rows] of Object.entries(before)) assert.deepEqual(after[table], rows, `${table} changed during the upgrade`);
    assert.deepEqual(await counts(d), expected, "two servers upgrading at once must leave the same rows as one");
  });
});
await test("a server stuck upgrading makes the next one stop with a clear error in time, changing nothing", async () => {
  // A hung upgrade elsewhere must not freeze every other server start: past the lock timeout setup() stops,
  // says another server is still upgrading, and leaves the database as it was.
  await withDatabase("stuck", async (d, url) => {
    await buildOldSchema(d, "0010");
    await addOldData(d);
    const oldColumns = await dataQueries(d);
    const [schema, data] = [await schemaOf(d), await snapshot(d, oldColumns)];
    const other = connect(url, { max: 1 });
    try {
      const limit = 1000;
      await d.transaction(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtext('rlms_setup'))"); // the "stuck" server
        const start = Date.now();
        await assert.rejects(setup(other, undefined, { demo: true, lockTimeoutMs: limit }), (e) => {
          assert.match(e.message, /another server is still upgrading the database.*Nothing was changed.*pg_terminate_backend/s);
          assert.equal(e.code, "RLMS_SETUP_LOCKED");
          return true;
        });
        const took = Date.now() - start;
        assert.ok(took >= limit * 0.9 && took < limit + 5000, `setup() should give up after about ${limit} ms, took ${took} ms`);
      });
      assert.deepEqual(await schemaOf(d), schema, "a setup() that timed out changed the schema");
      assert.deepEqual(await snapshot(d, oldColumns), data, "a setup() that timed out changed the data");
      // The timeouts were for that transaction only: the same connection upgrades normally once the lock is free.
      await setup(other, undefined, { demo: true });
      assert.equal((await other.query("select current_setting('lock_timeout') v")).rows[0].v, "0");
      assert.deepEqual(await schemaOf(d), freshSchema);
    } finally {
      await other.close();
    }
  });
});
await test("a new live database gets only the real Super Admins: no demo accounts, no sample leads", async () => {
  const liveName = `${testName}_live`;
  const liveUrl = new URL(testUrl);
  liveUrl.pathname = `/${liveName}`;
  await server.exec(`create database ${liveName}`);
  const live = connect(liveUrl.toString());
  try {
    await setup(live, undefined, { demo: false });
    const { rows } = await live.query("select p.email, p.role from profiles p join auth.users u on u.id = p.id order by p.email");
    assert.deepEqual(rows.map((r) => [r.email, r.role]), SUPER_ADMINS.map((a) => [a.email, "super_admin"]).sort());
    // Each listed Super Admin signs in with their email + mobile; nothing else (no password) is needed.
    for (const a of SUPER_ADMINS) assert.equal((await checkSignIn(live, a.email, a.phone)).ok, true, a.email);
    assert.equal((await live.query("select count(*)::int n from auth.users")).rows[0].n, SUPER_ADMINS.length);
    assert.equal((await live.query("select count(*)::int n from leads")).rows[0].n, 0);
    await setup(live, undefined, { demo: true }); // a later restart never seeds into an existing database
    assert.equal((await live.query("select count(*)::int n from auth.users")).rows[0].n, SUPER_ADMINS.length);
  } finally {
    await live.close();
    await server.exec(`drop database ${liveName} with (force)`);
  }
});
await test("setup works on a login that is not a superuser, like the published database's", async () => {
  // Roles belong to the whole server and the shared one already has "authenticated", so this runs on a
  // throwaway PostgreSQL server of its own, where the app's login has only CREATEROLE and owns its database.
  await withScratchServer(async (admin, urlFor) => {
    // A login without CREATEROLE stops at startup with the fix spelled out, and changes nothing.
    await admin.exec("create role plain_login login");
    await admin.exec("create database plain_db owner plain_login");
    const plain = connect(urlFor("plain_login", "plain_db"));
    try {
      await assert.rejects(setup(plain, undefined, { demo: false }),
        /login "plain_login" cannot create or switch to the "authenticated" role.*grant authenticated to "plain_login"/s);
      assert.equal((await plain.query("select to_regnamespace('auth') is null and to_regclass('public.profiles') is null as clean")).rows[0].clean, true);
    } finally {
      await plain.close();
    }

    // The published setup: CREATEROLE and its own database, nothing more.
    await admin.exec("create role app_login login createrole");
    await admin.exec("create database app_db owner app_login");
    const app = connect(urlFor("app_login", "app_db"));
    try {
      const [me] = (await app.query("select rolsuper, rolcreaterole from pg_roles where rolname = current_user")).rows;
      assert.deepEqual(me, { rolsuper: false, rolcreaterole: true });
      await setup(app, undefined, { demo: false });
      await setup(app, undefined, { demo: false }); // a restart re-runs the checks
      const [{ id: supId }] = (await app.query("select id from profiles where role = 'super_admin' limit 1")).rows;
      const seen = await asUser(app, supId, async (tx) => {
        await tx.query("select add_status('Restricted Login Check','open')");
        return (await tx.query("select count(*)::int n from profiles")).rows[0].n;
      });
      assert.equal(seen, SUPER_ADMINS.length);
    } finally {
      await app.close();
    }
  });
});
console.log(`\n${passed} tests passed`);
} finally {
  await db.close();
  await server.exec(`drop database ${testName} with (force)`);
  await server.close();
}
// A throwaway database next to the test one, dropped afterwards.
async function withDatabase(suffix, fn) {
  const name = `${testName}_${suffix}`;
  const url = new URL(testUrl);
  url.pathname = `/${name}`;
  await server.exec(`create database ${name}`);
  const d = connect(url.toString());
  try {
    await fn(d, url.toString());
  } finally {
    await d.close();
    await server.exec(`drop database ${name} with (force)`);
  }
}

// The schema an older setup() would have left: Supabase Auth's stand-in, then every migration up to `last`.
async function buildOldSchema(d, last) {
  const files = readdirSync("supabase/migrations").filter((f) => /^\d{4}_.*\.sql$/.test(f) && f.slice(0, 4) <= last).sort();
  await d.transaction(async (tx) => {
    await tx.exec(readFileSync("db/local_auth.sql", "utf8"));
    for (const f of files) await tx.exec(readFileSync(`supabase/migrations/${f}`, "utf8"));
  });
}

// Accounts, leads, assignments, history and custom dropdowns, made with the functions migration 0010 had.
async function addOldData(d) {
  const ids = { sup: randomUUID(), admin: randomUUID(), rec: randomUUID() };
  await d.transaction(async (tx) => {
    await insertAuthUser(tx, ids.sup, "old.super@example.com");
    await tx.query("insert into profiles (id, name, email, role) values ($1,'Old Super','old.super@example.com','super_admin')", [ids.sup]);
  });
  const make = (by, id, email, role) => d.transaction(async (tx) => {
    await insertAuthUser(tx, id, email);
    await becomeUser(tx, by);
    await tx.query("select create_user($1,'Old Person',$2,'',$3)", [id, email, role]);
  });
  await make(ids.sup, ids.admin, "old.admin@example.com", "admin");
  await make(ids.admin, ids.rec, "old.recruiter@example.com", "recruiter");
  const oq = (user, sql, p) => asUser(d, user, async (tx) => (await tx.query(sql, p)).rows);
  const rows = Array.from({ length: 5 }, (_, i) => candidate(800 + i, "Pune"));
  await oq(ids.admin, "select import_leads('old.xlsx', $1::jsonb)", [JSON.stringify(rows)]);
  ids.leads = (await oq(ids.sup, "select id from leads order by lead_no")).map((r) => r.id);
  await oq(ids.sup, "select add_status('Old Custom Status','open')");
  await oq(ids.sup, "select add_shift('Night')");
  await oq(ids.admin, "select add_reason('Too far')");
  await oq(ids.admin, "select add_role('Old Role')");
  await oq(ids.admin, "select assign_leads($1::jsonb)", [JSON.stringify(ids.leads.slice(0, 2).map((lead_id) => ({ lead_id, recruiter_id: ids.rec })))]);
  await oq(ids.rec, "select update_lead_status($1,'Not Interested','old note','Connected',null,'Too far')", [ids.leads[0]]);
  await oq(ids.rec, "select set_lead_shift($1,'Night')", [ids.leads[0]]);
  return ids;
}

// Run each named query and keep its rows; used to compare schemas and data before and after setup().
async function snapshot(d, queries) {
  const out = {};
  for (const [key, sql] of Object.entries(queries)) out[key] = (await d.query(sql)).rows.map((r) => r.v);
  return out;
}
function schemaQueries() {
  const IN_APP = "in ('public','auth')";
  return {
  tables: `select c.oid::regclass::text || ' ' || c.relkind::text || ' rls=' || c.relrowsecurity || ' ' || coalesce(array_to_string(c.relacl, ','), '') v
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname ${IN_APP} and c.relkind in ('r','v','m','S') order by 1`,
  columns: `select table_schema || '.' || table_name || '.' || column_name || ' ' || udt_name || ' null=' || is_nullable || ' ' || coalesce(column_default, '') v
    from information_schema.columns where table_schema ${IN_APP} order by 1`,
  constraints: `select c.conrelid::regclass::text || ' ' || c.conname || ' ' || pg_get_constraintdef(c.oid) v
    from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname ${IN_APP} order by 1`,
  indexes: `select schemaname || '.' || indexname || ' ' || indexdef v from pg_indexes where schemaname ${IN_APP} order by 1`,
  policies: `select schemaname || '.' || tablename || ' ' || policyname || ' ' || cmd || ' ' || array_to_string(roles, ',') || ' ' ||
    coalesce(qual, '') || ' ' || coalesce(with_check, '') v from pg_policies where schemaname ${IN_APP} order by 1`,
  functions: `select n.nspname || '.' || p.oid::regprocedure::text || ' ' || md5(pg_get_functiondef(p.oid)) || ' ' || coalesce(array_to_string(p.proacl, ','), '') v
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname ${IN_APP} order by 1`,
  triggers: `select t.tgrelid::regclass::text || ' ' || pg_get_triggerdef(t.oid) v from pg_trigger t join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace where n.nspname ${IN_APP} and not t.tgisinternal order by 1`,
  types: `select t.typname || ' ' || string_agg(e.enumlabel, ',' order by e.enumsortorder) v
    from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace where n.nspname ${IN_APP} group by t.typname order by 1`,
  };
}
// One query per table: its row count and a fingerprint of every row, over the columns it has right now.
async function dataQueries(d) {
  const IN_APP = "in ('public','auth')";
  const { rows } = await d.query(`select table_schema || '.' || table_name t, string_agg(quote_ident(column_name), ', ' order by column_name) cols
    from information_schema.columns c where table_schema ${IN_APP} and exists (select 1 from information_schema.tables x
    where x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE') group by 1 order by 1`);
  return Object.fromEntries(rows.map(({ t, cols }) => [t, `select count(*) || ' ' || md5(coalesce(string_agg(r::text, '|' order by r::text), '')) v
    from (select ${cols} from ${t}) r`]));
}

// Start a throwaway PostgreSQL server (its own data folder, reachable only through a socket in that folder),
// hand fn a superuser connection plus a URL builder for other logins, then stop it and delete the folder.
async function withScratchServer(fn) {
  const dir = mkdtempSync(join(tmpdir(), "rlms-pg-"));
  const data = join(dir, "data");
  const port = 5432;
  try {
    execFileSync("initdb", ["-D", data, "-U", "postgres", "--auth=trust", "--no-sync", "-E", "UTF8"], { stdio: "pipe" });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`Could not create a scratch PostgreSQL server (initdb): ${e.stderr || e.message}`);
  }
  let log = "";
  const server = spawn("postgres", ["-D", data, "-k", dir, "-p", String(port), "-c", "listen_addresses=", "-c", "fsync=off"],
    { stdio: ["ignore", "ignore", "pipe"] });
  server.stderr.on("data", (d) => { log += d; });
  const exited = new Promise((resolve) => server.on("exit", resolve));
  const urlFor = (user, db) => `postgresql://${user}@/${db}?host=${encodeURIComponent(dir)}&port=${port}`;
  const admin = connect(urlFor("postgres", "postgres"), { max: 1 });
  try {
    for (let i = 0; ; i++) {
      try { await admin.query("select 1"); break; } catch (e) {
        if (server.exitCode !== null || i >= 100) throw new Error(`Scratch PostgreSQL server did not start: ${e.message}\n${log}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    await fn(admin, urlFor);
  } finally {
    await admin.close();
    if (server.exitCode === null) { server.kill("SIGINT"); await exited; } // fast shutdown
    rmSync(dir, { recursive: true, force: true });
  }
}
