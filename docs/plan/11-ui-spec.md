# User Interface Specification

**Source.** Derived from the Game Intelligence OS Complete Specification v1.1, primarily **§13 User Interface Specification (pp. 22–24)**. Cross-referenced for UI-mandated behavior: **§19 Detailed System States and Workflows (pp. 30–31)** — the `Required UI behavior` column per object state; **§19.1 End-to-End Workflow Contracts (p. 31)**; **§19.2 Job Queue, Budgets, and Backpressure (pp. 31–32)** — cancellation/budget/trace surfaces; **§2 Correctness Model (p. 4)** — confidence labels, NA reason codes, source tiers; **§8 Game Dossier Specification (p. 16)** — dossier section list rendered by Dossier View; **§14 API and Backend Specification (p. 25)** — endpoints the screens call; **§18 Risk Register (p. 29)** — "UI complexity → progressive disclosure, saved filters, graph/list parity"; **§3 Reference Architecture (p. 5)** — frontend stance.

**Serves spec requirements:** PR-001 (universal intake → Inbox), PR-002 (tracked game catalog → Tracked Games), PR-003 (dossier with NA → Dossier View), PR-004 (verifier queue → Verifier Queue), PR-005 (asset/code indexing → Asset Library, Code Library, Projects), PR-006 (inspiration graph → Inspiration Graph), PR-007 (market radar → Market Radar), PR-008 (provider abstraction → Admin Settings; UI is provider-agnostic), PR-009 (revision history → Dossier View version diff).

**Platform note.** Per the locked architecture, this UI is the React 19 + TypeScript + Vite frontend hosted inside the Tauri 2 desktop shell (`apps/desktop/src/`), styled with Tailwind v4, talking to the TypeScript core/orchestration layer in `packages/core`. The spec (§3, p. 5) explicitly endorses "Tauri/React if local project indexing is a day-one requirement" — which it is (PR-005). This document does not introduce new product requirements; it specifies how the 11 screens in §13 are realized.

---

## 1. UI Philosophy and Non-Negotiables

§13 (p. 22) states the product north star verbatim: *"The UI should feel like a studio research command center. It should be fast for capture, precise for verification, and deeply connected across sources, claims, dossiers, projects, assets, and code. Every factual claim should reveal its source chain in one click."*

Three load-bearing UI invariants follow directly:

| Invariant | Source | UI consequence |
|---|---|---|
| **Fast for capture** | §13 Inbox: "Create source item instantly"; §19.1: "Never reject at paste time" | Inbox capture is always reachable (global shortcut + persistent capture bar); a `source_item` row appears optimistically before any network call. |
| **Precise for verification** | §13 Dossier/Verifier; §19.1 "Verifier is rewarded for blocking false confidence" | Every mutable assertion carries the Critical Trust UI cluster (§2 below). Approval is a deliberate, auditable act, never a default. |
| **Deeply connected / one-click source chain** | §13: "reveal its source chain in one click" | A single interaction (the **Source Chain Drawer**, §4) walks a claim-scoped slice of the §12 traversal (claim → sources → downstream projects/assets/code/comparables) plus each source's raw snapshots, from anywhere a claim is shown. |

Two cross-cutting risks from §18 (p. 29) bind the UI:

- **UI complexity → "Progressive disclosure, saved filters, graph/list parity."** Every complex screen ships a default *simple* view that expands on demand; every filterable screen persists named filters; the Inspiration Graph (and any graph) must have a list view at parity.
- **Entity duplication → "merge UI, ambiguity state."** Ambiguity is a first-class, rendered state (§19.1: *"Ambiguity is a first-class state, not a failure"*), not an error toast.

---

## 2. The Critical Trust UI (shared component cluster)

§13 specifies an identical **"Critical trust UI"** row for **all eleven screens** (pp. 22–24):

> *Confidence badges, source counts, last_checked_at, stale warning, NA reason, policy boundary, verifier status.*

Because it is universal, it is built **once** as a set of presentational components and composed everywhere a claim, signal, or indexed record is shown. The seven elements map to spec data as follows:

