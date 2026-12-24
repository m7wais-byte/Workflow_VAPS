"use client";
/** Settings → Sign-in accounts → Backups (Administrator only): the last daily backup, and a button to run one now. */
import { useEffect, useState } from "react";
import { api } from "./workspace-sync";
import { ukDateTime } from "./uk-format";
import type { BackupResult, BackupStatus } from "../server/backup";

/** A day and a half without a backup means a night was missed. */
export const backupLate = (s: Pick<BackupStatus, "configured" | "lastSuccess">, now = Date.now()) => s.configured && (!s.lastSuccess || now - Date.parse(s.lastSuccess.at) > 36 * 3600_000);

export function BackupPanel() {
  const [status, setStatus] = useState<BackupStatus | null>(null), [error, setError] = useState(""), [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { let current = true; api<BackupStatus>("/api/admin/backup").then((r) => { if (current) setStatus(r); }, (e: Error) => { if (current) setError(e.message); }); return () => { current = false; }; }, []);
  async function run() {
    setBusy(true); setError(""); setMessage("");
    try {
      const { result, ...next } = await api<BackupStatus & { result: BackupResult }>("/api/admin/backup", { method: "POST" });
      setStatus(next);
      if (result.status === "ok") setMessage("Backup complete." + (result.message ? " " + result.message : "")); else setError(result.message || "The backup did not run.");
    } catch (e) { setError(e instanceof Error ? e.message : "The backup could not be started."); }
    finally { setBusy(false); }
  }
  const last = status?.lastSuccess;
  return <section className="panel settings-panel">
    <div className="panel-heading"><div><h2>Backups</h2><p>Every night at 02:00 (Oman time) the database and all uploaded files are copied to the <strong>Backups</strong> folder in the connected OneDrive. Daily backups are kept for 60 days and monthly ones for 12 months.</p></div>
      <button type="button" className="outline-button" disabled={busy || !status?.configured || status.running} onClick={() => void run()}>{busy || status?.running ? "Backing up…" : "Back up now"}</button></div>
    {!status && !error && <p role="status">Loading…</p>}
    {status && !status.configured && <p><strong>Backups are off:</strong> OneDrive is not configured on this server.</p>}
    {status?.configured && <p>Last complete backup: {last ? <><strong>{ukDateTime(last.at)}</strong> · {last.rows} records · {last.files} files{last.missing ? ` · ${last.missing} missing from storage` : ""}</> : <strong>none yet</strong>}</p>}
    {status && backupLate(status) && last && <p role="alert">No backup has finished in the last 36 hours.</p>}
    {status?.lastFailure && <p role="alert">The last attempt failed ({ukDateTime(status.lastFailure.at)}): {status.lastFailure.message}</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
