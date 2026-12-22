'use client';
import { useState } from 'react';
import { useUnsaved } from './settings-pages';
import { eligibilityFrom, eligibleByDefault, isEligible, type Eligibility } from './assignment-eligibility';
import type { Employee } from './employee-directory';

/**
 * Settings → Eligible for assignment (Administrator only): who may be given laboratory tests, Validation steps and the
 * internal coordination of third-party work. Leaving someone out keeps their current assignments; they are no longer
 * offered for new work, and the server refuses them as a new assignee.
 */
export function EligibilitySettings({ value, employees, departments, onSave }: { value: Eligibility; employees: Employee[]; departments: { id: string; name: string }[]; onSave: (next: Eligibility) => boolean }) {
  const initial = new Set(employees.filter((e) => isEligible(e, value)).map((e) => e.id));
  const [draft, setDraft] = useState(initial);
  const [saved, setSaved] = useState(false);
  const changed = [...initial].some((id) => !draft.has(id)) || [...draft].some((id) => !initial.has(id));
  useUnsaved(changed);
  const active = employees.filter((e) => e.active);
  const groups = [...departments, { id: '', name: 'No department' }].map((d) => ({ ...d, people: active.filter((e) => (e.departmentId || '') === d.id || (!d.id && !departments.some((x) => x.id === e.departmentId))) })).filter((g) => g.people.length);
  const differs = active.filter((e) => draft.has(e.id) !== eligibleByDefault(e)).length;
  const toggle = (id: string, on: boolean) => { setSaved(false); setDraft((old) => { const next = new Set(old); if (on) next.add(id); else next.delete(id); return next; }); };
  return <section className="panel authorization-panel" id="eligibility">
    <div className="panel-heading"><div><span className="eyebrow">LABORATORY WORK</span><h2>Who can be given laboratory tests</h2><p>Ticked employees are offered in every laboratory assignment list: tests, Validation steps, bulk assign and the internal coordinator of third-party work. The team is listed first; the list is not limited to the team. By default everyone is ticked except management (MA001) and drivers. Leaving someone out keeps the work already assigned to them.</p></div></div>
    <p className="settings-note">{draft.size} of {active.length} active employees eligible{differs ? ` · ${differs} changed from the default` : ' · default list'}</p>
    <div className="lab-team-grid">{groups.map((g) => <fieldset key={g.id || 'none'} className="lab-team-list"><legend>{g.name.charAt(0).toUpperCase() + g.name.slice(1)} · {g.people.filter((e) => draft.has(e.id)).length} of {g.people.length}</legend>
      {g.people.map((e) => <label key={e.id} className="ops-check"><input type="checkbox" checked={draft.has(e.id)} onChange={(event) => toggle(e.id, event.target.checked)} /> {e.name} <small>{e.id}{eligibleByDefault(e) ? '' : ' · left out by default'}</small></label>)}
    </fieldset>)}</div>
    <footer>
      <button className="text-button" type="button" disabled={!differs} onClick={() => { setSaved(false); setDraft(new Set(active.filter(eligibleByDefault).map((e) => e.id).concat(employees.filter((e) => !e.active && initial.has(e.id)).map((e) => e.id)))); }}>Back to the default</button>
      <button className="text-button" type="button" disabled={!changed} onClick={() => { setDraft(initial); setSaved(false); }}>Cancel changes</button>
      <button type="button" className="primary-button" disabled={!changed} onClick={() => { if (onSave(eligibilityFrom(employees, draft))) setSaved(true); }}>Save list</button>
      <span role="status">{saved && !changed ? 'List saved.' : changed ? 'Unsaved changes' : ''}</span>
    </footer>
  </section>;
}
