# Search, Retrieval & RAG

## Source

- **Spec sections:** §12 "Search, Retrieval, and RAG" (PAGE 21) — primary; §2 "Correctness Model and Evidence Philosophy" (PAGE 4, confidence labels, NA codes, source tiers); §3 "Reference Architecture" (PAGE 5, Postgres FTS `[S37]` + pgvector `[S38]` "start simple" stance); §11 "Data Model and Storage Architecture" (PAGES 19–20, `source_items`, `claims`, `claim_sources`, `game_dossiers`, `assets`, `code_blocks` DDL); §19/§19.1 "Detailed System States" (PAGES 30–31, `claim contradicted`/`claim stale` states, `last_verified_at`/`stale_after`); §20.1 "Adapter Output Contract" (PAGE 34); §7 "Agent System Design" Verifier runbook (PAGE 14); §1 principles "Private studio data is protected … external upload is opt-in" (PAGE 3).
- **Spec references cited:** `[S37]` PostgreSQL full-text search, `[S38]` pgvector (HNSW/IVFFlat), `[S36]` Postgres JSONB.
- **Requirement IDs served:** **PR-003** (dossier generation — evidence packs feed the dossier builder, NA for unknowns), **PR-004** (verifier queue — contradiction retrieval + stale/policy surfacing), **PR-006** (inspiration graph — graph traversal mode), **PR-007** (market radar — freshness-aware signal retrieval), **PR-008** (provider abstraction — retrieval emits provider-neutral evidence packs, never SDK-bound chunks), **PR-009** (revision history — retrieval reads approved dossier versions). Also enforces the non-negotiable principles **evidence before synthesis**, **NA is valid**, **refreshability is mandatory**, and **private studio data is protected / opt-in**.

---

## 1. Purpose and scope

Section 12 of the spec defines five retrieval modes, an evidence-pack concept, six RAG failure modes, and their mitigations. This document turns that single page into an implementation-ready retrieval subsystem for the Tauri 2 / React 19 desktop app, with all retrieval running against **PostgreSQL + pgvector** (full-text first, vectors in-Postgres) per the locked architecture and the spec's "start simple" stance `[S37][S38]`.

The retrieval subsystem sits on the `[Search/RAG]` branch of the reference architecture (PAGE 5). It is a **read path** over canonical relational truth, raw snapshots, the FTS index, and the vector index. It never writes canonical data; it composes **evidence packs** that the synthesis agents (dossier composer) and the adversarial verifier consume. The single most important guarantee: **every retrieved fragment carries its `source_item_id` and its trust metadata, and the data boundary is enforced before any model call.**

Spec verbatim (PAGE 21):

> RAG failure modes include lost provenance, context flooding, stale dominance, embedding-only mismatch, contradiction hiding, and private data leakage. The mitigation is hybrid retrieval, source IDs on every chunk, source-quality filters, freshness filters, contradiction retrieval, and data-boundary enforcement before model calls.

---

## 2. The five retrieval modes

The spec (§12, PAGE 21) names exactly five modes. The table below is the spec's table verbatim in the "Purpose" column, with implementation-choice columns added (clearly labeled).

| Mode | Purpose (spec, PAGE 21) | Backing index (impl. choice) | Returns |
|---|---|---|---|
| **Exact search** | IDs, URLs, class names, file paths, titles, aliases, tags. | B-tree / unique / GIN-on-array indexes; trigram for canonical-name near-match | Whole rows (entities, source_items, assets, code_blocks) |
| **Full-text search** | Source text, dossier prose, notes, asset summaries, code summaries `[S37]`. | Postgres `tsvector` + GIN | Ranked text fragments with `source_item_id` |
| **Semantic search** | Mechanics, art styles, code patterns, project concepts through embeddings `[S38]`. | pgvector HNSW over chunk embeddings | Ranked chunks with cosine distance + `source_item_id` |
| **Graph traversal** | Games → claims → sources → projects → assets → code → comparables. | Recursive SQL over FK edges + `inspiration_edges` | Node + edge paths with evidence/approval state |
| **Evidence packs** | Relevant sources, approved claims, contradictions, stale warnings, open questions, private data policy. | Composed from the four modes above | A single provider-neutral bundle (see §4) |

Each mode is described below with concrete SQL/TS.

### 2.1 Exact search

For deterministic lookups the user or an agent already knows the key for: a Steam appid, a canonical URL, a Godot class name, a `.gd` file path, a game title, an alias, or a tag. Exact search is **case-folded but not stemmed** (a class name `PlayerController` must not match `players`) — *impl. choice (beyond spec): the spec's PAGE 21 Purpose line ("IDs, URLs, class names, file paths, titles, aliases, tags") states no casing/stemming rule; this is a design derivation from the kinds of keys listed.*

