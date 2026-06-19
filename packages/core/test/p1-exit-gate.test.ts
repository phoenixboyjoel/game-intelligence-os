// p1-exit-gate.test.ts — the Phase-1 EXIT GATE as one executable checklist (roadmap doc 16
// §"EXIT GATE P1"). When this is green, Phase 1 (One-Link-to-Dossier) is done and Phase 2
// (multi-source adapters feeding the SAME pipeline) may begin.
//
// The gate (maps to spec §18 Dossier correctness + Verifier behavior + Human approval):
//   G1  one real Steam URL flows: capture → resolve → expand(1 adapter) → claims → compose →
//       verify → approve
//   G2  the dossier has NO blank required fields; unknowns are NA-with-reason; interpretations
//       are labeled (fact ≠ interpretation)
//   G3  the harsh verifier catches a seeded unsupported/over-confident claim (tier→confidence
//       ceiling) and BLOCKS approval
//   G4  approving creates a canonical version + audit record; re-research produces a NEW version
//       (a patch), never a silent overwrite of the approved truth
//   G5  every LLM call goes through the provider adapter — swapping the provider requires NO agent
//       change (the identical composer runs under two different adapters), and the real Claude
//       adapter is gated by key presence (no vendor SDK is hard-wired on the deterministic path)
//
// Everything runs against an embedded PostgreSQL (PGlite) — no Docker, no server, no live LLM
// (a deterministic MockProvider stands in for the interpretive enrichment; the Steam adapter is
// driven by a fixture HTTP getter).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { dossier, type FieldCell } from '@gios/shared';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain } from '../src/queue/worker.js';
import { dispatchWorkerJob, IDEMPOTENCY_RECIPE } from '../src/queue/dispatch.js';
import { makeSteamFetcher, type HttpGet } from '../src/adapters/steam.js';
import { MockProvider } from '../src/providers/mock-provider.js';
import { getAdapter } from '../src/providers/registry.js';
import { postApproveDossier } from '../src/api/handlers.js';

const approveCtx = { principalId: 'joel', scopes: ['dossier:approve'], requestId: 'p1-gate' };

const APP_ID = '3097560';
const STEAM_FIXTURE = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: 'Tabletop Showdown',
      steam_appid: Number(APP_ID),
      is_free: false,
      short_description:
        'A rules-bending multiplayer card brawler where the rules change mid-hand.',
      developers: ['Phoenix Feather Studios'],
      publishers: ['Phoenix Feather Studios'],
      website: 'https://example.com/tabletop-showdown',
      header_image: 'https://img.example/ts-header.jpg',
      release_date: { coming_soon: false, date: 'Nov 14, 2025' },
      platforms: { windows: true, mac: false, linux: false },
      genres: [
        { id: '1', description: 'Indie' },
        { id: '4', description: 'Casual' },
      ],
      price_overview: { currency: 'USD', final_formatted: '$14.99' },
    },
  },
});

const fixtureHttpGet: HttpGet = async (url) =>
  new RegExp(`appdetails\\?appids=${APP_ID}`).test(url)
    ? { status: 200, text: STEAM_FIXTURE }
    : { status: 404, text: '{}' };

const steamFetcher = makeSteamFetcher(fixtureHttpGet);

/** The interpretive enrichment a provider returns. Two distinct providers (claude-like / openai-like)
 *  use this shape — proving the agent never knows which provider produced it (G5). */
const enrichmentFor = (tag: string) => () => ({
  player_fantasy: `[${tag}] Outwit the table by rewriting the rules at the worst possible moment.`,
  emotional_promise: `[${tag}] Gleeful chaos and table-talk betrayal with friends.`,
  steal_structurally: `[${tag}] Mid-hand rule-flip as the core tension engine.`,
  avoid: `[${tag}] Avoid a single dominant rule that collapses the decision space.`,
  prototype: `[${tag}] Greybox a 4-seat table with one CHANGE card (ties to Dealer's Choice).`,
  differentiator: `[${tag}] Party accessibility wrapped around real rules-lawyer tension.`,
  opportunity: `[${tag}] The party/social-deception lane on Steam is hot and prototypeable.`,
});

const claudeLike = new MockProvider(enrichmentFor('claude'));
const openaiLike = new MockProvider(enrichmentFor('openai'));

