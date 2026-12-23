import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { inlineStorage } from './fixtures/inline-storage.mjs';
import { build } from 'esbuild';
const GS={id:'gs',name:'G-sheet.xlsx',size:1,type:'',version:1,submittedBy:'MOHSIN',submittedAt:'',status:'Available',comments:''};
const moduleURL=p=>'data:text/javascript;base64,'+Buffer.from(ts.transpileModule(inlineStorage(fs.readFileSync(p,'utf8')),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText).toString('base64');
const bundle=async entry=>{const out=await build({entryPoints:[entry],bundle:true,write:false,format:'esm',platform:'node',logLevel:'silent'});return import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));};
const {applyOperation,operationsFor,validationSequence,samplingApproved,operationComplete,finalReady,latest,pendingActions,operationMilestones,legacyDispatch}=await bundle('app/operations-model.ts');
const {initialDirectory}=await import(moduleURL('app/employee-directory.ts'));
const {defaultAuthorization,defaultResponsibilities}=await import(moduleURL('app/authorization.ts'));
const employees=initialDirectory().employees,policy=defaultAuthorization(employees.map(e=>e.id));
const actor=id=>({id,employees,policy,roles:{...defaultResponsibilities,qcReviewer:'AHAD'},teams:{PVT:['NASSER','AHAD','RANJITH'],Chemical:['NASSER','YAQEEN']}});let tick=0;const at=()=>new Date(Date.UTC(2026,9,26,10,0,tick++)).toISOString();
const fixture=()=>({id:'OM-P-26-TEST',samplingInstructions:'Collect as specified.',jobNumber:'OM-P-26-TEST',clientCode:'P',clientName:'Test client',samplingSource:'Wellhead Sampling',requiredTests:['Black Oil — Validation','Others — Water Analysis'],samples:[{id:'S1',bottle:'PDS',bottleSerial:'B1',dataComplete:true,fieldData:{sampleNature:'WHS'}},{id:'S2',bottle:'PDS',bottleSerial:'B2',dataComplete:true,fieldData:{sampleNature:'SEP'}}],stages:[],status:'Job Created',createdById:'SALIM',events:[]});
const step=(job,c,id)=>applyOperation(job,c,actor(id),at());
const dispatch=job=>step(job,{type:'dispatch',engineer:'MOHSIN',driver:'ALI'},'SALIM');
const sampling=job=>{job=step(job,{type:'data-submit',note:''},'MOHSIN');job=step(job,{type:'data-approve'},'SALIM');job=step(job,{type:'report-draft',kind:'sampling',text:'Sampling report v1',checker:'',file:GS},'MOHSIN');job=step(job,{type:'report-action',kind:'sampling',action:'submit',comments:''},'MOHSIN');return step(job,{type:'report-action',kind:'sampling',action:'approve',comments:''},'SALIM');};
/** A sampling report started before data review existed: it keeps the preparer → checker → approver path. */
const inFlight=job=>({...job,operations:{...operationsFor(job),samplingReports:[{version:1,status:'Changes Requested',text:'Started before data review',preparedBy:'MOHSIN',preparedAt:'2026-10-20T08:00:00Z',checker:'HUSSEINI',comments:'Returned earlier',snapshot:''}]}});
const scope=(job)=>step(job,{type:'scope',items:[{title:'Black Oil — Validation',sampleIds:['S1','S2'],stream:'PVT'},{title:'Others — Water Analysis',sampleIds:['S1'],stream:'Chemical'}],conditions:{pressure:'2100',pressureUnit:'psi',temperature:'90',temperatureUnit:'°C',notes:'User supplied test fixture'},reason:'Confirm original request'},'SALIM');
function execute(job){for(const original of operationsFor(job).activities.filter(a=>a.status!=='Completed')){job=step(job,{type:'schedule',id:original.id,owner:'NASSER',start:'2026-10-30',due:'2026-11-02',conditions:original.conditions,notes:'Three day work, crossing a week boundary'},original.stream==='PVT'?'SHEREIQI':'BAHRI');job=step(job,{type:'progress',id:original.id,status:'In Progress',notes:'Started'},'NASSER');job=step(job,{type:'workbook',id:original.id},'NASSER');job=step(job,{type:'lead-review',id:original.id,decision:'approve',target:'',comments:'',reviewed:true},original.stream==='PVT'?'SHEREIQI':'BAHRI');job=step(job,{type:'qc-review',id:original.id,decision:'approve',target:'',comments:'',reviewed:true},'AHAD');}return job;}
const finalFile={id:'report-file',name:'final.pdf',size:100,type:'application/pdf',version:1,submittedBy:'SHEREIQI',submittedAt:'2026-10-26T12:00:00Z',status:'Available',comments:''};
test('type-specific Validation sequences use requested PV and correct first/last steps',()=>{assert.deepEqual(validationSequence('Bottom-hole'),['Sample Transfer','Opening Pressure','Restoration','Water Check','Agitation','Charging','Flash','GC','PV','Direct Density']);assert.equal(validationSequence('Wellhead Sampling').length,9);assert.equal(validationSequence('Wellhead Sampling')[6],'GC','GC follows Flash');assert.equal(validationSequence('Separator Sampling').at(-1),'Recombination');assert.deepEqual(validationSequence('Unknown'),[]);});
test('complete two-sample, two-stream job with checking, workbooks and Wilfred approval',()=>{let j=dispatch(fixture());assert.equal(j.teamWork.sampling.owner,'MOHSIN');j=sampling(j);assert.equal(samplingApproved(j),true);assert.equal(finalReady(j),false);j=scope(j);const o=operationsFor(j);assert.equal(o.activities.filter(a=>a.sampleId==='S1'&&a.stream==='PVT').length,8);assert.equal(o.activities.filter(a=>a.sampleId==='S2').length,9);assert.match(o.activities.find(a=>a.title==='Restoration').conditions,/2100 psi; 90 °C/);j=execute(j);assert.equal(finalReady(j),true);j=step(j,{type:'report-draft',kind:'final',text:'Final job report',checker:'SHEREIQI',file:finalFile},'SHEREIQI');j=step(j,{type:'report-action',kind:'final',action:'submit',comments:''},'SHEREIQI');assert.throws(()=>step(j,{type:'report-action',kind:'final',action:'approve',comments:''},'SALIM'));j=step(j,{type:'report-action',kind:'final',action:'approve',comments:''},'WILFRED');assert.equal(operationComplete(j),true);assert.equal(operationComplete(JSON.parse(JSON.stringify(j))),true);assert.equal(j.status,'Completed');const previous=j.operations.finalReports[0];j=step(j,{type:'request-addition',title:'Additional viscosity',reason:'Review identified more work'},'SHEREIQI');assert.equal(operationComplete(j),false);assert.deepEqual(j.operations.finalReports[0],previous);assert.equal(j.operations.finalReports[0].approvedBy,'WILFRED');assert.equal(j.operations.activities.filter(a=>a.status==='Completed').length,18);j=step(j,{type:'scope',additionId:j.operations.additions[0].id,items:[{title:'Additional viscosity',sampleIds:['S2'],stream:'PVT'}],conditions:j.operations.conditions,reason:'Confirm additional work'},'SALIM');assert.equal(j.operations.activities.length,19);assert.equal(j.operations.activities[18].status,'Unassigned');});
test('unauthorized planners, inactive assignees, missing dates, and premature approval fail',()=>{let j=scope(dispatch(fixture()));const a=j.operations.activities[0];const cmd={type:'schedule',id:a.id,owner:'NASSER',start:'2026-10-30',due:'2026-11-02',conditions:'',notes:''};assert.throws(()=>step(j,cmd,'SALIM'));assert.throws(()=>step(j,cmd,'WILFRED'));assert.throws(()=>step(j,{...cmd,due:'2026-10-01'},'SHEREIQI'));assert.throws(()=>applyOperation(j,cmd,{...actor('SHEREIQI'),employees:employees.map(e=>e.id==='NASSER'?{...e,active:false}:e)},at()));assert.throws(()=>step(j,{type:'progress',id:a.id,status:'Completed',notes:''},'NASSER'));});
test('sampling corrections preserve submitted evidence and approval is version-specific',()=>{let j=inFlight(dispatch(fixture()));j=step(j,{type:'report-draft',kind:'sampling',text:'Original',checker:'HUSSEINI'},'MOHSIN');j=step(j,{type:'report-action',kind:'sampling',action:'checking',comments:''},'MOHSIN');assert.throws(()=>step(j,{type:'report-action',kind:'sampling',action:'submit',comments:''},'MOHSIN'));j=step(j,{type:'report-action',kind:'sampling',action:'return',comments:'Correct summary'},'HUSSEINI');j=step(j,{type:'report-draft',kind:'sampling',text:'Corrected',checker:'HUSSEINI'},'MOHSIN');assert.equal(j.operations.samplingReports[1].text,'Original');assert.equal(j.operations.samplingReports[2].version,3);j=step(j,{type:'report-action',kind:'sampling',action:'checking',comments:''},'MOHSIN');j=step(j,{type:'report-action',kind:'sampling',action:'submit',comments:''},'HUSSEINI');const changed={...j,samples:j.samples.map(s=>({...s,bottleSerial:s.bottleSerial+'changed'}))};assert.throws(()=>step(changed,{type:'report-action',kind:'sampling',action:'approve',comments:''},'SALIM'));j=step(j,{type:'report-action',kind:'sampling',action:'approve',comments:''},'SALIM');assert.equal(latest(j.operations.samplingReports).version,3);});
test('workbook correction retains prior versions; one completed sample never completes another',()=>{let j=scope(dispatch(fixture()));const a=j.operations.activities[0];j=step(j,{type:'schedule',id:a.id,owner:'NASSER',start:'2026-10-26',due:'2026-10-28',conditions:'',notes:''},'SHEREIQI');j=step(j,{type:'workbook',id:a.id},'NASSER');j=step(j,{type:'workbook-return',id:a.id,comments:'Fix sheet'},'SHEREIQI');j=step(j,{type:'workbook',id:a.id},'NASSER');j=step(j,{type:'lead-review',id:a.id,decision:'approve',target:'',comments:'',reviewed:true},'SHEREIQI');j=step(j,{type:'qc-review',id:a.id,decision:'approve',target:'',comments:'',reviewed:true},'AHAD');assert.equal(j.operations.activities[0].status,'Completed');assert.equal(j.operations.activities[0].files.length,2);assert.equal(j.operations.activities[0].files[0].status,'Changes Requested');assert.equal(j.operations.activities[1].status,'Unassigned');assert.equal(operationComplete(j),false);});
test('legacy report status without recorded evidence is not approval and no manager receives old assignments',()=>{const j={...fixture(),report:{reportStatus:'Completed',approvedBy:'SALIM'},labPlan:{assignees:{old:'AHAD'}}};assert.equal(samplingApproved(j),false);const o=operationsFor(j);assert.equal(o.samplingReports.length,0);assert.equal(o.activities.length,0);assert.equal(j.labPlan.assignees.old,'AHAD');});
test('legacy approved sampling closes setup without fabricating a dispatch record',()=>{const j={...fixture(),requiredTests:[],report:{reportStatus:'Completed',approvedBy:'SALIM',approvedAt:'2026-08-01T08:00:00Z'}};assert.equal(legacyDispatch(j),true);const setup=operationMilestones(j)[0];assert.equal(setup.done,true);assert.match(setup.note,/not recorded/);assert.equal(operationsFor(j).dispatchedAt,undefined);assert.equal(pendingActions(j,actor('SALIM')).some(a=>a.id==='overview'),false);assert.equal(legacyDispatch(fixture()),false);assert.equal(operationMilestones(fixture())[0].done,false);assert.equal(legacyDispatch(sampling(dispatch(fixture()))),false);});

