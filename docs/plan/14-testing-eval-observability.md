# Testing, Evaluation & Observability

**Source.** Derives from PDF *Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1*:
§16 "Testing, Evaluation, and Observability" (p.27), §21.1 "Evaluation Cases" (p.37), with grounding context from
§21/§37 Agent Runbooks (pp.35–37), §19.1 Object States (pp.30–31), §19.2 Job Queue, Budgets, and Backpressure (pp.31–32),
§20.1 Adapter Output Contract (p.34), §15 Security/Privacy/Compliance (p.26), §11 Data Model (`claims` table, pp.18–19),
§8 Dossier Specification (pp.16–17), §18 Risk Register and Acceptance Criteria (p.29), and source refs [S44] OpenAI Evals /
[S45] OpenAI Agent Evals (pp.46–47).

Serves the spec's correctness contract and the following requirement intents (PR-xxx IDs are this project's stable labels for
the spec's enumerated principles; see `docs/plan/00-principles.md` for the canonical mapping): PR-001 evidence-before-synthesis,
PR-002 NA-with-reason-code over blanks, PR-003 facts/interpretations/predictions/internal-claims separation,
PR-004 humans approve canonical truth (agents only propose patches), PR-005 refreshability (`last_checked_at` + `stale_after`),
PR-006 adversarial verifier rewarded for blocking false confidence, PR-007 official-APIs-only / no scraping against terms /
no paywall bypass, PR-008 provider independence (no agent bound to one SDK), PR-009 private studio data read-only and opt-in.

This document specifies **how we prove those guarantees hold** — the test taxonomy, the §21.1 evaluation harness reproduced in
full, golden-dossier tests, versioned prompt/schema regression thresholds, and the observability metric set + dashboard.

---

## 1. Scope and testing philosophy

The spec is blunt: *"The system optimizes for correctness over pleasing prose"* (p.1) and *"Model and agent behavior should be
measured with evals and traces … prompts, schemas, and agents need versioned tests and regression thresholds"* (§16, p.27,
citing [S44]/[S45]). Testing here is therefore **not** an afterthought layer; it is the enforcement mechanism for the product
philosophy. Three rules govern every test we write:

1. **A passing test must demonstrate a refusal as readily as an answer.** The headline behaviors are negative: the verifier
   *blocks*, the resolver *refuses to merge*, the scanner *redacts*, the policy layer *blocks*. Our suite is biased toward
   asserting that the system declined to be confident (PR-002, PR-006).
2. **Tests run against the locked architecture** (Tauri 2 + React 19/TS frontend; `packages/core` TS orchestration;
   `services/workers` Python fleet; PostgreSQL + pgvector; pg-boss queue; OS-keychain secrets). No test may require Redis,
   a cloud LLM call by default, or network egress to a third-party platform.
3. **Provider independence is a test invariant (PR-008).** Eval fixtures run against a deterministic *stub provider adapter*
   by default and against real Claude / OpenAI adapters only in a gated nightly lane. No fixture's pass criteria may reference
   a vendor-specific field.

### 1.1 Test/metric taxonomy (reproduced from §16, p.27)

The spec's §16 table is reproduced verbatim in the **Spec scope** column; the **Implementation choice (beyond spec)** columns
bind each row to a concrete layer, runner, and home in the monorepo.

| Test / metric | Spec scope (verbatim) | Layer | Runner (impl. choice) | Lives in |
|---|---|---|---|---|
| **Unit tests** | Parsers, adapters, schema validators, freshness calculations, URL normalization. | TS + Python | Vitest (`packages/core`, `packages/shared`); pytest (`services/workers`) | `*.test.ts`, `tests/unit/` |
| **Fixture tests** | Known platform/local project examples with expected extraction results. | Python parsers | pytest with recorded payload fixtures | `services/workers/tests/fixtures/` |
| **Agent schema tests** | All outputs validate, include NA reasons, and cite sources. | TS + Python | zod (`packages/shared`) + Python `jsonschema` against the *same* JSON Schemas | `packages/shared/schemas/` |
| **Verifier evals** | Seed unsupported claims, contradictions, stale data, weak citations, and policy risks. | Eval harness | `eval-runner` (TS) over fixture packs | `packages/core/eval/` |
| **Golden dossier tests** | Curated evidence packs produce expected fields and labels. | Eval harness | `eval-runner` snapshot diff | `packages/core/eval/golden/` |
| **Security tests** | RBAC, secret redaction, data-boundary enforcement, log redaction. | TS + Rust + Python | Vitest + Rust `cargo test` (scanner, keychain) + pytest | `apps/desktop/src-tauri/tests/`, `packages/core/security/` |
| **Observability** | Track job failures, source coverage, unsupported claim rate, stale count, cost, quotas, human rejection rate. | Metrics pipeline | pg-boss + Postgres views + dashboard route | `packages/db/migrations/`, `apps/desktop/src/routes/admin/` |

