import * as XLSX from "xlsx";
import { requireUser } from "@/lib/auth";
import { runAs } from "@/lib/db";
import { getLatestFeedback, getLeads } from "@/lib/data";
import { today } from "@/lib/format";

const day = (d: Date | string | null) => (d ? new Date(d).toLocaleDateString("en-CA") : "");

// Full backup of every lead as .xlsx: the upload sheet's columns first (so the file can be re-uploaded),
// then the lead's current state. Super Admin only; the queries run through runAs so Row Level Security applies.
export async function GET() {
  const user = await requireUser("super_admin");
  const { leads, feedback } = await runAs(user.id, async (tx) => ({ leads: await getLeads(tx), feedback: await getLatestFeedback(tx) }));
  const rows = leads.map((l) => {
    const last = feedback.get(l.id);
    const fixed: Record<string, string> = {
      "Date Added": day(l.created_at), Source: l.source ?? "", "Candidate Name": l.candidate_name, "Phone No.": l.phone, "Email ID": l.email ?? "",
      "Hiring Location": l.location, Role: l.job_role ?? "", "Calling Status": l.status === "New" ? "" : l.status, "Reason if NO": l.reason ?? "",
      "Lead ID": l.code, Shift: l.shift ?? "", "Assigned Recruiter": l.recruiter_name ?? "Unassigned", "Assigned On": day(l.assigned_at),
      "Latest Feedback": last?.feedback ?? "", "Latest Feedback On": day(last?.created_at ?? null), "Latest Feedback By": last?.recruiter_name ?? "",
      "Follow-up Date": l.follow_up_date ?? "", City: l.city ?? "", State: l.state ?? "", "Uploaded By": l.uploaded_by_name ?? "", "Last Updated": day(l.updated_at),
    };
    const extra = Object.entries(l.custom_fields ?? {}).filter(([k]) => !(k in fixed));
    return { ...fixed, ...Object.fromEntries(extra) };
  });
  const wb = XLSX.utils.book_new();
  const sheet = rows.length ? XLSX.utils.json_to_sheet(rows) : XLSX.utils.aoa_to_sheet([["No leads yet"]]);
  XLSX.utils.book_append_sheet(wb, sheet, "Leads");
  const body = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return new Response(new Uint8Array(body), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="all-leads-${today()}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