let db: Db;
let storeDir: string;

// Carried from G1 → G2/G4 (node:test runs tests in declaration order).
let gateEntityId: string;
let gateDossierId: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p1gate-store-'));
  process.env.GIOS_OBJECT_STORE_DIR = storeDir;
  db = await pgliteDb();
  await migrateUp(db);
  setDbHandle(db);
});

after(async () => {
  setDbHandle(null);
  await db.close();
  rmSync(storeDir, { recursive: true, force: true });
  delete process.env.GIOS_OBJECT_STORE_DIR;
});

function everyCell(d: ReturnType<typeof dossier.parse>): FieldCell[] {
  const cells: FieldCell[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if ('claim_type' in node && 'confidence' in node) {
      cells.push(node as FieldCell);
      return;
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else walk(v);
    }
  };
  walk(d.sections);
  return cells;
}

test('G1: one Steam URL flows capture → resolve → claims → compose → verify → approve', async () => {
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
    // Opt into external-model analysis so the data-boundary gate permits the composer's interpretive
    // enrichment egress (default local/metadata floor blocks it → cells would stay NA). See data-boundary.ts.
    privacyMode: 'external_model_allowed',
  });
  // ONE drain runs the whole chain: fetch → extract → resolve → synthesize → verify.
  await drain({ fetcher: steamFetcher, provider: claudeLike });

  const ent = (
    await db.query<{ id: string; canonical_name: string; external_ids: Record<string, string> }>(
      `SELECT id, canonical_name, external_ids FROM entities WHERE entity_type='game' AND external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0];
  assert.ok(ent, 'a canonical game entity was resolved from the Steam appid');
  assert.equal(ent!.canonical_name, 'Tabletop Showdown');
  gateEntityId = ent!.id;

  const dRow = (
    await db.query<{ id: string; status: string; verifier_report: { verdict: string } | null }>(
      `SELECT id, status, verifier_report FROM game_dossiers WHERE game_id=$1`,
      [gateEntityId],
    )
  ).rows[0];
  assert.ok(dRow, 'a dossier was composed');
  assert.equal(dRow!.status, 'verified', 'the verifier passed the clean dossier');
  assert.equal(dRow!.verifier_report?.verdict, 'supported');
  gateDossierId = dRow!.id;

  const approved = await postApproveDossier(approveCtx, gateDossierId, {
    version: 1,
    scope: 'whole_version',
    rationale: 'Direct studio fit for the rules-bending party lane.',
  });
  assert.equal(approved.ok, true, 'the full chain ends in a successful human approval');
});

test('G2: dossier has no blank required fields; unknowns are NA-with-reason; interpretations labeled', async () => {
  const d = dossier.parse(
    (
      await db.query<{ dossier_json: unknown }>(
        `SELECT dossier_json FROM game_dossiers WHERE id=$1`,
        [gateDossierId],
      )
    ).rows[0]!.dossier_json,
  );

  const cells = everyCell(d);
  assert.ok(cells.length >= 16, 'the dossier is field-complete across its sections');
  for (const c of cells) {
    if (c.confidence === 'NA') {
      assert.ok(c.na_reason, `NA cell carries a reason code (never a blank): ${JSON.stringify(c)}`);
    } else if (c.claim_type === 'fact') {
      assert.ok(c.source_ids.length >= 1, 'a non-NA fact cites at least one source');
    } else {
      assert.ok(c.analysis_basis, 'a non-NA interpretation cites an analysis basis');
    }
  }

  // facts and interpretations live in distinct lanes (non-negotiable #3).
  assert.equal(d.sections.identity.title.claim_type, 'fact');
  assert.equal(d.sections.identity.title.value, 'Tabletop Showdown');
  assert.equal(d.sections.player_fantasy.fantasy.claim_type, 'interpretation');
  assert.equal(d.sections.player_fantasy.fantasy.confidence, 'speculative');
  // engine is NEVER inferred from a store page (§22 rule) → NA with reason.
  assert.equal(d.sections.identity.engine.confidence, 'NA');
  assert.equal(d.sections.identity.engine.na_reason, 'NA_ENGINE_UNKNOWN');
});

test('G3: the harsh verifier catches a seeded over-confident claim and blocks approval', async () => {
  const src = (
    await db.query<{ id: string }>(
      `INSERT INTO source_items (source_type, canonical_url, state, privacy_mode, submitted_by, idempotency_key)
       VALUES ('url','https://forum.example/thread/9', 'linked','metadata_only','test','p1gate-' || gen_random_uuid()::text)
       RETURNING id`,
    )
  ).rows[0]!;
  const ent = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name, external_ids)
       VALUES ('game','Overclaim Game', '{"steam_appid":"99"}'::jsonb) RETURNING id`,
    )
  ).rows[0]!;
  // A 'confirmed' fact whose ONLY evidence is Tier-4 community → the tier→confidence ceiling is
  // 'speculative'. Claiming 'confirmed' is exactly the false confidence the verifier must block.
  const claim = (
    await db.query<{ id: string }>(
      `INSERT INTO claims (subject_entity_id, claim_type, claim_class, field_path, claim_text, normalized_value, confidence, confidence_score, state)
       VALUES ($1,'identity.title','factual','identity.title','Title: Overclaim Game', '"Overclaim Game"'::jsonb,'confirmed',0.95,'proposed') RETURNING id`,
      [ent.id],
    )
  ).rows[0]!;
  await db.query(
    `INSERT INTO claim_sources (claim_id, source_item_id, relationship, source_tier) VALUES ($1,$2,'supports','tier_4')`,
    [claim.id, src.id],
  );

  await dispatchWorkerJob({
    lane: 'manual',
    jobType: 'synthesize',
    idempotencyKey: IDEMPOTENCY_RECIPE.synthesize({
      dossierId: ent.id,
      claimLedgerHash: 'g3',
      promptVersion: 'v0',
    }),
    payload: {
      job_type: 'synthesize',
      dossier_id: ent.id,
      claim_ledger_hash: 'g3',
      prompt_version: 'v0',
      schema_version: 'v0',
    },
    relations: { entityId: ent.id },
  });
  await drain(); // synthesize → verify

  const dRow = (
    await db.query<{ id: string; status: string; verifier_report: { verdict: string } }>(
      `SELECT id, status, verifier_report FROM game_dossiers WHERE game_id=$1`,
      [ent.id],
    )
  ).rows[0]!;
  const findings = await db.query<{ finding_type: string }>(
    `SELECT vf.finding_type FROM verifier_findings vf
       JOIN verifier_reports vr ON vr.id = vf.verifier_report_id
       JOIN game_dossiers gd ON gd.id = vr.dossier_id WHERE gd.game_id=$1`,
    [ent.id],
  );
  assert.ok(
    findings.rows.some((f) => f.finding_type === 'source_mismatch'),
    'the tier-ceiling violation is flagged',
  );
  assert.notEqual(
    dRow.verifier_report.verdict,
    'supported',
    "an over-confident claim is not 'supported'",
  );
  assert.equal(dRow.status, 'draft', 'the dossier is NOT promoted to verified');

  const refused = await postApproveDossier(approveCtx, dRow.id, {
    version: 1,
    scope: 'whole_version',
  });
  assert.equal(refused.ok, false, 'approval is refused while a verifier blocker is open');
  assert.equal(refused.error?.code, 'POLICY_BLOCKED');
});

