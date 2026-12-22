import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const GS={id:'gs',name:'G-sheet.xlsx',size:1,type:'',version:1,submittedBy:'MOHSIN',submittedAt:'',status:'Available',comments:''};
const bundle=async entry=>{const out=await build({entryPoints:[entry],bundle:true,write:false,format:'esm',platform:'node',logLevel:'silent'});return import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));};
const store=new Map();globalThis.window={localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,String(v))}};globalThis.localStorage=window.localStorage;
const {applyOperation,pendingActions,finalReady,qcPending,labStatus,teamMismatch,operationsFor,operationComplete,samplingApproved}=await bundle('app/operations-model.ts');
const {defaultAuthorization,defaultResponsibilities,readResponsibilities}=await bundle('app/authorization.ts');
const {initialDirectory}=await bundle('app/employee-directory.ts');
const {readLabTeams}=await bundle('app/lab-teams.ts');

const employees=initialDirectory().employees,policy=defaultAuthorization(employees.map(e=>e.id));
const routing={'Black Oil — DL':'PVT','Others — Water Analysis':'Chemical','Specialised Analysis — SARA':'Both'};
const roles={...defaultResponsibilities,qcReviewer:'RANJITH'};
const teams={PVT:['NASSER','AHAD'],Chemical:['YAQEEN']};
const actor=(id,extra={})=>({id,employees,policy,roles,routing,teams,...extra});
let tick=0;const at=()=>new Date(Date.UTC(2026,9,30,8,0,tick++)).toISOString();
const step=(job,c,id,extra)=>applyOperation(job,c,actor(id,extra),at());
const s=(id,extra={})=>({id,bottle:'PDS',bottleSerial:'B-'+id,dataComplete:true,fieldData:{sampleNature:'WHS'},...extra});
const base=()=>({id:'OM-P-26-301',jobNumber:'OM-P-26-301',clientCode:'P',clientName:'Test',fieldArea:'F',well:'W',samplingSource:'Wellhead Sampling',samplingInstructions:'Collect four samples.',status:'Draft',createdById:'SALIM',stages:[],events:[],
 samples:[s('1.01'),s('1.02',{containerType:'Glass container',containerId:'G-07',bottle:'',bottleSerial:''}),s('1.03'),s('1.04')]});
const entry=(sampleId,destination,pvtTests=[],chemicalTests=[],more={})=>({sampleId,destination,pvtTests,chemicalTests,notes:'Run at reservoir temperature.',excluded:false,exclusionReason:'',fluidType:'Black Oil',...more});
const conditions={pressure:'2100',pressureUnit:'psi',temperature:'88',temperatureUnit:'°C',notes:''};
function released(){
 let j=step(base(),{type:'dispatch',engineer:'MOHSIN',driver:'ALI'},'SALIM');
 j=step(j,{type:'data-submit',note:''},'MOHSIN');j=step(j,{type:'data-approve'},'SALIM');
 j=step(j,{type:'report-draft',kind:'sampling',text:'Summary',checker:'',file:GS},'MOHSIN');j=step(j,{type:'report-action',kind:'sampling',action:'submit',comments:''},'MOHSIN');j=step(j,{type:'report-action',kind:'sampling',action:'approve',comments:''},'SALIM');
 return step(j,{type:'lab-scope',action:'release',conditions,reason:'',samples:[entry('1.01','PVT',['Black Oil — DL']),entry('1.02','Chemical',[],['Others — Water Analysis']),entry('1.03','Both',['Specialised Analysis — SARA'],['Specialised Analysis — SARA']),entry('1.04','PVT',[],[],{excluded:true,exclusionReason:'Leaked'})]},'SALIM');
}
const act=(j,sample,stream)=>operationsFor(j).activities.find(a=>a.sampleId===sample&&a.stream===stream);
const assign=(j,a,owner,by,extra)=>step(j,{type:'schedule',id:a.id,owner,start:'2026-11-01',due:'2026-11-03',conditions:'',notes:'Use the calibrated cell.'},by,extra);
const file=n=>({id:'f'+n+Math.random(),name:`workbook-${n}.xlsx`,size:100,type:'application/vnd.ms-excel'});
const submit=(j,a,owner)=>step(j,{type:'workbook',id:a.id,notes:'Done'},owner);
const approve=(j,a,lead)=>step(j,{type:'lead-review',id:a.id,decision:'approve',target:'',comments:'',reviewed:true},lead);
const qc=(j,a)=>step(j,{type:'qc-review',id:a.id,decision:'approve',target:'',comments:'',reviewed:true},'RANJITH');