Indexes (impl. choice, beyond spec — the spec gives table DDL on PAGES 19–20 but not indexes):

```sql
-- entities: canonical_name exact + canonical_name near-match + external id lookup
CREATE INDEX idx_entities_canonical_lower ON entities (lower(canonical_name));
CREATE INDEX idx_entities_aliases_gin     ON entities USING GIN (aliases);          -- text[] containment
CREATE INDEX idx_entities_external_ids    ON entities USING GIN (external_ids jsonb_path_ops); -- e.g. {"steam_appid":"..."}
CREATE INDEX idx_entities_canonical_trgm  ON entities USING GIN (canonical_name gin_trgm_ops); -- canonical_name (title) near-match / typo-tolerant lookup

-- source_items: URL + hash dedupe (also the idempotency key, §19.2 PAGE 31)
CREATE UNIQUE INDEX uq_source_items_hash  ON source_items (content_hash);
CREATE INDEX idx_source_items_canonical   ON source_items (canonical_url);

-- assets / code_blocks: path + class/module + content hash
CREATE INDEX idx_assets_path             ON assets (path_or_uri);
CREATE INDEX idx_code_blocks_module      ON code_blocks (lower(module_name));
CREATE INDEX idx_code_blocks_path        ON code_blocks (file_path);
```

Exact match query example (resolve a game by any external id or alias):

```sql
SELECT id, canonical_name
FROM entities
WHERE entity_type = 'game'
  AND (lower(canonical_name) = lower($1)
       OR $1 = ANY (aliases)
       OR external_ids @> jsonb_build_object($2::text, $3::text));
```

Exact search results are **never embedded or re-ranked** — they are authoritative keys. They feed the entity-resolution and graph-traversal modes.

### 2.2 Full-text search (Postgres FTS)

Lexical search over all stored prose: `source_items.raw_text`, `game_dossiers.dossier_json` rendered prose, `assets.reuse_notes` + summaries, `code_blocks.summary`, and manual notes. The spec ties this to `[S37]` (Postgres `textsearch`).

We materialize a single **search-document table** rather than scattering `tsvector` columns, so every searchable fragment is normalized to one shape that always carries provenance (mitigates *lost provenance*, §3.1):

```sql
-- Impl. choice (beyond spec): unified searchable-chunk table.
-- One row per retrievable fragment from any object. Carries provenance + trust metadata inline.
CREATE TABLE search_chunks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- provenance (NON-NEGOTIABLE: never null)
  source_item_id  UUID NOT NULL REFERENCES source_items(id),
  object_kind     TEXT NOT NULL CHECK (object_kind IN
                    ('source_text','dossier_prose','note','asset_summary','code_summary','claim_text')),
  object_id       UUID NOT NULL,            -- the dossier/asset/code_block/claim row this came from
  chunk_ix        INT  NOT NULL,            -- ordinal within the object
  -- payload
  content         TEXT NOT NULL,
  fts             TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  embedding       VECTOR(1536),             -- nullable until embedded; see §2.3
  -- trust metadata (denormalized for filter-before-rank; refreshed on source/claim change)
  source_tier     SMALLINT NOT NULL,        -- 0..5, see §2.6
  confidence_score NUMERIC,                 -- from claim if applicable, else null
  last_checked_at TIMESTAMPTZ,              -- = source.fetched_at or claim.last_verified_at
  stale_after     TIMESTAMPTZ,              -- from claim.stale_after; null = immutable
  is_private      BOOLEAN NOT NULL DEFAULT false, -- Tier-0 / local-project derived; gates upload (§3.6)
  content_hash    TEXT NOT NULL,
  indexed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_chunks_fts        ON search_chunks USING GIN (fts);
CREATE INDEX idx_chunks_tier       ON search_chunks (source_tier);
CREATE INDEX idx_chunks_stale      ON search_chunks (stale_after);
CREATE INDEX idx_chunks_private    ON search_chunks (is_private);
CREATE INDEX idx_chunks_source     ON search_chunks (source_item_id);
```

FTS query with `ts_rank_cd` and the trust filters applied **before** ranking:

```sql
SELECT c.id, c.source_item_id, c.object_kind, c.object_id,
       c.content, c.source_tier, c.confidence_score, c.last_checked_at, c.stale_after,
       ts_rank_cd(c.fts, websearch_to_tsquery('english', $1)) AS lex_score
FROM search_chunks c
WHERE c.fts @@ websearch_to_tsquery('english', $1)
  AND (NOT $boundary_external OR c.is_private = false)   -- data-boundary, §3.6
  AND c.source_tier <= $max_tier                          -- source-quality filter, §3.3
ORDER BY lex_score DESC
LIMIT $k;
```

`websearch_to_tsquery` is chosen so user queries support quotes and `-exclusion` naturally.

### 2.3 Semantic search (pgvector)

