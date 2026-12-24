"use client";
// Job briefing (what the job is and what is needed) with Start job for the accountable sampling employee,
// and Job access: who may work on the job and who only views it. Changes are recorded in the Sequence of Events.
import { useState } from "react";
import { Settings2, PlayCircle } from "lucide-react";
import type { JobRecord } from "./page";
import { cylindersToRedress, readCylinderStatus } from "./cylinder-status";
import { closingStep, closingStepLabel, revisionForCorrection, openCorrection, samplingApproved, samplingTeam, samplingWorkers, samplingStarted, canManageJobAccess, canViewJobAccess, operationsFor, jobFinished, issuePending, finalIssued, latest, omanDay, jobCylinderSerials, hasAccess, holder, type Actor, type Command } from "./operations-model";
import { legacyPlan, planRecordCount, rowSummary } from "./sampling-plan";
import { ukDate, ukDateTime } from "./uk-format";
import { PersonOptions } from "./person-picker";
import { DateInput } from "./uk-date";

type Props = { job: JobRecord; actor: Actor; onCommand: (c: Command) => void; onStarted: () => void };

/**
 * The briefing's state badge (finding of 3 Dec: a completed job still showed "Started · in progress").
 * Reopened: the final report was approved, then additional work was requested, so the job is open again.
 */
export function briefingState(job: JobRecord): { label: string; tone: "st-completed" | "st-in-progress" | "st-not-started"; line: string } {
  const o = operationsFor(job), correction = openCorrection(job);
  if (correction) return { label: `Correction open · ${correction.id}`, tone: "st-in-progress", line: `Correction/Revision open: ${correction.reason}` };
  if (jobFinished(job)) return issuePending(job)
    ? { label: "Completed · report not issued", tone: "st-completed", line: "The job is completed. The final report is approved and waits to be issued to the client." }
    : closingStep(job) ? { label: "In follow-up", tone: "st-in-progress", line: `The work is completed. Still to do: ${closingStepLabel[closingStep(job)!]}.` }
    : { label: "Completed", tone: "st-completed", line: "The job is completed." };
  if (o.finalReports.some((r) => r.status === "Approved")) return revisionForCorrection(job)
    ? { label: "Reopened · correction", tone: "st-in-progress", line: "The job was completed and is open again for a correction." }
    : { label: "Reopened · additional work", tone: "st-in-progress", line: "The job was completed and is open again for additional work." };
  if (samplingStarted(job)) return { label: "Started · in progress", tone: "st-in-progress", line: samplingApproved(job) ? "Sampling is completed and the sampling report is approved." : "Sampling work is in progress." };
  return { label: "Not started", tone: "st-not-started", line: "" };
}

