import { redirect } from "next/navigation";
import { getUser } from "@/lib/auth";
import { DEMO_ACCOUNTS, SEED_DEMO } from "@/lib/setup.mjs";
import { LoginForm } from "@/components/forms";
import { Wordmark } from "@/components/brand";

// The one-click demo buttons put the demo accounts' emails and mobile numbers in the page itself — fine
// on your own machine or LAN, not once this is reachable publicly. Set SHOW_DEMO_LOGINS=0 to hide them.
// They are always hidden where no demo accounts are seeded (the published app).
const SHOW_DEMO_LOGINS = SEED_DEMO && process.env.SHOW_DEMO_LOGINS !== "0";

export default async function LoginPage() {
  if (await getUser()) redirect("/dashboard");
  const demo: [string, string, string][] = SHOW_DEMO_LOGINS
    ? DEMO_ACCOUNTS.filter((a) => a.button).map((a) => [a.button!, a.email, a.phone]) : [];
  return (
    <main className="flex min-h-screen items-center justify-center bg-[#0b1736] p-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-7 shadow-xl">
        <div className="mb-6 flex flex-col items-center gap-4 text-center text-[#171717]">
          <img src="/brand/icon.png" alt="" width={72} height={72} />
          <Wordmark width={210} />
          <h1 className="text-sm font-medium text-slate-500">Sign in to continue</h1>
        </div>
        <LoginForm demo={demo} />
      </div>
    </main>
  );
}