Embedding similarity over `search_chunks.embedding` for conceptual matches the lexical index misses — "deck-building roguelike loop," "Tamagotchi-style escalation," "object-pooling pattern in C#." The spec ties this to `[S38]` (pgvector, HNSW/IVFFlat).

```sql
-- HNSW for low-latency single-user desktop; cosine distance.
CREATE INDEX idx_chunks_embedding ON search_chunks
  USING hnsw (embedding vector_cosine_ops);

-- semantic query (embedding passed in as a parameter from the embeddings adapter)
SELECT c.id, c.source_item_id, c.object_kind, c.object_id, c.content,
       c.source_tier, c.confidence_score, c.last_checked_at, c.stale_after,
       1 - (c.embedding <=> $1::vector) AS sem_score
FROM search_chunks c
WHERE c.embedding IS NOT NULL
  AND (NOT $boundary_external OR c.is_private = false)
  AND c.source_tier <= $max_tier
ORDER BY c.embedding <=> $1::vector       -- ascending distance
LIMIT $k;
```

**Implementation choices (beyond spec):**
- Embeddings are produced by the **embeddings adapter** behind the provider interface (PR-008). The spec lists embeddings as a provider capability (§6, OpenAI provider, PAGE 8) but does not pin a model or dimension. Default: `1536`-dim; the column dimension is a migration-locked constant — changing models requires a re-embed migration (see Open Questions).
- Chunking is done by the Python worker fleet during indexing (sentence-window for prose, function/class-window for code). Chunk size and overlap are config, not spec.
- Embedding is a **cached, idempotent** worker step keyed by `content_hash` (§19.2 "Caching… embeddings are cached by stable keys," PAGE 31), so re-indexing unchanged content is free.

### 2.4 Graph traversal

The spec fixes one canonical traversal chain (§12, PAGE 21):

> Games → claims → sources → projects → assets → code → comparables.

This walks the relational FK graph plus the approved `inspiration_edges` (PR-006). It answers: "for this game, what claims do we hold, on what sources, and which internal projects/assets/code do approved inspiration edges connect, and what comparable games sit nearby?"

The base edges are FKs already in the spec DDL (PAGES 19–20):

| Hop | Edge | Source of edge |
|---|---|---|
| game → claims | `claims.subject_entity_id → entities.id` | §11 |
| claims → sources | `claim_sources.claim_id / source_item_id` | §11 |
| sources → projects | `assets.project_id` / `code_blocks.project_id` joined via source links (impl. join table) | §11 + impl. |
| projects → assets | `assets.project_id` | §11 |
| assets → code | `code_blocks.project_id` + `dependencies` JSONB | §11 |
| code/game → comparables | `inspiration_edges` (approved, with evidence) | §10/§13 Inspiration Graph (PR-006) |

Recursive traversal (depth-bounded, evidence-and-approval-aware):

```sql
WITH RECURSIVE walk(node_kind, node_id, via_edge, evidence_source_ids, approval_state, depth) AS (
  -- seed: the game entity
  SELECT 'game'::text, $game_id::uuid, NULL::text, ARRAY[]::uuid[], 'seed'::text, 0
  UNION ALL
  SELECT n.node_kind, n.node_id, n.via_edge, n.evidence_source_ids, n.approval_state, w.depth + 1
  FROM walk w
  CROSS JOIN LATERAL expand_node(w.node_kind, w.node_id) AS n  -- impl. SQL fn fanning out the hops above
  WHERE w.depth < $max_depth
    AND (n.approval_state IS DISTINCT FROM 'rejected')          -- never traverse rejected edges (§19, PAGE 30)
)
SELECT * FROM walk;
```

**Rules (grounded):**
- Edges expose **evidence and approval state** (PR-006 acceptance: "Edges show evidence and approval state"). Unapproved/`proposed` inspiration edges may appear in the *Inspiration Graph* UI but are flagged; they **must not** be silently folded into a dossier as fact.
- `claim contradicted` and `claim rejected` nodes are returned **with their state**, never dropped (mitigates *contradiction hiding*, §3.5; §19 PAGE 30 "Route to contradiction view; never silently overwrite").
- Traversal is depth-bounded (`$max_depth`) to avoid runaway fan-out (a cousin of *context flooding*, §3.2).

### 2.5 Evidence packs

The composite mode. See §4 for the full assembly contract — it is the load-bearing artifact of the whole retrieval subsystem.

### 2.6 Source tiers and confidence (shared trust vocabulary)

Retrieval filters and ranks on the spec's two trust scales (§2, PAGE 4). These are **denormalized onto `search_chunks`** so filtering happens before ranking.

Source tiers (verbatim, PAGE 4):

