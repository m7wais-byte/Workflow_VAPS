/**
 * Settings → Eligible for assignment (owner decision D5, 7–8 Dec): who may be given laboratory work. By default every
 * active employee from any department except management (MA001) and drivers (Transport). The Administrator changes the
 * list; only the differences from that default are stored, so employees added later follow the default.
 *
 * Checked by `assignable` (operations-model) for every new assignee, in the browser and on the server.
 */
import { appStorage } from './app-storage';
import { administratorId } from './authorization';
import type { Employee } from './employee-directory';

export const eligibilityKey = 'vaps-assignment-eligibility-v1';
/** `overrides[id]`: true = eligible although the default leaves the employee out; false = left out although the default includes them. */
export type Eligibility = { overrides: Record<string, boolean> };
export const defaultEligibility = (): Eligibility => ({ overrides: {} });

/** Drivers: the Transport department (the same rule as the dispatch form). */
export const isDriver = (e: Pick<Employee, 'departmentId' | 'role'>) => e.departmentId === 'transport' || e.role === 'transport';
/** The default before any change in Settings: everyone except management (MA001) and drivers. */
export const eligibleByDefault = (e: Pick<Employee, 'id' | 'departmentId' | 'role'>) => e.id !== administratorId && !isDriver(e);

/** Reads a saved value. With `ids`, every employee named must exist (the server's check before saving). */
export function readEligibility(raw: string | null, ids?: string[]): Eligibility {
  if (raw === null) return defaultEligibility();
  const value = JSON.parse(raw);
  const overrides = value && typeof value === 'object' && !Array.isArray(value) ? value.overrides : undefined;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw Error('Invalid eligibility settings');
  const out: Record<string, boolean> = {};
  for (const [id, on] of Object.entries(overrides)) {
    if (typeof on !== 'boolean' || (ids && !ids.includes(id))) throw Error('Invalid eligibility settings');
    out[id] = on;
  }
  return { overrides: out };
}

let cache: { raw: string | null; value: Eligibility } | undefined;
/**
 * The saved list. An unreadable value (the server validates every save, so only a direct database edit can cause it)
 * falls back to the default rule, which still leaves out MA001 and drivers.
 */
export function storedEligibility(): Eligibility {
  const store = appStorage();
  if (!store) return defaultEligibility();
  const raw = store.getItem(eligibilityKey);
  if (cache && cache.raw === raw) return cache.value;
  let value: Eligibility;
  try { value = readEligibility(raw); } catch { value = defaultEligibility(); }
  cache = { raw, value };
  return value;
}

export const isEligible = (e: Pick<Employee, 'id' | 'departmentId' | 'role'>, eligibility: Eligibility = storedEligibility()) => eligibility.overrides[e.id] ?? eligibleByDefault(e);

/** Only the differences from the default are stored. */
export function eligibilityFrom(employees: Pick<Employee, 'id' | 'departmentId' | 'role'>[], eligible: Set<string>): Eligibility {
  const overrides: Record<string, boolean> = {};
  for (const e of employees) { const on = eligible.has(e.id); if (on !== eligibleByDefault(e)) overrides[e.id] = on; }
  return { overrides };
}
