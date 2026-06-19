/** Freshness helpers (UI-spec §2 / §19 "claim stale"). Kept out of component files so React Fast
 *  Refresh treats those as component-only modules. */

/** True when an ISO stale_after timestamp is in the past. */
export function isStale(staleAfter: string | null): boolean {
  if (!staleAfter) return false;
  const t = Date.parse(staleAfter);
  return Number.isFinite(t) && t < Date.now();
}
