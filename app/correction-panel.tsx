'use client';
import { useState } from 'react';
import { administratorId } from './authorization';
import { latest, operationsFor, operationComplete, openCorrection, type Actor, type Command } from './operations-model';
import { ukDateTime } from './uk-date';
import { teamName } from './team-name';
import type { JobRecord } from './page';

/**
 * Correction/Revision (owner decision, 6 Dec): after a job is completed or its final report is issued, only the
 * Administrator (MA001) reopens it, with a reason and the changes required. Chosen completed tests go back to their
 * engineers (their approvals are cancelled and kept in the history) and the final report gets a new revision. Everyone
 * who can open the job sees the status.
 */
export function CorrectionPanel({ job, actor, onCommand }: { job: JobRecord; actor: Actor; onCommand: (c: Command) => boolean }) {
  const o = operationsFor(job), list = o.corrections || [], open = openCorrection(job), admin = actor.id === administratorId;
  const canOpen = admin && !open && (operationComplete(job) || o.finalReports.some((r) => r.issuedAt));
  const [reason, setReason] = useState(''), [changes, setChanges] = useState(''), [tests, setTests] = useState<string[]>([]), [outcome, setOutcome] = useState('');
  if (!list.length && !canOpen) return null;
  const name = (id?: string) => actor.employees.find((e) => e.id === id)?.name || id || '—';
  const completed = o.activities.filter((a) => a.status === 'Completed');
  const testName = (id: string) => { const a = o.activities.find((x) => x.id === id); return a ? `${a.title} · Sample ${a.sampleId} (${teamName(a.stream)}) · ${a.status === 'Completed' ? 'QC approved' : a.status}` : 'Removed test'; };
  return <section className="panel ops-panel correction-panel" id="correction">
    <div className="panel-heading"><div><span className="eyebrow">AFTER COMPLETION</span><h2>Correction/Revision</h2><p>Opened by the Administrator (MA001) on a completed job or after the final report is issued. Before that, the team lead reopens a test from Lab work. It is closed once the corrected tests and the revised final report are approved.</p></div>{open && <span className="status-pill st-in-progress">{open.id} open</span>}</div>
    {list.map((c) => <article key={c.id} className="ops-history correction-record">
      <h3>{c.id} · {c.status === 'Open' ? 'Open' : 'Closed'}</h3>
      <dl className="ops-facts">
        <div><dt>Opened</dt><dd>{name(c.openedBy)} · {ukDateTime(c.openedAt)}</dd></div>
        <div><dt>Reason</dt><dd className="instructions-text">{c.reason}</dd></div>
        <div><dt>Changes required</dt><dd className="instructions-text">{c.changes}</dd></div>
        <div><dt>Tests reopened</dt><dd>{c.testIds.length ? <ul>{c.testIds.map((id) => <li key={id}>{testName(id)}</li>)}</ul> : 'None (report revision only)'}</dd></div>
        {c.status === 'Closed' && <div><dt>Closed</dt><dd>{name(c.closedBy)} · {ukDateTime(c.closedAt!)} · {c.outcome}</dd></div>}
      </dl>
      {c.status === 'Open' && admin && (() => {
        const waiting = o.activities.filter((a) => a.required && a.status !== 'Completed').length, report = latest(o.finalReports);
        const blocked = waiting ? `${waiting} test(s) on this job must be QC approved again before ${c.id} can be closed.`
          : !operationComplete(job) ? `The revised final report${report ? ` (version ${report.version}, ${report.status})` : ''} must be approved before ${c.id} can be closed.` : '';
        return <div className="return-form-inline">
          {blocked ? <p className="locked-note">{blocked}</p> : <>
            <label>What was corrected *<textarea value={outcome} onChange={(e) => setOutcome(e.target.value)} placeholder="The corrected results and the new report revision" /></label>
            <button type="button" className="outline-button" onClick={() => { if (onCommand({ type: 'correction-close', id: c.id, outcome })) setOutcome(''); }}>Close {c.id}</button>
          </>}
        </div>;
      })()}
    </article>)}
    {canOpen && <details className="return-form" open={!list.length}><summary>Open a Correction/Revision</summary><div className="return-form-inline">
      <label>Reason *<textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why the completed work or issued report must change" /></label>
      <label>Changes required *<textarea value={changes} onChange={(e) => setChanges(e.target.value)} placeholder="What must be corrected or revised" /></label>
      <fieldset className="lab-team-list"><legend>Completed tests to reopen (optional)</legend>
        {completed.length ? completed.map((a) => <label key={a.id} className="ops-check"><input type="checkbox" checked={tests.includes(a.id)} onChange={(e) => setTests((t) => e.target.checked ? [...t, a.id] : t.filter((x) => x !== a.id))} /> {a.title} · Sample {a.sampleId} <small>{teamName(a.stream)} · {name(a.owner)}</small></label>) : <p>No completed tests.</p>}
      </fieldset>
      <p className="required-legend">Reopened tests go back to their engineers with this reason; their approvals are cancelled and kept in the history, and they go through team-lead and QC review again. The final report gets a new revision.</p>
      <button type="button" className="primary-button" onClick={() => { if (onCommand({ type: 'correction-open', reason, changes, testIds: tests })) { setReason(''); setChanges(''); setTests([]); } }}>Open Correction/Revision</button>
    </div></details>}
  </section>;
}
