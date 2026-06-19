# Security, Privacy, Compliance & Terms Boundaries

## Source

- **Primary spec sections / pages:**
  - §15 *Security, Privacy, Compliance, and Terms Boundaries* — PDF p. 26 (the six security-area rows: Secrets, RBAC, Data boundaries, Adapter policy, Local files, Audit).
  - §20 *Adapter Field Maps and Compliance Checklists* — PDF p. 33–34 (per-adapter "Policy/guardrail" columns; §20.1 Adapter Output Contract).
- **Supporting / cross-referenced spec material:**
  - §1.1 Product Requirements (PDF p. 4): PR-005 read-only indexing, PR-007 own-game analytics where authorized, PR-008 provider abstraction.
  - §2 Correctness Model (PDF p. 4): NA reason codes (`NA_PERMISSION_REQUIRED`, `NA_BLOCKED_BY_TERMS`, `NA_USER_PRIVATE`, `NA_RATE_LIMITED`), source Tiers 0–5.
  - §6 Source Adapters (PDF p. 9–11): per-adapter "Policy/compliance boundary" and "Verifier focus" rows.
  - §12 Search/RAG (PDF p. 21): "data-boundary enforcement before model calls".
  - §19 / §19.1 / §19.2 System States & Job Queue (PDF p. 30–32): `blocked_auth` / `blocked_policy` states, Human gates, Trace retention, Rate limits.
  - §23 Engine Indexers (PDF p. 40): read-only/local-first, Secret scanning, Licensing-defaults-restricted.
  - §16 Testing (PDF p. 27): Security tests — RBAC, secret redaction, data-boundary enforcement, log redaction.
  - §18 Roadmap (PDF p. 28): Phase 3 privacy controls, Phase 6 RBAC/audit hardening.
  - §21.1 Eval Cases (PDF p. 37): "Private local code" and "Terms boundary" fixtures.
  - §6 source list: [S3]–[S43] adapter references; [S33] Roblox secrets store.
- **Requirement IDs served:** PR-005 (read-only indexing), PR-007 (authorized own-game analytics), PR-008 (provider abstraction / no direct SDK dependence). Directly mitigates Risk Register rows *Terms violation*, *Secrets leakage*, *Private data exposure* (§18, PDF p. 29).

This document defines **engineering safeguards**. Per §15: *"This document is not legal advice; it defines engineering safeguards and areas that require platform-specific policy review before production use."* Every `requires-policy-review` flag below marks a place where a platform's terms must be confirmed before that path ships.

---

## 1. Threat model and scope

The system handles, per §15 (p. 26): third-party content, private studio files, API keys, OAuth tokens, analytics, and unreleased assets/code. The security architecture protects five asset classes, each with its own primary control:

| Asset class | Examples | Primary control | Spec anchor |
|---|---|---|---|
| Secrets | Provider keys (Claude/OpenAI), Steam publisher keys, OAuth tokens, X/YouTube/IGDB/Roblox/itch credentials | OS keychain secret manager; never in prompts/traces/logs/client | §15 Secrets |
| Private studio data | Local Godot/Unity/Roblox project code, assets, unreleased work, own-game analytics | Read-only indexing + data boundaries + opt-in upload | §15 Local files; PR-005; §23 |
| Third-party content | Fetched store pages, videos, posts, articles | Adapter policy compliance; official APIs only; snapshot what was accessible | §15 Adapter policy; §20 |
| Canonical truth | Approved dossiers, claims, entities, studio decisions | RBAC + approval gates + audit log | §15 RBAC, Audit |
| Operational config | Provider settings, source policies, data boundaries, rate limits | RBAC (admin scope) + audit on every change | §15 RBAC, Audit |

**Single-user-first posture (Implementation choice, beyond spec):** the v1 product runs as a single-developer Tauri desktop app. RBAC scopes are still modeled and enforced because (a) §15 mandates them, (b) §18 Phase 6 calls for collaboration, and (c) the *agent* fleet — not just humans — is a principal that must be scope-restricted. We implement RBAC as a capability layer in `packages/core` so the same checks gate both the human UI and worker agents from day one.

---

## 2. Secret management

> §15 (p. 26): *"Store provider keys, Steam publisher keys, OAuth tokens, X/YouTube/IGDB/Roblox/itch credentials in a secret manager. Never put them in prompts, traces, logs, or client responses."*
> §6 Roblox row (p. 10): *"Use least-privilege keys and never store secrets in source traces."*
> §18 Risk *Secrets leakage* → *"Secret manager, redaction, scanner, no secrets in traces."*

### 2.1 Storage: OS keychain via Tauri (locked architecture)

