'use client';
import { useState } from 'react';
import { administratorId } from './authorization';
import { reportReleased, operationsFor, operationComplete, openCorrection, managesCorrections, correctionBlocker, hasAccess, type Actor, type Command, type CorrectionRequest } from './operations-model';
import { ukDateTime } from './uk-date';
import { teamName } from './team-name';
import type { JobRecord } from './page';

/**
 * Correction/Revision (owner decisions, 6 and 21 Dec): after a job is completed or its final report is issued, the
 * Correction Approval holder or the Administrator (MA001) reopens it, with a reason and the changes required. While it is
 * open, one more test or other work is added only after MA001 approves the request. It closes once the revision is issued. Chosen completed tests go back to their
 * engineers (their approvals are cancelled and kept in the history) and the final report gets a new revision. Everyone
 * who can open the job sees the status.
 */
export function CorrectionPanel({ job, actor, onCommand }: { job: JobRecord; actor: Actor; onCommand: (c: Command) => boolean }) {
  const o = operationsFor(job), list = o.corrections || [], open = openCorrection(job), admin = actor.id === administratorId, manages = managesCorrections(actor);
  const canOpen = manages && !open && (operationComplete(job) || reportReleased(job));
  const [reason, setReason] = useState(''), [changes, setChanges] = useState(''), [tests, setTests] = useState<string[]>([]), [outcome, setOutcome] = useState(''), [work, setWork] = useState(''), [workReason, setWorkReason] = useState('');
  if (!list.length && !canOpen) return null;
  const name = (id?: string) => actor.employees.find((e) => e.id === id)?.name || id || '—';
  const completed = o.activities.filter((a) => a.status === 'Completed');
  const testName = (id: string) => { const a = o.activities.find((x) => x.id === id); return a ? `${a.title} · Sample ${a.sampleId} (${teamName(a.stream)}) · ${a.status === 'Completed' ? 'QC approved' : a.status}` : 'Removed test'; };
  return <section className="panel ops-panel correction-panel" id="correction">
    <div className="panel-heading"><div><span className="eyebrow">AFTER COMPLETION</span><h2>Correction/Revision</h2><p>Opened by the Correction Approval holder or the Administrator (MA001) on a completed job or after the final report is issued. Before that, the team lead reopens a test from Lab work. It is closed once the revised final report is approved and recorded as issued to the client.</p></div>{open && <span className="status-pill st-in-progress">{open.id} open</span>}</div>
    {list.map((c) => <article key={c.id} className="ops-history correction-record">
      <h3>{c.id} · {c.status === 'Open' ? 'Open' : 'Closed'}</h3>
      <dl className="ops-facts">
        <div><dt>Opened</dt><dd>{name(c.openedBy)} · {ukDateTime(c.openedAt)}</dd></div>
        <div><dt>Reason</dt><dd className="instructions-text">{c.reason}</dd></div>
        <div><dt>Changes required</dt><dd className="instructions-text">{c.changes}</dd></div>
        <div><dt>Tests reopened</dt><dd>{c.testIds.length ? <ul>{c.testIds.map((id) => <li key={id}>{testName(id)}</li>)}</ul> : 'None (report revision only)'}</dd></div>
        {c.status === 'Closed' && <div><dt>Closed</dt><dd>{name(c.closedBy)} · {ukDateTime(c.closedAt!)} · {c.outcome}</dd></div>}
      </dl>
      {!!c.requests?.length && <><h4>Requests to add work</h4><ul className="correction-requests">{c.requests.map((q) => <li key={q.id}>
        <strong>{q.what}</strong> · {q.status === 'Pending' ? 'Waiting for MA001' : q.status}
        <p>{name(q.by)} · {ukDateTime(q.at)}: {q.reason}</p>
        {q.decidedAt && <p>{q.status} by {name(q.decidedBy)} · {ukDateTime(q.decidedAt)}{q.comments ? `: ${q.comments}` : ''}{q.kind === 'work' && q.status === 'Approved' ? (q.usedAt ? ` · added ${ukDateTime(q.usedAt)}: ${q.added || '—'}` : ' · not added yet') : ''}</p>}
        {admin && c.status === 'Open' && q.status === 'Pending' && <Decide request={q} onCommand={onCommand} />}
      </li>)}</ul></>}
      {c.status === 'Open' && hasAccess(actor, 'analysis') && <details className="return-form"><summary>Ask to add other work</summary><div className="return-form-inline">
        <label>Work to add *<input value={work} onChange={(e) => setWork(e.target.value)} placeholder="e.g. Viscosity on Sample 1.01" /></label>
        <label>Reason *<textarea value={workReason} onChange={(e) => setWorkReason(e.target.value)} placeholder="Why this correction needs it" /></label>
        <p className="required-legend">MA001 approves it first; then it is added from the laboratory scope as usual, once per approval. To reopen a completed test, its team lead asks from Lab work.</p>
        <button type="button" className="outline-button" onClick={() => { if (onCommand({ type: 'correction-request', kind: 'work', what: work, reason: workReason })) { setWork(''); setWorkReason(''); } }}>Ask MA001 to approve</button>
      </div></details>}
      {c.status === 'Open' && manages && (() => {
        const blocked = correctionBlocker(job, c);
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

/** MA001 decides one request; declining needs a reason. */
function Decide({ request, onCommand }: { request: CorrectionRequest; onCommand: (c: Command) => boolean }) {
  const [comments, setComments] = useState('');
  const send = (decision: 'approve' | 'decline') => onCommand({ type: 'correction-decide', requestId: request.id, decision, comments });
  return <div className="return-form-inline">
    <label>Comments (required to decline)<textarea value={comments} onChange={(e) => setComments(e.target.value)} /></label>
    <div className="ops-actions"><button type="button" className="primary-button" onClick={() => send('approve')}>{request.kind === 'reopen' ? 'Approve and reopen the test' : 'Approve'}</button><button type="button" className="outline-button" onClick={() => send('decline')}>Decline</button></div>
  </div>;
}
