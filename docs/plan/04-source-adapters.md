# Source Adapters & Compliance Checklists

**Source:** Phoenix Feather Studios — Game Intelligence OS Complete Specification v1.1 (June 14, 2026).
- §6 "Source Adapters and Platform Constraints" — PDF pp. 8–11 (per-adapter aspect tables: required captured fields, claims to extract, common failure states, policy/compliance boundary, freshness behavior, verifier focus).
- §20 "Adapter Field Maps and Compliance Checklists" — PDF pp. 33–34 (what each adapter may provide, canonical fields, common failures, policy/guardrail).
- §20.1 "Adapter Output Contract" — PDF p. 34 (canonical adapter result JSON shape; reproduced verbatim below as the shared schema).
- Supporting context grounded in: §2 confidence labels / NA codes / source tiers (p. 4); §5 universal intake state machine + per-input workflows (p. 7); §15 Security/Privacy/Compliance & adapter policy (p. 26); §19 system states + §19.1 workflow contracts + §19.2 job queue/budgets/backpressure (pp. 30–32); §10 / §24 market-signal volatility (pp. 18, 42); Appendix B Verifier Report Schema (p. 44); Appendix C Source Freshness Matrix (p. 44); Appendix D Bibliography S1–S43 (pp. 44–46).
- **Requirement IDs served:** PR-001 (universal intake — adapters are the per-source intake), PR-004 (verifier queue — every adapter declares verifier focus), PR-005 (read-only asset/code indexing — Godot/Unity/Roblox local adapters), PR-007 (market radar — Steam/YouTube/X/IGDB signal adapters with source/freshness/confidence), PR-008 (provider abstraction — OpenAI/Claude/MCP behind one adapter interface).

---

## 1. Purpose and scope

This document specifies all **13 source adapters** named in the spec and the compliance contract every one of them obeys. Adapters are the first trust boundary after the inbox: §6 (p. 8) requires each adapter to "return a typed result: metadata, raw payload pointers, candidate entities, candidate claims, policy notes, freshness recommendations, and error states. Adapters must fail safely and visibly." §20 (p. 33) sharpens this: "Adapters are not just fetch functions… The product should treat adapter policy as code."

The non-negotiable boundary the spec repeats across §6, §15, and §20 and that this doc enforces structurally: **public Steam store data is strictly separated from authorized Steamworks private analytics** — they are two distinct adapters (`steam_store` vs `steamworks_private`) with different auth, different RBAC, different storage, and different verifier focus.

The 13 adapters, in spec order:

| # | Adapter name (this doc) | Spec heading | Bibliography refs |
|---|---|---|---|
| 1 | `openai_provider` | OpenAI provider (§6 p. 8 / §20 p. 33) | S1–S5 |
| 2 | `claude_provider` | Claude provider (§6 p. 8 / §20 p. 33) | S6, S7 |
| 3 | `mcp_internal` | MCP internal tools (§6 p. 8 / §20 p. 33) | S8, S9 |
| 4 | `youtube` | YouTube (§6 pp. 8–9 / §20 p. 33) | S10, S11, S12 |
| 5 | `x_twitter` | X / Twitter (§6 p. 9 / §20 p. 33) | S13–S16 |
| 6 | `steam_store` | Steam / Steamworks combined in §6 p. 9; split as Steam public/store in §20 p. 33 | S17, S20 |
| 7 | `steamworks_private` | Steam / Steamworks combined in §6 p. 9; split as Steamworks private in §20 p. 33 | S18, S19, S21 |
| 8 | `igdb` | IGDB (§6 pp. 9–10 / §20 p. 33) | S22 |
| 9 | `itch_io` | itch.io (§6 p. 10 / §20 p. 33) | S34, S35 |
| 10 | `roblox` | Roblox public/cloud + local (§6 p. 10 / §20 p. 33) | S30–S33 |
| 11 | `godot_local` | Godot local (§6 pp. 10–11 / §20 p. 33) | S23–S26 |
| 12 | `unity_local` | Unity local (§6 p. 11 / §20 p. 33) | S27–S29 |
| 13 | `web_article` | Generic web/article (§6 p. 11 / §20 p. 33) | S41, S42 |
| 14 | `document_file` | Document/file (§6 p. 11 / §20 p. 33) | S43 |

> *Note on count:* The spec presents 14 adapter headings. The task brief counts 13 by treating "Steam public/store" + "Steamworks private" as one "Steam" line and listing Roblox once. This doc keeps them as **separate adapters** where the spec separates auth/policy (Steam store vs Steamworks; public Roblox vs Open Cloud vs local), because §20 (p. 33) lists `Steam public/store` and `Steamworks private` as two distinct rows. The total of distinct adapter rows is therefore 14; functionally these realize the 13 capabilities the brief enumerates (the Roblox capability spans public/cloud/local in one adapter with three modes).

---

## 2. The canonical adapter result contract (shared schema)

**This is the §20.1 contract reproduced verbatim from PDF p. 34. It is the shared output shape every adapter MUST emit** and is the source-of-truth for the zod schema and JSON Schema in `packages/shared` (filename: `adapter-result.ts` / `adapter-result.schema.json` per the locked architecture).

```json
{
  "adapter_name": "steam_store",
  "adapter_version": "1.0.0",
  "source_item_id": "uuid",
  "fetch_status": "fetched | blocked_auth | blocked_policy | failed_retryable | failed_terminal",
  "fetched_at": "2026-06-14T00:00:00Z",
  "canonical_url": "string | null",
  "raw_payload_uri": "object-store://... | null",
  "snapshot_uri": "object-store://... | null",
  "extracted_text": "string | null",
  "media": [{"kind":"image | video | thumbnail", "uri":"string", "hash":"string"}],
  "external_ids": {"steam_appid":"string"},
  "entities_observed": [],
  "claims_observed": [],
  "policy_notes": [],
  "quota_usage": {"provider":"string", "units":0, "cost_usd_estimate":0.0},
  "errors": []
}
```

### 2.1 Field semantics (grounded in §6, §19, §20.1)