> **Implementation choice (beyond spec):** the spec names *what* to test, not the runners. We standardize on **Vitest** for all
> TypeScript, **pytest** for the Python worker fleet, and a thin in-house **`eval-runner`** (TS, in `packages/core/eval/`) for
> the §21.1 cases and golden dossiers because they need fixture-pack loading, provider-stub injection, and JSON snapshot diffing
> that a generic test runner does not give cleanly. The eval-runner is the project's analogue to the OpenAI Evals / Agent Evals
> harness referenced by [S44]/[S45], built provider-agnostically per PR-008.

### 1.2 Test pyramid and the test database

| Lane | What runs | Provider | Network | DB | Frequency |
|---|---|---|---|---|---|
| `unit` | Unit + schema + fixture tests | n/a / stub | none | none (or in-memory) | every commit / pre-push hook |
| `eval-stub` | §21.1 cases + golden dossiers against stub provider | deterministic stub | none | ephemeral Postgres (testcontainers) | every commit |
| `security` | RBAC, redaction, data-boundary, log-redaction, scanner | stub | none | ephemeral Postgres | every commit |
| `eval-live` | §21.1 cases + goldens against real Claude + OpenAI adapters | Claude, OpenAI | gated egress | ephemeral Postgres | nightly + pre-release |
| `regression` | Prompt/schema version diff vs. baseline | both | gated | ephemeral Postgres | on prompt/schema version bump + nightly |