| Trust element (verbatim) | Backing data (spec) | Component | Display rule |
|---|---|---|---|
| **Confidence badge** | §2 labels: `confirmed 0.90–1.00`, `very_likely 0.75–0.89`, `likely 0.60–0.74`, `speculative 0.30–0.59`, `unsupported 0.01–0.29`, `contradicted 0.00`, `NA` (not scored) | `confidence-badge.tsx` | Color-coded chip showing label; tooltip shows numeric `confidence_score` (§11 `claims.confidence_score`). `contradicted` always rendered in the alert color even when collapsed. |
| **Source count** | Count of `claim_sources` rows (§11) for the claim | `source-count.tsx` | "N sources" chip; click opens the Source Chain Drawer (§4). A factual claim with no supporting sources must render as `unsupported` / NA-with-reason rather than as a confirmed-but-blank fact (per §1 "blank fields are defects" and §18 DoD "facts cite sources or are NA/unsupported"). *Implementation choice (beyond spec):* surfacing a zero-count chip in the alert color is our display treatment, not a spec-stated rule. |
| **last_checked_at** | `claims.last_verified_at` / signal freshness (§2 refreshability; §10) | `freshness-stamp.tsx` | Relative time ("checked 3d ago") with absolute on hover. Immutable facts still show source + verification timestamp (§6 freshness behavior). |
| **Stale warning** | `claims.stale_after` exceeded → object state `claim stale` (§19, p. 30) | `stale-badge.tsx` | §19 required behavior: *"Show stale badge and schedule refresh."* Badge + inline "Refresh" action. |
| **NA reason** | `claims.na_reason` ∈ `NA_UNKNOWN`, `NA_NOT_APPLICABLE`, `NA_PERMISSION_REQUIRED`, `NA_RATE_LIMITED`, `NA_BLOCKED_BY_TERMS`, `NA_SOURCE_CONFLICT`, `NA_USER_PRIVATE` (§2) | `na-reason.tsx` | Renders the code as a human label + reason text. A field that is NA is never blank — per §1's principle *"NA is valid"* and its operational meaning, *"Blank fields are defects. Unknown values become NA with reason codes."* |
| **Policy boundary** | §15 data boundaries: `local_only`, `metadata_only`, `summaries_allowed`, `external_model_allowed`, `full_upload_allowed`; `policy_notes` JSONB (§11) | `policy-boundary.tsx` | Shows the active boundary for the source/project and any platform/terms note. Distinguishes public vs. private-partner data (§10). |
| **Verifier status** | `claims.verifier_status`; §19 lists five claim states `proposed`/`supported`/`contradicted`/`stale`/`rejected`. This element renders `proposed`/`supported`/`contradicted`/`rejected`; §19's `stale` state is intentionally modeled by the separate **stale warning** trust element (the stale-badge row above) rather than as a fifth `verifier_status` value, since staleness is an orthogonal freshness condition that can co-occur with any verifier verdict. | `verifier-status.tsx` | Chip linking to the verifier finding(s) for that claim; deep-links into the Verifier Queue. |

```tsx
// packages/shared exports the zod-validated shapes (source-of-truth schemas);
// the UI consumes a derived, render-ready view model.
export type ConfidenceLabel =
  | "confirmed" | "very_likely" | "likely"
  | "speculative" | "unsupported" | "contradicted" | "na";

export type NaReason =
  | "NA_UNKNOWN" | "NA_NOT_APPLICABLE" | "NA_PERMISSION_REQUIRED"
  | "NA_RATE_LIMITED" | "NA_BLOCKED_BY_TERMS"
  | "NA_SOURCE_CONFLICT" | "NA_USER_PRIVATE";

export type DataBoundary =
  | "local_only" | "metadata_only" | "summaries_allowed"
  | "external_model_allowed" | "full_upload_allowed";

// §19 lists five claim states (proposed/supported/contradicted/stale/rejected);
// `stale` is modeled by the separate StaleBadge trust element (see `staleAfter` below),
// so VerifierStatus carries the four verdict states and staleness co-occurs orthogonally.
export type VerifierStatus = "proposed" | "supported" | "contradicted" | "rejected";

/** Everything the Critical Trust UI needs for one assertion. */
export interface TrustView {
  confidence: ConfidenceLabel;
  confidenceScore: number | null;   // null when label === "na"
  sourceCount: number;
  lastCheckedAt: string | null;     // ISO; null => "never checked"
  staleAfter: string | null;        // ISO; past => render StaleBadge
  naReason: NaReason | null;        // non-null iff confidence === "na"
  dataBoundary: DataBoundary;
  policyNote: string | null;
  verifierStatus: VerifierStatus;
  claimId: string;                  // drives the one-click Source Chain Drawer
}
```

