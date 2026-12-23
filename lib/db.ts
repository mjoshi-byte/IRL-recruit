import "server-only";
import { cookies } from "next/headers";
import { type Queryable } from "./pg.mjs";
import { asUser } from "./setup.mjs";
import { getDb } from "./db-pool";

export { getDb };
export type Tx = Queryable;

export const ROLE_COOKIE = "rlms_role";
export const activeRole = async () => (await cookies()).get(ROLE_COOKIE)?.value ?? "";

// Every application query goes through here, so Row Level Security always applies.
export async function runAs<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return asUser(await getDb(), userId, fn, await activeRole()) as Promise<T>;
}