| Tier | Use |
|---|---|
| Tier 0 | Internal primary: local files, own analytics, approved human notes. |
| Tier 1 | External primary: official site, store page, platform API, developer post, press kit. |
| Tier 2 | Platform-derived: IGDB, Steam public signals, YouTube metadata, X API metadata. |
| Tier 3 | Reputable secondary: interviews, games press, talks, postmortems. |
| Tier 4 | Community: reviews, forums, comments, wiki pages; useful for sentiment, weak for fact. |
| Tier 5 | Model inference: useful for hypotheses, never canonical fact alone. |

Confidence labels (verbatim score bands, PAGE 4): `confirmed` 0.90–1.00, `very_likely` 0.75–0.89, `likely` 0.60–0.74, `speculative` 0.30–0.59, `unsupported` 0.01–0.29, `contradicted` 0.00, `NA` (not scored). NA reason codes: `NA_UNKNOWN`, `NA_NOT_APPLICABLE`, `NA_PERMISSION_REQUIRED`, `NA_RATE_LIMITED`, `NA_BLOCKED_BY_TERMS`, `NA_SOURCE_CONFLICT`, `NA_USER_PRIVATE`.

> **Note (impl. choice):** Tier 0 is the *trust* tier for internal primary data; it is **orthogonal** to `is_private`. Tier-0 content is high-trust but is exactly the content that must not leave the machine without opt-in. Both flags travel on every chunk.

---

## 3. The six RAG failure modes and their mitigations

The spec (§12, PAGE 21) enumerates six failure modes and six mitigations, but presents them as **two flat lists** — it does *not* assign which mitigation addresses which failure mode. The pairing in the table below (and which mitigation lands in each row) is the **author's mapping**, not stated by the spec. The spec's six mitigations verbatim are: *hybrid retrieval, source IDs on every chunk, source-quality filters, freshness filters, contradiction retrieval, and data-boundary enforcement before model calls* — all six are represented across the rows below.

| # | Failure mode (spec list) | Primary mitigation (impl. mapping of spec's six mitigations) | Where enforced |
|---|---|---|---|
| 1 | Lost provenance | Source IDs on every chunk | `search_chunks.source_item_id NOT NULL`; pack assembly (§4) |
| 2 | Context flooding | Hybrid retrieval (bounded, fused, de-duped) | RRF + budget caps (§5) |
| 3 | Stale dominance | Freshness filters | `stale_after` filter + recency penalty (§3.3) |
| 4 | Embedding-only mismatch | Hybrid retrieval (lexical + semantic) | RRF fusion (§5) |
| 5 | Contradiction hiding | Contradiction retrieval | mandatory contradiction pull (§3.5) |
| 6 | Private-data leakage | Data-boundary enforcement **before** model calls | boundary gate (§3.6) |

The spec's sixth mitigation, **source-quality filters**, is not assigned its own failure-mode row above (the spec leaves the pairing open); it is applied **across all retrieval modes** as the `source_tier <= max_tier` filter-before-rank (§2.2, §2.3, §5.1) and informs stale/contradiction handling. It cross-cuts rather than mitigating a single failure mode.

### 3.1 Lost provenance → source IDs on every chunk

Every row in `search_chunks` has a non-nullable `source_item_id`, and the evidence-pack schema (§4) makes `source_ids` required on every claim and every fragment. There is **no code path** that hands the model a string without its source id attached. This realizes the spec's first principle, "Evidence before synthesis … Dossiers are composed from claims that point back to sources" (PAGE 3), and the UI requirement "Every factual claim should reveal its source chain in one click" (§13, PAGE 22).

Enforcement: a `CHECK`/`NOT NULL` at the DB layer, a zod refinement at the `packages/shared` layer (every pack item must validate `source_ids.length >= 1` unless it is an explicit NA entry), and a verifier eval case ("source relevance," §7 "Agent System Design", PAGE 14).

### 3.2 Context flooding → hybrid retrieval, bounded and fused

Naively concatenating top-k from FTS and top-k from vectors floods the context window with near-duplicates and low-value chunks. Mitigation:
- **Reciprocal Rank Fusion** of the lexical and semantic result lists into one ranked list (§5), so a chunk strong in both rises, and the two lists don't double-count.
- **De-duplication by `content_hash`** before the budget cap.
- **Hard budget caps** on the pack (max chunks, max tokens) aligned with the run budgets in §19.2 ("max tokens," PAGE 31). The composer receives a *small, ranked, deduped* set, not a dump.

### 3.3 Stale dominance → freshness filters

A confident but outdated fact (e.g. a player count from a year ago) must not dominate. The spec mandates `last_checked_at` + `stale_after` on mutable fields (PAGE 3 "Refreshability is mandatory"; PAGE 4 claim fields). Mitigation, applied at retrieval time:

```sql
-- exclude / demote stale rows; immutable rows (stale_after IS NULL) always pass.
... AND (c.stale_after IS NULL OR c.stale_after > now() OR $include_stale = true) ...
```