export function JobBriefing({ job, actor, onCommand, onStarted }: Props) {
  const [error, setError] = useState("");
  const o = operationsFor(job), me = actor.id, name = (id?: string) => actor.employees.find((e) => e.id === id)?.name || "Not assigned";
  if (!o.dispatchedAt) return null;
  const team = samplingTeam(job), workers = samplingWorkers(job), started = samplingStarted(job), lead = job.assignedEngineerId;
  const backups = team.filter((id) => id !== lead);
  const plan = legacyPlan(job);
  const wells = job.wellMode === "multiple" ? (job.wells || []).filter(Boolean).join(", ") : job.well;
  const accountable = me === lead, viewOnly = team.includes(me) && !workers.includes(me);
  const state = briefingState(job);
  const start = () => { try { onCommand({ type: "start-job" }); setError(""); onStarted(); } catch (e) { setError((e as Error).message); } };
  const box = (label: string, value?: string, full = false) => <div className={full ? "full-field" : undefined}><dt>{label}</dt><dd className={full ? "instructions-text" : undefined}>{value || "Not recorded"}</dd></div>;
  return <section className={"panel ops-panel job-briefing" + (started ? " is-started" : " is-new")} id="job-briefing" aria-labelledby="job-briefing-title">
    <div className="job-briefing-head">
      <div><span className="eyebrow">JOB BRIEFING</span><h2 id="job-briefing-title">{job.jobNumber} · {job.clientName}</h2>
        <p>{started ? <>Started{o.samplingStart ? <> by <strong>{name(o.samplingStart.by)}</strong> on {ukDateTime(o.samplingStart.at)}</> : ""}. {state.line}</> : <>Sent to Sampling by <strong>{name(o.dispatchedBy)}</strong> on {ukDateTime(o.dispatchedAt)}. Waiting for <strong>{name(lead)}</strong> to start the job.</>}</p></div>
      <span className={"section-state " + state.tone}>{state.label}</span>
    </div>
    {(() => { const grid = <dl className="review-grid briefing-grid">
      {box("Field / well", [job.fieldArea, wells].filter(Boolean).join(" · "))}
      {box("Job date → due date", `${ukDate(job.dateReceived) || "Not recorded"} → ${ukDate(job.dueDate) || "Not recorded"}`)}
      {box("Client focal point", [job.clientFocalPoint, job.clientFocalPointContact, job.clientFocalPointEmail].filter(Boolean).join(" · "))}
      {box("Sample records", String(job.samples?.length || planRecordCount(plan) || ""))}
      <div className="full-field"><dt>Sampling scope</dt><dd><ul className="review-plan">{plan.map((row) => <li key={row.source}><strong>{row.source === "Other" && job.otherSamplingType ? `Other — ${job.otherSamplingType}` : row.source}</strong> · {rowSummary(row)}{row.note ? ` · ${row.note}` : ""}</li>)}</ul></dd></div>
      {box("Job / request description", job.description, true)}
      {box("Sampling instructions", job.samplingInstructions, true)}
      <div className="full-field"><dt>Crew</dt><dd className="crew-list">{lead && <span className="crew-person">{name(lead)} <span className="crew-role accountable">Accountable</span></span>}{backups.map((id) => <span key={id} className="crew-person">{name(id)} <span className="crew-role">Backup · {workers.includes(id) ? "can work" : "view only"}</span></span>)}{job.assignedDriverId && <span className="crew-person">{name(job.assignedDriverId)} <span className="crew-role driver">Driver</span></span>}</dd></div>
    </dl>; return started ? <details className="briefing-details"><summary>Show job details</summary>{grid}</details> : grid; })()}
    {!started && accountable && <div className="briefing-start"><p><strong>What is needed now:</strong> read the briefing, then press <strong>Start job</strong>. The start is recorded in the Sequence of Events and the sampling preparation opens.</p><button type="button" className="attention-button start-job-button" onClick={start}><PlayCircle size={18} aria-hidden="true" /> Start job</button></div>}
    {!started && !accountable && <p className="briefing-note">Only {name(lead)} (accountable) can start this job.</p>}
    {viewOnly && <p className="briefing-note">You are a backup on this job with <strong>view-only</strong> access: you can follow the job, its instructions and the sampling data, but not change them. The job coordinator can give you work access if needed.</p>}
    {error && <p className="ops-error" role="alert">{error}</p>}
    {canViewJobAccess(actor) && <JobAccess job={job} actor={actor} onCommand={onCommand} />}
  </section>;
}

/** Who may work on this job. Backups are view only unless the coordinator gives them work access; every change needs a reason. */
export function JobAccess({ job, actor, onCommand }: Omit<Props, "onStarted">) {
  const o = operationsFor(job), lead = job.assignedEngineerId;
  const backups = samplingTeam(job).filter((id) => id !== lead);
  const saved = o.samplingEditors || [];
  const [open, setOpen] = useState(false);
  const [editors, setEditors] = useState<string[]>(saved);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const name = (id?: string) => actor.employees.find((e) => e.id === id)?.name || "Not assigned";
  const manage = canManageJobAccess(job, actor);
  const changed = JSON.stringify([...editors].sort()) !== JSON.stringify([...saved].sort());
  const save = () => { try { onCommand({ type: "job-access", editors, reason }); setError(""); setReason(""); setDone("Job access saved and recorded in the Sequence of Events."); setOpen(false); } catch (e) { setError((e as Error).message); } };
  return <div className="job-access">
    <div className="job-access-head"><strong>Job access</strong><span>Who can work on this job. Laboratory access will be added here later.</span>
      {manage && <button type="button" className="outline-button" aria-expanded={open} onClick={() => { setOpen(!open); setEditors(saved); setError(""); setDone(""); }}><Settings2 size={15} aria-hidden="true" /> {open ? "Close" : "Job access settings"}</button>}</div>
    {done && <p className="ops-success" role="status">{done}</p>}
    <table className="job-access-table"><thead><tr><th>Person</th><th>Role on this job</th><th>Access</th></tr></thead><tbody>
      {lead && <tr><td>{name(lead)}</td><td>Accountable sampling employee</td><td><span className="access-chip can-work">Can work · starts the job</span></td></tr>}
      {backups.map((id) => { const can = (open ? editors : saved).includes(id); return <tr key={id}><td>{name(id)}</td><td>Backup sampling employee</td><td>{open ? <span className="access-toggle" role="radiogroup" aria-label={"Access for " + name(id)}>
        <label><input type="radio" name={"access-" + id} checked={!can} onChange={() => setEditors(editors.filter((x) => x !== id))} /> View only</label>
        <label><input type="radio" name={"access-" + id} checked={can} onChange={() => setEditors([...editors.filter((x) => x !== id), id])} /> Can work</label></span>
        : <span className={"access-chip " + (can ? "can-work" : "view-only")}>{can ? "Can work" : "View only"}</span>}</td></tr>; })}
      {job.assignedDriverId && <tr><td>{name(job.assignedDriverId)}</td><td>Driver</td><td><span className="access-chip view-only">Transport after sampling-report approval</span></td></tr>}
      {!backups.length && <tr><td colSpan={3} className="muted">No backup sampling employees on this job.</td></tr>}
    </tbody></table>
    {open && backups.length > 0 && <div className="job-access-save"><label className="full-field"><span>Reason for the change *</span><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Ahmed on leave from 20/11; Mohsin continues the sampling" /></label>
      <button type="button" className="primary-button" disabled={!changed || !reason.trim()} onClick={save}>Save job access</button></div>}
    {error && <p className="ops-error" role="alert">{error}</p>}
  </div>;
}