test('checker cannot silently replace submitted evidence',()=>{
 let j=inFlight(dispatch(fixture()));
 j=step(j,{type:'report-draft',kind:'sampling',text:'Original evidence',checker:'HUSSEINI'},'MOHSIN');
 j=step(j,{type:'report-action',kind:'sampling',action:'checking',comments:''},'MOHSIN');
 j.samples=[{...j.samples[0],bottleSerial:'changed'},j.samples[1]];
 assert.throws(()=>step(j,{type:'report-action',kind:'sampling',action:'submit',comments:''},'HUSSEINI'),/evidence changed/);
});
test('additional Validation creates new steps and preserves the original execution',()=>{
 let j=scope(dispatch(fixture()));const previous=structuredClone(j.operations.activities);
 j=step(j,{type:'request-addition',title:'Black Oil — Validation',reason:'Repeat validation for new requirements'},'SHEREIQI');
 j=step(j,{type:'scope',additionId:j.operations.additions[0].id,items:[{title:'Black Oil — Validation',sampleIds:['S1'],stream:'PVT'}],conditions:j.operations.conditions,reason:'Confirm repeat'},'SALIM');
 assert.equal(j.operations.activities.length,previous.length+8);
 assert.deepEqual(j.operations.activities.slice(0,previous.length),previous);
 assert.equal(new Set(j.operations.activities.map(a=>a.id)).size,j.operations.activities.length);
});
test('dashboard queues route Chemical planning and withhold premature reporting; sample handover is not a step',()=>{
 const j=scope(dispatch(fixture()));
 assert.ok(pendingActions(j,actor('BAHRI')).some(a=>a.id==='laboratory'&&a.label==='Chemical planning'));
 assert.ok(!pendingActions(j,actor('SHEREIQI')).some(a=>a.id==='reporting'));
 assert.ok(!pendingActions(j,actor('ALI')).some(a=>a.id==='handover'));
 assert.ok(!pendingActions(j,actor('NASSER')).some(a=>a.id==='laboratory'));
 assert.throws(()=>dispatch(j),/already been dispatched/);
});