```tsx
// trust-cluster.tsx — composed everywhere a claim/signal/record is shown.
export function TrustCluster({ trust }: { trust: TrustView }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <ConfidenceBadge label={trust.confidence} score={trust.confidenceScore} />
      {trust.confidence === "na" && trust.naReason && <NaReason code={trust.naReason} />}
      <SourceCount count={trust.sourceCount} claimId={trust.claimId} />
      <FreshnessStamp checkedAt={trust.lastCheckedAt} />
      {isStale(trust.staleAfter) && <StaleBadge claimId={trust.claimId} />}
      <PolicyBoundary boundary={trust.dataBoundary} note={trust.policyNote} />
      <VerifierStatusChip status={trust.verifierStatus} claimId={trust.claimId} />
    </span>
  );
}
```

> **Implementation choice (beyond spec):** the exact palette, chip shapes, and the single-line `TrustCluster` composition are an implementation decision. The spec mandates the *seven elements be present on every screen*; it does not prescribe their visual form. Tailwind v4 semantic tokens (e.g. `--color-trust-confirmed`, `--color-trust-contradicted`, `--color-stale`) back the colors so confidence/staleness are themeable and accessible.

---

## 3. Universal Failure / Empty-State Contract

§13 specifies the **same** failure/empty-state rule for all eleven screens (pp. 22–24):

> *"Explain what is missing, what failed, what permission is needed, and what the user can do next."*

This is the four-part **Empty/Failure Panel** contract, rendered by `state-panel.tsx`. The four slots map onto §19's per-state `Required UI behavior` (pp. 30–31) and §19.1 contracts:

| Slot | Question | Spec anchor | Example surface |
|---|---|---|---|
| **Missing** | What is absent? | §1 "blank fields are defects" | "No verified release date — currently NA_UNKNOWN." |
| **Failed** | What broke and why? | §19 `failed_retryable`/`failed_terminal`; §19.2 dead-letter "error category" | "Fetch failed: rate limited (429). Backoff 4m." |
| **Permission needed** | What access unlocks it? | §19 `blocked_auth`: *"Explain exact missing permission; preserve original source."*; NA_PERMISSION_REQUIRED | "Transcript needs YouTube OAuth scope." |
| **What next** | The available action(s) | §19 retry/resume/alternatives; §19.2 cancellation | "[Retry] [Register OAuth] [Add manual note]" |

Two non-negotiables from §19 / §19.1 govern this panel everywhere:

- **Never destroy the original on failure.** `failed_retryable` → *"Show retry button, backoff time, and last error without deleting source."* `failed_terminal` → *"Keep source card; mark as unavailable; allow manual notes."*
- **Offer the permitted alternative, not just the block.** `blocked_policy` → *"Offer permitted alternatives, such as metadata-only or manual note."*

```tsx
// state-panel.tsx — the universal empty/failure renderer.
interface StatePanel {
  kind: "empty" | "blocked_auth" | "blocked_policy"
      | "failed_retryable" | "failed_terminal" | "loading";
  missing?: string;
  failed?: { message: string; errorCategory?: string };
  permissionNeeded?: { scope: string; provider: string };
  nextActions: Array<{ label: string; intent: "retry" | "resume" | "request_source"
    | "add_note" | "open_admin" | "alt_metadata_only" | "cancel" }>;
}
```

---

## 4. The One-Click Source Chain (signature interaction)

§13's headline requirement — *"Every factual claim should reveal its source chain in one click"* — is realized by the **Source Chain Drawer**, reachable from any `ConfidenceBadge`, `SourceCount`, claim row, dossier field, market signal, or inspiration edge.

The chain it renders is a **claim-scoped slice of the §12 graph traversal** (p. 21: **Games → claims → sources → projects → assets → code → comparables**), entered at the claim node and walked outward to its sources and downstream dependents. Beyond the §12 nodes, the drawer additionally surfaces each source's **snapshots** (`snapshot_uri` / `raw_json_uri` from §11 `source_items`) as a raw-evidence affordance — snapshots are not a node in the §12 traversal itself but the per-source raw payloads the traversal's source node points at.