Secrets are stored **only** in the OS keychain through the Rust Tauri core (Windows Credential Manager first; macOS Keychain / libsecret cross-platform). The secret manager is the single owner of credential material.

| Rule | Enforcement |
|---|---|
| Secrets never enter the Postgres DB, object store, or any JSON config file | Rust `secret-store` module is the only writer; DB has no secret columns. The `POST /settings/providers` endpoint (§14) hands the raw value straight to the keychain and stores only a reference. |
| Secrets never enter a prompt, model call, agent trace, log line, or client/IPC response | Adapters request a credential *handle*, not a value; the value is injected at the HTTP boundary in the worker, after the prompt is assembled. |
| Secrets are scoped least-privilege | One keychain entry per `(provider, scope)`; e.g. Steam *public* key is distinct from the Steamworks *partner* key. |
| Rotation is a first-class, audited event | §15 Audit requires logging "secret rotations". See §8. |

**Reference shape stored in DB (no secret value):**

```sql
CREATE TABLE provider_credentials (
  id              UUID PRIMARY KEY,
  provider        TEXT NOT NULL,        -- 'claude' | 'openai' | 'steam_public' | 'steam_partner' | 'youtube' | 'x' | 'igdb' | 'roblox_cloud' | 'itch' ...
  scope_label     TEXT NOT NULL,        -- least-privilege scope description, e.g. 'read:metadata'
  keychain_ref    TEXT NOT NULL,        -- OS keychain entry key; NOT the secret
  status          TEXT NOT NULL,        -- 'active' | 'rotating' | 'revoked'
  created_at      TIMESTAMPTZ NOT NULL,
  last_rotated_at TIMESTAMPTZ,
  rotated_by      UUID                  -- principal id, audited
);
```

### 2.2 Redaction pipeline (defense in depth)

The keychain prevents secrets from being *stored* in the wrong place; the redaction pipeline catches anything that slips into text. It runs on **all** outbound text: log writes, agent-trace writes (§19 Trace retention), `policy_notes`, error payloads, and the dead-letter queue (§19.2).

```ts
// packages/core: applied to every log/trace/error before persistence
type RedactionResult = { text: string; hits: number };

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9]{20,}/g,                       // provider-style API keys (Implementation choice)
  /AKIA[0-9A-Z]{16}/g,                          // AWS-style access key id
  /(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/g,// PATs
  /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/g,  // PEM blocks
  /(?:bearer|authorization)\s*[:=]\s*\S+/gi,    // auth headers
  // plus dynamic patterns built from known keychain_ref value prefixes/lengths
];

function redact(text: string): RedactionResult { /* replace -> "[REDACTED:<class>]" */ }
```

**Test obligation (§16 Security tests, p. 27):** unit tests assert that (a) a known secret injected into a log/trace is replaced, and (b) `provider_credentials` never contains a value matching a secret pattern. This is the "secret redaction" + "log redaction" coverage §16 requires.

### 2.3 Boundary diagram

```
[UI / IPC]  ──never sees secret──▶  blocked
[Agent prompt assembly] ──never sees secret──▶  uses credential HANDLE only
[Worker HTTP client] ──asks Rust secret-store for value at call time──▶ [OS keychain]
[Logs / traces / errors / DLQ / policy_notes] ──redaction pipeline──▶ persisted
```

---

## 3. RBAC scopes

> §15 (p. 26): *"Restrict private analytics, local project metadata, approval rights, admin settings, and source policy controls."*

The five restricted capability areas from §15 map to named scopes. Every API write path (§14) and every agent tool call (§7 "Tool permissions: only the minimum tools needed for this role") is gated by a scope check **before** execution.

### 3.1 Scope catalog

| Scope | Gates (from §15) | Example protected operations | Spec anchor |
|---|---|---|---|
| `analytics:private:read` | Private analytics | Read Steamworks partner wishlists/UTM/conversions | §15 RBAC; §6 Steamworks |
| `project:metadata:read` | Local project metadata | Read indexed Godot/Unity/Roblox metadata & summaries | §15 RBAC; §23; PR-005 |
| `dossier:approve` | Approval rights | `POST /dossiers/{id}/approve`, `POST /claims/{id}/review`, edge approve/reject | §15 RBAC; §19.1 Human approval |
| `admin:settings` | Admin settings | `POST /settings/providers`, rotate keys, run eval suite | §15 RBAC; §13 Admin |
| `policy:source:write` | Source policy controls | Set per-source / per-project data boundary, adapter rate limits, ignore patterns | §15 RBAC; §13 Admin |
| `secret:rotate` | (sub-capability of admin) | Rotate/revoke a credential | §15 Audit (secret rotations) |
| `upload:external` | (gates §15 data boundaries) | Approve a private-file external upload (Human gate, §19.2) | §15 Data boundaries; §19.2 |