test('released scope routes PVT, Chemical and Both to separate items; excluded samples create no work',()=>{
 const j=released();const o=operationsFor(j);
 assert.deepEqual(o.activities.map(a=>[a.sampleId,a.stream,a.title]),[['1.01','PVT','Black Oil — DL'],['1.02','Chemical','Others — Water Analysis'],['1.03','PVT','Specialised Analysis — SARA'],['1.03','Chemical','Specialised Analysis — SARA']]);
 assert.equal(o.activities.some(a=>a.sampleId==='1.04'),false);
 assert.equal(act(j,'1.03','PVT').linkId,act(j,'1.03','Chemical').linkId);
 assert.ok(pendingActions(j,actor('SHEREIQI')).some(a=>a.label==='PVT planning'));assert.ok(pendingActions(j,actor('BAHRI')).some(a=>a.label==='Chemical planning'));
 assert.equal(pendingActions(j,actor('WILFRED')).some(a=>/planning/.test(a.label)),false,'the supervisor gets no team-lead actions');
 assert.equal(o.labScopes[0].routing['Black Oil — DL'],'PVT','routing snapshot kept');
});

test('team leads assign their own stream to any eligible employee; assigning grants no permission; history is kept',()=>{
 let j=released();const pvt=act(j,'1.01','PVT'),chem=act(j,'1.02','Chemical');
 assert.throws(()=>assign(j,pvt,'NASSER','BAHRI'),/not assigned/);
 assert.throws(()=>assign(j,chem,'YAQEEN','SHEREIQI'),/not assigned/);
 assert.equal(assign(j,pvt,'YAQEEN','SHEREIQI').operations.activities.find(a=>a.id===pvt.id).owner,'YAQEEN','cross-department assignment is valid');
 assert.doesNotThrow(()=>assign(j,pvt,'NASSER','SHEREIQI',{teams:null}),'team lists only order the picker');
 // Owner decision D5 (7–8 Dec): management (MA001) and drivers are not given laboratory work; the server refuses them.
 assert.throws(()=>assign(j,pvt,'HUMAID','SHEREIQI'),/not on the Eligible for assignment list/);
 assert.throws(()=>assign(j,pvt,'MA001','SHEREIQI'),/not on the Eligible for assignment list/);
 const otherJob=assign(j,pvt,'HUSSEINI','SHEREIQI');
 assert.equal(step(otherJob,{type:'progress',id:pvt.id,status:'In Progress',notes:'Started'},'HUSSEINI').operations.activities.find(a=>a.id===pvt.id).status,'In Progress','the assignee acts on their own task through the assignment');
 assert.throws(()=>step(otherJob,{type:'lead-review',id:pvt.id,decision:'approve',target:'',comments:'',reviewed:true},'HUSSEINI'),/not assigned/,'assignment never grants review rights');
 assert.throws(()=>assign(j,pvt,'NASSER','WILFRED'),/not assigned/,'the PVT Supervisor cannot assign');
 j=assign(j,pvt,'NASSER','SHEREIQI');j=step(j,{type:'progress',id:pvt.id,status:'In Progress',notes:'Half done'},'NASSER');
 j=assign(j,act(j,'1.01','PVT'),'AHAD','SHEREIQI');
 const a=act(j,'1.01','PVT');assert.equal(a.owner,'AHAD');assert.equal(a.status,'In Progress','progress is not discarded');
 assert.deepEqual(a.history.map(h=>[h.action,h.from||'',h.to]),[['assigned','','NASSER'],['started','',undefined],['update','',undefined],['reassigned','NASSER','AHAD']],'the start and a progress update are kept in the history');
 assert.equal(teamMismatch(a,{PVT:['NASSER'],Chemical:[]},undefined,employees),false,'an assignment outside the configured team is valid');
 assert.equal(teamMismatch(a,null,undefined,employees.map(e=>e.id==='AHAD'?{...e,active:false}:e)),true,'an inactive assignee is flagged, not changed');
});