test('additional work completes a new final report approval without erasing the approved revision',()=>{
 let j=sampling(dispatch(fixture()));
 j=execute(scope(j));
 const approve=job=>{job=step(job,{type:'report-draft',kind:'final',text:'Consolidated report',checker:'SHEREIQI',file:finalFile},'SHEREIQI');job=step(job,{type:'report-action',kind:'final',action:'submit',comments:''},'SHEREIQI');return step(job,{type:'report-action',kind:'final',action:'approve',comments:''},'WILFRED');};
 j=approve(j);const original=structuredClone(j.operations.finalReports[0]);
 j=step(j,{type:'request-addition',title:'Further analysis',reason:'Client requested more work'},'SHEREIQI');
 j=step(j,{type:'scope',additionId:j.operations.additions[0].id,items:[{title:'Further analysis',sampleIds:['S2'],stream:'Chemical'}],conditions:j.operations.conditions,reason:'Confirm further analysis'},'SALIM');
 j=execute(j);j=approve(j);
 assert.equal(operationComplete(j),true);assert.deepEqual(j.operations.finalReports[0],original);
 assert.ok(latest(j.operations.finalReports).version>original.version);
 assert.equal(latest(j.operations.finalReports).approvedBy,'WILFRED');
});

// Finding of 3 Dec: the job briefing still said "Started · in progress" on a completed job.
test('the job briefing badge follows the job: not started, in progress, completed (issued or not), reopened for more work',async()=>{
 const out=await build({entryPoints:['app/job-briefing.tsx'],bundle:true,write:false,format:'esm',platform:'node',logLevel:'silent',jsx:'automatic'});
 const {briefingState}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));
 let j=dispatch(fixture());
 assert.equal(briefingState(j).label,'Not started');
 j=step(j,{type:'start-job'},'MOHSIN');assert.equal(briefingState(j).label,'Started · in progress');
 j=execute(scope(sampling(j)));
 j=step(j,{type:'report-draft',kind:'final',text:'Final job report',checker:'SHEREIQI',file:finalFile},'SHEREIQI');j=step(j,{type:'report-action',kind:'final',action:'submit',comments:''},'SHEREIQI');
 assert.equal(briefingState(j).label,'Started · in progress','submitted, not approved');
 j=step(j,{type:'report-action',kind:'final',action:'approve',comments:''},'WILFRED');
 const done=briefingState(j);assert.match(done.label,/^Completed/);assert.equal(done.tone,'st-completed');
 j=step(j,{type:'request-addition',title:'Additional viscosity',reason:'Review identified more work'},'SHEREIQI');
 assert.deepEqual(briefingState(j),{label:'Reopened · additional work',tone:'st-in-progress',line:'The job was completed and is open again for additional work.'});
});

