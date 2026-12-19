'use client';
/**
 * Staff profile photos, shown instead of the initials when the employee has one (server edition only; the
 * browser-only edition never calls the server and keeps the initials). The list of who has a photo is loaded once
 * per page and refreshed after an upload or removal. Photos are served to signed-in staff only (server/photos.ts).
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { serverMode } from './app-storage';
import { api } from './workspace-sync';

let photos: Record<string, string> = {};
let requested = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => photos;

export async function refreshStaffPhotos() {
  if (!serverMode) return;
  requested = true;
  try { photos = (await api<{ photos?: Record<string, string> }>('/api/staff-photos')).photos || {}; listeners.forEach((l) => l()); }
  catch { /* No photos: the initials stay. */ }
}

export function useStaffPhotos() {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => { if (serverMode && !requested) void refreshStaffPhotos(); }, []);
  return current;
}

export const staffPhotoUrl = (id: string, version: string) => `/api/staff-photos/${encodeURIComponent(id)}?v=${encodeURIComponent(version)}`;

/** The employee's photo inside an existing avatar circle, or their initials. */
export function StaffFace({ id, initials }: { id?: string; initials?: string }) {
  const version = useStaffPhotos()[id || ''];
  const [failed, setFailed] = useState('');
  if (!id || !version || failed === version) return <>{initials}</>;
  return <img className="staff-photo" src={staffPhotoUrl(id, version)} alt="" onError={() => setFailed(version)} />;
}

/** Settings → Employee directory: upload, replace or remove an employee's photo (Employees permission). */
export function StaffPhotoEditor({ id, name, initials }: { id: string; name: string; initials: string }) {
  const version = useStaffPhotos()[id];
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [error, setError] = useState('');
  async function run(work: () => Promise<unknown>, done: string) {
    setBusy(true); setError(''); setMessage('');
    try { await work(); await refreshStaffPhotos(); setMessage(done); }
    catch (e) { setError(e instanceof Error ? e.message : 'The photo could not be saved. Please retry.'); }
    finally { setBusy(false); }
  }
  function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > 1024 * 1024) { setError('Choose a photo up to 1 MB.'); return; }
    const form = new FormData(); form.append('file', file);
    void run(() => api(`/api/staff-photos/${encodeURIComponent(id)}`, { method: 'PUT', body: form }), 'Photo saved. It now shows instead of the initials.');
  }
  return <div className="staff-photo-editor">
    <span className="staff-photo-preview" aria-hidden="true"><StaffFace id={id} initials={initials || name.slice(0, 2).toUpperCase()} /></span>
    <div>
      <strong>Profile photo</strong>
      <small>JPEG, PNG or WebP, up to 1 MB. Visible to signed-in staff only.</small>
      <div className="staff-photo-actions">
        <label className={'outline-button' + (busy ? ' is-busy' : '')}>{version ? 'Replace photo' : 'Upload photo'}<input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} hidden onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} /></label>
        {version && <button type="button" className="text-button" disabled={busy} onClick={() => { if (confirm(`Remove ${name || id}'s photo? The initials will show again.`)) void run(() => api(`/api/staff-photos/${encodeURIComponent(id)}`, { method: 'DELETE' }), 'Photo removed.'); }}>Remove photo</button>}
      </div>
      {busy && <small role="status">Saving…</small>}
      {message && <small role="status">{message}</small>}
      {error && <small role="alert" className="staff-photo-error">{error}</small>}
    </div>
  </div>;
}
