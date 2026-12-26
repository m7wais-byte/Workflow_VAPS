/**
 * Outgoing email: invitations, self-service password codes, employee workflow notifications and client notifications
 * (server/notify.ts).
 *
 * MAIL_PROVIDER selects the sender:
 *   - "graph": Microsoft Graph sendMail as the mailbox MAIL_SENDER (e.g. bsg@visionaps.com), application permission
 *     Mail.Send restricted in Exchange Online to that one mailbox (see EMAIL-SETUP.md). Needs GRAPH_TENANT_ID,
 *     GRAPH_CLIENT_ID and the secret GRAPH_CLIENT_SECRET. Send only: the app never reads a mailbox.
 *   - "resend": the Resend HTTP API. Needs MAIL_FROM and the secret RESEND_API_KEY.
 *   - "test": nothing is sent. The message is kept in memory for automated tests and the link is shown to the
 *     administrator on screen. For local development only; never set it on a deployed site.
 *   - unset: email is off; invitations are refused ("email is not configured") and notifications are not queued.
 * Production must also set APP_ORIGIN, so links always point at the real dashboard and never at a request's Host.
 *
 * MAIL_ALLOWED_RECIPIENTS guards every message: a comma-separated list of exact addresses (test mailboxes), or "*"
 * once real recipients are approved. Unset means nobody: nothing leaves the server and the attempt is recorded as
 * "blocked". Message bodies, links and credentials are never written to logs.
 */
import { fail } from "./http";

/** The only mailbox this app may send as. MAIL_SENDER may be left unset; any other value turns Graph sending off. */
export const VAPS_SENDER = "bsg@visionaps.com";

/**
 * A send whose outcome is unknown: the request may have reached Microsoft (no answer, timeout, 500/502/504), so the
 * message may already be delivered. Recorded as "uncertain"; never retried automatically. MA001 may retry it only after
 * checking the sender's Sent Items (server/notify.ts retry).
 */
export const uncertain = (message: string) => Object.assign(fail(502, message), { uncertain: true as const });
export const isUncertain = (e: unknown) => !!(e && typeof e === "object" && (e as { uncertain?: unknown }).uncertain === true);

export type Mail = { to: string; subject: string; text: string; html: string };
export type Mailer = { mode: "graph" | "resend" | "test"; send(mail: Mail): Promise<void> };

/** Messages "sent" in test mode, newest last (automated tests read them). */
export const testOutbox: Mail[] = ((globalThis as { __vapsTestOutbox?: Mail[] }).__vapsTestOutbox ??= []);

export function mailerFrom(env: Record<string, unknown>): Mailer | null {
  const provider = String(env.MAIL_PROVIDER || "");
  if (provider === "test") return { mode: "test", send: async (mail) => { testOutbox.push(mail); } };
  if (provider === "graph") {
    const c = graphConfig(env);
    return c ? { mode: "graph", send: (mail) => graphSend(c, mail) } : null;
  }
  if (provider === "resend") {
    const key = env.RESEND_API_KEY, from = env.MAIL_FROM;
    if (typeof key !== "string" || !key || typeof from !== "string" || !from) return null;
    return {
      mode: "resend",
      async send(mail) {
        let response: Response;
        try {
          response = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
            body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, text: mail.text, html: mail.html, ...(typeof env.MAIL_REPLY_TO === "string" && env.MAIL_REPLY_TO ? { reply_to: env.MAIL_REPLY_TO } : {}) }),
          });
        } catch { throw uncertain("The mail service did not answer, so it is not known whether the email was sent."); }
        if (response.status >= 500) throw uncertain(`The mail service answered ${response.status}, so it is not known whether the email was sent.`);
        if (!response.ok) { console.error("Mail provider refused a message", response.status); throw fail(502, "The invitation email could not be sent. No invitation was issued; please retry or check the mail settings."); }
      },
    };
  }
  return null;
}

/* ---------- Recipient guard ---------- */

const normal = (a: string) => a.trim().toLowerCase();
/** Whether this server may send to the address (MAIL_ALLOWED_RECIPIENTS; unset = nobody, "*" = everyone). */
export function recipientAllowed(env: Record<string, unknown>, address: string) {
  const list = String(env.MAIL_ALLOWED_RECIPIENTS || "").split(",").map(normal).filter(Boolean);
  return list.includes("*") || list.includes(normal(address));
}
export const RECIPIENT_BLOCKED = "This address is not on the server's list of allowed recipients (MAIL_ALLOWED_RECIPIENTS), so nothing was sent.";

/* ---------- Microsoft Graph (application permission, one mailbox) ---------- */