/** After the job is finished, the coordinator releases its cylinders back to the sampling team for cleaning and checks. */
export function CylinderRelease({ job, actor, onCommand }: Omit<Props, "onStarted">) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [assignee, setAssignee] = useState("");
  const [issuedOn, setIssuedOn] = useState("");
  const o = operationsFor(job), serials = jobCylinderSerials(job);
  const name = (id?: string) => actor.employees.find((e) => e.id === id)?.name || "Not recorded";
  if (!jobFinished(job)) return null;
  // A revision approved after the client's approval was recorded still has to be issued, so that step comes first.
  if (!issuePending(job) && !serials.length && o.clientDisposal) return <section className="panel ops-panel cyl-release is-done"><h2>Client approved · samples disposed</h2><p>Client approval of the final report and the sample disposal instruction recorded by {name(o.clientDisposal.by)} on {ukDateTime(o.clientDisposal.at)}{o.clientDisposal.note ? ": " + o.clientDisposal.note : ""}. This job holds no cylinders.</p></section>;
  const rel = o.cylindersReleased;
  const canRelease = hasAccess(actor, "createJob") || actor.id === o.dispatchedBy;
  if (rel && !issuePending(job)) {
    const done = o.finalClose, step = closingStep(job), left = step === "cylinders" ? cylindersToRedress(job, readCylinderStatus()) : [];
    const close = () => { try { onCommand({ type: "final-close", note }); setNote(""); setError(""); } catch (e) { setError((e as Error).message); } };
    return <section className={"panel ops-panel cyl-release" + (step ? "" : " is-done")}><h2>{done ? "Job closed · cylinders released and redressed" : step ? left.length ? "In follow-up · cylinders being redressed" : "Cylinders redressed · close the job" : "Cylinders released"}</h2><p>{name(rel.by)} released {serials.length} cylinder{serials.length === 1 ? "" : "s"} on {ukDateTime(rel.at)}: {serials.join(", ")}. {step && !left.length || done ? "Every cylinder has been redressed or taken out of service in" : rel.assignee ? name(rel.assignee) + " releases and redresses them (dispose, clean, certify, pressure test) in" : "The sampling team collects, cleans, certifies and checks them in"} <a href="#sampling">Sampling → Cylinders</a>.</p>
      {done && <p className="briefing-note">Final close recorded by {name(done.by)} on {ukDateTime(done.at)}{done.note ? ": " + done.note : ""}.</p>}
      {left.length > 0 && <p className="briefing-note">Still to redress: <strong>{left.join(", ")}</strong>. The job can be closed after that.</p>}
      {step === "cylinders" && !left.length && (openCorrection(job) ? <p className="briefing-note">Close the open correction first.</p> : canRelease ? <div className="cyl-release-form"><label><span>Note (optional)</span><input value={note} onChange={(e) => setNote(e.target.value)} /></label><button type="button" className="attention-button" onClick={close}>Close the job</button></div> : <p className="briefing-note">The job coordinator records the final close.</p>)}
      {error && <p className="ops-error" role="alert">{error}</p>}
    </section>;
  }
  const release = () => { try { onCommand({ type: "release-cylinders", note, assignee }); setError(""); } catch (e) { setError((e as Error).message); } };
  const client = o.clientDisposal;
  const issued = finalIssued(job);
  const owner = holder(actor, "clientApproval");
  const ownerLine = <p className="briefing-note">Responsible: <strong>{owner ? name(owner) : "Not assigned"}</strong> (Client approval & sample disposal{owner ? "" : " · assign it in Settings → Authorization"}).</p>;
  // Final approval is internal: the report counts as issued only when the coordinator records that it reached the client.
  if (issuePending(job)) {
    const r = latest(o.finalReports), today = omanDay(new Date().toISOString());
    // The button names the day that will be recorded: a mistyped day never turns into "today" unseen.
    const issue = () => { try { onCommand({ type: "report-issue", note, on: issuedOn }); setNote(""); setIssuedOn(""); setError(""); } catch (e) { setError((e as Error).message); } };
    return <section className="panel ops-panel cyl-release" aria-labelledby="cyl-issue-title">
      <h2 id="cyl-issue-title">Final report approved internally · to be issued to the client</h2>
      <p>VAPS approved final report v{r?.version}{r?.approvedAt ? <> on {ukDateTime(r.approvedAt)}</> : null}{r?.approvedBy ? <> by {name(r.approvedBy)}</> : null}. The client&apos;s view shows it as issued only after you record when it was sent through the agreed channel (email, transmittal or hand delivery).</p>
      {ownerLine}
      {canRelease ? <div className="cyl-release-form"><label><span>Issued on (leave empty for today)</span><DateInput value={issuedOn} onChange={(e) => setIssuedOn(e.target.value)} min={r?.approvedAt ? omanDay(r.approvedAt) : undefined} max={today} aria-label="Day the final report was issued to the client" /></label><label><span>Transmittal or reference (optional)</span><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Emailed to the focal point, transmittal T-0412" /></label><button type="button" className="attention-button" onClick={issue}>Record report issued on {ukDate(issuedOn || today)}</button></div> : <p className="briefing-note">The job coordinator records when the final report was issued to the client.</p>}
      {error && <p className="ops-error" role="alert">{error}</p>}
    </section>;
  }
  // Cylinders are discharged only after the client approves the final report and tells us to dispose of the samples.
  if (!client) return <section className="panel ops-panel cyl-release" aria-labelledby="cyl-client-title">
    <h2 id="cyl-client-title">Final report issued · waiting for the client</h2>
    {issued?.issuedAt && <p className="briefing-note">Final report v{issued.version} issued to the client on {ukDate(issued.issuedAt)}, recorded by {name(issued.issuedBy)}{issued.issueNote ? ": " + issued.issueNote : ""}.</p>}
    <p>{serials.length ? <>This job still holds <strong>{serials.length} cylinder{serials.length === 1 ? "" : "s"}</strong>: {serials.join(", ")}. They stay with the job, and the samples are kept,</> : <>The samples are kept</>} until the client approves the final report and tells us to dispose of the samples.</p>
    {ownerLine}
    {canRelease ? <div className="cyl-release-form"><label><span>Client message or reference (optional)</span><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Email from the focal point, 18/11/2026" /></label><button type="button" className="attention-button" onClick={() => { try { onCommand({ type: "client-disposal", note }); setNote(""); setError(""); } catch (e) { setError((e as Error).message); } }}>Client approved the report · dispose of the samples</button></div> : <p className="briefing-note">The job coordinator records the client&apos;s approval and disposal instruction.</p>}
    {error && <p className="ops-error" role="alert">{error}</p>}
  </section>;
  return <section className="panel ops-panel cyl-release" aria-labelledby="cyl-release-title">
    <h2 id="cyl-release-title">Client approved · discharge the cylinders</h2>
    <p className="briefing-note">Client approval and disposal instruction recorded by {name(client.by)} on {ukDateTime(client.at)}{client.note ? ": " + client.note : ""}.</p>
    <p>This job still holds <strong>{serials.length} cylinder{serials.length === 1 ? "" : "s"}</strong>: {serials.join(", ")}. Assign a sampling employee to release and redress them: dispose of the remaining sample, clean, certify and pressure test them for the next job. Until then they stay blocked as In use.</p>
    {ownerLine}
    {canRelease ? <div className="cyl-release-form"><label><span>Sampling employee who redresses the cylinders *</span><select value={assignee} onChange={(e) => setAssignee(e.target.value)} aria-label="Sampling employee who redresses the cylinders"><option value="">Select employee</option><PersonOptions employees={actor.employees} departments={actor.departments} me={actor.id} first={samplingTeam(job)} firstLabel="Sampling crew of this job" /></select></label><label><span>Message (optional)</span><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Cylinders are in the PVT lab store, shelf B" /></label><button type="button" className="attention-button" disabled={!assignee} onClick={release}>Assign release and redress</button></div> : <p className="briefing-note">The job coordinator releases the cylinders.</p>}
    {error && <p className="ops-error" role="alert">{error}</p>}
  </section>;
}