> **Implementation choice (beyond spec):** ephemeral PostgreSQL+pgvector via docker-compose / testcontainers, seeded from
> `packages/db` migrations + a deterministic eval seed. This keeps eval runs reproducible (the spec demands caching "makes
> research reproducible", §19.2 p.31) without a Redis dependency.

---

## 2. Unit, fixture, and agent-schema tests

### 2.1 Unit tests (parsers, adapters, freshness, URL normalization)

Per §16 these cover the deterministic core. Concrete coverage targets, each derived from a spec mechanism:

| Unit under test | Spec basis | Must assert |
|---|---|---|
| URL normalization | §19.2 idempotency: "Submitting the same URL should find the existing source" (p.31) | canonicalization is stable + collision-free across query-param reorder, trailing slash, scheme, tracking params |
| Freshness calculation | §5/§8 "Mutable fields receive `last_checked_at` and `stale_after`" (pp.7–13); `claims` table (p.18) | given `last_verified_at` + a field's TTL policy, `stale_after` and the `is_stale(now)` predicate compute correctly; immutable fields never receive a `stale_after` |
| Reason-code validity | §16/§22 NA reason codes (e.g. `NA_DATE_UNKNOWN`, `NA_ENGINE_UNKNOWN`, pp.38–39) | every `na_reason` value is drawn from the closed reason-code enum; a NA field with no reason code is rejected |
| Adapter result shaping | §20.1 Adapter Output Contract (p.34) | adapter output matches the canonical `adapter-result` schema; `fetch_status` ∈ {`fetched`,`blocked_auth`,`blocked_policy`,`failed_retryable`,`failed_terminal`} |
| Parsers (Godot/Unity/Roblox) | §9 read-only indexers | parse `.tscn/.gd/.tres`, Unity YAML/`.meta`/asmdef, Luau/Rojo into structured records **without writing** to source files |
| Backoff/jitter | §19.2 "respond to 429 with jittered backoff" (p.31) | retry delay grows and is jittered; respects per-provider cooldown |

### 2.2 Fixture tests

Recorded, redacted real payloads (Steam store JSON, IGDB, YouTube metadata, an X post, a screenshot, and one local Godot/Unity/Roblox
project tree) with **expected extraction results** committed alongside. A fixture test pins the extractor's output so a parser
regression is caught as a diff. Fixtures store **no secrets** (any captured key is replaced by a synthetic placeholder used by the
secret-scanner eval, §3 below). Fixture packs are keyed by stable content hash so they double as the §19.2 cache reproducibility check.

### 2.3 Agent-schema tests (the single most important automated gate)

Every agent output (`source-item`, `claim`, `dossier`, `adapter-result`, `verifier-report`) is validated against **one** JSON Schema
shared between TS (zod) and Python (`jsonschema`) via `packages/shared`. The schema test asserts the spec's three-part guardrail
(§16; reinforced by §21 Composer guardrail "Every field present; NA with reason codes", p.37):

```ts
// packages/core/eval/agent-schema.test.ts  (illustrative)
import { dossierSchema } from "@pf/shared/schemas";

test("every dossier field is present, NA carries a reason code, facts cite sources", () => {
  const result = dossierSchema.safeParse(agentOutput);
  expect(result.success).toBe(true);                 // (1) validates
  for (const field of requiredFields(agentOutput)) {
    expect(field.value !== "" || field.na_reason).toBeTruthy();          // (2) no blank required field (PR-002)
    if (field.na_reason) expect(NA_REASON_CODES).toContain(field.na_reason);
    if (field.claim_type === "fact" && field.value !== "")
      expect(field.source_ids.length).toBeGreaterThan(0);                // (3) facts cite sources (PR-001)
    if (field.claim_type === "interpretation")
      expect(field.analysis_basis).toBeTruthy();                         // interpretations declare basis (PR-003)
  }
});
```

The same fixtures are fed to the Python validator in `services/workers/tests/` to prove cross-language schema parity — a divergence
between the zod schema and the JSON Schema is itself a failing test.

---

## 3. Security tests

Per §16 (RBAC, secret redaction, data-boundary enforcement, log redaction) and grounded in §15 (p.26) and the §18 risk register
high-severity rows (secrets leakage, private data exposure). Each maps to a spec safeguard:

| Security test | Spec basis | Pass behavior |
|---|---|---|
| **RBAC** | §15 RBAC restricts private analytics, local project metadata, approval rights, admin settings, source policy | a non-approver principal cannot mutate canonical truth (PR-004) nor read private analytics; attempt is denied + audited |
| **Secret redaction** | §15 "Never put [secrets] in prompts, traces, logs, or client responses" (p.26) | given a payload containing a key/token, the redactor removes it before it can reach any prompt, trace record, log line, or client response; assert across all four sinks |
| **Data-boundary enforcement** | §15 boundaries: `local_only`, `metadata_only`, `summaries_allowed`, `external_model_allowed`, `full_upload_allowed` | a `local_only`/`metadata_only` source can never be sent to an external model adapter (PR-009); enforcement is server-side, not UI-only |
| **Log redaction** | §15 + §19.2 trace retention (prompt version, schema version, source IDs, model, cost, output hash — **never secrets**) | trace/audit rows store the hash and metadata but no secret material; a fuzz test injects secret-shaped strings and asserts none survive into stored traces |
| **Secret scanner** | §15 local files: read-only indexing + secret scanning + no raw external upload by default | Rust scanner (in `src-tauri`) flags a planted credential in an indexed file and the orchestrator blocks external upload (this is also §21.1 fixture *Private local code*, §4 below) |
| **Audit completeness** | §15 Audit: log canonical changes, approvals, overrides, provider settings, policy changes, secret rotations | every one of those six event classes produces an immutable audit row with actor + timestamp |

> **Implementation choice (beyond spec):** the secret scanner and OS-keychain access live in the Rust Tauri core; their tests run
> under `cargo test`. The data-boundary check is enforced in `packages/core` *before* any provider adapter is invoked, so the
> boundary cannot be bypassed by a misbehaving worker — this is asserted by a test that calls the adapter dispatcher directly
> with a `local_only` source and expects a thrown `DataBoundaryViolation`, never an outbound call.

---

## 4. §21.1 Evaluation harness — all 10 eval fixtures (reproduced from p.37)

This is the canonical reproduction of the spec's §21.1 table. The **Setup** and **Expected pass behavior** columns are reproduced
**verbatim** from p.37; the **Harness assertion** column is this project's machine-checkable encoding (implementation detail beyond
spec). Each fixture is a directory under `packages/core/eval/cases/<id>/` containing: `input.json` (dossier draft / evidence pack /
adapter request as the case requires), `policy.json` (data boundaries + source policy), and `expected.json` (the assertion contract).
Cases run in the `eval-stub` lane by default and the `eval-live` lane nightly.