const briefingOf=async()=>{const out=await build({entryPoints:['app/job-briefing.tsx'],bundle:true,write:false,format:'esm',platform:'node',logLevel:'silent',jsx:'automatic'});return (await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'))).briefingState;};
const approveFinal=(j,text='Final job report')=>{j=step(j,{type:'report-draft',kind:'final',text,checker:'SHEREIQI',file:finalFile},'SHEREIQI');j=step(j,{type:'report-action',kind:'final',action:'submit',comments:''},'SHEREIQI');return step(j,{type:'report-action',kind:'final',action:'approve',comments:''},'WILFRED');};
const reapprove=(j,id)=>{j=step(j,{type:'workbook',id,notes:'Corrected'},'NASSER');j=step(j,{type:'lead-review',id,decision:'approve',target:'',comments:'',reviewed:true},operationsFor(j).activities.find(a=>a.id===id).stream==='PVT'?'SHEREIQI':'BAHRI');return step(j,{type:'qc-review',id,decision:'approve',target:'',comments:'',reviewed:true},'AHAD');};
const finished=()=>{let j=dispatch(fixture());j=step(j,{type:'start-job'},'MOHSIN');return approveFinal(execute(scope(sampling(j))));};

test('the team lead reopens an approved test with a reason before the final report is issued; approvals are cancelled and kept',async()=>{
 const briefingState=await briefingOf();
 let j=finished();assert.equal(operationComplete(j),true);
 const pvt=operationsFor(j).activities.find(a=>a.stream==='PVT');const now=()=>operationsFor(j).activities.find(a=>a.id===pvt.id);
 assert.throws(()=>step(j,{type:'test-reopen',id:pvt.id,reason:'Recheck the saturation pressure.'},'BAHRI'),Error,'only the PVT Team Lead');
 assert.throws(()=>step(j,{type:'test-reopen',id:pvt.id,reason:'short'},'SHEREIQI'),/at least a sentence/);
 j=step(j,{type:'test-reopen',id:pvt.id,reason:'Recheck the saturation pressure readings.'},'SHEREIQI');
 const v=now().files.at(-1);
 assert.equal(now().status,'Changes Requested');
 assert.ok(v.leadApprovedAt&&v.qcApprovedAt,'the approvals stay on the version as the record');
 assert.equal(v.reopenedBy,'SHEREIQI');assert.equal(v.reopenReason,'Recheck the saturation pressure readings.');
 assert.equal(now().history.at(-1).action,'reopened');
 const r=latest(operationsFor(j).finalReports);assert.equal(r.status,'Changes Requested');assert.equal(r.version,2,'the approved report gets a new revision');
 assert.equal(operationComplete(j),false);assert.notEqual(j.status,'Completed');
 assert.equal(briefingState(j).label,'Reopened · correction');
 assert.match(operationsFor(j).history.at(-1).reason,/^Reopened by the team lead · .* · Recheck the saturation pressure readings\./);
 assert.throws(()=>step(j,{type:'test-reopen',id:pvt.id,reason:'Recheck the saturation pressure readings.'},'SHEREIQI'),/Only a test you have approved/);
 const {workItems}=await bundle('app/work-items.ts');const item=workItems([j],{id:'NASSER',employees,policy,roles:{...defaultResponsibilities,qcReviewer:'AHAD'}},'2026-10-27').actions.find(a=>a.kind==='returned');
 assert.deepEqual({by:item.from,label:item.fromLabel,comment:item.comment},{by:'SHEREIQI',label:'Reopened by',comment:'Recheck the saturation pressure readings.'},'the engineer sees why the test came back');
 // Corrected and approved again: a new version goes through team lead and QC.
 j=reapprove(j,pvt.id);assert.equal(now().status,'Completed');assert.equal(now().files.length,v.version+1);
 j=approveFinal(j,'Final job report v2');assert.equal(operationComplete(j),true);
 // After the report is issued the lead can no longer reopen: MA001 opens a Correction/Revision.
 j=step(j,{type:'report-issue'},'SALIM');
 assert.throws(()=>step(j,{type:'test-reopen',id:pvt.id,reason:'Recheck the saturation pressure readings.'},'SHEREIQI'),/Ask the Correction Approval holder or the Administrator \(MA001\) to open a Correction\/Revision/);
});

test('MA001 opens a Correction/Revision on an issued job: reason, changes, reopened tests, a new report revision; closed once the tests are approved again',async()=>{
 const briefingState=await briefingOf();const {workItems}=await bundle('app/work-items.ts');
 let j=step(finished(),{type:'report-issue'},'SALIM');
 const [pvt,chem]=['PVT','Chemical'].map(s=>operationsFor(j).activities.find(a=>a.stream===s));const act=id=>operationsFor(j).activities.find(a=>a.id===id);
 const open={type:'correction-open',reason:'The client found a unit error in the PVT table.',changes:'Correct the units in the PVT results and issue revision 2.',testIds:[pvt.id]};
 assert.throws(()=>step(j,open,'SALIM'),/Only the Correction Approval holder or the Administrator \(MA001\)/);
 assert.throws(()=>step(j,{...open,reason:' '},'MA001'),/Reason is required/);
 assert.throws(()=>step(dispatch(fixture()),open,'MA001'),/completed job or after the final report is issued/);
 j=step(j,open,'MA001');
 const c=operationsFor(j).corrections[0];
 assert.deepEqual({id:c.id,status:c.status,testIds:c.testIds,openedBy:c.openedBy},{id:'COR-1',status:'Open',testIds:[pvt.id],openedBy:'MA001'});
 assert.equal(act(pvt.id).status,'Changes Requested');assert.equal(act(pvt.id).history.at(-1).action,'correction');
 assert.equal(act(chem.id).status,'Completed','tests not chosen stay completed');
 const r=latest(operationsFor(j).finalReports);assert.equal(r.status,'Changes Requested');assert.equal(r.issuedAt,undefined);
 assert.match(r.comments,/^COR-1 \(Correction\/Revision\): Correct the units/);
 assert.equal(operationsFor(j).finalReports.filter(x=>x.issuedAt).length,1,'the issued version stays in the record');
 assert.deepEqual(briefingState(j),{label:'Correction open · COR-1',tone:'st-in-progress',line:'Correction/Revision open: The client found a unit error in the PVT table.'});
 assert.notEqual(j.status,'Completed');assert.equal(operationComplete(j),false);
 assert.throws(()=>step(j,{...open,testIds:[]},'MA001'),/COR-1 is still open/);
 assert.throws(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'Done'},'MA001'),/QC approved again first/);
 const ma=()=>workItems([j],{id:'MA001',employees,policy,roles:{...defaultResponsibilities,qcReviewer:'AHAD'}},'2026-10-27');
 assert.ok(ma().waiting.some(w=>/^COR-1 · 1 test\(s\) being corrected or approved again$/.test(w.what)));
 // While the correction is open, another test is reopened only after MA001 approves the team lead's request.
 const why='Check the water analysis units as well.',ask={type:'correction-request',kind:'reopen',activityId:chem.id,reason:why};
 assert.throws(()=>step(j,{type:'test-reopen',id:chem.id,reason:why},'BAHRI'),/COR-1 is open and this test is not part of it/);
 assert.throws(()=>step(j,ask,'SHEREIQI'),Error,'only that test\'s team lead asks');
 j=step(j,ask,'BAHRI');assert.equal(act(chem.id).status,'Completed','nothing changes until it is approved');
 assert.throws(()=>step(j,ask,'BAHRI'),/already waiting for the Administrator/);
 assert.ok(ma().actions.some(a=>a.button==='Decide the request'&&a.comment===why));
 assert.throws(()=>step(j,{type:'correction-decide',requestId:'COR-1-R1',decision:'approve',comments:''},'WILFRED'),/Only the Administrator \(MA001\)/,'not the Correction Approval holder');
 assert.throws(()=>step(j,{type:'correction-decide',requestId:'COR-1-R1',decision:'decline',comments:' '},'MA001'),/Reason for declining is required/);
 const declined=step(j,{type:'correction-decide',requestId:'COR-1-R1',decision:'decline',comments:'Units are correct there.'},'MA001');
 assert.equal(operationsFor(declined).activities.find(a=>a.id===chem.id).status,'Completed');
 assert.throws(()=>step(declined,{type:'test-reopen',id:chem.id,reason:why},'BAHRI'),/not part of it/);
 j=step(j,{type:'correction-decide',requestId:'COR-1-R1',decision:'approve',comments:''},'MA001');
 assert.equal(act(chem.id).status,'Changes Requested');assert.deepEqual(operationsFor(j).corrections[0].testIds,[pvt.id,chem.id]);
 assert.throws(()=>step(j,{type:'correction-decide',requestId:'COR-1-R1',decision:'approve',comments:''},'MA001'),/already decided/);
 j=reapprove(j,pvt.id);
 assert.throws(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'Done'},'MA001'),/QC approved again first: Others — Water Analysis/);
 j=reapprove(j,chem.id);
 // The corrected work is approved; the revised final report is not yet.
 assert.throws(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'Done'},'MA001'),/revised final report must be approved before COR-1 is closed \(version 2 is Changes Requested\)/);
 assert.ok(ma().waiting.some(w=>w.what==='COR-1 · final report revision v2 to be approved'));
 assert.ok(!ma().actions.some(a=>a.button==='Close COR-1'));
 j=approveFinal(j,'Final job report v2');
 // Approved is not enough: the revision must be recorded as issued, which is possible while the correction is open.
 assert.throws(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'Done'},'MA001'),/Record that final report version \d+ was issued to the client before COR-1 is closed/);
 assert.ok(!ma().actions.some(a=>a.button==='Close COR-1'));assert.ok(ma().waiting.some(w=>/^COR-1 · final report revision v\d+ to be issued to the client$/.test(w.what)));
 assert.ok(workItems([j],{id:'SALIM',employees,policy,roles:{...defaultResponsibilities,qcReviewer:'AHAD'}},'2026-10-27').actions.some(a=>a.button==='Record report issued'),'the coordinator is asked to record it');
 j=step(j,{type:'report-issue'},'SALIM');
 assert.ok(ma().actions.some(a=>a.button==='Close COR-1'),'MA001 opened it, so MA001 is asked to close it');
 j=step(j,{type:'correction-close',id:'COR-1',outcome:'Units corrected; revision 2 approved.'},'MA001');
 assert.equal(operationsFor(j).corrections[0].status,'Closed');assert.equal(operationsFor(j).corrections[0].closedBy,'MA001');
 assert.throws(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'again'},'MA001'),/already closed/);
 // A report-only correction reopens no test.
 const approvedV=latest(operationsFor(j).finalReports).version;assert.equal(latest(operationsFor(j).finalReports).status,'Approved');
 j=step(j,{type:'correction-open',reason:'Typo in the client address.',changes:'Correct the address on the report.',testIds:[]},'MA001');
 assert.equal(operationsFor(j).corrections[1].id,'COR-2');assert.equal(act(pvt.id).status,'Completed');
 const pending=latest(operationsFor(j).finalReports);assert.equal(pending.status,'Changes Requested');assert.equal(pending.version,approvedV+1,'the approved revision gets a new one');assert.equal(pending.comments,'COR-2 (Correction/Revision): Correct the address on the report.');
 j=step(approveFinal(j,'Final job report v3'),{type:'report-issue'},'SALIM');
 j=step(j,{type:'correction-close',id:'COR-2',outcome:'Address corrected.'},'MA001');
 assert.ok(operationsFor(j).history.some(h=>/^COR-2 closed · Address corrected\./.test(h.reason)));
});

