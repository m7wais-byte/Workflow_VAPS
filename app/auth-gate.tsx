"use client";
/**
 * Sites edition sign-in. The workspace is not mounted until the server confirms a session and returns the records this
 * employee may read. Identity comes only from the HttpOnly session cookie, checked by the server on every request.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { assetUrl } from "./deployment";
import { api, ApiError, clearWorkspace, loadWorkspace, onSync, settled, type Me } from "./workspace-sync";
import { SessionWarning } from "./session-warning";
import { TurnstileWidget, useTurnstileSiteKey } from "./turnstile";

const CHECK_FIRST = "Complete the security check (\"Verify you are human\"), then try again.";

type State = { kind: "setup" } | { kind: "invite"; token: string } | { kind: "checking" } | { kind: "signed-out"; message?: string } | { kind: "must-change"; username: string } | { kind: "ready"; me: Me; generation: number; notice?: string } | { kind: "error"; message: string };

export type SessionProps = { me: Me; generation: number; signOut: () => Promise<void>; reload: (notice?: string) => void; notice?: string };

export function AuthGate({ children }: { children: (session: SessionProps) => ReactNode }) {
  const [state, setState] = useState<State>({ kind: "checking" });

  const start = useCallback(async (notice?: string) => {
    try {
      const session = await api<{ employeeId: string; username: string; mustChangePassword: boolean }>("/api/auth/session");
      if (session.mustChangePassword) { clearWorkspace(); setState({ kind: "must-change", username: session.username }); return; }
      const data = await loadWorkspace();
      setState((s) => ({ kind: "ready", me: data.me, generation: (s.kind === "ready" ? s.generation : 0) + 1, notice }));
    } catch (error) {
      clearWorkspace();
      if (error instanceof ApiError && error.status === 401) setState({ kind: "signed-out", message: error.signedOut && error.message !== "Sign in to continue." ? error.message : undefined });
      else setState({ kind: "error", message: error instanceof Error ? error.message : "The workspace could not be loaded." });
    }
  }, []);

  // An invitation link (…/#invite=<token>) opens the "set your password" page instead of the sign-in form.
  // Read after load (the server render has no URL fragment), so the first render matches on both sides.
  useEffect(() => {
    const invitation = /^#invite=([a-f0-9]{64})$/.exec(location.hash);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the fragment exists only in the browser
    if (invitation) setState({ kind: "invite", token: invitation[1] });
    // One-time Administrator setup (`<site>/#setup`), available only while the server allows it.
    else if (location.hash === "#setup") setState({ kind: "setup" });
    else void start();
  }, [start]);
  useEffect(() => {
    const ended = (event: Event) => { clearWorkspace(); setState({ kind: "signed-out", message: (event as CustomEvent<string>).detail || "Your session has ended. Sign in again." }); };
    window.addEventListener("vaps-signed-out", ended);
    // A change the server refused: reload the saved records so the screen matches what was stored.
    const off = onSync((event) => { if (event.type === "error") void start(event.message + " The workspace was reloaded with the saved records."); });
    return () => { window.removeEventListener("vaps-signed-out", ended); off(); };
  }, [start]);

  const signOut = useCallback(async () => {
    await settled();
    try { await api("/api/auth/logout", { method: "POST", json: {} }); } catch { /* the session is cleared locally either way */ }
    clearWorkspace(); setState({ kind: "signed-out", message: "You have signed out." });
  }, []);

  if (state.kind === "setup") return <AdministratorSetup onDone={() => { history.replaceState(null, "", location.pathname + location.search); setState({ kind: "checking" }); void start("Administrator account created. Next time, sign in with MA001 and this password."); }} onCancel={() => { history.replaceState(null, "", location.pathname + location.search); setState({ kind: "checking" }); void start(); }} />;
  if (state.kind === "invite") return <InvitationScreen token={state.token} onDone={(message) => { history.replaceState(null, "", location.pathname + location.search); setState({ kind: "checking" }); void start(message); }} onCancel={() => { history.replaceState(null, "", location.pathname + location.search); setState({ kind: "checking" }); void start(); }} />;
  if (state.kind === "checking") return <div className="login-loading"><img src={assetUrl("/vaps-logo.png")} alt="VAPS" /><span>Checking your session…</span></div>;
  if (state.kind === "error") return <LoginLayout><div className="login-card"><span className="eyebrow">EMPLOYEE ACCESS</span><h2>Workspace unavailable</h2><div className="login-error" role="alert"><span>!</span>{state.message}</div><button className="login-submit" type="button" onClick={() => { setState({ kind: "checking" }); void start(); }}>Retry</button></div></LoginLayout>;
  if (state.kind === "signed-out") return <LoginScreen message={state.message} onSignedIn={(notice) => { setState({ kind: "checking" }); void start(notice); }} />;
  if (state.kind === "must-change") return <LoginLayout><div className="login-card"><span className="eyebrow">FIRST SIGN-IN</span><h2>Choose your password</h2><p>Your account was issued a temporary password. Choose a personal password to continue.</p><PasswordChangeForm username={state.username} submitLabel="Save password and continue" onChanged={() => { setState({ kind: "checking" }); void start("Password changed. Other sessions were signed out."); }} /><button className="text-button login-alt" type="button" onClick={() => void signOut()}>Sign out</button></div></LoginLayout>;
  return <>{children({ me: state.me, generation: state.generation, signOut, reload: (notice) => void start(notice), notice: state.notice })}<SessionWarning onSignOut={() => void signOut()} /></>;
}