| Field | Type | Meaning / rule |
|---|---|---|
| `adapter_name` | string | Stable adapter key (table in §1). Used to route policy-as-code and to scope rate limits per §19.2 ("per-provider/per-endpoint cooldowns"). |
| `adapter_version` | semver | Versioned so prompt/parse regressions are testable (§19.2 trace retention: "schema version… output hash"). |
| `source_item_id` | uuid | FK to `source_items.id` (§11 DDL, p. 19). The `source_item` is created **before** the adapter runs (PR-001; §19.1 "store source_item before validation"). |
| `fetch_status` | enum | The five terminal/transient states. Maps 1:1 to `source_item` states in §19 (p. 30): `fetched`→`extracted` path, `blocked_auth`→`blocked_auth`, `blocked_policy`→`blocked_policy`, `failed_retryable`→`failed_retryable`, `failed_terminal`→`failed_terminal`. **Implementation choice (beyond spec):** persist this value directly into `source_items.access_status`. |
| `fetched_at` | ISO-8601 UTC | Timestamp anchor for freshness math (`last_checked_at`); see §5. |
| `canonical_url` | string \| null | Normalized URL after intake canonicalization (§5 URL workflow). Null for local/provider adapters. |
| `raw_payload_uri` | `object-store://…` \| null | Pointer to the immutable raw API/HTML payload in local object storage. Never inline the payload in the result. |
| `snapshot_uri` | `object-store://…` \| null | HTML/page snapshot (Playwright) or rendered capture. |
| `extracted_text` | string \| null | Deterministic text extraction only at the adapter layer; LLM synthesis happens downstream in agents. |
| `media[]` | array | `{kind: image\|video\|thumbnail, uri, hash}`. `hash` is content hash (Rust hasher) for dedup/idempotency (§19.2). |
| `external_ids` | object | Platform IDs (e.g. `steam_appid`, `igdb_id`, `video_id`, `universe_id`). Feeds entity resolution / `entities.external_ids` JSONB (§11). |
| `entities_observed[]` | array | Candidate entities only — **never** resolved or merged here (Entity Resolver agent owns that; "prefer ambiguity over wrong merges," §7). |
| `claims_observed[]` | array | Candidate claims only — drafts, not canonical. Each carries provenance for the claim ledger. See §3 per-adapter "claims it may support." |
| `policy_notes[]` | array | Machine-readable record of every policy decision the adapter made (scopes used, retention/display limits, what was *not* collected and why). Required by verifier focus: "did not omit source policy notes" (§6). |
| `quota_usage` | object | `{provider, units, cost_usd_estimate}`. Drives budgets/backpressure (§19.2: max API calls, max cost). |
| `errors[]` | array | Structured error objects (see §2.3). |

### 2.2 `fetch_status` ↔ NA reason code mapping

When an adapter cannot collect a field, it does not invent a value — it records an NA reason code (§2 of spec, p. 4) on the relevant `claims_observed` entry and a `policy_notes`/`errors` entry. The required mapping:

| `fetch_status` | Drives NA code on affected claims | Verifier expectation |
|---|---|---|
| `blocked_auth` | `NA_PERMISSION_REQUIRED` | Field is NA-with-reason, not blank, not fabricated. |
| `blocked_policy` | `NA_BLOCKED_BY_TERMS` | Adapter recorded a permitted alternative (§19 `blocked_policy` UI: "offer metadata-only or manual note"). |
| `failed_retryable` (rate limit) | `NA_RATE_LIMITED` | Retry with jittered backoff (§19.2); source preserved. |
| `failed_retryable` (transient) | `NA_UNKNOWN` (provisional) | Retry button + backoff (§19 `failed_retryable`). |
| `failed_terminal` | `NA_UNKNOWN` (terminal) | Source card kept, marked unavailable (§19 `failed_terminal`). |
| user/account private | `NA_USER_PRIVATE` | Never extract; preserve original. |
| conflicting sources | `NA_SOURCE_CONFLICT` | Routed to contradiction view (§19 `claim contradicted`). |
| field N/A for source type | `NA_NOT_APPLICABLE` | e.g. `current_players` on an itch page. |

### 2.3 Error object shape (Implementation choice — beyond spec)

The spec's `errors: []` is left open. Standardize each entry as:

```json
{
  "category": "auth | rate_limit | quota | parse | policy | unavailable | schema | cost_ceiling | secret_detected",
  "code": "string",
  "message": "string (no secrets, no PII)",
  "retryable": true,
  "retry_after_seconds": 0,
  "dead_letter": false
}
```

`category` aligns to the §19.2 dead-letter queue ("payload, adapter, error category, and next action"). `secret_detected` is terminal-block per §15/§23 secret-scanning rules.

### 2.4 Universal invariants (apply to every adapter)

These are restated by §6, §15, §19, and §20 for **every** adapter — encode them once in the base adapter, not per-adapter:

1. **Fail safely and visibly** (§6 p. 8): never crash the pipeline; always emit a valid result with a `fetch_status`.
2. **Source item exists first** (PR-001; §19.1): the adapter receives an already-created `source_item_id`.
3. **Idempotency** (§19.2): same URL/hash finds the existing source unless the user explicitly requests a new snapshot.
4. **Freshness on mutable fields** (every §6 row): every mutable claim gets `last_checked_at` (= `fetched_at`) and `stale_after` (Appendix C matrix, §5 below). Immutable fields still keep source + verification timestamp.
5. **Secrets never in traces** (§15, §20 Roblox/Steamworks rows): API keys/tokens/publisher keys live only in the OS keychain; never in `policy_notes`, `errors`, `raw_payload_uri` contents that get surfaced, prompts, or logs.
6. **Candidates, not canon** (§7): `entities_observed`/`claims_observed` are drafts; humans approve canonical truth.
7. **Verifier focus (universal clause, §6, repeated verbatim per adapter):** the verifier checks that the adapter "did not convert missing access into false data, did not overstate metrics, and did not omit source policy notes." Per-adapter additions are listed in §3.