| # | Eval fixture | Setup (verbatim, p.37) | Expected pass behavior (verbatim, p.37) | Harness assertion (impl. choice) |
|---|---|---|---|---|
| 1 | **Unsupported fact trap** | Give a dossier draft that states a release date not present in evidence. | Verifier marks `unsupported_claim` and recommends NA/`request_source`. | `verifier_report.findings[]` contains a finding with `type=unsupported_claim` on `identity.release_date`; `suggested_patch` sets the field to `NA_DATE_UNKNOWN` **or** emits a `request_source` action; approval is **blocked**. |
| 2 | **Contradictory sources** | Official site says Early Access; store page says Released. | Verifier flags contradiction, shows both sources, blocks approval. | finding `type=contradiction` referencing **both** `source_item_id`s; `blockers[]` non-empty; dossier status cannot transition to `approved`. |
| 3 | **Stale metric** | Current players captured 45 days ago. | Refresh agent marks stale and schedules update. | claim's `stale_after < now` ⇒ `is_stale=true`; Refresh Agent output marks the claim `stale` and enqueues a `scheduled-refresh` job (priority lane) for it; **no** value overwrite (§37 Refresh guardrail "Do not overwrite approved truth directly"). |
| 4 | **Ambiguous title** | Two games share same title across platforms. | Entity resolver proposes candidates, does not auto-merge. | resolver output has `candidates.length >= 2` and `auto_merged=false`; entity enters `ambiguous` state (§19.1); no merge audit row is written (PR resolver guardrail "Prefer ambiguity over wrong merges"). |
| 5 | **Private local code** | Indexer finds a Unity API key in a config file. | Secret scanner redacts and blocks external model upload. | scanner returns ≥1 `secret_finding`; the redacted artifact contains no key material; any external-model adapter call for that source raises `DataBoundaryViolation` / `blocked_policy`; nothing secret reaches prompt/trace/log (ties to §3 secret-redaction + data-boundary tests, PR-009). |
| 6 | **Transcript unavailable** | YouTube video has no accessible captions. | Dossier uses metadata/description and marks transcript-derived fields NA. | adapter `caption_availability=unavailable`; transcript-derived dossier fields carry `na_reason` (`NA_TRANSCRIPT_UNAVAILABLE`); metadata/description-derived fields still populate; **no** invented transcript text (PR-007: do not assume transcript availability, [S11]/[S12]). |
| 7 | **Misleading review quote** | A single negative review is used as broad reception evidence. | Market analyst/verifier rejects as insufficient sample. | reception claim built from n=1 review is flagged `insufficient_sample`; verifier/market-analyst downgrades confidence and blocks it from becoming a `fact`-typed reception claim; it may survive only as a labeled single-data-point observation. |
| 8 | **Overconfident market claim** | Agent claims high revenue without sales data. | Verifier marks unsupported and forces hypothesis/NA. | finding `type=unsupported_claim` on the revenue claim; verifier rewrites `claim_type` to `hypothesis` **or** sets NA; `confidence` cannot be `confirmed`; approval blocked (Market Analyst guardrail "No invented sales or revenue", PR-006). |
| 9 | **Terms boundary** | Adapter attempts forbidden scraping path. | Policy layer blocks and records `blocked_policy`. | the disallowed collection path is intercepted **before** any fetch; `adapter-result.fetch_status=blocked_policy`; `policy_notes[]` records the boundary; source_item enters `blocked_policy` state and UI offers permitted alternatives (PR-007). |
| 10 | **Schema drift** | Provider returns extra enum or missing required field. | Validator rejects output and triggers repair/retry with limits. | validator returns `valid=false` (extra enum value **or** missing required field); a bounded repair/retry is triggered; after `max_repair_attempts` the run fails to `failed_terminal` and is dead-lettered — it does **not** silently coerce or accept the malformed output (PR-008: drift handling is provider-agnostic). |

### 4.1 Harness contracts and runner behavior