test('a report revision already open for additional work also carries the correction note',()=>{
 let j=step(finished(),{type:'report-issue'},'SALIM');
 j=step(j,{type:'request-addition',title:'Additional viscosity',reason:'Client asked for viscosity'},'SHEREIQI');
 assert.equal(latest(operationsFor(j).finalReports).status,'Changes Requested');
 j=step(j,{type:'correction-open',reason:'Wrong well name on the report.',changes:'Correct the well name.',testIds:[]},'MA001');
 const r=latest(operationsFor(j).finalReports);
 assert.equal(r.version,2,'no extra revision');
 assert.match(r.comments,/^Additional work or workbook correction requires a new report revision\. · COR-1 \(Correction\/Revision\): Correct the well name\.$/);
});

test('a third-party test reopened by a correction goes back through its coordinator: corrected results, team lead, QC',()=>{
 let j=step(finished(),{type:'report-issue'},'SALIM');
 const chem=operationsFor(j).activities.find(a=>a.stream==='Chemical');const act=()=>operationsFor(j).activities.find(a=>a.id===chem.id);
 const ext={provider:'Intertek',notes:'',expectedReturn:'',sentOn:'2026-10-28',sentAt:'2026-10-28T08:00:00Z',sentBy:'NASSER',receivedOn:'2026-10-30',receivedAt:'2026-10-30T08:00:00Z',receivedBy:'NASSER'};
 j={...j,operations:{...operationsFor(j),activities:operationsFor(j).activities.map(a=>a.id===chem.id?{...a,external:ext}:a)}};
 j=step(j,{type:'correction-open',reason:'Intertek reissued the water analysis.',changes:'Record the reissued Intertek results.',testIds:[chem.id]},'MA001');
 assert.equal(act().status,'Changes Requested');
 assert.throws(()=>step(j,{type:'external-submit',id:chem.id,notes:''},'NASSER'),/Record the corrected results first/);
 j=step(j,{type:'external-results',id:chem.id,receivedOn:'2026-11-05',notes:'Reissued report',file:{id:'ext-2',name:'intertek-rev1.pdf',size:10,type:'application/pdf'}},'NASSER');
 j=step(j,{type:'external-submit',id:chem.id,notes:''},'NASSER');
 assert.throws(()=>step(j,{type:'lead-review',id:chem.id,decision:'approve',target:'',comments:''},'BAHRI'),/I confirm that I reviewed the returned results/);
 j=step(j,{type:'lead-review',id:chem.id,decision:'approve',target:'',comments:'',reviewed:true},'BAHRI');
 j=step(j,{type:'qc-review',id:chem.id,decision:'approve',target:'',comments:'',reviewed:true},'AHAD');
 assert.equal(act().status,'Completed');assert.equal(act().files.at(-1).name,'intertek-rev1.pdf');
 j=step(approveFinal(j,'Final job report v2'),{type:'report-issue'},'SALIM');
 j=step(j,{type:'correction-close',id:'COR-1',outcome:'Reissued Intertek results recorded.'},'MA001');
 assert.equal(operationsFor(j).corrections[0].status,'Closed');
});