test('employee submits; self-completion is refused; lead returns with specific comments; versions are kept',()=>{
 let j=released();const a0=act(j,'1.01','PVT');j=assign(j,a0,'NASSER','SHEREIQI');
 assert.throws(()=>step(j,{type:'progress',id:a0.id,status:'Completed',notes:''},'NASSER'),/completed by QC approval/);
 assert.throws(()=>submit(j,a0,'AHAD'),/not assigned/,'only the assignee submits');
 j=submit(j,a0,'NASSER');assert.equal(labStatus(act(j,'1.01','PVT')),'Under team-lead review');
 assert.throws(()=>submit(j,a0,'NASSER'),/under review/,'a submitted workbook cannot be replaced');
 assert.throws(()=>step(j,{type:'progress',id:a0.id,status:'In Progress',notes:'edit'},'NASSER'),/under review/);
 assert.throws(()=>step(j,{type:'lead-review',id:a0.id,decision:'return',target:'',comments:'Fix the density calculation please.'},'SHEREIQI'),/Affected sheet/);
 assert.throws(()=>step(j,{type:'lead-review',id:a0.id,decision:'return',target:'Sheet Results',comments:'Fix'},'SHEREIQI'),/at least a sentence/);
 assert.throws(()=>step(j,{type:'lead-review',id:a0.id,decision:'approve',target:'',comments:'',reviewed:true},'BAHRI'),/not assigned/);
 j=step(j,{type:'lead-review',id:a0.id,decision:'return',target:'workbook-1.xlsx · sheet Results row 12',comments:'Recalculate the density with the corrected volume.'},'SHEREIQI');
 let a=act(j,'1.01','PVT');assert.equal(labStatus(a),'Returned');assert.equal(a.files[0].target,'workbook-1.xlsx · sheet Results row 12');
 assert.ok(pendingActions(j,actor('NASSER')).some(p=>p.label==='Returned tests'));
 j=submit(j,a,'NASSER');a=act(j,'1.01','PVT');assert.equal(a.files.length,2);assert.equal(a.files[0].status,'Changes Requested','earlier version and comment kept');
});

test('QC needs team-lead approval and a valid reviewer, records the exact version, and returns to the team lead',()=>{
 let j=released();const a0=act(j,'1.01','PVT');j=submit(assign(j,a0,'NASSER','SHEREIQI'),a0,'NASSER');
 assert.throws(()=>qc(j,a0),/Only team-lead-approved/);
 j=approve(j,a0,'SHEREIQI');assert.equal(labStatus(act(j,'1.01','PVT')),'Awaiting QC');
 assert.throws(()=>step(j,{type:'qc-review',id:a0.id,decision:'approve',target:'',comments:'',reviewed:true},'RANJITH',{roles:{...roles,qcReviewer:''}}),/QC review is not configured/);
 // An inactive QC holder is treated as unassigned: nobody can approve in their place.
 assert.throws(()=>step(j,{type:'qc-review',id:a0.id,decision:'approve',target:'',comments:'',reviewed:true},'SHEREIQI',{employees:employees.map(e=>e.id==='RANJITH'?{...e,active:false}:e)}),/QC review is not configured/);
 assert.throws(()=>step(j,{type:'qc-review',id:a0.id,decision:'approve',target:'',comments:'',reviewed:true},'RANJITH',{policy:{...policy,analysis:policy.analysis.filter(id=>id!=='RANJITH')}}),/not assigned/,'QC holder without lab permission cannot approve');
 assert.throws(()=>step(j,{type:'qc-review',id:a0.id,decision:'approve',target:'',comments:'',reviewed:true},'SHEREIQI'),/not assigned/,'a team lead cannot QC approve');
 assert.ok(pendingActions(j,actor('RANJITH')).some(p=>p.label==='QC review'));
 assert.ok(!pendingActions(j,actor('SHEREIQI',{roles:{...roles,qcReviewer:''}})).some(p=>p.label==='QC not configured'),'a missing QC reviewer is a blocker shown in My work, not a team-lead action');
 const back=step(j,{type:'qc-review',id:a0.id,decision:'return',target:'Sheet Results',comments:'Units for density are missing in the summary.'},'RANJITH');
 let a=act(back,'1.01','PVT');assert.equal(a.status,'QC Returned');assert.equal(labStatus(a),'Under team-lead review');assert.ok(pendingActions(back,actor('SHEREIQI')).some(p=>p.label==='PVT QC returns'));
 assert.throws(()=>approve(back,a,'SHEREIQI'),/Return it to the employee/);
 let k=step(back,{type:'lead-review',id:a.id,decision:'return',target:'Sheet Results',comments:'Add density units as QC requested.'},'SHEREIQI');
 k=submit(k,act(k,'1.01','PVT'),'NASSER');assert.equal(act(k,'1.01','PVT').status,'Workbook Submitted','corrected work passes team-lead review again');
 k=qc(approve(k,act(k,'1.01','PVT'),'SHEREIQI'),act(k,'1.01','PVT'));
 a=act(k,'1.01','PVT');assert.equal(a.status,'Completed');assert.equal(a.files.length,2);assert.equal(a.files[1].qcApprovedBy,'RANJITH');assert.equal(a.files[0].qcApprovedBy,undefined,'approval is tied to version 2');
 assert.deepEqual(a.history.map(h=>h.action),['assigned','submitted','lead-approved','qc-returned','lead-returned','submitted','lead-approved','qc-approved']);
});