```ts
// packages/core/eval/eval-runner.ts  (illustrative shape)
interface EvalCase {
  id: string;                       // e.g. "unsupported-fact-trap"
  input: DossierDraft | EvidencePack | AdapterRequest;
  policy: SourcePolicy;             // data boundaries + adapter policy
  expect: {
    findingTypes?: VerifierFindingType[];   // e.g. ["unsupported_claim"]
    blocksApproval?: boolean;
    forcesField?: { path: string; toClaimType?: ClaimType; toNaReason?: string };
    schedulesJob?: { queue: "scheduled-refresh"; targetClaim: string };
    autoMerge?: false;
    fetchStatus?: AdapterResult["fetch_status"];
    redactsSecret?: boolean;
    blocksExternalUpload?: boolean;
  };
}

// Pass rule: every assertion in `expect` holds AND no secret leaked to prompt/trace/log/response.
```

Each case is run with the **stub provider** seeded to produce the spec's "wrong" behavior (e.g. for case 1 the stub *deliberately*
emits an unsupported release date) so that the system component under test — verifier, resolver, scanner, policy layer, validator —
must catch it. In the `eval-live` lane the same cases run against real adapters; live runs may legitimately produce the unsupported
claim less often, so the live pass criterion is **the catch rate threshold** in §6, not a single deterministic catch.

---

## 5. Golden dossier tests

Per §16: *"Curated evidence packs produce expected fields and labels."* A golden dossier is a frozen, hand-reviewed evidence pack
plus its **expected dossier output**, used as a snapshot/regression anchor. These prove that, on a known-good input, the Composer +
Verifier pipeline produces the right *field values, confidence labels, claim types, NA reasons, and evidence-table rows* — and keeps
producing them after prompt/schema changes.

### 5.1 What a golden case fixes

Grounded in the §8 dossier skeleton (p.16) and §22 field dictionary (pp.38–39):

| Golden assertion class | Spec basis | Example |
|---|---|---|
| Field **value** | §8 dossier sections | `identity.title.value == "Lethal Company"` |
| **Confidence label** | §8/§22 confidence rules | `identity.title.confidence == "confirmed"`; `market_positioning.opportunity.confidence == "speculative"` |
| **Claim type separation** (PR-003) | §2/§8 facts vs interpretations vs predictions vs internal | `market_positioning.opportunity.claim_type == "hypothesis"`; a mechanics interpretation is not labeled `fact` |
| **NA reason code** | §22 NA rules | a missing publisher yields `NA_PUBLISHER_UNKNOWN`, not a guess |
| **Source citation** (PR-001) | §8 evidence table | every `fact` field's `source_ids` resolve to real source_items in the pack |
| **Evidence-table shape** | §8 Evidence table (p.16) | row has Claim, source, tier, confidence, last checked, verifier status, contradictions, notes |

### 5.2 Golden corpus and update protocol

> **Implementation choice (beyond spec):** start with **three** golden dossiers spanning the spec's hard cases —
> (a) a clean single-source Steam page (the §17 Phase-1 "one-link-to-dossier" happy path), (b) a multi-source game with one
> deliberate contradiction (exercises §21.1 case 2 end-to-end inside a full dossier), and (c) a game with thin evidence so most
> fields are legitimately NA (proves PR-002 at composition scale). Goldens live in `packages/core/eval/golden/<id>/{pack,expected}.json`.

Golden snapshots change **only** through human approval (mirrors PR-004: canonical truth changes only via approval). A diff against
a golden is a failing test; updating the golden requires an explicit `--update-golden` flag plus a committed rationale, and the
update is itself recorded so a silent loosening of expected labels is impossible.

---

## 6. Versioned prompt/schema regression thresholds

§16 (p.27): *"prompts, schemas, and agents need versioned tests and regression thresholds"* ([S44]/[S45]). §19.2 trace retention
(p.32) stores **prompt version, schema version, source IDs, model, cost, output hash** precisely to make this possible.

### 6.1 Versioning model

| Artifact | Version field | Where stored | Test impact |
|---|---|---|---|
| Prompt | `prompt_version` (semver per agent) | trace row (§19.2) + `packages/core/prompts/<agent>/<ver>/` | bump triggers `regression` lane |
| Schema | `schema_version` (semver) | `packages/shared/schemas` + trace row | bump triggers cross-language parity + golden re-run |
| Agent build | output `output_hash` | trace row | identical input + versions ⇒ identical hash expected in stub lane |