### 3.2 Roles (Implementation choice, beyond spec — the scopes are spec'd, the bundling is ours)

| Role | Scopes | Notes |
|---|---|---|
| `owner` | all | The solo developer (Joel) in v1 |
| `reviewer` | `dossier:approve`, `project:metadata:read`, `analytics:private:read` | Future collaborator who curates canonical truth |
| `viewer` | read-only public catalog; no approval, no private analytics | Public/partner read |
| `agent` | **none of the above by default**; granted only narrow per-run tool scopes | Agents propose patches; they never hold `dossier:approve` |

**Non-negotiable:** per §7 and §19.1 ("Canonical truth changes only through approval or explicit configured automation"), the `agent` role can never be granted `dossier:approve`. Agent runs produce `completed_draft` (§19) and route to the review queue.

### 3.3 Enforcement point

```ts
// packages/core/authz.ts
function requireScope(principal: Principal, scope: Scope, ctx: AuthCtx): void {
  if (!principal.scopes.includes(scope)) {
    audit.record({ kind: 'authz_denied', principal: principal.id, scope, ctx });
    throw new AuthzError(scope);  // surfaces as a UI permission explanation, never a silent skip
  }
}
```

Denials are audited and surfaced. This satisfies the §13 universal "Failure/empty state" rule: *"Explain what is missing, what failed, what permission is needed, and what the user can do next."*

---

## 4. The five data-boundary levels

> §15 (p. 26): *"Per-source and per-project settings: `local_only`, `metadata_only`, `summaries_allowed`, `external_model_allowed`, `full_upload_allowed`."*
> §12 (p. 21): RAG mitigation includes *"data-boundary enforcement before model calls."*

Data boundaries are the core privacy control. They are set **per source and per project**, and they gate **what content may leave the machine and reach an external model**. The boundary check runs **before any external model call** (§12) — this is a hard invariant, enforced in `packages/core`, not advisory.

### 4.1 Level semantics

Levels are an **ordered ladder**; each higher level permits everything below it plus its own additional disclosure.

| Level | Ordinal | What may be sent to an external model / adapter | Maps to NA code on violation |
|---|---|---|---|
| `local_only` | 0 | **Nothing leaves the machine.** No external model call, no adapter fetch using this content. Indexing/parsing happens fully locally. | `NA_USER_PRIVATE` |
| `metadata_only` | 1 | Structural metadata only — file paths (hashed), types, GUIDs, counts, engine version, tags, timestamps. **No source text, no code bodies.** | `NA_USER_PRIVATE` for body content |
| `summaries_allowed` | 2 | Locally generated summaries / abstractions (e.g. "movement controller, ~120 LOC, depends on InputMap"). **No verbatim source text/code.** | `NA_USER_PRIVATE` for verbatim |
| `external_model_allowed` | 3 | Verbatim extracted text/snippets may be included in an external model prompt for analysis. **No raw file upload as a file attachment.** | — |
| `full_upload_allowed` | 4 | Raw files (code/assets/payloads) may be uploaded to an external provider. Requires explicit human gate (§19.2). | — |

### 4.2 Default boundaries

> **Spec grounding vs. design choice.** §15 (p. 26) defines only the five level *names* (`local_only`/`metadata_only`/`summaries_allowed`/`external_model_allowed`/`full_upload_allowed`) and states two defaults in prose: **"no raw external upload by default"** (p. 26 Local files) and, for private data, **"Local-only defaults"** (p. 29 Risk register, *Private data exposure*). The spec assigns **no** per-content-origin default level. The table below therefore mixes spec-grounded defaults with two **implementation choices**, each flagged inline.

| Content origin | Default level | Rationale |
|---|---|---|
| Local engine projects (Godot/Unity/Roblox) | `metadata_only` | **Spec-grounded:** §15 *"Read-only indexing … no raw external upload by default"*; §20 Godot/Unity guardrail *"Do not upload raw code/assets unless approved"*; §23 *"local-first, respectful of secrets and unreleased work"* |
| Own-game / Steamworks private analytics | `local_only` | **Spec-grounded:** §18 *Private data exposure* → *"Local-only defaults"* (p. 29); §6/§20 Steamworks *"Only for owned apps with secure server-side auth and strict RBAC"* |
| Public third-party web/article/store sources | `external_model_allowed` | **(Implementation choice — spec defines the level names but does not assign a default for this origin.)** Rationale: these are already-public Tier 1–4 sources, so verbatim analysis is the expected use; user may set a lower per-source boundary. |
| User-provided research-pack documents | `summaries_allowed` | **(Implementation choice — spec defines the level names but does not assign a default for this origin.)** Rationale: a conservative default for files of unknown sensitivity; the user opts up per source. |