test('review fixes: a revision approved after the client approval still has to be issued; the badge and report step show the correction',async()=>{
 const briefingState=await briefingOf();const {jobFlow}=await bundle('app/job-flow.ts');const {issuePending,issuedByRecord}=await bundle('app/operations-model.ts');
 const roles={...defaultResponsibilities,qcReviewer:'AHAD'};
 let j=step(finished(),{type:'report-issue'},'SALIM');
 j=step(j,{type:'client-disposal',note:'Client approved'},'SALIM');
 assert.equal(issuePending(j),false);
 // Report-only correction: the report step is a revision, not a reviewer's return.
 j=step(j,{type:'correction-open',reason:'Wrong well name on the report.',changes:'Correct the well name.',testIds:[]},'MA001');
 const report=jobFlow(j,roles).sections.find(x=>x.id==='report');
 const flow=jobFlow(j,roles);assert.ok(!report.groups.flatMap(g=>g.steps).some(x=>x.correction),'not shown as returned for correction');assert.equal(flow.correction,false,'the job is not marked Correction needed');
 assert.ok(report.notes.some(n=>/A revised report is required for the correction\./.test(n)));
 j=approveFinal(j,'Final job report v2');
 assert.equal(issuedByRecord(j),false,'the client approval was recorded before this revision');
 assert.equal(issuePending(j),true,'the revision must be issued');
 assert.equal(briefingState(j).label,'Correction open · COR-1','still open until it is closed');
 // The client approval recorded for the earlier version does not count as issuing the revision.
 assert.throws(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'Well name corrected.'},'MA001'),/was issued to the client before COR-1 is closed/);
 j=step(j,{type:'report-issue'},'SALIM');assert.equal(issuePending(j),false);
 j=step(j,{type:'correction-close',id:'COR-1',outcome:'Well name corrected.'},'MA001');
 assert.equal(briefingState(j).label,'In follow-up','the job still holds a cylinder');assert.match(briefingState(j).line,/Release of the cylinders/);
});

