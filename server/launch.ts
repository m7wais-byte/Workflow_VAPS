/**
 * The launch emails: a welcome message to every employee, then each one's activation link. Started from outside the
 * platform, because at launch nobody has a password, the Administrator included.
 *
 * There is no page or address that starts it. `scripts/launch/launch.mjs send` writes one "scheduled" row per email into
 * mail_outbox, which only someone with access to the VAPS Cloudflare account can do, and the Worker's Cron Trigger
 * (worker/crons.ts) sends what it finds. The rows name the employee and the address that was approved; a row whose
 * address, employee or approval time no longer matches is not sent. Links are created here and never stored.
 *
 *   event "welcome"       the message itself; a failed one can be retried from Settings → Email log
 *   event "link-request"  asks for an activation email, which is recorded like one MA001 sends (audience "invite")
 *
 * Every row is claimed before it is sent, so two runs never send it twice, and nothing is retried automatically.
 */
import { sendActivation } from "./access-link";
import { audit, normalizeEmail } from "./auth";
import { dashboardOrigin, deliverScheduled, type OutboxRow } from "./notify";
import { welcomeMail } from "./mail";
import { context, loadRecords } from "./workspace";

/** An approval is used within this time or not at all, so a forgotten row never sends later by surprise. */
export const APPROVAL_HOURS = 6;
const SYSTEM = { employeeId: "system" };

export async function sendLaunchEmails(env: Record<string, unknown> & { DB?: D1Database }, now = new Date()): Promise<{ sent: number; notSent: number }> {
  const db = env.DB, result = { sent: 0, notSent: 0 };
  if (!db) return result;
  // Every welcome message goes before the first link.
  const { results: rows } = await db.prepare("SELECT * FROM mail_outbox WHERE audience = 'launch' AND status = 'scheduled' ORDER BY event = 'link-request', employee_id LIMIT 60").all<OutboxRow>();
  if (!rows.length) return result;
  const employees = context((await loadRecords(db)).values).directory?.employees ?? [], origin = dashboardOrigin(env);
  for (const row of rows) {
    const at = new Date().toISOString();
    const claim = await db.prepare("UPDATE mail_outbox SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'scheduled'").bind(at, row.id).run();
    if (claim.meta.changes !== 1) continue;
    const finish = (status: string, error: string | null) => db.prepare("UPDATE mail_outbox SET status = ?, last_error = ?, sent_at = ?, updated_at = ? WHERE id = ?").bind(status, error, status === "sent" ? at : null, new Date().toISOString(), row.id).run();
    const employee = employees.find((e) => e.id === row.employee_id && e.active);
    const account = employee && await db.prepare("SELECT email FROM accounts WHERE employee_id = ? AND active = 1").bind(employee.id).first<{ email: string | null }>();
    const age = now.getTime() - Date.parse(row.created_at);
    const problem = !origin ? "APP_ORIGIN is not configured." : !(age >= -60_000 && age <= APPROVAL_HOURS * 3_600_000) ? "The approval is too old." : !employee || !account ? "This employee has no active account."
      : normalizeEmail(account.email) !== normalizeEmail(row.recipient) ? "The email address of this account has changed since the approval." : "";
    let error: string | null = problem || null;
    if (problem) await finish("skipped", problem);
    else if (row.event === "welcome") {
      const done = await deliverScheduled(env, db, { ...row, status: "sending", updated_at: at }, welcomeMail(row.recipient), at);
      error = done.status === "sent" ? null : done.last_error || done.status;
    } else {
      // The email's own outcome is recorded by sendActivation; this row only says whether the request was carried out.
      try { await sendActivation(env, db, SYSTEM, { employee: employee!, email: row.recipient, group: true, origin }); await finish("sent", null); }
      catch (e) { error = e instanceof Error ? e.message : "The activation email could not be sent."; await finish("skipped", error); }
    }
    if (error) result.notSent++; else result.sent++;
  }
  await audit(db, { ...SYSTEM, action: "launch.emails_processed", target: "launch", detail: result });
  return result;
}