type GraphConfig = { tenant: string; clientId: string; secret: string; sender: string; replyTo: string };
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export function graphConfig(env: Record<string, unknown>): GraphConfig | null {
  const tenant = text(env.GRAPH_TENANT_ID), clientId = text(env.GRAPH_CLIENT_ID), secret = text(env.GRAPH_CLIENT_SECRET), sender = text(env.MAIL_SENDER).toLowerCase() || VAPS_SENDER;
  // A tenant GUID or verified domain only: "common"/"organizations" cannot issue application tokens.
  // The sender is fixed: a different MAIL_SENDER turns sending off rather than sending as another mailbox.
  if (!tenant || ["common", "organizations", "consumers"].includes(tenant.toLowerCase()) || !clientId || !secret || sender !== VAPS_SENDER) return null;
  return { tenant, clientId, secret, sender, replyTo: text(env.MAIL_REPLY_TO) };
}
let cachedToken: { key: string; value: string; expires: number } | null = null;
async function graphToken(c: GraphConfig) {
  const key = c.tenant + "|" + c.clientId;
  if (cachedToken && cachedToken.key === key && cachedToken.expires > Date.now() + 60_000) return cachedToken.value;
  let r: Response;
  try {
    r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0/token`, {
      method: "POST", signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.clientId, client_secret: c.secret, scope: "https://graph.microsoft.com/.default" }),
    });
  } catch { throw fail(502, "Microsoft 365 sign-in did not answer, so the email was not sent. Please retry."); }
  const data = await r.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error?: string };
  if (!r.ok || !data.access_token) {
    console.error("Graph token refused", r.status, data.error || "");
    throw fail(502, data.error === "invalid_client" ? "Microsoft 365 refused the app's credentials (GRAPH_CLIENT_ID / GRAPH_CLIENT_SECRET, or the secret expired), so the email was not sent."
      : "Microsoft 365 sign-in for the mail sender failed (check GRAPH_TENANT_ID and the app registration), so the email was not sent.");
  }
  cachedToken = { key, value: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}
async function graphSend(c: GraphConfig, mail: Mail) {
  const message = {
    subject: mail.subject, body: { contentType: "HTML", content: mail.html },
    toRecipients: [{ emailAddress: { address: mail.to } }],
    ...(c.replyTo ? { replyTo: [{ emailAddress: { address: c.replyTo } }] } : {}),
  };
  let r: Response;
  try {
    r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(c.sender)}/sendMail`, {
      method: "POST", signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${await graphToken(c)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message, saveToSentItems: true }),
    });
  } catch (e) {
    if (e instanceof Error && "status" in e) throw e; // token step failed: nothing reached sendMail
    throw uncertain(`Microsoft 365 did not answer, so it is not known whether the email was sent. Check the Sent Items of ${c.sender} before retrying.`);
  }
  if (r.status === 202) return;
  // Any 5xx (500/502/503/504): Microsoft may have accepted the message before the error, so the outcome is unknown.
  // Microsoft documents 503 only as "temporarily unavailable or overloaded", which does not prove nothing was sent.
  // 429 (throttling) is a refusal before processing: the request failed and can be retried.
  if (r.status >= 500) { console.error("Graph sendMail outcome unknown", r.status); throw uncertain(`Microsoft 365 answered ${r.status}, so it is not known whether the email was sent. Check the Sent Items of ${c.sender} before retrying.`); }
  if (r.status === 401) cachedToken = null;
  console.error("Graph sendMail refused", r.status);
  throw fail(502, r.status === 403 ? "Microsoft 365 did not allow the app to send as " + c.sender + " (Mail.Send or the Exchange mailbox scope is not in place). Nothing was sent."
    : r.status === 404 ? "Microsoft 365 did not find the mailbox " + c.sender + " (it must be an Exchange Online mailbox). Nothing was sent."
    : r.status === 429 ? "Microsoft 365 is limiting sends right now. Nothing was sent; please retry shortly."
    : `Microsoft 365 refused the email (${r.status}). Nothing was sent.`);
}
/** Tests: forget the cached Graph token. */
export const resetGraphToken = () => { cachedToken = null; };

export const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const omanTime = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Muscat", hour12: false }).format(new Date(iso)) + " (Oman time)";
export const INVITATION_SUBJECT = "Your VAPS PVT Lab & Sampling account";
export function invitationMail(input: { to: string; name: string; employeeId: string; link: string; expiresAt: string; dashboard: string }): Mail {
  const expires = omanTime(input.expiresAt);
  const text = [
    `Hello ${input.name},`,
    "",
    "You have been invited to the VAPS PVT Lab & Sampling workspace.",
    "Open this link to set your password and activate your account:",
    input.link,
    "",
    `The link works once and expires on ${expires}.`,
    `After that, sign in at ${input.dashboard} with this email address or your employee ID (${input.employeeId}) and your password.`,
    "",
    "If you were not expecting this invitation, ignore this email. Nobody at VAPS will ask you for your password.",
  ].join("\n");
  const html = `<p>Hello ${escape(input.name)},</p><p>You have been invited to the <strong>VAPS PVT Lab &amp; Sampling</strong> workspace.</p>`
    + `<p><a href="${escape(input.link)}">Set your password and activate your account</a></p>`
    + `<p>The link works once and expires on ${escape(expires)}.</p>`
    + `<p>After that, sign in at <a href="${escape(input.dashboard)}">${escape(input.dashboard)}</a> with this email address or your employee ID (<strong>${escape(input.employeeId)}</strong>) and your password.</p>`
    + `<p style="color:#6b818c">If you were not expecting this invitation, ignore this email. Nobody at VAPS will ask you for your password.</p>`;
  return { to: input.to, subject: INVITATION_SUBJECT, text, html };
}