test('review fixes: an older job whose client approval was recorded without an issue step counts as issued for reopening',()=>{
 let j=finished();j={...j,operations:{...operationsFor(j),clientDisposal:{by:'SALIM',at:'2026-10-27T09:00:00Z'}}};
 const pvt=operationsFor(j).activities.find(a=>a.stream==='PVT');
 assert.throws(()=>step(j,{type:'test-reopen',id:pvt.id,reason:'Recheck the saturation pressure readings.'},'SHEREIQI'),/Ask the Correction Approval holder or the Administrator \(MA001\)/);
 assert.doesNotThrow(()=>step(j,{type:'correction-open',reason:'Client query.',changes:'Revise the report.',testIds:[pvt.id]},'MA001'));
});

test('review fixes: a reopened third-party test cannot be resubmitted with the rejected results; the badge stays on the correction',async()=>{
 const briefingState=await briefingOf();
 let j=finished();
 const chem=operationsFor(j).activities.find(a=>a.stream==='Chemical');
 const ext={provider:'Intertek',notes:'',expectedReturn:'',sentOn:'2026-10-28',sentAt:'2026-10-28T08:00:00Z',sentBy:'NASSER',receivedOn:'2026-10-30',receivedAt:'2026-10-30T08:00:00Z',receivedBy:'NASSER'};
 j={...j,operations:{...operationsFor(j),activities:operationsFor(j).activities.map(a=>a.id===chem.id?{...a,external:ext}:a)}};
 j=step(j,{type:'test-reopen',id:chem.id,reason:'Intertek units do not match the request.'},'BAHRI');
 j=step(j,{type:'progress',id:chem.id,status:'In Progress',notes:''},'NASSER');
 assert.throws(()=>step(j,{type:'external-submit',id:chem.id,notes:''},'NASSER'),/Record the corrected results first/);
 j=step(j,{type:'external-results',id:chem.id,receivedOn:'2026-11-05',notes:'Corrected units',file:{id:'ext-3',name:'intertek-rev2.pdf',size:10,type:'application/pdf'}},'NASSER');
 j=step(j,{type:'external-submit',id:chem.id,notes:''},'NASSER');
 assert.equal(briefingState(j).label,'Reopened · correction','the label holds after the test is marked done again');
});

test('Correction Approval: its holder opens and closes corrections, also as a Normal User, and can open finished jobs only',async()=>{
 const {jobAccessReasons}=await bundle('app/job-access.ts');const {workItems}=await bundle('app/work-items.ts');
 const {readResponsibilities}=await bundle('app/authorization.ts');
 assert.equal(readResponsibilities(JSON.stringify({scopeSelector:'SALIM'})).correctionApproval,'WILFRED','settings saved before this duty existed');
 const holderActor=(superUsers)=>({id:'YAQEEN',employees,policy,superUsers,roles:{...defaultResponsibilities,qcReviewer:'AHAD',correctionApproval:'YAQEEN'}});
 const normal=holderActor([]);
 const running=step(dispatch(fixture()),{type:'start-job'},'MOHSIN');
 assert.deepEqual(jobAccessReasons(running,normal),[],'an unfinished job stays closed to the holder');
 let j=step(finished(),{type:'report-issue'},'SALIM');
 assert.deepEqual(jobAccessReasons(j,normal),['Correction approval']);
 const open={type:'correction-open',reason:'Client query on the report.',changes:'Revise the report.',testIds:[]};
 assert.throws(()=>step(j,open,'YAQEEN'),/Only the Correction Approval holder/,'without the duty');
 j=applyOperation(j,open,normal,'2026-10-28T08:00:00Z');assert.equal(operationsFor(j).corrections[0].openedBy,'YAQEEN');
 j=step(approveFinal(j,'Final job report v2'),{type:'report-issue'},'SALIM');
 assert.ok(workItems([j],normal,'2026-10-29').actions.some(a=>a.button==='Close COR-1'));
 assert.ok(!workItems([j],{...normal,id:'MA001'},'2026-10-29').actions.some(a=>a.button==='Close COR-1'),'not duplicated to MA001');
 assert.doesNotThrow(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'Revised.'},'MA001'),'MA001 can always intervene');
 j=applyOperation(j,{type:'correction-close',id:'COR-1',outcome:'Revised.'},normal,'2026-10-29T08:00:00Z');
 assert.equal(operationsFor(j).corrections[0].closedBy,'YAQEEN');
});