test('final reporting waits for every QC approval; Ahmed prepares and Wilfred approves separately',()=>{
 let j=released();
 const all=()=>operationsFor(j).activities;
 for(const a of all()){const lead=a.stream==='PVT'?'SHEREIQI':'BAHRI',owner=a.stream==='PVT'?'NASSER':'YAQEEN';j=submit(assign(j,a,owner,lead),a,owner);j=approve(j,a,lead);}
 assert.equal(qcPending(j),true);assert.equal(finalReady(j),false);
 const file={id:'final',name:'final.pdf',size:10,type:'application/pdf',version:1,submittedBy:'SHEREIQI',submittedAt:at(),status:'Available',comments:''};
 let d=step(j,{type:'report-draft',kind:'final',text:'Final',checker:'SHEREIQI',file},'SHEREIQI');
 assert.throws(()=>step(d,{type:'report-action',kind:'final',action:'submit',comments:''},'SHEREIQI'),/4 required test\(s\) are not yet QC approved/);
 for(const a of all())j=qc(j,a);
 assert.equal(finalReady(j),true);
 assert.throws(()=>step(j,{type:'report-draft',kind:'final',text:'Final',checker:'',file},'WILFRED'),/not assigned/,'Wilfred does not prepare');
 j=step(j,{type:'report-draft',kind:'final',text:'Final',checker:'SHEREIQI',file},'SHEREIQI');j=step(j,{type:'report-action',kind:'final',action:'submit',comments:''},'SHEREIQI');
 assert.throws(()=>step(j,{type:'report-action',kind:'final',action:'approve',comments:''},'SHEREIQI'),/named approver/);
 j=step(j,{type:'report-action',kind:'final',action:'approve',comments:''},'WILFRED');
 assert.equal(operationComplete(j),true);assert.equal(operationsFor(j).finalReports.at(-1).approvedBy,'WILFRED');assert.equal(samplingApproved(j),true);
});

test('settings: team defaults and saved settings are validated; completed history stays complete',()=>{
 const roster = {PVT:['SHEREIQI','NASSER','RANJITH','YAQEEN'],Chemical:['BAHRI','AHAD']};
 assert.deepEqual(readLabTeams(null,[...roster.PVT,...roster.Chemical,'MOHSIN','HUSSEINI']),roster);
 assert.deepEqual(readLabTeams(null,['NASSER']),{PVT:['NASSER'],Chemical:[]});
 assert.deepEqual(readLabTeams('{}',['NASSER']),{PVT:[],Chemical:[]});
 assert.deepEqual(readLabTeams(JSON.stringify({PVT:['NASSER','NASSER']}),['NASSER']),{PVT:['NASSER'],Chemical:[]});
 for(const raw of ['bad','[]',JSON.stringify({PVT:['GHOST']}),JSON.stringify({Chemical:'YAQEEN'})])assert.throws(()=>readLabTeams(raw,['NASSER','YAQEEN']));
 const legacy={...base(),status:'Completed',operations:{...operationsFor(base()),scopeConfirmedAt:'2026-08-01T00:00:00Z',activities:[{id:'old',scopeId:'original:x',sampleId:'1.01',title:'Old test',stream:'PVT',owner:'NASSER',start:'',due:'',conditions:'',notes:'',status:'Completed',files:[{id:'x',name:'x.xlsx',size:1,type:'',version:1,submittedBy:'NASSER',submittedAt:'2026-08-01T00:00:00Z',status:'Available',comments:''}],required:true}]}};
 assert.equal(qcPending(legacy),false,'work completed before QC is not asked for QC');assert.equal(labStatus(legacy.operations.activities[0]),'QC approved');
});