- By default stale chunks are **excluded** from synthesis packs.
- When the caller sets `$include_stale = true` (e.g. the Refresh Agent re-checking, or a UI "show stale anyway"), stale chunks are returned but **tagged `stale: true`** and pushed below fresh chunks via a recency penalty in the fusion score (§5). They surface as **stale warnings** in the pack (§4), matching `claim stale` UI behavior (§19, PAGE 30: "Show stale badge and schedule refresh").

### 3.4 Embedding-only mismatch → hybrid retrieval

Pure semantic search fails on exact tokens (a class name, a version string, an appid) and can "hallucinate relevance" on vibe-similar but factually-unrelated chunks. Pure lexical fails on paraphrase. The fix is to **always run both** lexical (§2.2) and semantic (§2.3) and fuse them (§5). Exact search (§2.1) additionally short-circuits for known keys. No synthesis pack is ever built from vectors alone.

### 3.5 Contradiction hiding → contradiction retrieval

The spec's most distinctive RAG rule: retrieval must **actively pull contradictions**, not just the best-supporting evidence. This is wired into the data model — `claim_sources.relationship` already includes `'contradicts'` (§11, PAGE 19), and `claim.confidence = contradicted (0.00)` plus the `claim contradicted` state exist (§§2,19). Mitigation:

- For every claim entering an evidence pack, retrieval **also fetches** its `contradicts` source links and any sibling claims on the same `subject_entity_id` + `claim_type` whose `normalized_value` disagrees.
- These populate the pack's `contradictions[]` array (§4) and are **never filtered out by the tier/freshness/top-k cut** — a contradiction from a Tier-4 forum still surfaces (as a flagged, low-tier contradiction) because hiding it is the failure mode.
- The verifier is explicitly rewarded for catching unsurfaced contradictions ("Adversarially check citations, NA, contradictions…", §7 "Agent System Design", PAGE 14; PR-004).

```sql
-- contradiction pull for a set of claim ids (NOT subject to the top-k tier cut)
SELECT cs.claim_id, cs.source_item_id, cs.relationship, cs.quote_or_pointer,
       si.title, si.canonical_url
FROM claim_sources cs
JOIN source_items si ON si.id = cs.source_item_id
WHERE cs.claim_id = ANY($claim_ids)
  AND cs.relationship = 'contradicts'
  AND (NOT $boundary_external OR si.access_status <> 'private');
```

### 3.6 Private-data leakage → data-boundary enforcement BEFORE model calls

The hard line. Local code/assets are read-only indexed and **external upload is opt-in** (PAGE 3). The provider boundary is explicit: "Do not send private local files unless data boundary allows it" (§6, PAGE 8); MCP internal tools "Treat internal resources as private by default" (PAGE 8); NA code `NA_USER_PRIVATE` exists for this.

The enforcement point is **before the chunk ever reaches a provider adapter**, not inside the prompt:

1. Every chunk carries `is_private` (true for Tier-0 / local-project-derived content).
2. Every retrieval call carries a **boundary context** `{ destination: 'local-model' | 'external-provider', upload_consent: boolean }`.
3. The retrieval service applies the gate in the SQL `WHERE` (`NOT $boundary_external OR is_private = false`) **and** re-asserts it in TypeScript on the assembled pack as a defense-in-depth check before handing off to the provider adapter (PR-008). A private chunk bound for an external provider without consent is dropped and replaced with an NA marker `{ na_reason: "NA_USER_PRIVATE" }` so the absence is **visible, not silent** (PAGE 3 "NA is valid"; blanks are defects).
4. The decision is logged to the agent trace (§19.2 "Trace retention… source IDs," PAGE 32) so an audit can prove no private chunk crossed the boundary.

```ts
// packages/core: boundary gate runs on the assembled pack, after SQL, before any adapter call.
function enforceDataBoundary(pack: EvidencePack, ctx: BoundaryContext): EvidencePack {
  if (ctx.destination === 'local-model') return pack;            // local never leaves the machine
  if (ctx.uploadConsent) return pack;                            // user opted in for this run
  const kept = pack.chunks.filter(c => !c.is_private);
  const droppedSourceIds = pack.chunks.filter(c => c.is_private).map(c => c.source_item_id);
  return {
    ...pack,
    chunks: kept,
    private_data_policy: {
      boundary: 'external',
      consent: false,
      withheld_source_ids: droppedSourceIds,
      na_markers: droppedSourceIds.length
        ? [{ na_reason: 'NA_USER_PRIVATE', detail: 'private chunks withheld from external provider' }]
        : [],
    },
  };
}
```

> This is the only mitigation the spec qualifies with "**before model calls**" — the ordering is a hard requirement, not an optimization. A leak detected after the call is already a leak.

---

## 4. Evidence-pack assembly contract

