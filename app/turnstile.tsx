"use client";
/**
 * Cloudflare Turnstile widget for the sign-in form and the password-code request. Shown only when the server reports a
 * site key (TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY both set); otherwise nothing renders and the forms work as before.
 * The widget hands the form a one-time token; the server checks it with Cloudflare before anything else (server/turnstile.ts).
 */
import { useEffect, useRef, useState } from "react";
import { api } from "./workspace-sync";

type TurnstileApi = { render: (el: HTMLElement, options: Record<string, unknown>) => string; reset: (id: string) => void; remove: (id: string) => void };
declare global { interface Window { turnstile?: TurnstileApi } }

const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptLoad: Promise<TurnstileApi> | null = null;
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT; script.async = true; script.defer = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile did not start")));
    script.onerror = () => { scriptLoad = null; script.remove(); reject(new Error("Turnstile could not load")); };
    document.head.appendChild(script);
  });
  return scriptLoad;
}

let siteKeyRequest: Promise<string | null> | null = null;
/** undefined while loading, null when Turnstile is off (or the setting could not be read), else the public site key. */
export function useTurnstileSiteKey(): string | null | undefined {
  const [siteKey, setSiteKey] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    siteKeyRequest ??= api<{ turnstileSiteKey?: string | null }>("/api/auth/config").then((r) => r.turnstileSiteKey || null).catch(() => { siteKeyRequest = null; return null; });
    void siteKeyRequest.then((key) => { if (live) setSiteKey(key); });
    return () => { live = false; };
  }, []);
  return siteKey;
}

const LOAD_FAILED = "The security check could not load. Check your connection, allow challenges.cloudflare.com in any content blocker, then reload the page.";
const CHECK_FAILED = "The security check could not be completed. It retries by itself; if it keeps failing, reload the page.";

/**
 * The "Verify you are human" box. `onToken` gets the token, or "" when it expires or fails. A token works once: after
 * each submit the form increases `round` and the widget issues a fresh token.
 */
export function TurnstileWidget({ siteKey, action, round, onToken }: { siteKey: string; action: "login" | "password-code"; round: number; onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null), widget = useRef<string | null>(null), handler = useRef(onToken);
  const [problem, setProblem] = useState("");
  useEffect(() => { handler.current = onToken; });
  useEffect(() => {
    let live = true;
    loadTurnstile().then((turnstile) => {
      if (!live || !box.current) return;
      widget.current = turnstile.render(box.current, {
        sitekey: siteKey, action, theme: "light", size: "flexible",
        callback: (token: string) => { setProblem(""); handler.current(token); },
        "expired-callback": () => handler.current(""),
        "timeout-callback": () => handler.current(""),
        "error-callback": () => { handler.current(""); setProblem(CHECK_FAILED); },
      });
    }).catch(() => { if (live) setProblem(LOAD_FAILED); });
    return () => { live = false; if (widget.current) window.turnstile?.remove(widget.current); widget.current = null; };
  }, [siteKey, action]);
  useEffect(() => { if (round && widget.current) { handler.current(""); window.turnstile?.reset(widget.current); } }, [round]);
  return <div className="turnstile-box">
    <div ref={box} />
    {problem && <div className="login-error" role="alert"><span>!</span>{problem}</div>}
  </div>;
}