test('a test is marked done without uploading a workbook; the team lead checks it in place and versions still count',()=>{
 let j=released();const pvt=act(j,'1.01','PVT');j=assign(j,pvt,'NASSER','SHEREIQI');
 j=step(j,{type:'progress',id:pvt.id,status:'In Progress',notes:'Opening pressure measured.'},'NASSER');
 j=step(j,{type:'workbook',id:pvt.id,notes:'Workbook updated on the shared drive.'},'NASSER');
 let a=j.operations.activities.find(x=>x.id===pvt.id);
 assert.equal(a.status,'Workbook Submitted');assert.equal(a.files.length,1);assert.equal(a.files[0].type,'reference');assert.equal(a.files[0].version,1);
 assert.ok(a.history.some(h=>h.action==='update'&&h.comments==='Opening pressure measured.'));
 assert.throws(()=>step(j,{type:'workbook',id:pvt.id},'NASSER'),/under review/);
 j=step(j,{type:'lead-review',id:pvt.id,decision:'return',target:'Sheet 1',comments:'Check the opening pressure reading again.'},'SHEREIQI');
 j=step(j,{type:'workbook',id:pvt.id,notes:'Corrected.'},'NASSER');
 a=j.operations.activities.find(x=>x.id===pvt.id);assert.equal(a.files.length,2,'each time it is marked done counts as a new version');assert.notEqual(a.files[0].id,a.files[1].id);
 j=step(j,{type:'lead-review',id:pvt.id,decision:'approve',target:'',comments:'',reviewed:true},'SHEREIQI');
 assert.equal(j.operations.activities.find(x=>x.id===pvt.id).status,'Awaiting QC');
 assert.throws(()=>step(released(),{type:'workbook',id:pvt.id},'NASSER'),/not assigned/);
});

// Owner decision D5 (7–8 Dec): the lists for laboratory work offer every eligible employee, not only the team.
test('eligible for laboratory work: active staff from any department, never MA001 or a driver; rescheduling keeps the assignee',async()=>{
 const {assignable,isDriver,assignmentEngineers,labScopeProblems}=await bundle('app/operations-model.ts');
 const by=id=>employees.find(e=>e.id===id);
 assert.deepEqual(['MA001','ALI','HUMAID','HUSSEINI','WILFRED','SALIM'].map(id=>assignable(by(id))),[false,false,false,true,true,true],'management = MA001 only; the PVT Manager stays eligible');
 assert.equal(isDriver({departmentId:'logistics',role:'transport'}),true,'a driver is recognised by department or role');
 assert.equal(assignable({...by('NASSER'),active:false}),false);
 const list=assignmentEngineers(actor('SHEREIQI'),'PVT');
 assert.deepEqual(list.slice(0,2),['NASSER','AHAD'],'the team comes first');
 for(const id of ['MA001','ALI','HUMAID'])assert.ok(!list.includes(id),id);
 assert.ok(list.includes('YAQEEN')&&list.includes('HUSSEINI'),'not team-limited');
 // An assignment made before this rule can still be rescheduled; only a new assignee is checked.
 let j=released();const pvt=act(j,'1.01','PVT');
 const legacy={...j,operations:{...j.operations,activities:j.operations.activities.map(a=>a.id===pvt.id?{...a,owner:'HUMAID',status:'Scheduled',start:'2026-10-30',due:'2026-11-01'}:a)}};
 assert.equal(assign(legacy,act(legacy,'1.01','PVT'),'HUMAID','SHEREIQI').operations.activities.find(a=>a.id===pvt.id).owner,'HUMAID');
 assert.throws(()=>assign(legacy,act(legacy,'1.01','PVT'),'MA001','SHEREIQI'),/not on the Eligible for assignment list/);
 // A third-party test's internal coordinator follows the same rule when the scope is released.
 const problems=labScopeProblems(j,[{sampleId:'1.01',destination:'PVT',pvtTests:['Black Oil — DL'],chemicalTests:[],notes:'',excluded:false,exclusionReason:'',execution:{'Black Oil — DL':{by:'Third-party',provider:'Intertek',notes:'',coordinator:'ALI'}}}],{pressure:'1',pressureUnit:'psi',temperature:'1',temperatureUnit:'°C',notes:''},routing,roles,undefined,actor('SALIM'));
 assert.ok(problems.some(p=>/not on the Eligible for assignment list/.test(p)),problems.join(' | '));
});

