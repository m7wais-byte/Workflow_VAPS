import { serverMode } from './app-storage';
import { uploadToServer, fileFromServer, type UploadTarget } from './workspace-sync';

// Sites edition: files are uploaded to the server (R2) and released by the server only after it checks the signed-in
// employee's access to the job and, for laboratory test files, app/job-access.ts `labFileAccess` (server/files.ts).
// GitHub Pages demo: files stay in this browser's IndexedDB; the interface applies the same rule before reading them,
// which is a browser-side gate, not server-side security. Job records contain immutable file references in both editions.
//
// Laboratory workbooks are kept outside VAPS Central (owner decision, 6 Dec): nothing here uploads one any more.
const database='vaps-workbooks-v1';
const sessionKey='vaps-demo-session-v1';
export type WorkbookAccess='view'|'download';
function openStore():Promise<IDBDatabase>{return new Promise((resolve,reject)=>{const r=indexedDB.open(database,1);r.onupgradeneeded=()=>r.result.createObjectStore('files');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(Error('Workbook storage is unavailable. No submission was recorded.'));});}

/** `anyType` accepts any file type (the G-sheet sent with a sampling report); workbooks keep their fixed formats. */
export async function storeWorkbook(file:File,anyType=false,target?:UploadTarget){
 if(anyType){if(file.size===0||file.size>20*1024*1024)throw Error('Choose a non-empty file up to 20 MB.');}
 else if(!/\.(xlsx?|xlsm|csv|pdf|docx?|ods)$/i.test(file.name)||file.size===0||file.size>20*1024*1024)throw Error('Choose a non-empty Excel, CSV, PDF, Word or ODS workbook up to 20 MB.');
 if(serverMode)return uploadToServer(file,anyType,target);
 const db=await openStore();const id=crypto.randomUUID();
 await new Promise<void>((resolve,reject)=>{const tx=db.transaction('files','readwrite');tx.objectStore('files').add(file,id);tx.oncomplete=()=>resolve();tx.onerror=()=>reject(Error('File could not be stored. Check browser storage space and retry.'));tx.onabort=()=>reject(Error('File storage was interrupted.'));});db.close();
 return {id,name:file.name,size:file.size,type:file.type};
}
/** The stored bytes. The caller has checked access (FileLink); the server checks again in the Sites edition. */
async function readFile(id:string,kind:WorkbookAccess):Promise<Blob>{
 if(serverMode)return fileFromServer(id,kind);
 const db=await openStore();const file=await new Promise<Blob>((resolve,reject)=>{const r=db.transaction('files').objectStore('files').get(id);r.onsuccess=()=>r.result?resolve(r.result):reject(Error('This file is not available in this browser. Ask the submitter for the original; its metadata has been retained.'));r.onerror=()=>reject(Error('Could not read the stored file.'));});db.close();
 return file;
}
export async function downloadWorkbook(id:string,name:string){const file=await readFile(id,'download');const url=URL.createObjectURL(file);const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);}
/** Opens the file in a new tab (PDF and CSV preview in the browser; other formats download). */
export async function openWorkbook(id:string){const tab=window.open('','_blank');try{const file=await readFile(id,'view');const url=URL.createObjectURL(file);if(tab)tab.location.href=url;else window.location.assign(url);setTimeout(()=>URL.revokeObjectURL(url),60000);}catch(e){tab?.close();throw e;}}

/**
 * Administrator data export only (app/data-export.ts checks the administrator first): every stored file with its ID,
 * so the server import can keep the job references valid. Like the gate above, this is a browser-side check.
 */
export async function allStoredFiles():Promise<{id:string;file:Blob}[]>{
 const db=await openStore();
 try{return await new Promise((resolve,reject)=>{const tx=db.transaction('files');const store=tx.objectStore('files');const keys=store.getAllKeys();const values=store.getAll();tx.oncomplete=()=>resolve((keys.result as IDBValidKey[]).map((k,i)=>({id:String(k),file:values.result[i] as Blob})));tx.onerror=()=>reject(Error('Stored files could not be read.'));});}
 finally{db.close();}
}