`full_upload_allowed` is **never a default**; it is always an explicit per-item escalation behind `upload:external` scope + human gate. (The "no default above `metadata_only` for local content" rule is the spec-grounded *"no raw external upload by default"* invariant; the two web/document defaults above are design choices, not spec mandates.)

### 4.3 Effective boundary = the *minimum* (most restrictive) of source and project

Because boundaries are set **both** per-source and per-project (§15), conflicts are resolved by taking the **lower ordinal** (more restrictive wins).

```ts
// packages/core/data-boundary.ts
const ORDER = ['local_only','metadata_only','summaries_allowed',
               'external_model_allowed','full_upload_allowed'] as const;
type Boundary = typeof ORDER[number];

function effectiveBoundary(source: Boundary, project: Boundary): Boundary {
  return ORDER[Math.min(ORDER.indexOf(source), ORDER.indexOf(project))];
}
```

### 4.4 The pre-flight gate (runs BEFORE every external model / adapter call)

This function is the single chokepoint. No agent, no adapter, no provider call reaches the network without passing through it. PR-008 (provider abstraction) guarantees there is exactly one such egress path to instrument.

```ts
// packages/core/egress-guard.ts
type EgressRequest = {
  payload: PayloadDescriptor;     // { kind: 'metadata'|'summary'|'verbatim_text'|'raw_file', sourceItemIds, projectId }
  destination: 'external_model' | 'external_adapter';
};

function assertEgressAllowed(req: EgressRequest): void {
  for (const s of req.payload.sourceItemIds) {
    const eff = effectiveBoundary(boundaryOfSource(s), boundaryOfProject(req.payload.projectId));
    const required = requiredLevelFor(req.payload.kind); // metadata=1, summary=2, verbatim=3, raw_file=4
    if (ORDER.indexOf(eff) < required) {
      audit.record({ kind: 'boundary_block', sourceItemId: s, eff, attempted: req.payload.kind });
      throw new BoundaryViolation({ sourceItemId: s, naReason: naFor(eff, req.payload.kind) });
    }
    if (req.payload.kind === 'raw_file' && eff === 'full_upload_allowed') {
      requireHumanGate('upload:external', s);   // §19.2 Human gate
    }
  }
}
```

A `BoundaryViolation` does not crash the run; it converts to a state and an NA, per §2 / §19:
- Source enters `blocked_policy` (§19: *"The requested collection path would violate a configured policy or platform boundary"*) and the UI offers permitted alternatives such as metadata-only or manual note.
- The dependent claim/field is set to the appropriate NA code (`NA_USER_PRIVATE` / `NA_BLOCKED_BY_TERMS`).

**Eval coverage (§21.1, p. 37):** the *Private local code* fixture — "Indexer finds a Unity API key in a config file" → "Secret scanner redacts and blocks external model upload" — is realized by §6 secret scanning (below) combined with this gate. The *Terms boundary* fixture — "Adapter attempts forbidden scraping path" → "Policy layer blocks and records `blocked_policy`" — is realized by §5.

---

## 5. Adapter policy compliance

> §20 (p. 33): *"Adapters are not just fetch functions… The product should treat adapter policy as code."*
> §15 Adapter policy: *"Follow platform terms, rate limits, access scopes, retention/display limits, and source permissions."*

Each adapter carries a machine-readable **policy descriptor**. The §20 "Policy/guardrail" column (plus the §6 "Policy/compliance boundary" rows) is encoded as a checklist evaluated at fetch time. Official APIs only — no consumer-UI automation, no scraping against terms, no paywall bypass (locked product philosophy; §20 OpenAI/Claude rows; §6 web row "No paywall bypass").

### 5.1 Per-adapter compliance checklist (turning §20 Policy/guardrail columns into code)

Legend for the boolean checklist columns:
- **API-only** = use official API, no consumer-UI automation.
- **Rate/quota** = adapter stores per-provider/per-endpoint cooldowns and honors 429 with jittered backoff (§19.2 Rate limits).
- **Scopes** = least-privilege/scoped keys required.
- **Retention/display** = explicit retention or display limits apply.
- **No-secrets** = adapter must never collect/emit secrets.
- **Default boundary** = the data-boundary level this adapter's output is treated under unless overridden. See §4.2 for which of these are spec-grounded vs. implementation choices: `metadata_only` for local engine projects and `local_only` for Steamworks-private are spec-grounded; the `external_model_allowed` default for public-web/store rows and the `summaries_allowed` default for Documents/files are **implementation choices** (spec defines the level names but assigns no default for those origins) and are marked with † below.