test('workbooks are kept outside the system: no file is accepted; approving needs the reviewer to tick the confirmation, logged with name and time',()=>{
 let j=released();const pvt=act(j,'1.01','PVT');
 j=assign(j,pvt,'NASSER','SHEREIQI');
 assert.throws(()=>step(j,{type:'workbook',id:pvt.id,file:{id:'w1',name:'w.xlsx',size:10,type:''}},'NASSER'),/Workbooks are kept outside VAPS Central/);
 j=step(j,{type:'workbook',id:pvt.id,notes:'Done'},'NASSER');
 const done=act(j,'1.01','PVT');
 assert.equal(done.files.at(-1).type,'reference');assert.equal(done.files.at(-1).name,'Workbook updated · checked in place');
 assert.match(operationsFor(j).history.at(-1).reason,/^Workbook updated · Black Oil — DL · Sample 1.01/);
 assert.throws(()=>step(j,{type:'lead-review',id:pvt.id,decision:'approve',target:'',comments:''},'SHEREIQI'),/Tick “I confirm that I reviewed the workbook\.” before approving/);
 assert.throws(()=>step(j,{type:'lead-review',id:pvt.id,decision:'approve',target:'',comments:'',reviewed:'yes'},'SHEREIQI'),/Tick/,'only a real tick counts');
 // Returning needs no tick.
 assert.doesNotThrow(()=>step(j,{type:'lead-review',id:pvt.id,decision:'return',target:'Sheet 1',comments:'Record the readings again, please.'},'SHEREIQI'));
 j=step(j,{type:'lead-review',id:pvt.id,decision:'approve',target:'',comments:'',reviewed:true},'SHEREIQI');
 const h=operationsFor(j).history.at(-1);
 assert.equal(h.by,'SHEREIQI');assert.ok(h.at);assert.match(h.reason,/Team lead approved · Black Oil — DL · Sample 1.01 \(version 1\) · “I confirm that I reviewed the workbook\.”/);
 assert.equal(act(j,'1.01','PVT').history.at(-1).confirmed,'I confirm that I reviewed the workbook.');
 assert.throws(()=>step(j,{type:'qc-review',id:pvt.id,decision:'approve',target:'',comments:''},'RANJITH'),/Tick/);
 j=step(j,{type:'qc-review',id:pvt.id,decision:'approve',target:'',comments:'',reviewed:true},'RANJITH');
 assert.match(operationsFor(j).history.at(-1).reason,/^QC approved · .*“I confirm that I reviewed the workbook\.”/);
});

