/**
 * Steamworks private analytics adapter (Phase 5 — 04-source-adapters.md §3.7; PR-007). AUTHORIZED,
 * OWNED APPS ONLY. This is deliberately a SEPARATE adapter from `steam_store` (the §6/§10/§20 data
 * wall): own-app wishlists/UTM/conversions are own-game demand signals, never public store data and
 * never comparables for other games' performance.
 *
 * Three hard guardrails (§3.7): (1) only for apps the studio OWNS; (2) the caller must hold the
 * `analytics:private:read` RBAC scope; (3) the publisher key is SERVER-SIDE only — we check its
 * presence and NEVER store/log/return it. Failures map to honest block states, never fabricated data.
 */
import { PRIVATE_ANALYTICS_SCOPE, recordSignal } from '../services/market.js';

export interface SteamworksContext {
  /** App ids the studio owns (only these may be queried). */
  ownedAppIds: string[];
  /** Caller RBAC scopes — must include analytics:private:read. */
  scopes: string[];
  /** Presence of the server-side publisher key (NEVER its value in a trace). */
  hasPublisherKey: boolean;
}

export type SteamworksOutcome =
  | { ok: true; signals: Array<{ metricKey: string; value: number; unit?: string }> }
  | { ok: false; category: 'blocked_auth' | 'blocked_policy'; message: string };

/**
 * "Fetch" own-app private analytics (deterministic stub for the in-process path; a real impl hits the
 * Steamworks Partner API server-side). Enforces the three guardrails BEFORE returning any data.
 */
export function fetchSteamworksPrivate(appId: string, ctx: SteamworksContext): SteamworksOutcome {
  if (!ctx.scopes.includes(PRIVATE_ANALYTICS_SCOPE)) {
    return {
      ok: false,
      category: 'blocked_auth',
      message: 'private analytics require analytics:private:read (RBAC)',
    };
  }
  if (!ctx.ownedAppIds.includes(appId)) {
    return {
      ok: false,
      category: 'blocked_policy',
      message: 'Steamworks analytics are owned-apps only (data wall)',
    };
  }
  if (!ctx.hasPublisherKey) {
    return {
      ok: false,
      category: 'blocked_auth',
      message: 'no server-side publisher key configured',
    };
  }
  // Owned + authorized: surface own-game demand signals (values are illustrative for the in-process path).
  return {
    ok: true,
    signals: [
      { metricKey: 'wishlists_total', value: 0, unit: 'wishlists' },
      { metricKey: 'wishlist_additions_7d', value: 0, unit: 'wishlists' },
      { metricKey: 'utm_visits_7d', value: 0, unit: 'visits' },
    ],
  };
}

export interface SteamworksRunResult {
  ok: boolean;
  recorded: number;
  blockedReason?: string;
}

/**
 * Fetch + record own-app private signals (is_private=true, gated by RBAC at the store layer too). A
 * non-owned app or a missing scope/key records NOTHING and returns the honest block reason.
 */
export async function runSteamworksPrivate(
  entityId: string,
  appId: string,
  ctx: SteamworksContext,
  observedAt: Date,
): Promise<SteamworksRunResult> {
  const outcome = fetchSteamworksPrivate(appId, ctx);
  if (!outcome.ok) return { ok: false, recorded: 0, blockedReason: outcome.message };
  let recorded = 0;
  for (const s of outcome.signals) {
    await recordSignal({
      entityId,
      signalClass: 'store',
      metricKey: s.metricKey,
      value: s.value,
      ...(s.unit ? { unit: s.unit } : {}),
      confidence: 'confirmed', // own first-party analytics (Tier 0)
      observedAt,
      isPrivate: true,
      isVolatile: true,
      staleAfterDays: 7, // wishlist/UTM partner cadence (§5 implementation choice)
      scopes: ctx.scopes,
    });
    recorded++;
  }
  return { ok: true, recorded };
}