function LoginLayout({ children }: { children: ReactNode }) {
  return <main className="login-page">
    <section className="login-visual" aria-label="VAPS Central introduction">
      <div className="login-brand"><img src={assetUrl("/vaps-logo.png")} alt="VAPS" /><span>INTERNAL OPERATIONS</span></div>
      <div className="login-visual-copy"><span className="eyebrow">PETROLEUM LABORATORY SERVICES</span><h1>Technical workflows.<br />Clear responsibility.</h1><p>A focused workspace for managing PVT laboratory jobs, sampling records, and operational accountability.</p></div>
      <div className="login-security"><span className="status-dot" /><div><strong>VAPS employees only</strong><small>Sign in with your work email or employee ID and your password. Access is by invitation from your administrator.</small></div></div>
    </section>
    <section className="login-form-side">{children}</section>
  </main>;
}

function LoginScreen({ message, onSignedIn }: { message?: string; onSignedIn: (notice?: string) => void }) {
  const [form, setForm] = useState({ username: "", password: "" });
  const [show, setShow] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [resetting, setResetting] = useState(false);
  const siteKey = useTurnstileSiteKey(), [token, setToken] = useState(""), [round, setRound] = useState(0);
  const waiting = !!siteKey && !token;
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy || siteKey === undefined) return;
    if (siteKey && !token) { setError(CHECK_FIRST); return; }
    setBusy(true); setError("");
    try { await api("/api/auth/login", { method: "POST", json: siteKey ? { ...form, turnstileToken: token } : form }); setForm({ username: "", password: "" }); onSignedIn(); }
    catch (e) { setError(e instanceof Error ? e.message : "Sign-in failed."); setForm((f) => ({ ...f, password: "" })); }
    finally { setBusy(false); if (siteKey) { setToken(""); setRound((r) => r + 1); } }
  }
  if (resetting) return <LoginLayout>
    <PasswordReset identifier={form.username.trim()} onDone={() => onSignedIn("Your password is set and you are signed in. Any other sessions were signed out.")} onCancel={(identifier) => { setForm({ username: identifier, password: "" }); setError(""); setResetting(false); }} />
  </LoginLayout>;
  return <LoginLayout>
    <form className="login-card" onSubmit={submit}>
      <div className="login-mobile-logo"><img src={assetUrl("/vaps-logo.png")} alt="VAPS" /></div>
      <span className="eyebrow">EMPLOYEE ACCESS</span>
      <h2>VAPS Central</h2>
      <p>Workflow · PVT Lab & Sampling</p>
      {message && !error && <p className="login-info" role="status">{message}</p>}
      <div className="login-fields">
        <label><span>Work email or employee ID</span><input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required value={form.username} onChange={(e) => { setForm({ ...form, username: e.target.value }); setError(""); }} /></label>
        <label><span>Password</span><div className="password-field"><input name="password" type={show ? "text" : "password"} autoComplete="current-password" required value={form.password} onChange={(e) => { setForm({ ...form, password: e.target.value }); setError(""); }} /><button type="button" onClick={() => setShow(!show)} aria-label={show ? "Hide password" : "Show password"}>{show ? "Hide" : "Show"}</button></div></label>
      </div>
      {siteKey && <TurnstileWidget siteKey={siteKey} action="login" round={round} onToken={(t) => { setToken(t); if (t) setError((e) => (e === CHECK_FIRST ? "" : e)); }} />}
      {error && <div className="login-error" role="alert"><span>!</span>{error}</div>}
      <button className="login-submit" type="submit" disabled={busy || waiting || siteKey === undefined}>{busy ? "Signing in…" : waiting ? "Waiting for the security check…" : <>Sign In <span>→</span></>}</button>
      <button className="text-button login-alt login-forgot" type="button" onClick={() => { setError(""); setResetting(true); }}>Forgot your password or setting it up for the first time?</button>
    </form>
  </LoginLayout>;
}

