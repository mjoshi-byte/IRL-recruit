# Recruitment Lead Management System (Phase 1, local prototype)

Set DATABASE_URL in your private environment. For production set SEED_DEMO_DATA=0 and SHOW_DEMO_LOGINS=0. Before initializing a new non-demo database, set SUPER_ADMINS_JSON privately to a non-empty JSON array of objects with string fields name, email and phone (10–15 digits). Never commit these values. Use fictional accounts for database tests.


## Run

    npm install
    npm run build
    npm start          # http://127.0.0.1:3000

`npm run dev` for development, `npm test` for the database permission tests,
`npm run reset` (with the app stopped) to wipe the data so the next start restores the demo data.
The app needs `DATABASE_URL` pointing at a PostgreSQL database; it creates its schema there on first start.

To let other devices on the same network open the app, use `npm run start:lan` instead of `npm start`,
allow TCP 3000 through the firewall, and share `http://<this computer's IP>:3000`. Read the warning under
Demo accounts first.

## Signing in

People sign in with their **email address and mobile number**; there are no passwords. Only people on
the user list (User Management) whose account is active can sign in. The mobile is compared on its last
10 digits, so spaces, dashes, a leading +91 or 0 and other formatting don't matter. A wrong combination
shows one message ("Email and mobile number don't match") that doesn't say which part was wrong, and 5
wrong attempts lock the account for 15 minutes. Someone with no mobile number saved is asked to get an
Admin to add it; User Management flags these people at the top of the list.

A mobile number (10–15 digits) is required whenever an Admin or Super Admin adds or edits a user — one
at a time or with Bulk add (a Name, Email, Mobile line per person, or a sheet with those columns) — and on
My Profile. Changing your mobile on My Profile changes the number you sign in with.

A mobile number is not a secret, so keep the published app limited to the people who should use it
(see "Publishing to an invited group" below). The old password column in the database is left in place,
unused, so this change could be undone.

## Demo accounts

Demo accounts and sample leads are seeded only outside the published app. On Replit's published app
(`REPLIT_DEPLOYMENT` is set) a new database starts with just the real Super Admins (`SUPER_ADMINS` in
`lib/setup.mjs`), who sign in with their email and the mobile number listed there. `SEED_DEMO_DATA=1` /
`=0` forces either behaviour. The demo buttons on the sign-in page (development only) fill in an
account's email and mobile.

| Role | Email | Mobile |
|---|---|---|
| Super Admin | superadmin@example.com | 98000 00001 |
| Admin | admin@example.com | 98000 00002 |
| Admin | admin2@example.com | 98000 00003 |
| Recruiter | niveditha@example.com | 98000 00011 |
| Recruiter | tanu@example.com | 98000 00012 |
| Recruiter | rahul@example.com | 98000 00013 |
| Recruiter | farah@example.com | 98000 00014 |
| Recruiter | joseph@example.com | 98000 00015 |
| Interviewer (Phase 2 placeholder) | interviewer@example.com | 98000 00021 |

These are known to anyone who reads this file, so keep a demo database on this computer.

## Publishing to an invited group

When publishing on Replit, set the app's visibility to **"Only you"** and then invite the specific
people who should use it; they must be signed in to Replit to open it, and then sign in to the app
with their email and mobile number as usual. Choose this before sharing the link: Replit can only add
people to that invited list — an app published for "everyone" can't be narrowed back down to a list.

## Walkthrough

1. Sign in as Super Admin (superadmin@example.com, mobile 98000 00001) and add an Admin and a Recruiter
   under User Management, each with an email and mobile number. They can sign in with those right away.
2. Sign in as `admin@example.com` (mobile 98000 00002), open Upload Leads, and upload `public/sample-pune-leads.xlsx`
   (30 valid rows, 2 duplicates, 2 invalid).
3. Lead Assignment: choose Pune, "Split among recruiters", tick Niveditha and Tanu,
   "Distribute equally", preview, confirm.
4. Sign in as Niveditha (mobile 98000 00011), open a lead, choose a Calling Status, add feedback and a follow-up date.
5. Admin and Super Admin see the update on their dashboards and in Activity Logs.

## Lead sheet

Columns: Date Added, Source, Candidate Name, Phone No., Email ID, Hiring Location, Role, Calling Status, Reason if NO.
Candidate Name, Phone No. and Hiring Location are required. Date Added is set to the day of upload.

Upload **.xlsx** (in Google Sheets: File, Download, Microsoft Excel) so that the dropdown lists for Source, Role,
Hiring Location and Calling Status are read. Each upload replaces the Source, Role and Location lists. Admins and the
Super Admin manage Calling Statuses (and what each one means), Roles and Shifts under Control Central; uploads only add to the status list.

Shift is shown after Role in the lead table. It is not in the sheet: each Role has one fixed shift, chosen in Control Central, so a lead's shift follows its role.

## Permission rules

Enforced in the database (`supabase/migrations/`): Row Level Security for reads,
and role-checking functions for every write.

- Recruiters see only leads currently assigned to them, and only their own notes.
- Admins see all leads; they manage, assign to and reassign among only their own recruiters,
  and see only those recruiters' feedback and activity.
- Admins and Super Admin can edit a lead's own details (name, phone, email, city/state, hiring
  location, source, role) from the Edit button on a lead's page in Lead Management — not just its
  calling-status workflow, which stays the assigned recruiter's job. Source/role/location still have
  to be chosen from the existing lists, the same rule the recruiter's update already follows.