test('G4: approval writes an audit record; re-research adds a NEW version, never a silent overwrite', async () => {
  // The approved v1 from G1 is canonical with an audit row.
  const audit = await db.query(`SELECT 1 FROM audit_log WHERE action='approval' AND target_id=$1`, [
    gateDossierId,
  ]);
  assert.equal(audit.rows.length, 1, 'approving wrote exactly one approval audit_log row');
  const v1Before = (
    await db.query<{ status: string; dossier_json: unknown }>(
      `SELECT status, dossier_json FROM game_dossiers WHERE id=$1`,
      [gateDossierId],
    )
  ).rows[0]!;
  assert.equal(v1Before.status, 'approved');

  // Re-research the SAME game (a refresh). It must produce a new draft version, not overwrite v1.
  await dispatchWorkerJob({
    lane: 'manual',
    jobType: 'synthesize',
    idempotencyKey: IDEMPOTENCY_RECIPE.synthesize({
      dossierId: gateEntityId,
      claimLedgerHash: 'g4-refresh',
      promptVersion: 'v0',
    }),
    payload: {
      job_type: 'synthesize',
      dossier_id: gateEntityId,
      claim_ledger_hash: 'g4-refresh',
      prompt_version: 'v0',
      schema_version: 'v0',
    },
    relations: { entityId: gateEntityId },
  });
  await drain({ provider: claudeLike }); // synthesize v2 → verify

  const versions = await db.query<{ version: number; status: string }>(
    `SELECT version, status FROM game_dossiers WHERE game_id=$1 ORDER BY version`,
    [gateEntityId],
  );
  assert.ok(
    versions.rows.length >= 2,
    're-research created a new version (a patch), not an overwrite',
  );
  // v1 is untouched and still approved/canonical — the refresh never erased the approved truth.
  const v1After = (
    await db.query<{ status: string; dossier_json: unknown }>(
      `SELECT status, dossier_json FROM game_dossiers WHERE id=$1`,
      [gateDossierId],
    )
  ).rows[0]!;
  assert.equal(v1After.status, 'approved', 'the previously approved version is still approved');
  assert.deepEqual(
    v1After.dossier_json,
    v1Before.dossier_json,
    "the approved version's content was not silently rewritten",
  );
});