| Drawer layer | Content | Spec anchor |
|---|---|---|
| **Claim header** | `claim_text`, `claim_type` (`fact` / `interpretation` / `prediction` / `internal` — normalized from §2's four claim classes Factual/Interpretive/Predictive/Internal), full TrustCluster | §2; §11 `claims` |
| **Sources** | Each `claim_sources` row: relationship (`supports`/`contradicts`/`mentions`/`context`), source tier (Tier 0–5, §2), `quote_or_pointer` | §11 `claim_sources`; §2 tiers |
| **Raw evidence** | Link to `snapshot_uri` / `raw_json_uri` / media; opens Evidence Library detail | §4 Source Item Store; §11 `source_items` |
| **Contradictions** | Contradiction links → contradiction view | §2; §19 `claim contradicted`: *"never silently overwrite"* |
| **Downstream** | Dossiers/projects/assets/code/comparables that depend on this claim | §19 `source_item linked`: *"Show source graph and all dependent claims."* |

Interaction spec: opening the drawer is **one** action (click/Enter on any trust element). It is a non-modal side drawer so the user keeps the surrounding context (dossier field, signal card) visible — verification is comparative. Deep-linkable via route param (§5) so a finding in the Verifier Queue can hand off directly to the relevant claim's chain.

> **Implementation choice (beyond spec):** the side-drawer form factor (vs. modal or inline expansion) is an implementation decision honoring "fast for verification" — the spec mandates *one click to the source chain*, not the widget shape.

---

## 5. Routing and Component Map (Tauri + React 19 + Vite)

Eleven screens (§13) → eleven top-level routes under a persistent app shell. File naming is **kebab-case flat** per locked conventions; routing uses a typed client-side router inside the Tauri webview.

| # | Screen (§13) | Route | Route component | Primary API (§14) | PR |
|---|---|---|---|---|---|
| 1 | Inbox | `/inbox` | `inbox-screen.tsx` | `POST /sources`, `GET /sources/{id}` | PR-001 |
| 2 | Evidence Library | `/evidence` | `evidence-library-screen.tsx` | `GET /sources/{id}` | PR-001 |
| 3 | Tracked Games | `/games` | `tracked-games-screen.tsx` | `POST /games/{id}/research` | PR-002 |
| 4 | Dossier View | `/games/:gameId/dossier/:version?` | `dossier-view-screen.tsx` | `GET /dossiers/{id}`, `POST /dossiers/{id}/approve`, `POST /claims/{id}/review` | PR-003, PR-009 |
| 5 | Market Radar | `/market` | `market-radar-screen.tsx` | `GET /market/signals` | PR-007 |
| 6 | Inspiration Graph | `/inspiration` | `inspiration-graph-screen.tsx` | (graph read) | PR-006 |
| 7 | Asset Library | `/assets` | `asset-library-screen.tsx` | `GET /assets` | PR-005 |
| 8 | Code Library | `/code` | `code-library-screen.tsx` | `GET /code-blocks` | PR-005 |
| 9 | Projects | `/projects/:projectId?` | `projects-screen.tsx` | `POST /projects/{id}/index` | PR-005 |
| 10 | Verifier Queue | `/verifier` | `verifier-queue-screen.tsx` | `GET /verifier-queue`, `POST /claims/{id}/review` | PR-004 |
| 11 | Admin Settings | `/settings` | `admin-settings-screen.tsx` | `POST /settings/providers` | PR-008 |

Shared infrastructure components (built once, composed across screens):

| Component file | Role |
|---|---|
| `app-shell.tsx` | Persistent nav rail (11 screens) + global capture bar + job/cost indicator. |
| `trust-cluster.tsx` + the 7 trust components (§2) | Critical Trust UI, everywhere. |
| `source-chain-drawer.tsx` | One-click source chain (§4). |
| `state-panel.tsx` | Universal empty/failure contract (§3). |
| `filter-bar.tsx` + `saved-filters.tsx` | Saved filters across all filterable screens (§18 mitigation). |
| `job-trace.tsx` | Live job trace + cost/quota warning + cancel (§19, §19.2). |
| `version-diff.tsx` | Field-level diff (§13 Dossier; PR-009). |
| `graph-list-toggle.tsx` | Enforces graph/list parity (§18 mitigation). |

The global capture bar in `app-shell.tsx` keeps Inbox capture reachable from every route (honoring "fast for capture" + §19.1 "Never reject at paste time").

> **Implementation choice (beyond spec):** the persistent nav rail, global capture bar, and the route paths above are implementation decisions. The spec names the 11 screens and their purposes but does not prescribe navigation or URLs.

---

## 6. Per-Screen Specifications

Each screen reproduces its §13 **Purpose** and **Primary actions** verbatim, then specifies the trust cluster placement (§2, identical everywhere), the failure/empty contract (§3, identical everywhere), and screen-specific behavior grounded in §19 state requirements.

### 6.1 Inbox — `/inbox` (PR-001)

- **Purpose (§13):** "Paste/drop anything. Create source item instantly. Show processing state, privacy mode, retry options, and user context notes."
- **Primary actions (§13):** capture, batch paste, screenshot upload, local path registration, tag, cancel/retry.

| Behavior | Spec anchor |
|---|---|
| `source_item` row appears immediately on submit; never blocks on validation. | §19 `created`: *"Show card instantly; allow tagging, privacy boundary, cancel, and priority change."*; §19.1 URL capture: *"store source_item before validation… Never reject at paste time unless empty or unsafe."* |
| Per-card live processing state across the intake state machine (`created → queued → fetching → extracted` …). | §19 (p. 30) per-state required UI; §5 universal intake state machine. |
| `queued` card shows expected adapters, queue position, permission requirements. | §19 `queued`. |
| `fetching` card shows live job trace + quota/cost warning for expensive APIs. | §19 `fetching`; §19.2 budgets. |
| **Privacy mode** selector per source (data boundary, §15) before any external/model action. | §13 "privacy mode"; §15 data boundaries. |
| Local path registration triggers read-only index (PR-005); shows boundary `local_only` by default. | §13; §15 local files. |
| Cancel observes cancellation tokens between steps. | §19.2 cancellation. |

**Trust cluster:** on each source card once claims are extracted (confidence, source count, freshness, stale, NA reason, policy boundary, verifier status). **Empty/failure:** the universal 4-part panel; `blocked_auth`/`blocked_policy`/`failed_*` rendered inline on the card without deleting it (§3).

### 6.2 Evidence Library — `/evidence` (PR-001)

- **Purpose (§13):** "Inspect raw sources, snapshots, extracted artifacts, policy notes, related claims, and agent traces."
- **Primary actions (§13):** filter by source type, source tier, status, entity, freshness, policy risk.

| Behavior | Spec anchor |
|---|---|
| Side-by-side raw snapshot vs. extracted artifacts. | §19 `extracted`: *"Show extracted artifacts side-by-side with raw snapshot."* |
| Agent traces per source: prompt version, schema version, source IDs, model, cost, output hash. | §19.2 trace retention. |
| Filters are saveable (named) and shareable across sessions. | §18 "saved filters". |
| Policy-risk filter surfaces `blocked_policy` / sensitive-boundary sources. | §13; §15. |

**Trust cluster** per source and per related claim. **Empty/failure:** universal panel.

### 6.3 Tracked Games — `/games` (PR-002)

- **Purpose (§13):** "Catalog of games with research state, confidence, tags, platforms, external IDs, market status, and project relevance."
- **Primary actions (§13):** create/merge game, research, refresh, compare, archive.

| Behavior | Spec anchor |
|---|---|
| **Merge UI + ambiguity state** as a first-class rendered state (duplicate names flag ambiguity, not error). | PR-002 acceptance; §18 "merge UI, ambiguity state"; §19.1 *"Ambiguity is a first-class state, not a failure."* |
| `research` action launches/resumes a research run; shows the **plan before expensive work**. | §14 `POST /games/{id}/research`; §19 `research_run planned`: *"Show plan before expensive or external-heavy work."* |
| `refresh` re-checks stale mutable fields, proposes patches (never overwrites). | §19 Refresh; §2 refreshability. |
| Per-game research-state indicator + aggregate confidence + market status. | §13. |

**Trust cluster** per game row (aggregate confidence, freshness, stale, verifier status of the dossier). **Empty/failure:** universal panel ("no games tracked yet → capture a Steam/itch/Roblox link to begin").

### 6.4 Dossier View — `/games/:gameId/dossier/:version?` (PR-003, PR-009)

- **Purpose (§13):** "Structured report with field-level confidence, source drawers, NA reasons, verifier findings, and version diff."
- **Primary actions (§13):** approve, reject, edit, mark NA, request source, compare versions.

This is the flagship artifact (§8). It renders **every** dossier section from §8 (p. 16) — Identity, One-sentence truth, Classification, Player fantasy, Core loops, Mechanics, Progression, Controls & game feel, Art direction, Audio direction, UX & onboarding, Market positioning, Reception, Developer context, Lessons for Phoenix Feather, Asset/code implications, Evidence table, Open questions — **with no blank fields** (NA-with-reason instead).

| Behavior | Spec anchor |
|---|---|
| **Field-level** confidence + source drawer on every field (the one-click chain, §4). | §13; §8 "Factual fields cite claims… Interpretive fields cite an analysis basis and confidence." |
| Facts vs. interpretations vs. predictions visibly distinguished per field. | §2; §8; §19.1 *"Interpretations must say they are interpretations."* |
| Approval is field-level **or** whole-version; writes an audit record (user, timestamp, version, diff, rationale). | §13; §19 `dossier verified`; §19.1 Human approval contract. |
| Approved version locks; future edits become proposed patches. | §19 `dossier approved`. |
| `compare versions` → field diff (PR-009 acceptance: "Field diffs are inspectable"). | §13 "version diff"; PR-009. |
| `contradicted` claims route to contradiction view; never silently overwritten. | §19 `claim contradicted`. |
| `request source` / `mark NA` emit `POST /claims/{id}/review`. | §14. |
| Superseded versions shown read-only. | §19 `dossier superseded`. |

**Trust cluster** on every field. **Empty/failure:** for a `draft` with gaps, the Open-questions section + per-field NA reasons *are* the structured empty state (§8 Open questions).

```tsx
// dossier-field.tsx — one field, fully trust-instrumented.
interface DossierField {
  sectionKey: string;          // §8 section
  label: string;
  value: string | null;        // null => render NA (with naReason), never blank
  // normalized from §2 claim classes (Factual/Interpretive/Predictive/Internal);
  // §11 stores claim_type as free TEXT and the §8 dossier skeleton uses e.g. 'hypothesis',
  // so this lowercase set is a UI normalization, not a literal spec-stated enum.
  claimType: "fact" | "interpretation" | "prediction" | "internal";
  trust: TrustView;            // drives badge + one-click drawer (§4)
}
```

### 6.5 Market Radar — `/market` (PR-007)

- **Purpose (§13):** "Comparable matrix, tag clusters, release timeline, signal cards, risk/opportunity board, stale data indicators."
- **Primary actions (§13):** filter by genre/tag/platform/status/freshness, export market pack.

| Behavior | Spec anchor |
|---|---|
| Signal cards show source / freshness / confidence (no invented sales or revenue). | PR-007 acceptance: *"Signals show source/freshness/confidence."*; §10 "must not invent sales, revenue, or demand certainty." |
| Comparable matrix states **similarity basis** and **difference basis** per comparable. | §10 *"Each comparable must state the similarity basis and the difference basis."* |
| Stale-data indicators prominent (current players etc. are volatile). | §13 "stale data indicators"; §10 player signals "volatile and incomplete". |
| Own-game Steamworks signals (wishlists/UTM) shown **separately**, behind RBAC, marked private-partner. | §10; §15 RBAC; §13 policy boundary. |
| Risk/opportunity board renders §10 risk + opportunity signal classes. | §10. |
| `export market pack` produces a sourced pack (signals + freshness + confidence). | §13; §18 export DoD. |

**Trust cluster** on every signal card (confidence + freshness/stale are central here). **Empty/failure:** universal panel.

### 6.6 Inspiration Graph — `/inspiration` (PR-006)

- **Purpose (§13):** "Network/list of games, mechanics, claims, projects, assets, code, and approved inspiration edges."
- **Primary actions (§13):** approve edge, reject edge, create prototype task, inspect source chain.

| Behavior | Spec anchor |
|---|---|
| **Graph/list parity** — toggle between network and list view; both fully functional. | §18 "graph/list parity"; §13 "Network/list". |
| Edges show **evidence and approval state**. | PR-006 acceptance: *"Edges show evidence and approval state."* |
| `inspect source chain` is the §4 one-click drawer (edge → source claim IDs → sources). | §13; §4; §19.1 project linkage "source claim IDs". |
| Approving an edge connects to project pillars/assets/code/prototypes. | §19.1 Project linkage contract. |
| Close inspirations require **ethical adaptation notes** before approval. | §19.1: *"Ethical adaptation notes are required for close inspirations."* |
| `create prototype task` from an edge. | §13; ties to Projects prototype plans. |

**Trust cluster** on each edge/claim node. **Empty/failure:** universal panel ("no approved edges yet").

### 6.7 Asset Library — `/assets` (PR-005)

- **Purpose (§13):** "Internal assets with previews, engine compatibility, license, dependencies, tags, and reuse notes."
- **Primary actions (§13):** search, filter, tag, link to project, link to inspiration.

| Behavior | Spec anchor |
|---|---|
| Render asset metadata from §9/§11: preview_uri, engine, asset_type, license, dependencies, tags, reuse_notes, last_indexed_at. | §9 asset metadata; §11 `assets` DDL. |
| Read-only provenance: path hash, last index, privacy boundary. | §19 `asset/code indexed`: *"Show provenance, path hash, license, dependencies, privacy boundary."* |
| `asset/code changed` (hash differs) → schedule re-summarization / link refresh; surfaced as a state. | §19 `asset/code changed`. |
| Indexing never modifies project files. | PR-005 acceptance: *"No project file changes after scan."* |

**Trust cluster** per asset (here `confidence`/`verifier` may be NA_NOT_APPLICABLE for purely internal Tier-0 facts; freshness = last_indexed_at; policy boundary = `local_only` by default). **Empty/failure:** universal panel ("no projects indexed → register a path in Projects").

### 6.8 Code Library — `/code` (PR-005)

- **Purpose (§13):** "Reusable systems/scripts with summaries, API surface, dependencies, tests, and linked mechanics."
- **Primary actions (§13):** search function/class, dependency graph, copy reference, open in project.

| Behavior | Spec anchor |
|---|---|
| Render code metadata from §9/§11: module_name, file_path, summary, public_api, reusable_pattern, dependencies, tests_present, quality_notes. | §9 code metadata; §11 `code_blocks` DDL. |
| Dependency graph view (uses graph/list parity pattern). | §13; §18; §12 graph traversal. |
| `open in project` opens the file via Tauri's native local file access (read-only context). | §13; locked architecture (native local file access). |
| Linked-mechanics back-reference into dossiers / inspiration edges. | §13 "linked mechanics"; §9 linking. |

**Trust cluster** per code block (freshness = last_indexed_at; boundary `local_only`). **Empty/failure:** universal panel.

### 6.9 Projects — `/projects/:projectId?` (PR-005)

- **Purpose (§13):** "Internal game project pages with pillars, references, assets, code, open questions, and prototype plans."
- **Primary actions (§13):** add pillar, link inspiration, view missing capabilities, export brief.

| Behavior | Spec anchor |
|---|---|
| `POST /projects/{id}/index` schedules a read-only local/repo index run; shows live job trace. | §14; §19 indexed; PR-005. |
| **View missing capabilities** — surfaces "missing capability records" from the Asset/Code Linker. | §13; §7 Asset/Code Linker outputs ("missing capability records"). |
| `link inspiration` connects approved edges to pillars/assets/code/prototypes. | §19.1 Project linkage. |
| `export brief` includes references/evidence. | §13; §18 export DoD. |

**Trust cluster** on linked references/edges. **Empty/failure:** universal panel ("no path registered → register a local project path").

### 6.10 Verifier Queue — `/verifier` (PR-004)

- **Purpose (§13):** "Quality-control queue for unsupported, contradicted, stale, policy-risk, and human-review-needed items."
- **Primary actions (§13):** resolve, request source, mark NA, refresh, merge duplicate, override with reason.

| Behavior | Spec anchor |
|---|---|
| Lists unresolved verifier findings; lanes for unsupported / contradicted / stale / policy-risk / needs-review. | §14 `GET /verifier-queue`; §13. |
| Each item opens source chain (§4) + verifier finding (blockers, suggested patches). | §7 Verifier outputs; §4. |
| Actions map to `POST /claims/{id}/review` (resolve/request source/mark NA) + refresh + merge. | §14. |
| **Override with reason** is audited (override is a logged canonical action). | §13; §15 Audit: *"Log… overrides…"* |
| User can resolve findings (acceptance). | PR-004 acceptance: *"User can resolve findings."* |
| Verifier framed as adversarial / rewarded for blocking false confidence — the queue presents blockers, not soft suggestions. | §19.1 Verifier pass; product philosophy. |

**Trust cluster** per queued item. **Empty/failure:** "queue empty" is a *success* empty state; otherwise universal panel.

### 6.11 Admin Settings — `/settings` (PR-008)

- **Purpose (§13):** "Providers, keys, rate limits, source policies, data boundaries, local folders, refresh schedules, RBAC, evals."
- **Primary actions (§13):** configure provider, rotate keys, set policies, run eval suite.

| Behavior | Spec anchor |
|---|---|
| Configure provider adapters via `POST /settings/providers`; UI is provider-agnostic (Claude-first, OpenAI second, no SDK lock-in). | §14; PR-008: *"No agent directly depends on one SDK."* |
| **Keys never displayed**; stored via OS keychain (Tauri secret manager); rotation is an action, never a reveal. | §15 Secrets: *"Never put them in prompts, traces, logs, or client responses."*; locked architecture (OS keychain). |
| Data boundaries editable per-source/per-project (`local_only` … `full_upload_allowed`). | §15 Data boundaries. |
| Local folder registration for read-only indexing + ignore patterns + secret-scan status. | §15 Local files. |
| Refresh schedules, rate limits/cooldowns, RBAC, run eval suite. | §13; §19.2; §16 evals. |
| Sensitive actions (rotate keys, change policy, override) are audited. | §15 Audit. |

**Trust cluster** is mostly N/A here (config, not claims) but policy-boundary surfaces remain central. **Empty/failure:** "no provider configured → research is blocked; configure Claude or OpenAI" with a direct CTA (this is the bootstrap empty state the whole app depends on).

---

## 7. Progressive Disclosure Strategy (§18 mitigation)

§18 names UI complexity a Medium risk with mitigation *"Progressive disclosure, saved filters, graph/list parity."* Applied concretely:

| Pattern | Where | Rule |
|---|---|---|
| **Collapsed-by-default detail** | Dossier sections, source cards, signal cards | Default shows the assertion + TrustCluster; the source chain, agent trace, raw snapshot, and contradiction detail expand on demand (§4 drawer). |
| **Saved / named filters** | Evidence Library, Tracked Games, Market Radar, Asset Library, Code Library, Verifier Queue | `saved-filters.tsx` persists named filter sets; restored across sessions. |
| **Graph/list parity** | Inspiration Graph, Code Library dependency graph | `graph-list-toggle.tsx` — every graph has an equivalent list; no information is graph-only. |
| **Two-tier trust display** | TrustCluster everywhere | Glanceable chips at rest; numeric scores, tiers, quotes, contradictions only on hover/click. Honors "fast for capture / precise for verification." |

> **Implementation choice (beyond spec):** the specific collapse/expand affordances and the two-tier chip→detail trust display are implementation decisions serving the spec's stated mitigation.

---

## 8. Theming, Conventions, and Build Notes

| Concern | Decision | Anchor |
|---|---|---|
| Styling | Tailwind v4 with semantic CSS tokens for confidence/staleness/policy states (`--color-trust-*`, `--color-stale`, `--color-na`). | Locked architecture |
| File naming | kebab-case flat component files (e.g. `dossier-view-screen.tsx`, `confidence-badge.tsx`). | Locked architecture |
| Language | TypeScript throughout the React UI; render-view types derive from `packages/shared` zod schemas (source-item, claim, dossier, adapter-result, verifier-report). | Locked architecture |
| Native integration | Local file open/preview and read-only path registration go through the Tauri Rust shell's native file access; UI never writes to indexed projects. | Locked architecture; PR-005 |
| Live ops surfaces | `job-trace.tsx` + a global job/cost indicator in `app-shell.tsx` expose budgets, quotas, costs, and cancellation per §19.2. | §19.2 |
| Accessibility | Confidence/stale state never conveyed by color alone — always paired with label text/icon. | Implementation choice (beyond spec) |

---

## Open questions / TODO

1. **Trust cluster on internal Tier-0 records.** §13 mandates the full 7-element trust cluster on *every* screen, including Asset/Code Library. For purely internal, hash-derived facts (Tier 0), `confidence` and `verifier_status` are arguably always `confirmed`/N/A. Confirm whether to render the full cluster (current plan: render, using `NA_NOT_APPLICABLE` where a dimension doesn't apply) or a reduced internal variant.
2. **"Compare" on Tracked Games vs. "compare versions" on Dossier View.** §13 lists `compare` under Tracked Games primary actions and `compare versions` under Dossier View. Assumed: Tracked Games `compare` = cross-game side-by-side; Dossier `compare versions` = PR-009 version diff. Needs confirmation that these are distinct features.
3. **Export formats.** §13 names "export market pack" (Market Radar), "export brief" (Projects), and §18 DoD names dossier export "with evidence table and bibliography." The spec does not specify formats (PDF/MD/JSON) or whether export is a UI action triggering a backend job. Needs decision.
4. **Where the source chain renders on graph-only nodes.** §4 drawer is well-defined for claims/fields; for the Inspiration Graph "inspect source chain" on an *edge*, confirm the edge→claim mapping surface (current plan: edge carries `source_claim_ids` per §19.1, drawer aggregates them).
5. **RBAC in a single-user desktop context.** §13/§15 mandate RBAC (private analytics, approval rights, admin). For the v1 single-developer Tauri deployment, clarify whether RBAC UI ships now (roles/permissions screens) or is stubbed to a single owner role with the structure in place for later collaboration (Phase 6 "collaboration").
6. **Real-time update transport.** Live job traces / processing-state cards (§19) imply push updates from the worker fleet to the webview. Transport (Tauri events vs. polling `GET /sources/{id}` vs. SSE from core) is unspecified and is an implementation decision to lock before Inbox build.
7. **Notifications for stale/refresh.** §5 (Phase 5) and §19 schedule refreshes; the spec does not state whether stale claims surface as OS-level Tauri notifications or only in-app badges. Needs decision.