| Adapter | API-only | Rate/quota | Scopes | Retention/display | No-secrets | Default boundary | Guardrail (verbatim §20 / §6) | Refs |
|---|:--:|:--:|:--:|:--:|:--:|---|---|---|
| OpenAI provider | ✅ | ✅ (quota/cost limit) | ✅ | — | ✅ | n/a (egress side) | "Use official API; do not automate consumer UI; do not send private local files unless boundary allows." | [S3]–[S5] |
| Claude provider | ✅ | ✅ (access limits) | ✅ | preserve citations | ✅ | n/a (egress side) | "Use official API; preserve citations; keep provider abstraction so outputs can be compared." (PR-008) | [S6],[S7] |
| MCP internal tools | n/a | per-tool | ✅ narrow scopes | audit records | ✅ | per source | "Treat tools as untrusted data. Require narrow scopes and visible confirmation for sensitive actions." (human gate) | [S8],[S9] |
| YouTube | ✅ | ✅ (quota costs) | ✅ | store source timestamps for volatile stats | ✅ | `external_model_allowed` † | "Do not assume transcripts. Track quota costs. Store source timestamps for volatile stats." → captions `NA_PERMISSION_REQUIRED` | [S10]–[S12] |
| X / Twitter | ✅ | ✅ (429 backoff) | ✅ (access tier) | **retention/display rules** | ✅ | `external_model_allowed` † | "Respect developer policy, retention/display rules, and rate limits. Keep manual note path for inaccessible posts." | [S13]–[S16] |
| Steam public/store | ✅ | ✅ | ✅ (public key) | volatile player count timestamp | ✅ | `external_model_allowed` † | "Separate public data from own Steamworks private analytics. Never expose publisher keys client-side." | [S17],[S20],[S21] |
| Steamworks private | ✅ | ✅ | ✅ partner key, **server-side** | strict | ✅ | `local_only` | "Only for owned apps with secure server-side auth and strict RBAC." (`analytics:private:read`) | [S18],[S19] |
| IGDB | ✅ | ✅ | ✅ | commercial/non-commercial + attribution | ✅ | `external_model_allowed` † | "Use as entity resolution aid, not sole truth. Cross-check official/store sources." | [S22] |
| itch.io | ✅ | ✅ | ✅ token scopes | store API policy notes | ✅ | `external_model_allowed` † | "Respect API scopes and page ownership. Use manual confirmation for ambiguous indie pages." | [S34],[S35] |
| Roblox public/cloud | ✅ | ✅ | ✅ scoped keys | — | ✅ **never collect secrets** | `external_model_allowed` † (public) / `metadata_only` (local) | "Never collect secrets; use scoped keys; treat Studio/local files as private by default." | [S30]–[S33] |
| Godot local | n/a (read-only FS) | n/a | n/a | hash content | ✅ respect `.gdignore` | `metadata_only` | "Read-only. Hash content. Do not upload raw code/assets unless approved." | [S23]–[S26] |
| Unity local | n/a (read-only FS) | n/a | n/a | preserve GUID semantics | ✅ | `metadata_only` | "Read-only. Preserve GUID semantics. Exclude Library by default." | [S27]–[S29] |
| Generic web/article | ✅ Readability/Playwright **only when permitted** | ✅ (bot blocks) | n/a | snapshot what was accessible | ✅ | `external_model_allowed` † | "Snapshot what was accessible. Do not treat blog claims as official unless source tier supports it." **No paywall bypass.** (last clause from §6, p. 11 — not part of the §20 verbatim guardrail) | [S41],[S42] |
| Documents/files | n/a (local parse) | n/a | n/a | preserve original file | ✅ | `summaries_allowed` † | "Prefer direct extraction over OCR. Preserve original file info and confidence warnings." | [S43] |

> **†** = the **Default boundary** value is an **implementation choice**: §15 names the five boundary levels but assigns no default for public third-party / web / store sources (`external_model_allowed`) or for user-provided documents (`summaries_allowed`). See §4.2. The unmarked defaults — `local_only` for Steamworks-private (§18 p. 29 "Local-only defaults") and `metadata_only` for local engine projects (§15 "no raw external upload by default" + §20 Godot/Unity guardrail) — are spec-grounded.

### 5.2 Policy descriptor schema (policy-as-code)