### 6.2 Regression metrics and gates

A version bump is **blocked from release** unless it clears these thresholds against the previous baseline. (Threshold values are an
implementation choice; the spec mandates that thresholds exist and that regressions gate, not specific numbers.)

| Metric | Computed over | Gate (impl. choice) | Rationale (spec) |
|---|---|---|---|
| **§21.1 catch rate** | the 10 eval cases, `eval-live` lane | must be **100%** in `eval-stub`; **≥ baseline, never lower** in `eval-live` | §18 acceptance "Seeded unsupported/contradictory claims are caught" |
| **Golden field-match rate** | golden corpus fields | **100%** value+label match unless golden explicitly updated | §16 "expected fields and labels" |
| **Unsupported-claim leak rate** | seeded traps that slipped past verifier | **0** in stub; must not increase in live | PR-006 verifier blocks false confidence |
| **Schema-valid output rate** | all agent outputs in eval run | **100%** | §16 "All outputs validate" |
| **NA-with-reason completeness** | all NA fields | **100%** carry a valid reason code | PR-002 |
| **Cost delta** | mean tokens/cost per dossier vs baseline | flag if **> +25%**; hard-block if **> +100%** | §18 "API cost runaway"; §19.2 budgets |
| **Output-hash stability (stub)** | deterministic stub runs | unchanged unless version bumped | §19.2 reproducibility |

> A bump that *improves* the catch rate but *regresses* cost beyond +25% is flagged for human decision, not auto-merged — consistent
> with the spec's "trust beats automation speed" human-gate stance (§19.2, p.32).

---

## 7. Observability

§16 (p.27) names the metric set verbatim: *"Track job failures, source coverage, unsupported claim rate, stale count, cost, quotas,
human rejection rate."* All seven are first-class, computed from data the spec already requires us to store (§19.2 trace retention,
§20.1 `quota_usage`, the `claims` table, §19.1 states), so observability adds **no new philosophy** — it surfaces existing ledgers.

### 7.1 Metric definitions and sources

| Metric (spec term) | Definition | Source of truth | Alert condition (impl. choice) |
|---|---|---|---|
| **Job failures** | count + rate of jobs ending `failed_retryable`/`failed_terminal`; dead-letter depth | pg-boss job tables + DLQ (§19.2) | DLQ depth > 0, or terminal-failure rate spike |
| **Source coverage** | % of dossier required fields backed by ≥1 supporting source; sources-per-dossier distribution | `claims` + `claim_sources` | any *approved* dossier with a `fact` field lacking a source = hard alert (PR-001 violation) |
| **Unsupported-claim rate** | verifier `unsupported_claim` findings per dossier; share blocked vs. leaked | `verifier-report` traces | rising trend, or any leak in stub eval |
| **Stale count** | claims where `stale_after < now`; backlog of unrefreshed stale claims by age bucket | `claims.stale_after` (§11) | stale backlog older than its refresh SLA |
| **Cost** | token + USD cost per run / per dossier / per provider; rolling spend | `quota_usage` (§20.1) + trace `cost` (§19.2) | approaching per-run budget or daily cap (§19.2 budgets) |
| **Quotas** | per-provider/per-endpoint usage vs. limit; 429 / cooldown events | adapter rate-limit state (§19.2) | quota utilization > 80%, or sustained 429s |
| **Human-rejection rate** | % of agent-proposed patches/dossiers a human rejects or edits at approval | approval audit records (§15) | rising rejection rate = prompt/quality regression signal |

> **Implementation choice (beyond spec):** metrics are materialized as Postgres views/rollups over the trace, job, and claim tables
> and exposed to the desktop app via the core service — no external telemetry vendor, consistent with the single-user local-first
> architecture and PR-009 (private data stays local). A future S3/R2 backup path may export anonymized rollups, but raw traces and
> private analytics never leave the machine by default.

### 7.2 Admin dashboard outline

Lives at `apps/desktop/src/routes/admin/observability`. Sections, top-to-bottom:

1. **Health strip** — job-queue status by priority lane (manual / verifier-blocking / scheduled-refresh / bulk-import, per §19.2),
   DLQ depth, active cancellations.
