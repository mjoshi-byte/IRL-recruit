import { requireUser } from "@/lib/auth";
import { runAs } from "@/lib/db";
import { recruitersIn } from "@/lib/types";
import { getAdditions, getLeads, getOptions, getUsers } from "@/lib/data";
import { LeadsTable } from "@/components/tables";
import { NewCandidates } from "@/components/candidates";
import { Download } from "lucide-react";
import { Card, PageHeader } from "@/components/ui";

export default async function LeadsPage() {
  const user = await requireUser("super_admin", "admin", "recruiter");
  const { leads, users, options, additions } = await runAs(user.id, async (tx) => ({ leads: await getLeads(tx), users: await getUsers(tx), options: await getOptions(tx),
    additions: user.role === "recruiter" ? await getAdditions(tx) : [] }));
  const mine = user.role === "recruiter";
  return (
    <>
      <PageHeader title={mine ? "My Leads" : "Lead Management"} subtitle={mine ? "Only leads assigned to you" : "All uploaded leads"}>
        {user.role === "super_admin" && (
          <a href="/leads/export" download className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            title="Every lead with its current status, recruiter, latest feedback and follow-up date">
            <Download size={15} />Download all leads
          </a>
        )}
      </PageHeader>
      {mine && <div className="mb-4"><NewCandidates rows={additions} options={options} /></div>}
      <Card><LeadsTable leads={leads} options={options} mine={mine} superAdmin={user.role === "super_admin"} team={recruitersIn(users).map((u) => u.id)} recruiters={recruitersIn(users).filter((u) => u.status === "active")} /></Card>
    </>
  );
}