/**
 * "Forgot your password or setting it up for the first time?" in the sign-in card. Step 1 emails a 6-digit code to the
 * work email on the account; step 2 sets the password with it and signs the employee in. The server answers step 1 the
 * same way whether or not the account exists, so this screen never says which.
 */
function PasswordReset({ identifier: initial, onDone, onCancel }: { identifier: string; onDone: () => void; onCancel: (identifier: string) => void }) {
  const [step, setStep] = useState<"request" | "code">("request");
  const [identifier, setIdentifier] = useState(initial);
  const [form, setForm] = useState({ code: "", password: "", confirm: "" });
  const [sent, setSent] = useState<{ message: string; testCode?: string } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  // With Turnstile on, every code request needs a fresh security check, so "Send a new code" goes back to step 1.
  const siteKey = useTurnstileSiteKey(), [token, setToken] = useState(""), [round, setRound] = useState(0), [again, setAgain] = useState(false);
  const waiting = !!siteKey && !token;
  // The button that opened this panel (or the previous step) is gone: move focus to the step's first field.
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => { first.current?.focus(); }, [step]);
  async function requestCode(repeat: boolean) {
    if (busy || siteKey === undefined) return;
    if (siteKey && !token) { setError(CHECK_FIRST); return; }
    setBusy(true); setError("");
    try {
      const r = await api<{ message: string; testCode?: string }>("/api/auth/password-code", { method: "POST", json: { identifier: identifier.trim(), ...(siteKey ? { turnstileToken: token } : {}) } });
      setSent({ message: (repeat ? "New code requested. Use the code from the newest email. " : "") + r.message, testCode: r.testCode });
      setForm((f) => ({ ...f, code: "" })); setAgain(false); setStep("code");
    } catch (e) { setError(e instanceof Error ? e.message : "The code could not be requested. Please retry."); }
    finally { setBusy(false); if (siteKey) { setToken(""); setRound((n) => n + 1); } }
  }
  async function setPassword(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    if (!/^\d{6}$/.test(form.code)) { setError("Enter the 6-digit code from the email."); return; }
    if (form.password !== form.confirm) { setError("The new passwords do not match."); return; }
    setBusy(true); setError("");
    try { await api("/api/auth/password-reset", { method: "POST", json: { identifier: identifier.trim(), code: form.code, password: form.password } }); onDone(); }
    catch (e) { setError(e instanceof Error ? e.message : "The password could not be set."); setBusy(false); }
  }
  return <div className="login-card">
    <div className="login-mobile-logo"><img src={assetUrl("/vaps-logo.png")} alt="VAPS" /></div>
    <span className="eyebrow">EMPLOYEE ACCESS</span>
    <h2>Set your password</h2>
    {step === "request" && <>
      <p>{again ? "Ask for a new code. It replaces the previous one, which stops working." : "Enter your work email or employee ID. We will email a 6-digit code to the work email on your account, then you choose your password."}</p>
      <form onSubmit={(e) => { e.preventDefault(); void requestCode(again); }}>
        <div className="login-fields">
          <label><span>Work email or employee ID</span><input ref={first} name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required maxLength={254} value={identifier} onChange={(e) => { setIdentifier(e.target.value); setError(""); }} /></label>
        </div>
        {siteKey && <TurnstileWidget siteKey={siteKey} action="password-code" round={round} onToken={(t) => { setToken(t); if (t) setError((e) => (e === CHECK_FIRST ? "" : e)); }} />}
        {error && <div className="login-error" role="alert"><span>!</span>{error}</div>}
        <button className="login-submit" type="submit" disabled={busy || waiting || siteKey === undefined}>{busy ? "Sending…" : waiting ? "Waiting for the security check…" : "Send code"}</button>
      </form>
    </>}
    {step === "code" && <form onSubmit={setPassword}>
      <p className="login-info" role="status">{sent?.message}</p>
      {sent?.testCode && <p className="login-info"><strong>Test mail mode:</strong> no email was sent. Your code is <code className="invite-link">{sent.testCode}</code></p>}
      <input type="text" name="username" autoComplete="username" value={identifier} readOnly hidden />
      <div className="login-fields">
        <label><span>6-digit code</span><input ref={first} name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={form.code} onChange={(e) => { setForm({ ...form, code: e.target.value.replace(/\D/g, "").slice(0, 6) }); setError(""); }} /></label>
        <label><span>New password</span><input type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={form.password} onChange={(e) => { setForm({ ...form, password: e.target.value }); setError(""); }} /><small className="field-hint">At least 12 characters. A short sentence is easy to remember.</small></label>
        <label><span>Confirm new password</span><input type="password" autoComplete="new-password" required value={form.confirm} onChange={(e) => { setForm({ ...form, confirm: e.target.value }); setError(""); }} /></label>
      </div>
      {error && <div className="login-error" role="alert"><span>!</span>{error}</div>}
      <button className="login-submit" type="submit" disabled={busy}>{busy ? "Saving…" : "Set password"}</button>
    </form>}
    <div className="login-links">
      {step === "code" && <button className="text-button" type="button" disabled={busy} onClick={() => { if (siteKey) { setError(""); setAgain(true); setStep("request"); } else void requestCode(true); }}>Send a new code</button>}
      <button className="text-button" type="button" onClick={() => onCancel(identifier.trim())}>Back to sign in</button>
    </div>
  </div>;
}