- Recruiters cannot change a lead's role or email themselves. They send a request (lead page); Admins and Super Admin see it under Requests (and in the bell), then approve, reject, or approve with a different role. For email, an approval lets the recruiter type the new email once.
- A recruiter can ask to add a brand-new candidate (My Leads, Request new candidate; source, role and location are dropdowns). Admins approve it under Requests, and only then can the recruiter click Add to my leads, which creates the lead and assigns it to them. Sources are managed under Control Central, Sources.
- Only the Super Admin can delete a lead (Delete lead on its page). An Admin sends a deletion request with a reason; the lead is deleted when the Super Admin approves it under Requests, and kept if rejected. Deleting a lead removes its feedback and assignment history; the Activity Log keeps a record.
- Only the Super Admin can delete a user (the bin icon in User Management). Leads they hold become unassigned and return to the pool; it is refused for yourself or the last Super Admin. Their past work stays, shown as "Deleted user". Admins can only mark their recruiters and interviewers active or inactive.
- Admins cannot create or change Admin or Super Admin accounts.
- A user may hold two roles and switches between them in the sidebar. A Super Admin can give any pair;
  an Admin can give only Recruiter and Interviewer. Recruiters do not belong to a particular Admin: every Admin
  sees all of them and can assign and reassign any lead.

## Local versus Supabase

The database is the PostgreSQL server in `DATABASE_URL`. `db/local_auth.sql`
stands in for Supabase Auth. To move to Supabase (not yet tried):

- Apply the files in `supabase/migrations/` in order (skip `db/local_auth.sql`).
- Replace `lib/auth.ts`, `lib/db.ts` and the login action with Supabase Auth (for example email links).
- Carry the chosen role to the database another way; `rlms.active_role` is set per transaction here.
- Change account creation and email changes to use the Supabase Admin API.
- Create the demo users through that API before seeding.

Do not expose this build to a network without going through "Running on the public internet" below
first: the session cookie is only marked Secure once a reverse proxy tells the app it's behind HTTPS,
and the demo accounts' emails and mobile numbers are printed right here in this file.

## Database login and the authenticated role

On first start the app creates the `authenticated` role and grants it to its own database login
(`db/local_auth.sql`); every request then runs as that role so Row Level Security applies. This needs a login
that may create roles (CREATEROLE), which the Replit development and production databases' logins have.
If the login cannot, the app stops at startup with an error naming the login, and changes nothing.
Fix it once, as a database admin, then restart the app:

    create role authenticated nologin;   -- skip if it already exists
    grant authenticated to "<the app's login>";

## Two servers starting at once

Startup setup and upgrades run under a database lock, so a second server waits for the first to finish.
It waits at most 2 minutes (and any one upgrade step may run at most 10), then stops with an error saying
another server is still upgrading, having changed nothing. Restart once that server is done; if it is stuck,
end its connection (`pg_stat_activity`, then `pg_terminate_backend(pid)`) and restart.

## Running on the public internet

On your own machine, "public" means a server you control, with a real domain, behind a reverse proxy
that terminates HTTPS — not a serverless/edge host. Caddy is the simplest option: it gets and renews
a Let's Encrypt certificate for you with almost no config.

1. Point your domain's DNS at the server, then copy `Caddyfile.example` to Caddy's config and fill in
   your domain (the file has the exact steps).
2. Set `SEED_DEMO_DATA=0` before the database is first created so it starts with only the real Super
   Admins (or `SHOW_DEMO_LOGINS=0` to at least hide the one-click demo buttons, which reveal every
   seeded account's email and mobile).
3. `npm run build && npm start` (not `start:lan` — the app only needs to be reachable from the
   reverse proxy on the same machine, at `127.0.0.1:3000`; Caddy is what's reachable from outside).
4. Since a mobile number is not secret, keep the app reachable only by the people who should use it,
   and deactivate anyone who leaves.

The session cookie becomes `Secure` automatically once requests arrive via Caddy, because Caddy sets
the `X-Forwarded-Proto: https` header the app checks for (see `isHttps()` in `lib/auth.ts`). Using a
different reverse proxy or host, make sure it sets that same header and that port 3000 itself is
never reachable from outside the machine.
## Sharing the Control Central lists

The calling statuses, roles, sources, locations, reasons, shifts and each role's fixed shift live in the database, which is not in git.
`config/control-central.json` holds a copy of them. On any PC, stop the app and run `node scripts/import-control-central.mjs`, then restart,
and that PC gets the same dropdowns. The lists in the database are replaced by the file; leads keep their values, and leads with a calling
status that is not in the file go back to blank.

## Keeping only the two Super Admins

With the app stopped, `node scripts/setup-super-admins.mjs` makes the configured accounts Super Admins
(creating them, and filling in their mobile number from `SUPER_ADMINS` where none is saved) and deletes every other account. Their leads become unassigned; no lead is deleted.
Safe to run again.

## Leads of a recruiter who leaves

When a recruiter is deleted, deactivated, or loses the Recruiter role, their leads become unassigned. They keep their status and history and
return to the pool; assign them again from Lead Assignment. Turning the account back on does not give the leads back.

## Deleting many leads, and the date filter

On Lead Management, tick leads (the top box ticks every lead the filters currently show, across pages) and use **Delete N** (Super Admin) or
**Request deletion of N** (Admin). An Admin's batch becomes one request per lead; the Super Admin can approve or reject all the waiting
requests together on the Requests page. Lead tables (including My Leads) have a **Date Added** From / To filter.

## What a bulk upload takes

Only six columns are read from a sheet: Source, Candidate Name, Phone No., Email ID, Hiring Location and Role. Every other column
(Calling Status, Reason, Date Added, experience, notes and so on) is ignored. Uploaded leads start with a blank calling status, and Date Added is the day of upload.