The evidence pack is the unit handed to the dossier composer and the verifier. The spec defines its contents (§12, PAGE 21):

> Relevant sources, approved claims, contradictions, stale warnings, open questions, private data policy.

Those six are the **required top-level keys**. The schema below is the implementation of that list (the field shapes beyond the six names are an impl. choice, grounded in the §11 DDL and §20.1 adapter contract style).

### 4.1 JSON shape

```jsonc
{
  "pack_id": "uuid",
  "built_for": { "kind": "game" | "claim_type" | "query", "id": "uuid | null", "query": "string | null" },
  "built_at": "2026-06-14T00:00:00Z",
  "retrieval": {
    "modes_used": ["exact","full_text","semantic","graph"],
    "budget": { "max_chunks": 40, "max_tokens": 12000 },
    "boundary": { "destination": "external-provider", "upload_consent": false }
  },

  // 1. Relevant sources — deduped, ranked, every one with provenance + trust metadata
  "sources": [
    { "source_item_id": "uuid", "title": "string", "canonical_url": "string|null",
      "source_tier": 1, "fetched_at": "ts", "snapshot_uri": "object-store://...|null" }
  ],

  // 2. Approved claims — only canonical (approved-version) claims appear as fact
  "approved_claims": [
    { "claim_id": "uuid", "claim_type": "release_date", "claim_text": "string",
      "normalized_value": { "...": "..." }, "confidence": "confirmed", "confidence_score": 0.95,
      "verifier_status": "supported", "last_verified_at": "ts", "stale_after": "ts|null",
      "source_ids": ["uuid"],                 // REQUIRED, >=1 (mitigation 1)
      "is_private": false }
  ],

  // 3. Contradictions — always surfaced, never cut by tier/freshness (mitigation 5)
  "contradictions": [
    { "claim_id": "uuid", "claim_type": "current_players",
      "conflicting_values": [ { "value": {}, "source_ids": ["uuid"], "source_tier": 1 },
                              { "value": {}, "source_ids": ["uuid"], "source_tier": 4 } ],
      "state": "contradicted", "na_candidate": "NA_SOURCE_CONFLICT" }
  ],

  // 4. Stale warnings — chunks past stale_after that were included or excluded (mitigation 3)
  "stale_warnings": [
    { "claim_id": "uuid", "field": "price", "last_checked_at": "ts", "stale_after": "ts",
      "action": "excluded" | "included_demoted", "refresh_scheduled": true }
  ],

  // 5. Open questions — fields with no evidence; NA-with-reason, never blank
  "open_questions": [
    { "field": "monetization_model", "na_reason": "NA_UNKNOWN",
      "detail": "no source found", "suggested_adapters": ["steam_store"] }
  ],

  // 6. Private data policy — what was withheld and why (mitigation 6)
  "private_data_policy": {
    "boundary": "external" | "local",
    "consent": false,
    "withheld_source_ids": ["uuid"],
    "na_markers": [ { "na_reason": "NA_USER_PRIVATE", "detail": "string" } ]
  },

  // supporting fragments (the ranked, fused, deduped chunks) — context for synthesis
  "chunks": [
    { "chunk_id": "uuid", "source_item_id": "uuid", "object_kind": "source_text",
      "content": "string", "source_tier": 2, "confidence_score": null,
      "last_checked_at": "ts", "stale_after": "ts|null", "is_private": false,
      "fusion_score": 0.0312, "lex_rank": 3, "sem_rank": 1 }
  ]
}
```

### 4.2 Assembly algorithm (ordering is contractual)

```
INPUT:  built_for target, query, boundary context, budgets
1. EXACT    resolve target to canonical entity id(s) and seed nodes.            (§2.1)
2. RETRIEVE run FTS (§2.2) and semantic (§2.3) in parallel, each filtered by
            tier <= max_tier, stale gate, AND the data-boundary gate.           (§§3.3, 3.6)
3. FUSE     Reciprocal Rank Fusion of the two lists; de-dupe by content_hash.    (§5)
4. GRAPH    traverse Games->claims->sources->projects->assets->code->comparables (§2.4)
            to collect approved_claims and link sources.
5. CONTRA   for every claim, pull 'contradicts' links + disagreeing sibling
            claims — NOT subject to the top-k/tier cut.                          (§3.5)
6. STALE    move past-stale_after items into stale_warnings (excluded or demoted).(§3.3)
7. GAPS     for every expected dossier field with no evidence, emit an
            open_question with an NA reason code — never a blank.               (PAGE 3)
8. BUDGET   truncate chunks to max_chunks/max_tokens AFTER contradictions and
            approved_claims are reserved (they are never truncated away).       (§3.2)
9. BOUNDARY re-assert enforceDataBoundary() on the assembled pack; record
            private_data_policy; log decision to the agent trace.               (§3.6)
OUTPUT: EvidencePack (validated against the zod/JSON schema in packages/shared)
```

