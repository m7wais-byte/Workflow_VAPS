"use client";
import { useEffect, useState } from "react";
import { onSync, saveState, type SaveState } from "./workspace-sync";

const text: Record<Exclude<SaveState, "idle">, string> = { saving: "Saving…", saved: "All changes saved", error: "Not saved" };

/** Shows whether the job's changes are waiting, on their way, saved, or refused (Sites edition; silent elsewhere). */
export function SaveIndicator() {
  const [state, setState] = useState<SaveState>(saveState);
  useEffect(() => onSync((event) => { if (event.type === "state") setState(event.state); }), []);
  if (state === "idle") return null;
  return <p className={`save-indicator ${state}`} role="status" aria-live="polite">{text[state]}</p>;
}
