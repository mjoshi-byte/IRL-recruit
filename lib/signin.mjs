// Sign-in by email + mobile number, for the local auth.users table.
// Plain .mjs (not .ts) so scripts/test.mjs can run the same check with `node`, like lib/setup.mjs.
// A mobile number is not a secret, so the rest of the safeguards matter: only active users on the
// user list can sign in, and wrong attempts lock the account.
import { randomBytes } from "node:crypto";

// A failed sign-in locks the account for this long, after this many attempts.
export const MAX_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;

// The same rule as leads.phone_key: digits only, last 10, so +91 / 0 / spaces / dashes don't matter.
export const mobileDigits = (s) => String(s ?? "").replace(/\D/g, "");
export const mobileKey = (s) => mobileDigits(s).slice(-10);
export const validMobile = (s) => { const n = mobileDigits(s).length; return n >= 10 && n <= 15; };

// auth.users.password_hash is kept (so this change can be reverted) but no longer used. New accounts
// get a random value with no "salt:hash" separator, which no password check would ever accept.
export const unusablePasswordHash = () => `unused-${randomBytes(24).toString("hex")}`;

export const WRONG = "Email and mobile number don't match.";
export const NO_MOBILE = "This account has no mobile number yet. Ask an Admin to add it in User Management, then sign in.";
export const INACTIVE = "This account is deactivated. Contact your administrator.";
const lockedFor = (mins) => `Too many attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`;

// Checks the email + mobile, keeps the lockout counters and last login up to date, and returns
// { ok: true, id } or { ok: false, error }. Creating the session is left to the caller.
/** @returns {Promise<{ ok: true, id: string } | { ok: false, error: string }>} */
export async function checkSignIn(db, email, mobile) {
  const { rows } = await db.query(
    `select p.id, p.status, p.phone, u.failed_attempts, u.locked_until
     from profiles p join auth.users u on u.id = p.id where p.email = $1`, [String(email ?? "").trim().toLowerCase()]);
  const u = rows[0];
  if (!u) return { ok: false, error: WRONG };
  if (u.locked_until && new Date(u.locked_until) > new Date()) {
    return { ok: false, error: lockedFor(Math.ceil((new Date(u.locked_until).getTime() - Date.now()) / 60000)) };
  }
  if (mobileDigits(u.phone).length < 10) return { ok: false, error: NO_MOBILE };
  if (mobileDigits(mobile).length < 10 || mobileKey(mobile) !== mobileKey(u.phone)) {
    const attempts = u.failed_attempts + 1;
    const locked = attempts >= MAX_ATTEMPTS;
    await db.query("update auth.users set failed_attempts = $2, locked_until = $3 where id = $1", [
      u.id, locked ? 0 : attempts, locked ? new Date(Date.now() + LOCK_MINUTES * 60000) : null,
    ]);
    return { ok: false, error: locked ? lockedFor(LOCK_MINUTES) : WRONG };
  }
  // Only after the mobile matched, so the status of an account is not revealed to anyone with just the email.
  if (u.status !== "active") return { ok: false, error: INACTIVE };
  await db.query(`with r as (update auth.users set failed_attempts = 0, locked_until = null where id = $1)
    update profiles set last_login = now() where id = $1`, [u.id]);
  return { ok: true, id: u.id };
}
