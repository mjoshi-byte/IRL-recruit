"use client";
import { useState } from "react";
import { useAction, useToast, Modal } from "./client";
import { Badge, Button, Field, Select, Textarea } from "./ui";
import { bulkAddUsers, type BulkResult } from "@/app/actions";
import { ROLE_LABEL, type Role, type User } from "@/lib/types";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const LIMIT = 200;

const NUMBERISH = /^[+\d\s().-]+$/;
const digits = (s: string) => s.replace(/\D/g, "").length;

// One person per line: a name, an email and a mobile number, separated by commas or tabs (as pasted from a sheet).
function parse(text: string, taken: Set<string>) {
  const seen = new Set<string>();
  return text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
    const parts = line.replace(/[<>]/g, ",").split(/[,;\t]/).map((p) => p.trim()).filter(Boolean);
    const email = (parts.find((p) => p.includes("@")) ?? "").toLowerCase();
    const phone = parts.find((p) => !p.includes("@") && NUMBERISH.test(p)) ?? "";
    const name = parts.filter((p) => !p.includes("@") && !NUMBERISH.test(p)).join(" ");
    const problem = !name ? "Name is missing" : !EMAIL.test(email) ? "Email is missing or invalid"
      : !phone ? "Mobile number is missing" : digits(phone) < 10 || digits(phone) > 15 ? "Mobile number must have 10 to 15 digits"
      : seen.has(email) ? "Repeated in this list" : taken.has(email) ? "Already has an account" : null;
    seen.add(email);
    return { name, email, phone, problem };
  });
}

export function BulkAdd({ users, roles, onClose }: { users: User[]; roles: Role[]; onClose: () => void }) {
  const [role, setRole] = useState<Role>(roles.includes("recruiter") ? "recruiter" : roles[0]);
  const [text, setText] = useState("");
  const [results, setResults] = useState<BulkResult[] | null>(null);
  const { run, pending } = useAction();
  const toast = useToast();
  const rows = parse(text, new Set(users.map((u) => u.email)));
  const ready = rows.filter((r) => !r.problem);

  // The sheet just fills the text box, so it can be checked and edited before adding.
  async function load(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const XLSX = await import("xlsx");
      const wb = /\.csv$/i.test(file.name) ? XLSX.read(await file.text(), { type: "string", raw: true }) : XLSX.read(await file.arrayBuffer());
      const sheet = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: "" });
      const head = sheet.findIndex((r) => r.some((c) => /e-?mail/i.test(c)) && !r.some((c) => String(c).includes("@")));
      const nameAt = head < 0 ? -1 : sheet[head].findIndex((c) => /name/i.test(c));
      const mailAt = head < 0 ? -1 : sheet[head].findIndex((c) => /e-?mail/i.test(c));
      const mobileAt = head < 0 ? -1 : sheet[head].findIndex((c) => /mobile|phone|contact/i.test(c));
      const lines = sheet.slice(head + 1).map((r) => (nameAt >= 0 ? [r[nameAt], r[mailAt], mobileAt >= 0 ? r[mobileAt] : ""] : r).map((c) => String(c).replace(/[,;\t\n]+/g, " ").trim()).filter(Boolean).join(", ")).filter(Boolean);
      if (!lines.length) return toast("That sheet has no rows.", true);
      setText(lines.join("\n"));
      setResults(null);
    } catch {
      toast("That file could not be read.", true);
    }
  }

  return (
    <Modal wide title="Bulk add people" onClose={onClose}>
      {results ? (
        <div className="space-y-3">
          <p className="text-sm font-medium">{results.filter((r) => !r.error).length} added, {results.filter((r) => r.error).length} not added.</p>
          {results.some((r) => !r.error) && <p className="text-xs text-slate-500">They sign in with their email and mobile number.</p>}
          <ul className="max-h-72 divide-y divide-slate-100 overflow-auto text-sm">
            {results.map((r) => (
              <li key={r.email} className="flex items-center justify-between gap-3 py-1.5">
                <span className="break-all">{r.name} · {r.email} · {r.phone}</span>
                {r.error ? <span className="text-red-600">{r.error}</span> : <Badge>active</Badge>}
              </li>
            ))}
          </ul>
          <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => { setResults(null); setText(""); }}>Add more</Button><Button onClick={onClose}>Done</Button></div>
        </div>
      ) : (
        <div className="space-y-3">
          <Field label="Role for everyone in this list">
            <Select value={role} onChange={(e) => setRole(e.target.value as Role)}>{roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</Select>
          </Field>
          <Field label="Type or paste, one person per line: Name, email, mobile number">
            <Textarea rows={6} value={text} placeholder={"Priya Shah, priya@example.com, 98765 43210\nArjun Mehta, arjun@example.com, 91234 56780"} onChange={(e) => setText(e.target.value)} />
          </Field>
          <label className="block text-xs font-semibold text-slate-600">Or upload a sheet with Name, Email and Mobile columns (.xlsx, .xls, .csv)
            <input type="file" accept=".xlsx,.xls,.csv" className="mt-1 block text-sm font-normal" onChange={(e) => load(e.target)} />
          </label>
          {rows.length > 0 && (
            <ul aria-label="Preview" className="max-h-48 divide-y divide-slate-100 overflow-auto rounded-lg border border-slate-200 px-3 text-sm">
              {rows.map((r, i) => <li key={i} className="flex justify-between gap-3 py-1.5"><span className="break-all">{r.name || "—"} · {r.email || "—"} · {r.phone || "—"}</span><span className={r.problem ? "text-red-600" : "text-green-600"}>{r.problem ?? "Ready"}</span></li>)}
            </ul>
          )}
          {ready.length > LIMIT && <p className="text-sm text-red-600">Add at most {LIMIT} people at a time.</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button disabled={pending || !ready.length || ready.length > LIMIT}
              onClick={() => run(() => bulkAddUsers(ready.map(({ name, email, phone }) => ({ name, email, phone })), role), null, setResults)}>
              {pending ? "Adding…" : `Add ${ready.length} ${ready.length === 1 ? "person" : "people"}`}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}