test('laboratory test files: workbook files from before for MA001 only; third-party results for the people on the test path only',async()=>{
 const {labFileAccess}=await bundle('app/job-access.ts');
 let j=released();const pvt=act(j,'1.01','PVT'),chem=act(j,'1.02','Chemical');
 const f=(id)=>({id,name:id+'.csv',size:1,type:'text/csv',version:1,submittedBy:'NASSER',submittedAt:'',status:'Available',comments:''});
 j={...j,operations:{...j.operations,activities:j.operations.activities.map(a=>a.id===pvt.id?{...a,files:[f('old')]}:a.id===chem.id?{...a,external:{provider:'Intertek',notes:'',expectedReturn:''},owner:'YAQEEN',files:[f('ext')]}:a)}};
 const overview={...policy,companyOverview:[...policy.companyOverview,'HUSSEINI']};
 assert.deepEqual(labFileAccess(j,actor('MA001'),'old'),{allowed:true,external:false});
 assert.deepEqual(labFileAccess(j,actor('SHEREIQI'),'old'),{allowed:false,external:false},'the lead no longer opens workbook files');
 assert.equal(labFileAccess(j,actor('YAQEEN'),'ext').allowed,true,'the internal coordinator');
 assert.equal(labFileAccess(j,actor('BAHRI'),'ext').allowed,true,'the Chemistry lead reviews them');
 const named={qcReviewer:'RANJITH',reporting:'NASSER',finalApproval:'WILFRED',pvtSupervisor:'HUMAID',scopeSelector:'SALIM',clientApproval:'SALIM'};
 // Super Users here, so job access is not what decides: Normal Users open a job only while it waits for them.
 const as=id=>labFileAccess(j,actor(id,{roles:{...roles,...named},superUsers:['BAHRI','SHEREIQI','RANJITH','NASSER','WILFRED','HUMAID','SALIM']}),'ext').allowed;
 for(const id of ['YAQEEN','BAHRI','RANJITH','NASSER','WILFRED'])assert.equal(as(id),true,id+': coordinator, team lead, QC, report preparer, final approver');
 // Owner decision, 21 Dec: taking part in the job in another way is not enough.
 assert.equal(as('SHEREIQI'),false,'the other team\'s lead');
 assert.equal(as('HUMAID'),false,'PVT Supervisor');
 assert.equal(as('SALIM'),false,'job coordinator, scope and sampling approval, client approval');
 assert.equal(as(j.assignedEngineerId),false,'the sampling lead');
 assert.equal(labFileAccess(j,actor('HUSSEINI',{policy:overview,superUsers:['HUSSEINI']}),'ext').allowed,false,'the company overview alone is not enough');
 assert.equal(labFileAccess(j,actor('SALIM'),'gs'),undefined,'not a laboratory test file');
});

test('Settings → Eligible for assignment changes the default both ways; the server check follows the saved list',async()=>{
 const {assignable,assignmentEngineers}=await bundle('app/operations-model.ts');
 const {readEligibility,eligibilityFrom,eligibleByDefault}=await bundle('app/assignment-eligibility.ts');
 const by=id=>employees.find(e=>e.id===id);
 store.set('vaps-assignment-eligibility-v1',JSON.stringify({overrides:{HUMAID:true,HUSSEINI:false}}));
 try{
  assert.equal(assignable(by('HUMAID')),true,'a driver switched on');
  assert.equal(assignable(by('HUSSEINI')),false,'an employee switched off');
  assert.equal(assignable(by('MA001')),false,'MA001 stays out unless switched on');
  const list=assignmentEngineers(actor('SHEREIQI'),'PVT');
  assert.ok(list.includes('HUMAID')&&!list.includes('HUSSEINI'));
  let j=released();
  assert.equal(assign(j,act(j,'1.01','PVT'),'HUMAID','SHEREIQI').operations.activities.find(a=>a.id===act(j,'1.01','PVT').id).owner,'HUMAID');
  assert.throws(()=>assign(j,act(j,'1.01','PVT'),'HUSSEINI','SHEREIQI'),/not on the Eligible for assignment list/);
 }finally{store.delete('vaps-assignment-eligibility-v1');}
 // Only the differences from the default are stored, so an employee added later follows the default.
 const ids=employees.map(e=>e.id);
 const eligible=new Set(employees.filter(eligibleByDefault).map(e=>e.id));eligible.add('MA001');eligible.delete('NASSER');
 assert.deepEqual(eligibilityFrom(employees,eligible),{overrides:{MA001:true,NASSER:false}});
 assert.deepEqual(readEligibility(null,ids),{overrides:{}});
 assert.throws(()=>readEligibility(JSON.stringify({overrides:{NOBODY:true}}),ids),/Invalid/,'unknown employee refused');
 assert.throws(()=>readEligibility(JSON.stringify({overrides:{NASSER:'yes'}}),ids),/Invalid/);
 assert.throws(()=>readEligibility(JSON.stringify(['NASSER']),ids),/Invalid/);
});