/** Own password change: verifies the current password on the server; other sessions are signed out. */
export function PasswordChangeForm({ username, onChanged, submitLabel = "Change password" }: { username: string; onChanged: () => void; submitLabel?: string }) {
  const [form, setForm] = useState({ currentPassword: "", newPassword: "", confirm: "" });
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    if (form.newPassword !== form.confirm) { setError("The new passwords do not match."); return; }
    setBusy(true); setError("");
    try { await api("/api/auth/password", { method: "POST", json: { currentPassword: form.currentPassword, newPassword: form.newPassword } }); setForm({ currentPassword: "", newPassword: "", confirm: "" }); onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : "The password could not be changed."); }
    finally { setBusy(false); }
  }
  return <form className="password-change" onSubmit={submit}>
    <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
    <div className="login-fields">
      <label><span>Current password</span><input type="password" autoComplete="current-password" required value={form.currentPassword} onChange={(e) => setForm({ ...form, currentPassword: e.target.value })} /></label>
      <label><span>New password</span><input type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={form.newPassword} onChange={(e) => setForm({ ...form, newPassword: e.target.value })} /><small className="field-hint">At least 12 characters. A short sentence is easy to remember.</small></label>
      <label><span>Confirm new password</span><input type="password" autoComplete="new-password" required value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /></label>
    </div>
    {error && <div className="login-error" role="alert"><span>!</span>{error}</div>}
    <button className="login-submit" type="submit" disabled={busy}>{busy ? "Saving…" : submitLabel}</button>
  </form>;
}

