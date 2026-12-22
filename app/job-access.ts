/**
 * Who may open a job and act on it. The same rule guards the job route, the sampling editor route and every job command,
 * so a hidden link, an edited job ID or another page cannot widen access.
 *
 * Browser-only: this protects the workflow inside the app. It is not server-side security; see WORKFLOW-IMPLEMENTATION.md.
 */
import type { JobRecord } from './page';
import { accessRole, administratorId } from './authorization';
import { applyOperation, operationsFor, canSeeDraft, isDraft, hasAccess, actorRoles, samplingTeam, streamLead, openCorrection, operationComplete, reportReleased, type Actor, type Command } from './operations-model';
import { workItems } from './work-items';

export type AccessReason = 'Administrator' | 'Company overview' | 'Job coordinator' | 'Sampling team' | 'Driver' | 'Laboratory assignment' | 'Workflow action'
  | 'Sampling approval' | 'Scope selection' | 'PVT Supervisor' | 'PVT Team Lead' | 'Chemistry Team Lead' | 'Final report' | 'QC review' | 'Correction approval' | 'Earlier workflow assignment' | 'Work item';

/** Every legitimate reason this employee has to open the job; empty means no access. */
export function jobAccessReasons(job: JobRecord, actor: Actor, workJobIds?: Set<string>): AccessReason[] {
  const me = actor.id;
  if (job.trash || !hasAccess(actor, 'jobDetails') || !canSeeDraft(job, actor)) return [];
  const out: AccessReason[] = [];
  if (me === administratorId) out.push('Administrator');
  if (hasAccess(actor, 'companyOverview')) out.push('Company overview');
  const o = operationsFor(job), roles = actorRoles(actor), draft = isDraft(job);
  if (job.createdById === me || o.dispatchedBy === me || (draft && hasAccess(actor, 'createJob'))) out.push('Job coordinator');
  if (samplingTeam(job).includes(me)) out.push('Sampling team');
  if (job.assignedDriverId === me) out.push('Driver');
  if (o.activities.some((a) => a.owner === me)) out.push('Laboratory assignment');
  if (!draft) {
    const streams = new Set([...o.activities.filter((a) => a.required).map((a) => a.stream), ...o.scope.map((s) => s.stream)]);
    const lab = !!o.scopeConfirmedAt || o.activities.length > 0 || o.finalReports.length > 0;
    if (roles.samplingApproval === me) out.push('Sampling approval');
    if (roles.scopeSelector === me) out.push('Scope selection');
    if (roles.pvtSupervisor === me && streams.has('PVT')) out.push('PVT Supervisor');
    if (roles.pvtTeamLead === me && streams.has('PVT')) out.push('PVT Team Lead');
    if (roles.chemicalTeamLead === me && streams.has('Chemical')) out.push('Chemistry Team Lead');
    if ((roles.reporting === me || roles.finalApproval === me) && lab) out.push('Final report');
    if (roles.qcReviewer === me && o.activities.some((a) => a.required)) out.push('QC review');
  }
  // Opens a correction on completed or issued jobs, so the holder can open those jobs (Normal Users too).
  if (!draft && roles.correctionApproval === me && (openCorrection(job) || operationComplete(job) || reportReleased(job))) out.push('Correction approval');
  // Jobs recorded before the current workflow keep the people they named.
  if (!job.operations && !draft) {
    const legacy = [job.responsibleId, job.jobResponsibleId, job.ownerId, job.report?.preparedBy, ...(job.stages || []).map((s) => s.assignedTo), ...Object.values(job.teamWork || {}).map((t) => t?.owner), ...Object.values(job.labPlan?.assignees || {})];
    if (legacy.includes(me)) out.push('Earlier workflow assignment');
  }
  // Normal Users: only jobs directly assigned to them, or jobs that now require a workflow action assigned to them
  // (for example a workbook awaiting their QC review). A duty alone does not open every job the duty covers.
  if (accessRole(me, actor.superUsers) === 'normal') {
    const direct = out.filter((r) => directReasons.includes(r));
    if (workItems([job], actor, new Date().toISOString().slice(0, 10)).actions.some((i) => i.jobId === job.id)) direct.push('Workflow action');
    return [...new Set(direct)];
  }
  // Anything My work lists for this employee on this job (actions, reviews, waiting items, coming-up duties, alerts).
  const listed = workJobIds ? workJobIds.has(job.id) : jobsInWork(workItems([job], actor, new Date().toISOString().slice(0, 10))).has(job.id);
  if (listed) out.push('Work item');
  return [...new Set(out)];
}

/** Reasons Normal Users keep: the job itself names this employee, or they hold Correction Approval for a finished job. */
const directReasons: AccessReason[] = ['Job coordinator', 'Sampling team', 'Driver', 'Laboratory assignment', 'Correction approval', 'Earlier workflow assignment'];

export const canOpenJob = (job: JobRecord, actor: Actor, workJobIds?: Set<string>) => jobAccessReasons(job, actor, workJobIds).length > 0;

/**
 * Files of a laboratory test. Workbooks are kept outside VAPS Central (owner decision, 6 Dec), so a workbook file uploaded
 * before that change opens for the Administrator only. Third-party results (owner decision, 21 Dec) open for the test's
 * owner (its internal coordinator), that team's lead, the QC reviewer, the final report's preparer and approver, and the
 * Administrator. Taking part in the job in another way (coordination, sampling, scope, another team, overview) is not enough.
 * `undefined`: the file is not a laboratory test file (sampling and final report documents keep job access).
 * The server applies the same rule before releasing any bytes (server/files.ts).
 */
export function labFileAccess(job: JobRecord, actor: Actor, fileId: string): { allowed: boolean; external: boolean } | undefined {
  const a = operationsFor(job).activities.find((x) => (x.files || []).some((f) => f.id === fileId));
  if (!a) return undefined;
  const external = !!a.external, me = actor.id;
  if (me === administratorId) return { allowed: true, external };
  const roles = actorRoles(actor);
  const named = [a.owner, roles[streamLead(a.stream)], roles.qcReviewer, roles.reporting, roles.finalApproval].includes(me);
  return { allowed: external && named && canOpenJob(job, actor), external };
}
export const labFileDenied = (external: boolean) => external
  ? 'Third-party results open only for the test’s coordinator, its team lead, the QC reviewer, the final report preparer and approver, and the Administrator (MA001).'
  : 'Workbooks are kept outside VAPS Central. This file was uploaded before that change; only the Administrator (MA001) can open it.';

/** Job IDs present anywhere in this employee's work items. */
export function jobsInWork(work: Pick<ReturnType<typeof workItems>, 'actions' | 'waiting' | 'upcoming' | 'alerts'>): Set<string> {
  return new Set([...work.actions, ...work.waiting, ...work.upcoming, ...work.alerts].map((i) => i.jobId));
}

export const noJobAccessMessage = 'You do not have a responsibility or assignment on this job, so it cannot be opened or changed from your profile.';

/** Applies a workflow command only when the employee may open the job; the command's own permission and duty checks still run. */
export function applyJobOperation(job: JobRecord, command: Command, actor: Actor, now?: string): JobRecord {
  if (!canOpenJob(job, actor)) throw Error(noJobAccessMessage);
  return applyOperation(job, command, actor, now);
}