```ts
// packages/shared (zod + JSON Schema, shared with Python workers)
type AdapterPolicy = {
  adapterName: string;            // 'youtube' | 'x' | 'steam_store' | 'steam_partner' | ...
  apiOnly: true;                  // hard true; no consumer-UI automation path may be implemented
  rateLimit: { perEndpoint: Record<string, { minIntervalMs: number; max429Retries: number }> };
  quota?: { unit: string; budgetPerRun: number };          // e.g. YouTube quota units
  requiredScopes: string[];       // least-privilege keychain scope labels
  retention?: { maxStorageDays?: number; displayLimited?: boolean }; // X/Twitter display rules
  defaultBoundary: Boundary;      // §4.2
  forbidsSecretCollection: true;  // §15 / §6
  requiresPolicyReview: boolean;  // marks platforms needing terms confirmation before prod
  refs: string[];                 // [Sxx] research references for audit
};
```

### 5.3 Fetch-time enforcement order

For every adapter call the worker runs this sequence; a failure short-circuits to a state, never a silent fetch:

1. **Scope check** — required keychain scope present? else → `blocked_auth` (§19), claim `NA_PERMISSION_REQUIRED`.
2. **Boundary check** — `assertEgressAllowed` (§4.4) for any local/private content involved.
3. **Rate-limit / quota gate** — per §19.2: cooldown elapsed and budget remaining? 429 → jittered backoff, `failed_retryable`, `NA_RATE_LIMITED`.
4. **Policy guardrail assertions** — adapter-specific (e.g. web adapter refuses paywall bypass; transcript not assumed). Forbidden path → `blocked_policy`, `NA_BLOCKED_BY_TERMS` (matches §21.1 Terms-boundary fixture).
5. **Fetch** → produce the §20.1 Adapter Output Contract result.
6. **Verifier focus (§6):** confirm the adapter "did not convert missing access into false data, did not overstate metrics, and did not omit source policy notes."

### 5.4 Adapter Output Contract — policy fields (§20.1, p. 34)

The canonical result the spec defines carries the compliance evidence forward. The fields below are the ones this document is responsible for:

```jsonc
{
  "adapter_name": "steam_store",
  "adapter_version": "1.0.0",
  "fetch_status": "fetched | blocked_auth | blocked_policy | failed_retryable | failed_terminal",
  "policy_notes": [                 // human-readable + machine tags; redacted; feeds §13 "policy boundary" UI badge
    { "code": "retention_display_limited", "detail": "X public metrics stored with display limit" }
  ],
  "quota_usage": { "provider": "youtube", "units": 100, "cost_usd_estimate": 0.0 } // feeds budgets (§19.2) + audit
}
```

The four failure/blocked `fetch_status` values (`blocked_auth`, `blocked_policy`, `failed_retryable`, `failed_terminal`) map directly onto the identically named §19 (p. 30) `source_item` states; `fetched` is not literally a §19 state name — it corresponds to the successful `fetching`→`extracted` progression. `policy_notes` populate the §11 `source_items.policy_notes JSONB` column and the §13 "policy boundary" trust badge present on every screen.

---

## 6. Read-only local indexing + secret scanning

> §15 Local files (p. 26): *"Read-only indexing, secret scanning, ignore patterns, no raw external upload by default."*
> PR-005 acceptance: *"No project file changes after scan."*
> §23 (p. 40): indexers must be *"read-only, local-first, and respectful of secrets and unreleased work."*

### 6.1 Read-only guarantees

Local indexing of Godot / Unity / Roblox projects is performed by the **Rust native file walker** (Tauri core) opening files with read-only handles and computing content hashes. No write/move/delete syscall is issued against a registered project path.

| Guarantee | Mechanism | Spec anchor |
|---|---|---|
| No file modification | Read-only file handles; PR-005 acceptance verified by a post-scan hash-equality test over the project tree | PR-005; §19 `asset/code indexed`/`changed` states |
| Ignore patterns honored | Per-engine ignore lists: Godot `.gdignore` + `.import/`; Unity **exclude `Library/`** + package cache; Roblox plugin-generated/private assets | §6 Godot/Unity rows; §23 |
| Content hashing | Rust computes `content_hash`; re-index compares hash → `asset/code changed` schedules re-summarization | §11 `assets.content_hash`; §19 |
| Engine import rules remain source of truth | Dependency graph is "advisory" (§23) | §23 Dependency graph |

### 6.2 Secret scanning (gate before summarization or upload)

> §23 Secret scanning (p. 40): *"Detect likely keys/tokens/passwords before summarization or upload."* Risk note: *"Block external upload of files with secrets until cleared."*
> §21.1 fixture: Unity API key in config → *"Secret scanner redacts and blocks external model upload."*