**Invariants:**
- `approved_claims` and `contradictions` are **reserved** — the budget truncation in step 8 only sheds supporting `chunks`, never claims or contradictions.
- A pack with zero evidence for a field still emits an `open_question`; it never emits a blank (PAGE 3, "Blank fields are defects").
- The pack validates against the shared schema before any provider call; a schema-invalid pack is a hard error, not a degraded send (mirrors adapter "schema violation" failure handling, §6 PAGE 8).

### 4.3 Where the pack is defined and consumed

- **Definition:** `packages/shared` zod schema `evidence-pack` (and the emitted JSON Schema shared with the Python workers), alongside `source-item`, `claim`, `adapter-result`, `verifier-report` per the locked architecture.
- **Producer:** `packages/core` retrieval service (TS orchestration) calling SQL via `packages/db`; chunking/embedding done by `services/workers` (Python).
- **Consumers:** the dossier composer agent (PR-003) and the adversarial verifier (PR-004), both of which receive the pack as their `evidence pack` input (verifier inputs verbatim: "dossier draft, evidence pack, claims, source snapshots," §7 "Agent System Design", PAGE 14).

---

## 5. Hybrid retrieval pipeline (Postgres FTS + pgvector)

The spec mandates **hybrid retrieval** as the mitigation for both *context flooding* and *embedding-only mismatch* (§12, PAGE 21), running on Postgres FTS `[S37]` + pgvector `[S38]` per the locked decision (Postgres-only first; Meilisearch/Typesense/OpenSearch later `[S37]`, PAGE 5).

### 5.1 Fusion: Reciprocal Rank Fusion (impl. choice)

We fuse the lexical and semantic ranked lists with **RRF**, which needs no score normalization across the two very different scales (`ts_rank_cd` vs cosine distance) and is robust for a single-user system:

```
rrf_score(chunk) =  w_lex * 1/(k0 + lex_rank)
                 +  w_sem * 1/(k0 + sem_rank)
                 -  staleness_penalty(chunk)        // pushes demoted-stale below fresh (§3.3)
```

Defaults (config, not spec): `k0 = 60`, `w_lex = 1.0`, `w_sem = 1.0`, `staleness_penalty = p if stale else 0`. Tier is applied as a **filter** (`tier <= max_tier`), not a score term, so a low-tier chunk is excluded rather than quietly down-weighted — except contradictions, which bypass the filter (§3.5).

### 5.2 Single-query implementation

The whole hybrid retrieval can run as one SQL statement using CTEs, keeping it in Postgres (no app-side merge needed for the common path):

```sql
WITH params AS (
  SELECT websearch_to_tsquery('english', $q) AS tsq,
         $qvec::vector                         AS qvec,
         $max_tier::int  AS max_tier,
         $boundary_external::bool AS bext,
         $include_stale::bool     AS inc_stale,
         $k::int AS k
),
filtered AS (              -- shared filter: tier + freshness + data-boundary applied BEFORE ranking
  SELECT c.* FROM search_chunks c, params p
  WHERE c.source_tier <= p.max_tier
    AND (NOT p.bext OR c.is_private = false)
    AND (c.stale_after IS NULL OR c.stale_after > now() OR p.inc_stale)
),
lex AS (
  SELECT id, source_item_id, content,
         ROW_NUMBER() OVER (ORDER BY ts_rank_cd(fts, p.tsq) DESC) AS lex_rank
  FROM filtered, params p
  WHERE fts @@ p.tsq
  ORDER BY ts_rank_cd(fts, p.tsq) DESC
  LIMIT (SELECT k FROM params) * 4
),
sem AS (
  SELECT id, source_item_id, content,
         ROW_NUMBER() OVER (ORDER BY embedding <=> p.qvec) AS sem_rank
  FROM filtered, params p
  WHERE embedding IS NOT NULL
  ORDER BY embedding <=> p.qvec
  LIMIT (SELECT k FROM params) * 4
),
fused AS (
  SELECT COALESCE(lex.id, sem.id) AS id,
         (1.0 / (60 + COALESCE(lex.lex_rank, 1e9)))
       + (1.0 / (60 + COALESCE(sem.sem_rank, 1e9))) AS rrf_score,
         lex.lex_rank, sem.sem_rank
  FROM lex FULL OUTER JOIN sem ON lex.id = sem.id
)
SELECT f.id, c.source_item_id, c.object_kind, c.object_id, c.content,
       c.source_tier, c.confidence_score, c.last_checked_at, c.stale_after, c.is_private,
       f.rrf_score, f.lex_rank, f.sem_rank
FROM fused f
JOIN search_chunks c ON c.id = f.id
ORDER BY f.rrf_score DESC
LIMIT (SELECT k FROM params);
```

