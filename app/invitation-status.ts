/**
 * Where one employee stands with their invitation, from the account and the recorded result of the last invitation
 * email. Used by Settings → Sign-in accounts to choose who a group send may include. The server enforces the same
 * rules on every send (app/api/admin/invitations/route.ts).
 */
export type InvitationState = "active" | "deactivated" | "sent" | "unconfirmed" | "interrupted" | "failed" | "blocked" | "expired" | "no-email" | "not-invited" | "unavailable";
/**
 * unconfirmed: Microsoft did not answer. The email may have arrived, but its link was cancelled, so a new one is needed.
 * interrupted: the server stopped part-way. The link still works, but nobody knows whether its email went out.
 */
export type InvitationFacts = {
  /** The employee may be invited at all: an active employee record that is not the Administrator. */
  eligible: boolean;
  email: string;
  account?: { active: boolean; activatedAt: string | null; invitedAt: string | null; /** Set while a link still works. */invitationExpiresAt: string | null };
  /** The latest invitation email on record. */
  last?: { status: string; at: string };
};

export function invitationState({ eligible, email, account, last }: InvitationFacts): InvitationState {
  if (account?.activatedAt) return account.active ? "active" : "deactivated";
  if (!eligible) return "unavailable";
  return linkState({ email, account, last });
}

/** Where the last one-time link stands, whichever kind it is. */
function linkState({ email, account, last }: Omit<InvitationFacts, "eligible">) {
  if (last?.status === "uncertain") return "unconfirmed";
  if (account?.invitationExpiresAt) {
    // "blocked" is a later resend that was refused before anything changed: the earlier link still works.
    const recorded = last && ["sent", "blocked"].includes(last.status) && last.at >= (account.invitedAt || "");
    return recorded ? "sent" : "interrupted";
  }
  if (last?.status === "sending") return "unconfirmed";
  if (!email.trim()) return "no-email";
  if (last?.status === "failed" || last?.status === "queued") return "failed";
  if (last?.status === "blocked") return "blocked";
  return account?.invitedAt ? "expired" : "not-invited";
}

/**
 * Accounts that already exist (Settings → Account activation). postponed: the trial password was cancelled and sign-in is
 * off (for example a driver without an email). deactivated: switched off after the employee had a password of their own.
 */
export type ActivationState = "activated" | "waiting" | "not-sent" | "expired" | "failed" | "blocked" | "unconfirmed" | "interrupted" | "no-email" | "postponed" | "deactivated";
export function activationState({ employeeActive, email, account, last }: { employeeActive: boolean; email: string; account: NonNullable<InvitationFacts["account"]> & { passwordCancelled: boolean }; last?: InvitationFacts["last"] }): ActivationState {
  if (!employeeActive) return "deactivated";
  if (!account.active) return account.passwordCancelled ? "postponed" : "deactivated";
  if (!account.passwordCancelled) return "activated";
  if (!email.trim()) return "no-email";
  const state = linkState({ email, account, last });
  return state === "sent" ? "waiting" : state === "not-invited" ? "not-sent" : state;
}
export const canSendActivation = (state: ActivationState) => ["not-sent", "failed", "blocked", "expired"].includes(state);
export const isFailedActivation = (state: ActivationState) => state === "failed" || state === "blocked";

/** A group send may include these. "unconfirmed" and "interrupted" are left out: that email may have arrived, so a person decides. */
export const canInviteInGroup = (state: InvitationState) => ["not-invited", "failed", "blocked", "expired"].includes(state);
/** What "Select failed" picks. */
export const isFailedInvitation = (state: InvitationState) => state === "failed" || state === "blocked";