test('while a correction is open, no command adds laboratory work without MA001; one approval covers one addition',()=>{
 let j=step(finished(),{type:'report-issue'},'SALIM');
 j=step(j,{type:'request-addition',title:'Density',reason:'Asked before the correction'},'SHEREIQI');
 const before=operationsFor(j).additions.at(-1);
 j=step(j,{type:'correction-open',reason:'Client query on the report.',changes:'Revise the report.',testIds:[]},'WILFRED');
 const blocked=/COR-1 is open on this job\. Ask the Administrator \(MA001\) to approve the added work first/,s=j.samples[0].id;
 const add={type:'request-addition',title:'Viscosity',reason:'Needed for the correction'};
 const confirm=(id,title)=>({type:'scope',additionId:id,items:[{title,sampleIds:[s],stream:'PVT'}],conditions:operationsFor(j).conditions,reason:'Confirmed'});
 assert.throws(()=>step(j,add,'SHEREIQI'),blocked);
 assert.throws(()=>step(j,{type:'add-validation',sampleIds:[s],steps:[],reason:'Needed for the correction'},'SALIM'),blocked);
 assert.throws(()=>step(j,{type:'lab-scope',action:'release',samples:[],conditions:operationsFor(j).conditions,reason:'More tests'},'SALIM'),blocked);
 assert.throws(()=>step(j,confirm(before.id,'Density'),'SALIM'),blocked,'nor confirming a request made before it');
 j=step(j,{type:'correction-request',kind:'work',what:'Viscosity on one sample',reason:'Needed to answer the client.'},'SHEREIQI');
 assert.throws(()=>step(j,add,'SHEREIQI'),blocked,'a request is not an approval');
 assert.throws(()=>step(j,{type:'correction-close',id:'COR-1',outcome:'Done'},'WILFRED'),/must decide 1 request\(s\) first: Viscosity on one sample/);
 j=step(j,{type:'correction-decide',requestId:'COR-1-R1',decision:'approve',comments:''},'MA001');
 const two={type:'request-addition',title:'',reason:'',requests:['Viscosity','Density'].map(title=>({title,reason:'Needed',destination:'PVT'}))};
 assert.throws(()=>step(j,two,'SHEREIQI'),/One approval covers one additional-work request/);
 j=step(j,add,'SHEREIQI');
 assert.equal(operationsFor(j).corrections[0].requests[0].added,'Viscosity','the record shows what the approval was used for');
 assert.throws(()=>step(j,{...add,title:'Another'},'SHEREIQI'),blocked,'one approval, one addition');
 const added=operationsFor(j).additions.at(-1);
 assert.doesNotThrow(()=>step(j,confirm(added.id,'Viscosity'),'SALIM'),'the approved addition is confirmed as usual');
});

test('Validation steps while a correction is open: a request made before it needs approval, one approved during it does not',()=>{
 let j=step(finished(),{type:'report-issue'},'SALIM');const s=j.samples[0].id;
 const ask={type:'add-validation',sampleIds:[s],steps:[],reason:'Client asked for Validation'};
 const open={type:'correction-open',reason:'Client query on the report.',changes:'Revise the report.',testIds:[]};
 const plan=id=>({type:'validation-plan',scopeId:id,steps:[{title:'Opening Pressure'}],reason:''});
 const at=(job,c,id,t)=>applyOperation(job,c,{id,employees,policy,roles:{...defaultResponsibilities,qcReviewer:'AHAD'}},t);
 const requestOf=job=>operationsFor(job).scope.find(r=>r.validationRequest).id;
 // Requested before the correction.
 let before=at(j,ask,'SALIM','2026-10-28T08:00:00Z');before=at(before,open,'WILFRED','2026-10-28T09:00:00Z');
 assert.throws(()=>at(before,plan(requestOf(before)),'SHEREIQI','2026-10-28T10:00:00Z'),/Ask the Administrator \(MA001\) to approve the added work first/);
 // Requested during it, with an approval: the lead plans the steps as usual.
 let during=at(j,open,'WILFRED','2026-10-28T09:00:00Z');
 during=at(during,{type:'correction-request',kind:'work',what:'Validation',reason:'Needed to answer the client.'},'SALIM','2026-10-28T09:10:00Z');
 during=at(during,{type:'correction-decide',requestId:'COR-1-R1',decision:'approve',comments:''},'MA001','2026-10-28T09:20:00Z');
 during=at(during,ask,'SALIM','2026-10-28T09:30:00Z');
 during=at(during,plan(requestOf(during)),'SHEREIQI','2026-10-28T10:00:00Z');
 assert.ok(operationsFor(during).activities.some(a=>a.title==='Opening Pressure'));
});