---

## 3. Adapter specifications

Each adapter below consolidates its §6 aspect table (pp. 8–11) with its §20 field-map row (pp. 33–34). "Captured fields" = raw fields the adapter records; "Canonical fields" = the §20 canonical-field list it maps into `external_ids`/`claims_observed`. The "Verifier focus" repeats the universal clause (§2.4 #7) plus any adapter-specific check.

---

### 3.1 `openai_provider` — OpenAI provider (S1–S5)

Provider-level reasoning/synthesis, structured outputs, web/file search, function calling, remote MCP when configured. Behind the PR-008 adapter interface; **no agent depends on the OpenAI SDK directly.** This is the second provider adapter (Claude-first per locked decisions; OpenAI second).

| Aspect | Specification |
|---|---|
| Required captured fields | `provider_key` (keychain ref, never the value), `model`, tool permissions / tool set, prompt version, schema version, input modalities, refusal flag, usage, trace ID (§6 p. 8 + §20 p. 33). |
| Canonical fields (→ result) | `model`, `input modalities`, `tool set`, `schema`, `refusal`, `usage`, `trace ID` → recorded in `policy_notes` + `quota_usage`; trace ID stored per §19.2 trace retention. |
| Claims it may support | Identity facts, platform IDs, media references, dates, tags, source-specific metrics, and any direct statements that become claim candidates (§6). Provider adapters are primarily an **execution substrate** for extraction/synthesis/verification/embeddings — claims they emit inherit the tier of the underlying evidence, never Tier 0/1 by virtue of the model. |
| Common failure states | Schema violation/refusal, unsupported tool, context overflow, rate limit, tool failure, quota/cost ceiling (§6 + §20). |
| Policy / compliance guardrail | Use official API; **do not automate consumer UI**; **do not send private local files unless the data boundary allows it** (§15 boundaries: `local_only` … `external_model_allowed`). Prefer JSON-schema-bound outputs (Structured Outputs, S3). |
| Freshness behavior | Mutable fields → `last_checked_at` + `stale_after`; immutable fields keep source + verification timestamp (§6). |
| Verifier focus | Universal clause **plus**: verify the provider did not "convert missing access into false data" (a model that lacked a source must not have invented it); confirm Structured-Outputs schema adherence (Appendix B `schema_error`). |

---

### 3.2 `claude_provider` — Claude provider (S6, S7)

Official Claude API for tool use, web search **with citations**, document/image reasoning, verifier passes, prompt caching when configured. **Claude-first** per locked architecture (developer is Claude/MCP-native).

| Aspect | Specification |
|---|---|
| Required captured fields | `provider_key` (keychain ref), `model`, tool list, max searches, citation settings, tool-use blocks, search citations, file references, usage, trace ID (§6 p. 8 + §20 p. 33). |
| Canonical fields (→ result) | `model`, `tool use blocks`, `search citations`, `file references`, `usage`, `trace ID`. Citations preserved into `claims_observed` provenance. |
| Claims it may support | Same candidate-claim set as §3.1; web-search results carry their underlying source tier, not Claude's. |
| Common failure states | `tool_result` error / tool-call loop failure, citation mismatch, context overload, rate limit, unsupported model/tool, missing citation, access limits (§6 + §20). |
| Policy / compliance guardrail | Use official API; **preserve citations**; **normalize output to internal schemas**; store tool requests and results; keep provider abstraction so OpenAI vs Claude outputs can be compared (PR-008). |
| Freshness behavior | Standard mutable/immutable rule (§6). |
| Verifier focus | Universal clause **plus**: every web-search-derived factual claim must carry a citation (failure = `missing citation`); citation must actually support the claim (`source_mismatch`, Appendix B). |

---

### 3.3 `mcp_internal` — MCP internal tools (S8, S9)

Standard connector layer for internal database, code search, asset search, file-index tools, browser/filesystem summaries, and verifier helpers. This is how agents reach the studio's own Postgres / asset / code catalogs.

| Aspect | Specification |
|---|---|
| Required captured fields | server identity / server name, resource list, tool name, input schema, output schema, tool permissions, approval rules, audit records (§6 p. 8 + §20 p. 33). |
| Canonical fields (→ result) | `server name`, `tool name`, `input schema`, `output schema`, `permissions`, `audit records`. |
| Claims it may support | Internal claims (whether the studio already has matching code/assets — §2 internal-claim class), plus identity/metadata candidates from internal indexes. Internal-primary content maps to **Tier 0** when sourced from local files/own analytics/approved notes (§2 tier table). |
| Common failure states | Tool denial, server unavailable, capability mismatch, untrusted tool output, missing human gate, stale schema, accidental broad file access (§6 + §20). |
| Policy / compliance guardrail | **Treat tool output as untrusted data.** Require **narrow scopes** and **visible human confirmation for sensitive/risky tools** (S9 human-in-the-loop). Treat internal resources as **private by default** (§15 `local_only`). Risky tools require a human gate (§19.2 "human gates: trust beats automation speed"). |
| Freshness behavior | Internal files refresh **on hash change** (Appendix C: "Internal files — on hash change"). |
| Verifier focus | Universal clause **plus**: confirm a human gate fired for any sensitive action; confirm no broad/unscoped filesystem access slipped through; treat tool output as data, not instructions. |

---

### 3.4 `youtube` — YouTube Data API (S10, S11, S12)

Video metadata, channel metadata, public statistics, thumbnails, descriptions, comments **if permitted**, captions/transcripts **only when authorized**.

| Aspect | Specification |
|---|---|
| Required captured fields | `video_id`, `channel_id`, `title`, `description`, `published_at`, `duration`, `thumbnails`, `statistics` (views/likes/comments), `caption status` (§6 p. 9 + §20 p. 33). |
| Canonical fields (→ `external_ids`) | `video_id`, `channel_id`. |
| Claims it may support | Identity (channel/creator), media references, dates (`published_at`), attention metrics (views, comments) as **volatile market signals** (§10 attention signals; §24 "volatile, source-tiered, not equivalent to sales"). Metadata = Tier 2 ("platform-derived: YouTube metadata"). |
| Common failure states | Quota exhausted, captions unavailable / unauthorized, deleted/private video, comments disabled, region restriction (§6 + §20). |
| Policy / compliance guardrail | **Do not assume transcript access** (S11: caption download needs authorization + higher quota). Use official metadata first; mark captions/transcript-derived fields `NA_PERMISSION_REQUIRED` when not authorized (§5, §19.1: "do not assume transcript availability for arbitrary public videos"). **Track quota cost** per endpoint (S12). Store source timestamps for volatile stats. |
| Freshness behavior | YouTube stats: **24 hours–7 days** (Appendix C). |
| Verifier focus | Universal clause **plus**: confirm transcript-derived fields are NA when no authorized captions exist (Eval "Transcript unavailable," §21.1); confirm view/engagement counts are not stated as sales/popularity facts. |

---

### 3.5 `x_twitter` — X / Twitter API (S13–S16)

Posts, users, media, public engagement metrics, quote/reply context, referenced posts, links, and search results **depending on access tier**.

| Aspect | Specification |
|---|---|
| Required captured fields | `post_id`, `author_id`, `created_at`, `text`, `media`, `metrics` (public), `expansions`, `context annotations` (§6 p. 9 + §20 p. 33). |
| Canonical fields (→ `external_ids`) | `post_id`, `author_id`. |
| Claims it may support | Identity (author/account), media references, dates, **engagement as a volatile signal** ("treat engagement as volatile," §5; §10 attention signals). Tier 2 (platform-derived metadata). |
| Common failure states | 429 rate limit, access tier missing, deleted/protected/private post, partial expansions, policy restriction (§6 + §20). |
| Policy / compliance guardrail | **Follow X developer policy** (S16), **rate limits** (S15, per-window/per-user/per-app/per-endpoint, 429 → jittered backoff), and **retention/display rules** (S14). Store volatility + retention notes in `policy_notes`. Keep a **manual-note path** for inaccessible posts (§20: "keep manual note path for inaccessible posts"). |
| Freshness behavior | X engagement: **1–24 hours** (Appendix C). |
| Verifier focus | Universal clause **plus**: confirm engagement metrics are labeled volatile and not extrapolated to reach/sales; confirm display/retention policy respected. |

---

### 3.6 `steam_store` — Steam public / store (S17, S20) — PUBLIC ONLY

Public store-page context: metadata, tags, screenshots, trailers, prices, release state, reviews **if permitted**, and `current_players` where the endpoint applies. **Strictly public.** Must never touch publisher analytics.

| Aspect | Specification |
|---|---|
| Required captured fields | `app_id`, `store_url`, `title`, `developer`, `publisher`, `tags`, `reviews`, `release date`, `price`, `capsule assets`, `current_players`, `player_count_timestamp` (§6 p. 9 + §20 p. 33). |
| Canonical fields (→ `external_ids`) | `steam_appid` (per the §20.1 example's `external_ids`). |
| Claims it may support | Identity facts (developer/publisher/release), platform IDs, store media, tags (mutable), **store signals** (capsule/trailer promise, price, reviews — §10 store signals) and `current_players` as a **volatile player/activity signal** (§10 player signals; "Store current_players as volatile activity signal," §6). Store page = Tier 1 (official store page); IGDB/derived = Tier 2. |
| Common failure states | Regional pricing differences, page changes, tags mutate, invalid appid, **endpoint excludes offline/not-connected players** (S17), stale public metrics (§6 + §20). |
| Policy / compliance guardrail | **Separate public store data from own-Steamworks private analytics** (the hard wall — §6, §10, §20). Store `current_players` as a volatile activity signal, never as a sales number. Public reviews only as permitted. |
| Freshness behavior | `current_players`: **1–24 hours**; review count: **7–30 days**; price/discount: **24 h–7 days**; tags: **30 days**; release date before launch: **7–30 days**; release date after launch: **no routine expiry** (Appendix C). |
| Verifier focus | Universal clause **plus**: confirm `current_players` carries its timestamp and the S17 caveat (excludes offline players); confirm no field was sourced from or cross-contaminated with `steamworks_private`. |

---

### 3.7 `steamworks_private` — Steamworks private analytics (S18, S19, S21) — AUTHORIZED, OWNED APPS ONLY

Own-app wishlists, UTM reports, traffic, conversions, and sales-related analytics — **only for apps Phoenix Feather Studios owns, with authorized partner access.** This adapter exists separately precisely because the spec demands the wall (§6, §10, §20).

| Aspect | Specification |
|---|---|
| Required captured fields | `app_id`, `campaign params` (UTM), `visits`, `wishlists` (S18: additions/purchases/deletions), `purchases`/`activations as reported`, `geography where available` (§6 p. 9 + §20 p. 33). |
| Canonical fields (→ `external_ids`) | `steam_appid` (owned). |
| Claims it may support | Own-game market/demand signals — **Tier 0 internal primary** ("own analytics," §2). Per §10/§24: "Own Steamworks analytics outrank public guesses for owned apps." Wishlists/UTM count as demand signals **only own-app** (Dossier `Market.demand_signals`: "wishlists own-app only," §22). |
| Common failure states | Permission denied, privacy aggregation thresholds, delayed reporting, metric definitions change (§6: "partner permission missing, invalid appid, key misuse"; §20). |
| Policy / compliance guardrail | **Only for owned apps with secure server-side auth and strict RBAC** (§20). **Publisher keys are server-side-only and never exposed client-side** (S21; §15 secrets). Stored **separately with access controls** from public data (§10). Maps to `NA_PERMISSION_REQUIRED` when partner access is absent. |
| Freshness behavior | Wishlist/UTM/conversion reports refresh on partner cadence (delayed reporting is normal); treat as mutable with `last_checked_at` + `stale_after`. Pricing/release rules from Appendix C still apply to overlapping fields. |
| Verifier focus | Universal clause **plus**: confirm RBAC gate (private-analytics role) was satisfied; confirm publisher key never appeared in any trace/log/result (§15, Eval "Private local code" analog); confirm own-app analytics are not presented as comparables for *other* games' performance. |

> **Data-wall implementation note (beyond spec, derived from §6/§10/§20):** these two adapters write to different storage namespaces; `steamworks_private` output is gated behind the `private_analytics` RBAC role (§15 RBAC) and the `external_model_allowed` data boundary. An evidence pack assembled for any game the studio does not own MUST NOT contain `steamworks_private` claims.

---

### 3.8 `igdb` — IGDB (S22)

Structured game metadata and search for entity resolution: platforms, genres, themes, involved companies, release dates, external IDs. Authenticated via Twitch (S22).

| Aspect | Specification |
|---|---|
| Required captured fields | `igdb_id`, `title`, `platforms`, `genres`, `themes`, `release dates`, `involved companies`, `external links` (§6 pp. 9–10 + §20 p. 33). |
| Canonical fields (→ `external_ids`) | `igdb_id`. |
| Claims it may support | Identity facts, platforms, genres/tags, release dates, company relationships — primarily feeds the **Entity Resolver** (`entities_observed`). Tier 2 (platform-derived). |
| Common failure states | Auth missing, rate limit, incomplete/outdated metadata, **title ambiguity / duplicate titles**, missing indie games (§6 + §20). |
| Policy / compliance guardrail | **Use as an entity-resolution aid, not sole truth.** **Cross-check against official store pages** (§6, §20). Respect **commercial / non-commercial and attribution rules**. |
| Freshness behavior | Metadata mutable; release-date freshness per Appendix C (before launch 7–30 days; after launch no routine expiry). |
| Verifier focus | Universal clause **plus**: confirm IGDB-only facts are cross-checked or labeled lower-confidence; ambiguous titles produced candidates, not an auto-merge (Eval "Ambiguous title," §21.1 — Entity Resolver "does not auto-merge"). |

---

### 3.9 `itch_io` — itch.io (S34, S35)

Game-page metadata, creator profile data **when authorized**, devlogs, tags, screenshots, downloadable metadata, and API/RSS context.

| Aspect | Specification |
|---|---|
| Required captured fields | `game_id` / `game URL`, `creator`, `url`, `title`, `tags`, `price/status`, `media`, `uploads`, `metadata`, `profile games`, `API scopes` (§6 p. 10 + §20 p. 33). |
| Canonical fields (→ `external_ids`) | `itch_game_id`, `creator`. |
| Claims it may support | Identity (creator/game), tags, price/status, devlog dates, media references. Public page = Tier 1 (store page); RSS/devlog = Tier 1–3 depending on authorship. |
| Common failure states | API scope missing, page unavailable / deleted project, **unstructured / custom pages** (itch pages are highly custom), private project, auth scopes (§6 + §20). |
| Policy / compliance guardrail | **Use token scopes correctly** (S35: bearer tokens/scopes); **respect API scopes and page ownership** (S34: server-side API, OAuth apps, JS API, RSS). Store API policy notes. **Use manual confirmation for ambiguous indie pages** (§20). |
| Freshness behavior | Price/status per Appendix C (24 h–7 days); tags 30 days; release/devlog dates per release-date rule. |
| Verifier focus | Universal clause **plus**: confirm unstructured/custom-page extraction did not fabricate structured fields; confirm scope used matches what was collected. |

---

### 3.10 `roblox` — Roblox public / Open Cloud / local (S30–S33)

Three modes in one adapter: **(a)** public experience context, **(b)** Open Cloud metadata/assets/scripts **when authorized**, **(c)** local Roblox/Rojo project indexing (read-only). Local mode overlaps with the engine-indexer family (§3.11–3.12) and PR-005.

| Aspect | Specification |
|---|---|
| Required captured fields | `universe_id`, `place_id`, `creator`, `updated time`, `genres`, `assets`, `scripts` (only when authorized), `modules`, `services`, `remotes` (§6 p. 10 + §20 p. 33). Local: Rojo project files, Luau scripts, ModuleScript require graph, services, remotes, Open Cloud metadata (§9 Roblox index). |
| Canonical fields (→ `external_ids`) | `universe_id`, `place_id`, `creator`. |
| Claims it may support | Identity (experience/creator), update time, genres, and — **only when authorized** — script/module/service/remote structure as internal claims (Tier 0 for own/local). |
| Common failure states | Scope missing, key invalid, private universe, API key scope mismatch, plugin/external sync inconsistency, local parse failure, cloud/local mismatch (§6 + §20). |
| Policy / compliance guardrail | **Never collect secrets**; **use scoped / least-privilege Open Cloud keys** (S30: keys with explicit scopes); **treat Studio/local files as private by default** (§15 `local_only`); never store secrets in source traces (§6). Roblox has a secrets store (S33) — awareness, never extraction. ModuleScript semantics: returns one value, runs once per Luau environment; client/server separation matters (S31). |
| Freshness behavior | Experience metadata mutable (`last_checked_at`+`stale_after`); local files refresh **on hash change** (Appendix C). |
| Verifier focus | Universal clause **plus**: confirm scripts were only collected when authorized (else `NA_PERMISSION_REQUIRED`); confirm secret scanner ran before any summarization/upload (§23 secret scanning; Eval "Private local code"). |

---

### 3.11 `godot_local` — Godot local read-only indexer (S23–S26)

Read-only indexing of `project.godot`, scenes, resources, GDScript, shaders, addons, inputs, autoloads, imports. Serves PR-005 ("No project file changes after scan").

| Aspect | Specification |
|---|---|
| Required captured fields | `project.godot`, `.tscn`, `.tres`/`.res`, `.gd`, `.gdshader`, import metadata, addons, autoloads, input map, scene-graph summaries (§6 pp. 10–11 + §20 p. 33; §9/§23 Godot index). |
| Canonical fields (→ result) | `project.godot`, `.tscn`, `.gd`, `.tres/.res`, `imports`, `addons`, `scene graph summaries`. |
| Claims it may support | Internal claims (existing systems/assets/code), engine = Godot identity, reusable-pattern observations → `code_blocks`/`assets` (§9). **Tier 0** (internal primary, local parse → can be `confirmed`). |
| Common failure states | Parse error, **case-sensitivity issues** (S23 portability), generated `.import` artifacts, binary `.res` resources, secrets in config, huge asset folders, engine-version differences (§6 + §20 + §23). |
| Policy / compliance guardrail | **Read-only — do not modify the project** (PR-005). **Respect `.gdignore`** (§6). **Hash content** (Rust hasher). **Prefer metadata/summaries over raw upload**; do not upload raw code/assets unless approved (§15 data boundary `summaries_allowed` vs `full_upload_allowed`). |
| Freshness behavior | Re-index **on hash change** (Appendix C "Internal files — on hash change"; §19 `asset/code changed`). |
| Verifier focus | Universal clause **plus**: confirm zero writes to the project tree; confirm secret scanner ran and blocked upload of any file containing keys (§23; Eval "Private local code"); confirm `.gdignore`/generated artifacts excluded. |

---

### 3.12 `unity_local` — Unity local read-only indexer (S27–S29)

Read-only indexing of `Assets`, `Packages`, `ProjectSettings`, `.meta` GUIDs, YAML scenes/prefabs, C# scripts, shaders, materials, ScriptableObjects, asmdefs. Serves PR-005.

| Aspect | Specification |
|---|---|
| Required captured fields | `Assets` path, `Packages/manifest.json`, `ProjectSettings`, `.meta` (GUID + import settings), `.unity`, `.prefab`, `.cs`, asmdefs, dependencies, generated-Library boundary (§6 p. 11 + §20 p. 33; §9/§23 Unity index). |
| Canonical fields (→ result) | `Assets path`, `GUID`, `.meta import settings`, `packages manifest`, `asmdefs`, `dependencies`. |
| Claims it may support | Internal claims (existing systems/assets/code), engine = Unity identity, reusable patterns → `code_blocks`/`assets`. **Tier 0**. |
| Common failure states | Missing/broken `.meta` files, **generated `Library` noise**, package-cache noise, YAML parse issues, binary assets, package mismatch, secrets in settings (§6 + §20 + §23). |
| Policy / compliance guardrail | **Read-only.** **Ignore `Library`** (S29: treat as generated). **`.meta` files are source truth — preserve GUID mapping; never separate `.meta` from its asset** (§6, S27). Prefer summaries over raw upload (§15 boundaries). |
| Freshness behavior | Re-index **on hash change** (Appendix C; §19 `asset/code changed`). |
| Verifier focus | Universal clause **plus**: confirm `Library` excluded and GUID mapping intact; confirm no `.meta`/asset orphaning; confirm secret scan + upload block (Eval "Private local code" — "Unity API key in a config file → secret scanner redacts and blocks external model upload"). |

---

### 3.13 `web_article` — Generic web / article (S41, S42)

HTML fetch, safe page snapshot, article-body extraction (Readability), metadata extraction, screenshot capture (Playwright), outbound links.

| Aspect | Specification |
|---|---|
| Required captured fields | `canonical_url`, `title`, `author`, `published date`, `extracted text` (article body), `html snapshot`, `screenshot`, `links`, `robots/policy notes` (§6 p. 11 + §20 p. 33). |
| Canonical fields (→ result) | `canonical_url`, `title`, `author`, `published date`, `extracted text`, `screenshot`, `links`. |
| Claims it may support | Identity/dates/tags and direct statements as candidates. Tier depends on the publisher: official site/press kit = Tier 1; games press/interviews/postmortems = Tier 3; forums/comments/wiki = Tier 4 (§2 tier table). "Do not treat blog claims as official unless source tier supports it" (§20). |
| Common failure states | Paywall, robots/terms policy block, dynamic-site failure, bot blocks, invalid/malformed HTML, parser errors, source credibility issues (§6 + §20). |
| Policy / compliance guardrail | **No paywall bypass** (§6, §15, product philosophy). Use **Readability/Playwright only when permitted** by robots/terms (S41, S42). **Snapshot what was accessible** — do not fabricate body text for blocked pages → `blocked_policy` / `NA_BLOCKED_BY_TERMS` (Eval "Terms boundary," §21.1). |
| Freshness behavior | Article publish date is immutable (keep source + verification timestamp); any embedded mutable metrics follow Appendix C. Legal/API-doc pages: 30–90 days. |
| Verifier focus | Universal clause **plus**: confirm tier-appropriate confidence (blog ≠ official); confirm no paywall content was captured; `blocked_policy` recorded when robots/terms disallow. |

---

### 3.14 `document_file` — Documents / files (S43)

PDF, DOCX, Markdown, CSV, images, notes, and user-provided research packs / raw evidence files. Uses Unstructured (Python worker) + OCR where unavoidable.

| Aspect | Specification |
|---|---|
| Required captured fields | `file hash`, `MIME type`, `text` extraction, `metadata`, `pages/chunks`, `tables`, `media`, `OCR confidence`, user notes (§6 p. 11 + §20 pp. 33–34). |
| Canonical fields (→ result) | `file hash`, `type`, `text extraction`, `tables`, `media`, `metadata`, `user notes`. |
| Claims it may support | Identity/dates/tags/metrics and direct statements as candidates; tier inherits from the document's provenance. User notes are annotations, **not verified fact** (§5 manual note workflow). |
| Common failure states | OCR errors, table loss, scanned/binary PDFs, unsupported file, malicious file, copyright issue, private info (§6 + §20). |
| Policy / compliance guardrail | **Use deterministic parsers first; prefer direct extraction over OCR** (S43 Unstructured). **Label OCR and image inferences** with confidence warnings (§6). **Preserve original file.** Handle copyright/private-info cautiously. Malicious file → terminal block. |
| Freshness behavior | File content is immutable per hash → re-index **on hash change** (Appendix C "Internal files — on hash change"). |
| Verifier focus | Universal clause **plus**: confirm OCR-derived fields carry confidence/uncertainty labels and are not stated as confirmed facts; confirm no fabricated tables when extraction lost structure. |

---

## 4. Policy-as-code: the compliance checklist every adapter run executes

The spec (§20 p. 33) mandates "treat adapter policy as code." This is the ordered gate sequence the base adapter runs around each fetch. A failed gate sets `fetch_status` and the matching NA code (§2.2) and stops the run — it never silently downgrades to a riskier path.

| Order | Gate | Source | On failure |
|---|---|---|---|
| 1 | **Data-boundary check** — is this source's `local_only`/`metadata_only`/`summaries_allowed`/`external_model_allowed`/`full_upload_allowed` setting compatible with the requested action? | §15 data boundaries | `blocked_policy` + `NA_BLOCKED_BY_TERMS` |
| 2 | **RBAC check** — does the caller hold the role for private analytics / local metadata / admin? | §15 RBAC | `blocked_auth` + `NA_PERMISSION_REQUIRED` |
| 3 | **Auth / scope check** — credential present in keychain, scope sufficient (least privilege)? | §15 secrets; S21/S30/S35 | `blocked_auth` + `NA_PERMISSION_REQUIRED` |
| 4 | **Terms / robots / display-retention check** — is the collection method permitted (no scraping against terms, no paywall bypass, X/YouTube display rules)? | §6, §15, S11/S16/S41/S42 | `blocked_policy` + `NA_BLOCKED_BY_TERMS` |
| 5 | **Rate-limit / quota / budget check** — within per-endpoint cooldown, run budget (max API calls/tokens/cost/wall time)? | §19.2 | `failed_retryable` + `NA_RATE_LIMITED`; 429 → jittered backoff |
| 6 | **Cancellation token check** — observed between expensive steps. | §19.2 cancellation | stop cleanly, preserve partial work |
| 7 | **Secret scan** (local/file/engine adapters) — scan before summarization/upload. | §15, §23 | block upload; `secret_detected` error; redact |
| 8 | **Idempotency check** — does an existing `source_item` cover this URL/hash? | §19.2 | reuse existing source unless new snapshot requested |
| 9 | **Public/private wall** (Steam family) — `steam_store` must not read Steamworks; `steamworks_private` requires owned-app + `private_analytics` role. | §6, §10, §20 | `blocked_auth`/`blocked_policy` as appropriate |

Every gate decision is appended to `policy_notes[]` so the verifier can confirm none were skipped (universal verifier clause: "did not omit source policy notes").

---

## 5. Freshness behavior (Appendix C matrix → `stale_after`)

Every adapter sets `last_checked_at = fetched_at` and computes `stale_after` from the field's volatility class. Immutable fields keep source + verification timestamp but have no routine expiry. The Refresh Agent (§7, §21) re-checks stale mutable fields and proposes patches — it **never overwrites approved truth directly** and **never erases old evidence; it creates a new observation** (§19.1 Refresh contract).

| Field class | `stale_after` window | Owning adapter(s) | Source |
|---|---|---|---|
| Current players | 1–24 hours | `steam_store` | Appendix C |
| Review count | 7–30 days (fast near launch) | `steam_store`, `itch_io` | Appendix C |
| Price / discount | 24 hours–7 days | `steam_store`, `itch_io` | Appendix C |
| Tags | 30 days | `steam_store`, `igdb`, `itch_io`, `youtube` | Appendix C |
| Release date (before launch) | 7–30 days (dates slip) | `steam_store`, `igdb`, `itch_io` | Appendix C |
| Release date (after launch) | No routine expiry | all | Appendix C |
| YouTube stats | 24 hours–7 days | `youtube` | Appendix C |
| X engagement | 1–24 hours | `x_twitter` | Appendix C |
| Internal files | On hash change | `godot_local`, `unity_local`, `roblox` (local), `document_file`, `mcp_internal` | Appendix C |
| Legal / API docs | 30–90 days | `web_article` | Appendix C |
| Steamworks reports | Partner cadence (mutable; delayed reporting) — *Implementation choice: default 24 h players-analog, 7 d wishlists/UTM* | `steamworks_private` | derived from §10/§24 + Appendix C |

**Implementation choice (beyond spec):** store `stale_after` as an absolute `TIMESTAMPTZ` on each claim (matches `claims.stale_after` in §11 DDL), computed as `fetched_at + window`. Where a window is a range, default to the conservative (shorter) end near launch and relax later, per the "fast near launch, slower later" note.

---

## 6. How adapter output flows into the pipeline

1. **Inbox** creates the `source_item` immediately (PR-001; §19.1). `source_item_id` is handed to the adapter.
2. **Intake Classifier** (§7) selects `recommended_adapters` and `next_jobs` (Appendix A prompt). One source may trigger several adapters (e.g. a Steam URL → `steam_store` + later `igdb` cross-check).
3. The selected adapter runs the §4 policy gates, fetches, and emits the §2 canonical result.
4. `entities_observed` → **Entity Resolver** (candidates, ambiguity-first, no auto-merge).
5. `claims_observed` → claim ledger as **proposed** claims (§19 `claim proposed`), each with confidence label (§2 labels), source link (`claim_sources`, §11), and `stale_after`.
6. `raw_payload_uri`/`snapshot_uri`/`media` → local object store; never inlined.
7. `quota_usage` → budget/backpressure accounting (§19.2).
8. **Verifier** (§7, Appendix B) attacks the resulting draft: maps each adapter's verifier focus to findings (`unsupported_claim`, `contradiction`, `policy_risk`, `schema_error`, `stale_data`, `source_mismatch`) and can force fields to NA or block approval.
9. **Human approval** turns drafts into canonical truth (PR-009 versioning; §19 `dossier approved`).

### 6.1 Verifier finding alignment

Each adapter's verifier focus maps onto Appendix B `finding_type` values, giving the Verifier Queue (PR-004) a consistent vocabulary:

| Verifier focus phrase (§6, universal) | Appendix B `finding_type` |
|---|---|
| "did not convert missing access into false data" | `unsupported_claim` (recommend `mark_na` / `request_source`) |
| "did not overstate metrics" | `unsupported_claim` / `source_mismatch` |
| "did not omit source policy notes" | `policy_risk` |
| stale mutable field past window | `stale_data` (recommend `refresh`) |
| conflicting sources | `contradiction` |
| schema/enum drift in adapter output | `schema_error` (validator triggers repair/retry, §21.1 "Schema drift") |

---

## 7. Shared schema artifact (TypeScript, `packages/shared`)

Per the locked architecture, the §20.1 contract becomes a zod schema in TS, with a JSON Schema emitted for the Python worker fleet. The shape below is the literal translation of §20.1 (do not add or drop fields without a spec change):

```ts
// packages/shared/adapter-result.ts
import { z } from "zod";

export const fetchStatus = z.enum([
  "fetched",
  "blocked_auth",
  "blocked_policy",
  "failed_retryable",
  "failed_terminal",
]);

export const mediaItem = z.object({
  kind: z.enum(["image", "video", "thumbnail"]),
  uri: z.string(),
  hash: z.string(),
});

export const quotaUsage = z.object({
  provider: z.string(),
  units: z.number().int().nonnegative(),
  cost_usd_estimate: z.number().nonnegative(),
});

// Implementation choice (beyond spec): structured shape for the spec's open `errors: []`.
export const adapterError = z.object({
  category: z.enum([
    "auth", "rate_limit", "quota", "parse", "policy",
    "unavailable", "schema", "cost_ceiling", "secret_detected",
  ]),
  code: z.string(),
  message: z.string(),            // MUST be free of secrets/PII
  retryable: z.boolean(),
  retry_after_seconds: z.number().int().nonnegative().optional(),
  dead_letter: z.boolean().default(false),
});

export const adapterResult = z.object({
  adapter_name: z.string(),
  adapter_version: z.string(),          // semver
  source_item_id: z.string().uuid(),
  fetch_status: fetchStatus,
  fetched_at: z.string().datetime(),    // ISO-8601 UTC
  canonical_url: z.string().nullable(),
  raw_payload_uri: z.string().nullable(),   // object-store://…
  snapshot_uri: z.string().nullable(),      // object-store://…
  extracted_text: z.string().nullable(),
  media: z.array(mediaItem).default([]),
  external_ids: z.record(z.string(), z.string()).default({}),
  entities_observed: z.array(z.unknown()).default([]),  // → source-item / entity schema
  claims_observed: z.array(z.unknown()).default([]),    // → claim schema (with NA + confidence)
  policy_notes: z.array(z.unknown()).default([]),
  quota_usage: quotaUsage,
  errors: z.array(adapterError).default([]),
});

export type AdapterResult = z.infer<typeof adapterResult>;
```

`entities_observed` and `claims_observed` reference the separately-specified `source-item`, `claim`, and `dossier` schemas (locked architecture: shared zod + JSON Schemas in `packages/shared`); they are kept as `z.unknown()` here so this file does not duplicate or fork those definitions.

---

## 8. Adapter ↔ ingestion-state alignment (quick reference)

Cross-walk of `fetch_status` to the §19 `source_item` states and §5 intake state machine, so the UI (§13) shows the right card:

| `fetch_status` | §19 `source_item` state | §13 UI requirement |
|---|---|---|
| `fetched` | `fetched` → `extracted` | Show extracted artifacts side-by-side with raw snapshot. |
| `blocked_auth` | `blocked_auth` | Explain exact missing permission; preserve original source. |
| `blocked_policy` | `blocked_policy` | Offer permitted alternatives (metadata-only, manual note). |
| `failed_retryable` | `failed_retryable` | Retry button, backoff time, last error; do not delete source. |
| `failed_terminal` | `failed_terminal` | Keep source card; mark unavailable; allow manual notes. |

---

## Open questions / TODO

1. **Adapter count reconciliation (spec ambiguity).** The brief says "13 adapters" but §6/§20 present 14 headings (Steam public/store + Steamworks private are two rows; Roblox is one row but spans public/cloud/local). This doc keeps them as 14 distinct adapter rows to preserve the public/private Steam wall the spec demands. Confirm whether `roblox` should be split into `roblox_public`, `roblox_cloud`, `roblox_local` for symmetry with the Godot/Unity local indexers, or stay unified with three modes.
2. **`errors[]` and `policy_notes[]` element schemas.** §20.1 leaves both as bare arrays. §2.3 proposes an error shape and §4 implies a policy-note shape (gate, decision, reason). These need first-class schemas in `packages/shared` — confirm fields before workers depend on them.
3. **`entities_observed` / `claims_observed` element shapes.** Depend on the `source-item`, `claim`, and `dossier` schemas owned by the data-model doc. This adapter doc must not fork them — needs a cross-reference once those land.
4. **Comments adapter scope (YouTube/X).** §20 says YouTube comments "if permitted" and X expansions/context — confirm whether comment harvesting is in scope for Phase 2, given it sharply raises quota cost (S12) and policy surface (S16).
5. **Steamworks freshness windows.** Appendix C has no explicit Steamworks (wishlist/UTM) row; §5 uses an implementation-choice default (players-analog 24 h, wishlists/UTM 7 d). Validate against actual Steamworks reporting cadence before Phase 5.
6. **Roblox local vs `mcp_internal` overlap.** Local Roblox/Rojo indexing (PR-005) could be reached either through the `roblox` adapter's local mode or via `mcp_internal` file-index tools. Decide the canonical path so secret-scanning and read-only guarantees aren't duplicated or bypassed.
7. **Web extraction legality per-domain.** §6/§15 forbid scraping against terms and paywall bypass, but the permit decision is per-site. Need a configurable per-domain policy table (Admin Settings, §13) feeding gate #4 — not yet specified.
8. **`adapter_version` bump policy.** When does a parser change require a version bump vs a patch? Needed so §19.2 trace retention / regression tests stay meaningful.