De-dup by `content_hash` and the contradiction pull (§3.5) run as follow-up steps in the TS orchestration layer, which then assembles the pack (§4.2).

### 5.3 Indexing pipeline (write side)

Indexing is a `pg-boss` job lane (per locked architecture, replacing BullMQ) driven by source/claim state changes:

| Trigger | Job | Worker (Python) | Idempotency key |
|---|---|---|---|
| `source_item extracted` (§19 PAGE 30) | chunk + embed source text | extractor → chunker → embeddings adapter | `content_hash` |
| `claim supported`/approved | upsert `claim_text` chunk, set tier/confidence/stale | claim indexer | `claim_id + content_hash` |
| `asset/code indexed` / `changed` (§19 PAGE 31) | summarize + chunk + embed | engine parser → summarizer | `content_hash` |
| `claim stale` | flip `stale_after`; flag chunks | refresh agent | `claim_id` |

Caching makes re-index idempotent: unchanged `content_hash` ⇒ embedding is reused, never recomputed (§19.2 "embeddings… cached by stable keys," PAGE 31).

### 5.4 Performance posture (impl. choice)

- HNSW (not IVFFlat) as default — better recall/latency for a single-user desktop corpus; `[S38]` lists both. Revisit if the corpus grows past HNSW build-memory comfort.
- All filters (`tier`, `stale_after`, `is_private`) are indexed and applied **before** ranking so the vector/FTS scans operate on a reduced set.
- The whole retrieval path is local Postgres; no network round-trip except the one embedding call for the query vector (cached per query string).

---

## 6. Cross-cutting guarantees (traceability)

| Guarantee | Mechanism | Spec anchor |
|---|---|---|
| Evidence before synthesis | Pack built from `claim_sources`; chunks carry `source_item_id` | PAGE 3, §2 |
| NA over blank | `open_questions[]` + NA reason codes; never an empty field | PAGE 3–4 |
| Refreshability | `last_checked_at` + `stale_after` on every chunk/claim; stale filter | PAGE 3–4 |
| Provider independence | Pack is provider-neutral; embeddings via adapter; boundary gate before any SDK | PR-008, §6 |
| Versioned truth | Retrieval reads only approved dossier/claim versions for `approved_claims` | PR-009, §11 |
| Auditability | Boundary decisions + source IDs logged to agent trace | §19.2 PAGE 32 |
| Adversarial verification | Verifier consumes the same pack; rewarded for catching hidden contradictions/leaks | PR-004, §7 "Agent System Design" PAGE 14 (eval fixtures in §21 "Agent Runbooks and Evaluation Harness" PAGE 35) |

---

## Open questions / TODO

1. **Embedding model + dimension (beyond spec).** The spec names "embeddings" as a provider capability (§6) but pins no model or dimension. We default to `VECTOR(1536)`; this is migration-locked. **Decide:** which embeddings model (Claude-first per locked decision — confirm an Anthropic-served or local embedding model and its dimension), and the re-embed migration path when it changes.
2. **Chunking strategy.** Sentence-window for prose vs function/class-window for code is an impl. choice; sizes/overlap are unset. Needs an eval against the golden datasets (§21 "Agent Runbooks and Evaluation Harness", PAGE 35) to tune.
3. **RRF weights and `k0`.** `w_lex`/`w_sem`/`k0`/`staleness_penalty` are guesses. Tune against verifier eval cases ("source relevance," §7 "Agent System Design", PAGE 14; eval harness in §21, PAGE 35).
4. **`is_private` derivation rule.** Spec says local/Tier-0 is private and upload is opt-in, but the exact mapping (e.g. is an *approved human note* private? are *own analytics* private?) needs an explicit policy table. Conservative default: everything Tier-0 and everything local-project-derived is `is_private = true`.
5. **`sources → projects` edge.** The spec's traversal chain includes `sources → projects`, but the §11 DDL has no direct `source_item → project` FK (assets/code carry `project_id`). Confirm the join table or path (likely via `claim_sources` → claim subject → project linkage, or an explicit `source_project_links` table).
6. **Stale default policy.** Default is "exclude stale from synthesis packs"; confirm per-claim-type overrides (e.g. `current_players` is useless when stale, but a stale `release_date` for an unreleased game may still be the best available signal).
7. **Re-rank stage.** Whether to add a cross-encoder / LLM re-rank after RRF (a common "hybrid+rerank" pattern) is deferred — the spec does not require it and it adds a model call inside the retrieval loop, which conflicts with the "slow correctness beats fast breadth" / cost-bounded posture. Flagged for later if recall proves insufficient.
8. **Meilisearch/Typesense/OpenSearch cutover criteria.** Locked decision keeps Postgres-only first; define the corpus-size / latency threshold that would justify the external search engine (spec lists Meilisearch/Typesense/OpenSearch as "later," §3, PAGE 5).