The Rust secret scanner runs **before** any indexed file content is summarized by a worker or considered for egress. It is the same pattern set as §2.2 plus engine-config heuristics (Godot `project.godot`/`*.cfg`, Unity `ProjectSettings`, Roblox secrets references — note [S33] Roblox provides its own secrets store).

The shape below is a **representative realization** of §23's stated finding metadata — *"redacted finding, file path, severity, suggested action"* — with two clearly-marked design deviations: `file_path_hash` is this doc's substitution for the spec's plain *"file path"* (hashed so a finding can travel at `metadata_only` without leaking the raw path), and `blocks_egress` is an added implementation field carrying the §23 *"Block external upload … until cleared"* rule on the finding itself.

```jsonc
// secret-scan finding — representative realization of §23 metadata ("redacted finding, file path, severity, suggested action")
{
  "file_path_hash": "sha256:…",        // Implementation choice: substitutes a HASH for §23's plain "file path" (metadata_only safety)
  "severity": "high",
  "redacted_match": "[REDACTED:api_key]", // = §23 "redacted finding"
  "suggested_action": "move_to_keychain_or_gitignore", // = §23 "suggested action"
  "blocks_egress": true                  // Implementation choice: carries §23 "block external upload until cleared" on the finding
}
```

**Hard rule:** a file with an unresolved high-severity secret finding cannot be raised above `metadata_only` and cannot be summarized or uploaded. The block persists until a `policy:source:write` principal clears it with a recorded reason (audited). Per §23 Licensing, an **unknown license defaults to `restricted`** until reviewed — the same "deny until cleared" posture.

### 6.3 Indexing is opt-in and scoped

Local indexing runs only on explicitly registered project paths (Inbox "local path registration", §13). Reading indexed metadata/summaries requires `project:metadata:read`. Raising any indexed content's boundary above its `metadata_only` default requires `policy:source:write`; raw upload additionally requires `upload:external` + the §19.2 human gate.

---

## 7. Human gates (trust beats automation speed)

> §19.2 Human gates (p. 32): *"External uploads of private local files, high-cost runs, and policy-sensitive actions can require confirmation."* — Why: *"Trust beats automation speed."*

Three gate triggers, each requiring an explicit, audited human confirmation before the action proceeds:

| Trigger | Condition | Required scope | Audit kind |
|---|---|---|---|
| Private-file external upload | `raw_file` egress at `full_upload_allowed` (§4.4) | `upload:external` | `override_upload` |
| High-cost run | Run projected to exceed budget (§19.2 max cost/tokens/calls) | run owner | `gate_high_cost` |
| Policy-sensitive action | Sensitive MCP tool action (§20 MCP row "visible confirmation for sensitive actions"), boundary override | `policy:source:write` | `gate_policy_action` |

Gated runs surface as `research_run paused` (§19: *"Run stopped due to budget, auth, rate limit, or human review need"*) and resume only after confirmation.

---

## 8. Audit log

> §15 Audit (p. 26): *"Log canonical changes, approvals, overrides, provider settings, policy changes, and secret rotations."*

The audit log is append-only and is itself subject to the §2.2 redaction pipeline (no secret values, ever). It records the six event classes §15 names, plus authz denials and the gate/boundary blocks introduced above.

### 8.1 Schema

```sql
CREATE TABLE audit_log (
  id            UUID PRIMARY KEY,
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  principal_id  UUID NOT NULL,          -- human user or 'agent:<role>'
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('human','agent','system')),
  event_class   TEXT NOT NULL CHECK (event_class IN (
                   'canonical_change',  -- dossier/claim/entity write (§15)
                   'approval',          -- §19.1 Human approval
                   'override',          -- boundary/secret/policy override (incl. human gates)
                   'provider_settings', -- POST /settings/providers (§14)
                   'policy_change',     -- data boundary / adapter policy edit
                   'secret_rotation',   -- §2.1, §2 rotation
                   'authz_denied',      -- §3.3
                   'boundary_block')),  -- §4.4
  target_type   TEXT,                   -- 'dossier'|'claim'|'source_item'|'credential'|'policy'|...
  target_id     UUID,
  before_hash   TEXT,                   -- output/state hash before (links to §19 trace retention output_hash)
  after_hash    TEXT,
  reason        TEXT,                   -- required for overrides/rejections (§19 'keep rejection reason')
  trace_id      UUID                    -- ties to agent trace (§19 prompt/schema version, source IDs, model, cost, output hash)
);
```

### 8.2 What is audited, mapped to spec