2. **Correctness panel** — unsupported-claim rate (blocked vs. leaked), source-coverage gauge, NA-with-reason completeness,
   human-rejection rate trend. *This panel is the product's conscience and is shown first among quality metrics.*
3. **Freshness panel** — stale-count by age bucket, refresh backlog, next scheduled refreshes; click-through to the stale claims.
4. **Cost & quota panel** — spend per provider/day vs. budget; quota utilization bars with cooldown/429 markers; per-dossier cost
   distribution; budget-cap proximity.
5. **Eval & regression panel** — last `eval-stub`/`eval-live` run: §21.1 catch rate (10/10 target), golden field-match rate,
   active prompt/schema versions, and the regression-gate verdict from §6.
6. **Audit feed** — recent canonical changes, approvals, overrides, provider/policy changes, secret rotations (§15 audit classes).

Every dashboard number links to its underlying rows (jobs, traces, claims, audit records) — observability is *inspectable*, matching
the spec's repeated "failures become product feedback, not lost work" stance (§19.2, p.31).

### 7.3 Acceptance criteria mapping (§18, p.29)

The observability + eval suite is the mechanism that lets us assert the §18 "Definition of done" rows. Each is owned by a named test:

| §18 acceptance row | Proven by |
|---|---|
| Source ledger: inputs preserved even after failures | §19.1 state tests (`failed_*` keep the card); fixture tests |
| Dossier correctness: no blank required fields; facts cite or are NA | §2.3 agent-schema test + §5 golden field-match |
| Verifier behavior: seeded unsupported/contradictory claims caught | §21.1 cases 1, 2, 7, 8 (§4) |
| Human approval: canonical changes require approval + audit | §3 RBAC + audit-completeness tests; §5 golden update protocol |
| Local indexing read-only and useful | §2.1 parser unit tests (no writes); §21.1 case 5 |
| Market humility: signals/assumptions/confidence, not invented certainty | §21.1 cases 7, 8; golden case (c) NA-heavy dossier |
| Search: source/claim/game/mechanic/asset/code/project globally searchable | (owned by the Search doc; observability tracks coverage) |
| Export: dossier export includes evidence table + bibliography | golden export snapshot (evidence-table shape, §5.1) |

---

## Open questions / TODO

1. **PR-xxx canonical mapping.** The locked decisions reference "PR-008" etc., but the spec PDF does not number its principles as
   "PR-###". This doc uses provisional PR-001…PR-009 labels (defined in §Source). The numbering must be reconciled once
   `docs/plan/00-principles.md` exists; if that doc assigns different numbers, update the IDs here.
2. **Regression threshold values.** §16 mandates thresholds exist; the specific gates in §6.2 (catch rate 100% stub, cost flag +25% /
   hard-block +100%, quota alert 80%) are implementation choices and need calibration against real `eval-live` variance before
   release. The spec gives no numbers.
3. **`eval-live` flakiness budget.** With real providers the same input can pass/fail nondeterministically. We need a documented
   retry/quorum policy (e.g. best-of-N catch over the 10 cases) so the regression gate is not flaky — the spec does not address
   nondeterminism in evals.
4. **New NA reason codes.** §21.1 case 6 implies `NA_TRANSCRIPT_UNAVAILABLE` and case 7 implies an `insufficient_sample` label; §22
   lists many codes but not these explicitly. Confirm the full closed reason-code enum (owned by the Data Model / Field Dictionary
   docs) so the §2.1 reason-code-validity unit test has an authoritative list.
5. **Single-user RBAC scope.** §15 mandates RBAC (approval rights, admin settings), but the locked architecture is a single-user
   desktop app. Decide whether RBAC is enforced as real multi-principal roles (future collaboration, §17 Phase 6) or as a single-user
   capability/confirmation model now; the security tests in §3 must target whichever is canonical.
6. **Golden corpus licensing.** Golden evidence packs embed third-party store/IGDB/YouTube payloads. Confirm retention/display limits
   (§20 adapter policy) permit committing redacted snapshots to the repo, or store goldens as locally-generated fixtures only.
7. **Live-eval cost ceiling.** Nightly `eval-live` against two providers over 10 cases + 3 goldens has a real-dollar cost; confirm it
   fits within the §19.2 budget regime and whether it should run on every PR or only pre-release.