export const ACTIVATION_SUBJECT = "Workflow VAPS: activate your account";
/** For an employee who already has an account: choose a password to start using it. */
export function activationMail(input: { to: string; name: string; employeeId: string; link: string; expiresAt: string; dashboard: string }): Mail {
  const expires = omanTime(input.expiresAt);
  const lines = {
    intro: "Your Workflow VAPS account is ready. Choose your password to activate it.",
    expiry: `The link is personal, works once and expires on ${expires}.`,
    warning: "If you were not expecting this email, ignore it. Nobody at VAPS will ask you for your password.",
  };
  const text = [`Hello ${input.name},`, "", lines.intro, input.link, "", lines.expiry, "",
    `After that, sign in at ${input.dashboard} with this email address or your employee ID (${input.employeeId}) and your password.`, "", lines.warning].join("\n");
  const html = `<p>Hello ${escape(input.name)},</p><p>${lines.intro}</p><p><a href="${escape(input.link)}">Choose your password</a></p><p>${escape(lines.expiry)}</p>`
    + `<p>After that, sign in at <a href="${escape(input.dashboard)}">${escape(input.dashboard)}</a> with this email address or your employee ID (<strong>${escape(input.employeeId)}</strong>) and your password.</p>`
    + `<p style="color:#6b818c">${lines.warning}</p>`;
  return { to: input.to, subject: ACTIVATION_SUBJECT, text, html };
}

export const WELCOME_SUBJECT = "Welcome to VAPS Central – Workflow Launch";
/** The launch announcement, in the wording VAPS approved (24 December 2026). It carries no link; the activation email follows. */
export function welcomeMail(to: string): Mail {
  const body = [
    "We are pleased to introduce VAPS Central, our new digital platform designed to simplify daily operations, enhance collaboration, and improve visibility across our teams.",
    "Starting with the Workflow module, we are taking our first step towards a more connected and efficient working environment.",
    "You will receive an individual activation link to set up your account and access the system.",
    "Your participation and feedback will be valuable as we begin this new journey together.",
  ], last = "Welcome to VAPS Central!";
  const text = ["Dear Team,", ...body, last, "Best regards,\nVAPS Management"].join("\n\n");
  const html = `<p>Dear Team,</p>${body.map((p) => `<p>${escape(p)}</p>`).join("")}<p><strong>${last}</strong></p><p>Best regards,<br><strong>VAPS Management</strong></p>`;
  return { to, subject: WELCOME_SUBJECT, text, html };
}

/** "2026-12-07 09:30 UTC" */
const utcTime = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** The self-service password code. Sent directly to the account's sign-in email; the code is never stored or logged. */
export function passwordCodeMail(input: { to: string; code: string; minutes: number }): Mail {
  const text = [
    "Your Workflow VAPS password code is:",
    "",
    input.code,
    "",
    `It expires in ${input.minutes} minutes and works once. Enter it on the sign-in page to choose your password.`,
    "",
    "If you did not ask for this, ignore this email; your password has not changed. Nobody at VAPS will ask you for this code.",
  ].join("\n");
  const html = `<p>Your Workflow VAPS password code is:</p><p style="font-size:24px;font-weight:700;letter-spacing:4px">${escape(input.code)}</p>`
    + `<p>It expires in ${input.minutes} minutes and works once. Enter it on the sign-in page to choose your password.</p>`
    + `<p style="color:#6b818c">If you did not ask for this, ignore this email; your password has not changed. Nobody at VAPS will ask you for this code.</p>`;
  return { to: input.to, subject: "Workflow VAPS: your password code", text, html };
}

/** Notice after a password was set with a code, so the owner of the mailbox learns of a change they did not make. */
export function passwordChangedMail(input: { to: string; at: string }): Mail {
  const when = utcTime(input.at);
  const text = [`Your Workflow VAPS password was changed at ${when}.`, "", "If this wasn't you, contact your administrator."].join("\n");
  const html = `<p>Your Workflow VAPS password was changed at ${escape(when)}.</p><p>If this wasn't you, contact your administrator.</p>`;
  return { to: input.to, subject: "Workflow VAPS: your password was changed", text, html };
}