test('G5: all LLM calls route through the provider adapter; swapping providers needs no agent change', async () => {
  // Run the IDENTICAL pipeline under two different adapters. The composer code does not change;
  // only the injected ProviderAdapter differs. Both must produce a labeled interpretation (PR-008).
  const runUnder = async (
    provider: MockProvider,
    appid: string,
    name: string,
  ): Promise<FieldCell> => {
    const fixture = JSON.stringify({
      [appid]: {
        success: true,
        data: {
          name,
          steam_appid: Number(appid),
          is_free: false,
          short_description: 'x',
          developers: ['D'],
          publishers: ['D'],
          release_date: { coming_soon: false, date: 'Jan 1, 2025' },
          platforms: { windows: true },
          genres: [{ id: '1', description: 'Indie' }],
        },
      },
    });
    const fetcher = makeSteamFetcher(async (url) =>
      new RegExp(`appdetails\\?appids=${appid}`).test(url)
        ? { status: 200, text: fixture }
        : { status: 404, text: '{}' },
    );
    await createSource({
      kind: 'url',
      url: `https://store.steampowered.com/app/${appid}/`,
      submittedBy: 'joel',
      privacyMode: 'external_model_allowed', // opt into external-model egress so enrichment runs (data-boundary gate)
    });
    await drain({ fetcher, provider });
    const ent = (
      await db.query<{ id: string }>(
        `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
        [appid],
      )
    ).rows[0]!;
    const d = dossier.parse(
      (
        await db.query<{ dossier_json: unknown }>(
          `SELECT dossier_json FROM game_dossiers WHERE game_id=$1`,
          [ent.id],
        )
      ).rows[0]!.dossier_json,
    );
    return d.sections.player_fantasy.fantasy;
  };

  const viaClaude = await runUnder(claudeLike, '111111', 'Swap Test A');
  const viaOpenai = await runUnder(openaiLike, '222222', 'Swap Test B');

  // Both went through the same agent path and produced a labeled interpretation — only the provider
  // (and thus the text) differs. No agent code was changed to swap them.
  assert.equal(viaClaude.claim_type, 'interpretation');
  assert.equal(viaOpenai.claim_type, 'interpretation');
  assert.ok(
    String(viaClaude.value).includes('[claude]'),
    "the claude-like provider's output flowed through unchanged",
  );
  assert.ok(
    String(viaOpenai.value).includes('[openai]'),
    "the openai-like provider's output flowed through the SAME composer",
  );

  // The registry exposes both built-in adapters behind the identical interface, and the real Claude
  // adapter is gated by key presence — so the deterministic path hard-wires no vendor SDK.
  const claude = getAdapter('claude');
  const openai = getAdapter('openai');
  assert.ok(
    claude && openai,
    'both providers are registered behind the same ProviderAdapter interface',
  );
  const prevKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  assert.equal(
    await claude!.isAvailable(),
    false,
    'with no key, Claude is unavailable → deterministic path, no SDK call',
  );
  if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
});