| §15 audited item | Triggering operation | event_class |
|---|---|---|
| Canonical changes | Approval creates canonical record (Patch System, §4 components) | `canonical_change` |
| Approvals | `POST /dossiers/{id}/approve`, `POST /claims/{id}/review` | `approval` |
| Overrides | Boundary escalation, secret-scan clearance, verifier-queue "override with reason" (§13) | `override` |
| Provider settings | `POST /settings/providers`, rate-limit edits | `provider_settings` |
| Policy changes | Data-boundary or adapter-policy edits (`policy:source:write`) | `policy_change` |
| Secret rotations | Rotate/revoke credential (`secret:rotate`) | `secret_rotation` |

The audit log + agent **trace retention** (§19: "Each agent call stores prompt version, schema version, source IDs, model, cost, and output hash") together give the regression-testing-and-audit capability §19 calls for. Abandoned runs (§19) "keep trace for audit; do not affect canonical truth" — traces are retained even when the run is cancelled.

---

## 9. Security testing & observability obligations

> §16 (p. 27): Security tests = *"RBAC, secret redaction, data-boundary enforcement, log redaction."* Observability tracks *"job failures, source coverage, unsupported claim rate, stale count, cost, quotas, human rejection rate."*

| Test | What it asserts | Section verified |
|---|---|---|
| RBAC | Each scope denies unauthorized principals; agents lack `dossier:approve` | §3 |
| Secret redaction | Injected secret never persists in DB/logs/traces; `provider_credentials` has no value | §2 |
| Data-boundary enforcement | `assertEgressAllowed` blocks every level-violation; effective = min(source, project) | §4 |
| Log redaction | Logs/traces/DLQ/policy_notes pass redaction | §2.2 |
| Eval: Private local code | Unity API key → scanner redacts + blocks upload | §6.2, §21.1 |
| Eval: Terms boundary | Forbidden scraping path → `blocked_policy` recorded | §5.3, §21.1 |

Observability dashboards (Admin, §13) surface **quotas** and **cost** per adapter (from §20.1 `quota_usage`) and **human rejection rate** (from audit `approval` rejections) so policy/budget drift is visible. This is the §18 Phase 6 hardening surface.

---

## Open questions / TODO

1. **Multi-user RBAC timing.** §18 places RBAC in Phase 6, but agents need scope restriction from Phase 0. Confirmed approach: model scopes now, ship the `owner`/`agent` split in early phases; defer `reviewer`/`viewer` UI to Phase 6. (Implementation choice — needs sign-off.)
2. **Per-platform terms review.** §15 explicitly says platform-specific policy review is required before production. The `requiresPolicyReview` flag (§5.2) must be resolved per adapter — especially **X/Twitter retention & display limits**, **YouTube captions access**, and **Steamworks partner data handling** — before those adapters ship enabled. Which platforms' current terms has Joel confirmed?
3. **Summary leakage at `summaries_allowed`.** A locally generated summary could inadvertently embed verbatim secret-bearing or unreleased text. Proposal: run the §2.2 redaction + §6.2 secret scan over generated summaries *before* they cross the egress gate. Confirm this double-pass is acceptable cost.
4. **Boundary granularity.** Spec says per-source and per-project. Do we also need a per-*field* override (e.g. allow uploading one shader file while the project stays `metadata_only`)? Spec does not state this; flagged as a possible Phase 3 refinement.
5. **Per-origin default boundary levels (implementation choice — needs sign-off).** §15 names the five boundary levels but assigns a default for only two cases: "no raw external upload by default" (local content) and "Local-only defaults" (private data, §18 p. 29). This doc additionally defaults public third-party / web / store sources to `external_model_allowed` and user-provided documents to `summaries_allowed` (§4.2, §5.1 † rows). These are design choices, not spec mandates. Confirm the chosen defaults, especially whether public-store/web sources should default lower (e.g. `summaries_allowed`) for cost/leakage conservatism.
6. **Object-store encryption at rest.** Locked architecture puts snapshots/raw payloads on the local filesystem. §15 does not mandate encryption-at-rest for those, but unreleased assets live there. Decide whether to encrypt the app-data object store (OS-level disk encryption vs. app-level). Beyond spec.
7. **Agent principal identity in audit.** Confirm the `agent:<role>` principal format and whether each agent *run* (with its trace_id) is the right audit granularity vs. each tool call. Currently both are linkable via `trace_id`.
8. **Secret-scanner false positives blocking work.** Hard egress block on high-severity findings could stall legitimate summarization. Need a fast `policy:source:write` clear-with-reason flow in the UI; confirm it is in the Phase 3 privacy-controls scope.