/** The page an invitation link opens: shows who it is for, then the employee chooses their own password. */
function InvitationScreen({ token, onDone, onCancel }: { token: string; onDone: (message: string) => void; onCancel: () => void }) {
  const [info, setInfo] = useState<{ name: string; employeeId: string; email: string; expiresAt: string; existing: boolean } | null>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ password: "", confirm: "" });
  useEffect(() => { api<{ name: string; employeeId: string; email: string; expiresAt: string; existing: boolean }>("/api/auth/invitation", { method: "POST", json: { action: "check", token } }).then(setInfo).catch((e: Error) => setError(e.message)); }, [token]);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    if (form.password !== form.confirm) { setError("The passwords do not match."); return; }
    setBusy(true); setError("");
    try { await api("/api/auth/invitation", { method: "POST", json: { action: "accept", token, password: form.password } }); onDone("Your account is active. Next time, sign in with your work email or employee ID and this password."); }
    catch (e) { setError(e instanceof Error ? e.message : "The password could not be set."); setBusy(false); }
  }
  return <LoginLayout><div className="login-card">
    <div className="login-mobile-logo"><img src={assetUrl("/vaps-logo.png")} alt="VAPS" /></div>
    <span className="eyebrow">{!info ? "VAPS CENTRAL ACCOUNT" : info.existing ? "ACCOUNT ACTIVATION" : "ACCOUNT INVITATION"}</span>
    <h2>Set your password</h2>
    {!info && !error && <p role="status">Checking your link…</p>}
    {info && <><p>Welcome, <strong>{info.name}</strong>. Choose the password you will use to sign in.</p>
      <dl className="invite-facts"><div><dt>Work email</dt><dd>{info.email}</dd></div><div><dt>Employee ID</dt><dd>{info.employeeId}</dd></div></dl>
      <form onSubmit={submit}>
        <input type="text" name="username" autoComplete="username" value={info.email} readOnly hidden />
        <div className="login-fields">
          <label><span>New password</span><input type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /><small className="field-hint">At least 12 characters. A short sentence is easy to remember.</small></label>
          <label><span>Confirm password</span><input type="password" autoComplete="new-password" required value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /></label>
        </div>
        {error && <div className="login-error" role="alert"><span>!</span>{error}</div>}
        <button className="login-submit" type="submit" disabled={busy}>{busy ? "Activating…" : "Set password and sign in"}</button>
      </form></>}
    {!info && error && <><div className="login-error" role="alert"><span>!</span>{error}</div><button className="login-submit" type="button" onClick={onCancel}>Go to sign-in</button></>}
  </div></LoginLayout>;
}

/** One-time Administrator setup: the holder of the server's setup secret creates MA001 and chooses its password. */
function AdministratorSetup({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [open, setOpen] = useState<boolean | null>(null), [unavailable, setUnavailable] = useState("");
  const [form, setForm] = useState({ token: "", password: "", confirm: "" });
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { api<{ open: boolean }>("/api/setup", { method: "POST", json: { action: "check" } }).then((r) => setOpen(r.open)).catch((e: Error) => setUnavailable(e.message)); }, []);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    if (form.password !== form.confirm) { setError("The passwords do not match."); return; }
    setBusy(true); setError("");
    try { await api("/api/setup", { method: "POST", json: { action: "complete", token: form.token, password: form.password } }); onDone(); }
    catch (e) { setError(e instanceof Error ? e.message : "Setup failed. Nothing was created."); setBusy(false); }
  }
  return <LoginLayout><div className="login-card">
    <div className="login-mobile-logo"><img src={assetUrl("/vaps-logo.png")} alt="VAPS" /></div>
    <span className="eyebrow">ONE-TIME SETUP</span>
    <h2>Administrator account</h2>
    {open === null && !unavailable && <p role="status">Checking setup…</p>}
    {(unavailable || open === false) && <><div className="login-error" role="alert"><span>!</span>{unavailable || "Administrator setup has already been completed. Sign in instead."}</div><button className="login-submit" type="button" onClick={onCancel}>Go to sign-in</button></>}
    {open && <form onSubmit={submit}>
      <p>Creates the Administrator account for employee ID <strong>MA001</strong>. Enter the setup secret configured on the server, then choose your password.</p>
      <input type="text" name="username" autoComplete="username" value="MA001" readOnly hidden />
      <div className="login-fields">
        <label><span>Setup secret</span><input type="password" autoComplete="off" required value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} /></label>
        <label><span>New password</span><input type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /><small className="field-hint">At least 12 characters. A short sentence is easy to remember.</small></label>
        <label><span>Confirm password</span><input type="password" autoComplete="new-password" required value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} /></label>
      </div>
      {error && <div className="login-error" role="alert"><span>!</span>{error}</div>}
      <button className="login-submit" type="submit" disabled={busy}>{busy ? "Creating…" : "Create Administrator account"}</button>
    </form>}
  </div></LoginLayout>;
}
