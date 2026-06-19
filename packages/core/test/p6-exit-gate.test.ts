// p6-exit-gate.test.ts — the Phase-6 EXIT GATE (roadmap doc 16 §"EXIT GATE P6"). Hardening:
//   G1  risk mitigations implemented + tested (security suite: data-boundary egress block, secret
//       redaction, RBAC enforcement, provider key never stored)
//   G2  dossier export carries evidence table + bibliography
//   G3  all seven entity types are globally searchable
//   G4  provider fallback works without any agent code change
//   G5  backup/restore recovers full state
//   +   the eval suite gates correctness
//
// Hermetic: embedded PGlite, fixture HttpGet, no live network/LLM.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain } from '../src/queue/worker.js';
import { makeSteamFetcher, type HttpGet } from '../src/adapters/steam.js';
import { postApproveDossier, postConfigureProvider } from '../src/api/handlers.js';
import { assertEgressAllowed, BoundaryViolationError } from '../src/services/data-boundary.js';
import { exportDossier } from '../src/services/export.js';
import { globalSearch } from '../src/services/global-search.js';
import { backupAll, restoreAll } from '../src/services/backup.js';
import { completeWithFallback } from '../src/providers/registry.js';
import { runEvalSuite } from '../src/services/eval-suite.js';
import { MockProvider } from '../src/providers/mock-provider.js';
import type { ProviderAdapter } from '../src/providers/provider-adapter.js';
import { z } from 'zod';

const APP_ID = '700330';
const STEAM = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: "Liar's Bar",
      steam_appid: Number(APP_ID),
      is_free: false,
      short_description: 'A social deception drinking game.',
      developers: ['Curve Animation'],
      release_date: { coming_soon: false, date: 'Sep 2, 2024' },
      platforms: { windows: true },
      genres: [{ id: '1', description: 'Indie' }],
      price_overview: { currency: 'USD', final_formatted: '$9.99' },
    },
  },
});
const httpGet: HttpGet = async (url) =>
  /appdetails\?appids=700330/.test(url)
    ? { status: 200, text: STEAM }
    : { status: 404, text: '{}' };
const fetcher = makeSteamFetcher(httpGet);
const admin = (scopes: string[]) => ({ principalId: 'joel', scopes, requestId: 'p6' });

let db: Db;
let storeDir: string;

before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-p6-store-'));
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
beforeEach(async () => {
  await db.exec(
    'TRUNCATE source_items, entities, worker_jobs, dead_letter, claims, claim_contradictions, game_dossiers, verifier_reports, verifier_findings, assets, code_blocks, projects, provider_settings, audit_log RESTART IDENTITY CASCADE;',
  );
});

async function captureApproveSteam(): Promise<{ entityId: string; dossierId: string }> {
  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
  });
  await drain({ fetcher });
  const entityId = (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0]!.id;
  const d = (
    await db.query<{ id: string; version: number }>(
      `SELECT id, version FROM game_dossiers WHERE game_id=$1 ORDER BY version DESC LIMIT 1`,
      [entityId],
    )
  ).rows[0]!;
  await postApproveDossier(admin(['dossier:approve']), d.id, {
    version: d.version,
    scope: 'whole_version',
  });
  return { entityId, dossierId: d.id };
}

test('G1 security: data boundary blocks egress, RBAC is enforced, provider key is never stored', async () => {
  // Data-boundary egress: a local_only source cannot send verbatim text to an external model.
  const localSrc = (
    await db.query<{ id: string }>(
      `INSERT INTO source_items (source_type, state, privacy_mode, submitted_by, idempotency_key) VALUES ('url','linked','local_only','joel','p6-local') RETURNING id`,
    )
  ).rows[0]!;
  await assert.rejects(
    () =>
      assertEgressAllowed({
        payload: { kind: 'verbatim_text', sourceItemIds: [localSrc.id] },
        destination: 'external_model',
      }),
    (e: unknown) => e instanceof BoundaryViolationError,
  );
  // A source cleared for external model use is allowed.
  const okSrc = (
    await db.query<{ id: string }>(
      `INSERT INTO source_items (source_type, state, privacy_mode, submitted_by, idempotency_key) VALUES ('url','linked','external_model_allowed','joel','p6-ext') RETURNING id`,
    )
  ).rows[0]!;
  await assert.doesNotReject(() =>
    assertEgressAllowed({
      payload: { kind: 'verbatim_text', sourceItemIds: [okSrc.id] },
      destination: 'external_model',
    }),
  );

  // RBAC: configuring a provider without admin:providers is denied.
  const denied = await postConfigureProvider(admin([]), { provider: 'openai', enabled: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, 'RBAC_DENIED');

  // Provider key is forwarded to a keychain handle, NEVER stored in Postgres or echoed.
  const okResp = await postConfigureProvider(admin(['admin:providers']), {
    provider: 'openai',
    enabled: true,
    api_key: 'sk-super-secret-123',
    is_default: false,
  });
  assert.equal(okResp.ok, true);
  const row = (
    await db.query<Record<string, unknown>>(
      `SELECT * FROM provider_settings WHERE provider_key='openai'`,
    )
  ).rows[0]!;
  assert.equal(row.secret_ref, 'keychain://provider/openai', 'only the keychain handle is stored');
  assert.ok(
    !JSON.stringify(row).includes('sk-super-secret-123'),
    'the raw key is nowhere in the row',
  );
  const audited = await db.query(`SELECT 1 FROM audit_log WHERE action='provider_setting_change'`);
  assert.ok(audited.rows.length >= 1, 'the provider change is audited');
  const rotated = await db.query(`SELECT 1 FROM audit_log WHERE action='secret_rotation'`);
  assert.ok(rotated.rows.length >= 1, 'the key rotation is audited');
});

test('G2: dossier export carries an evidence table and a bibliography', async () => {
  const { dossierId } = await captureApproveSteam();
  const exported = await exportDossier(dossierId);
  assert.ok(exported, 'dossier exported');
  assert.ok(exported!.evidence_table.length >= 1, 'export includes the evidence table');
  assert.ok(exported!.bibliography.length >= 1, 'export includes a bibliography of cited sources');
  assert.ok(
    exported!.bibliography.every((b) => typeof b.source_id === 'string'),
    'each bibliography entry identifies a source',
  );
});

test('G3: all seven entity types are globally searchable', async () => {
  const tag = 'Findable';
  const game = (
    await db.query<{ id: string }>(
      `INSERT INTO entities (entity_type, canonical_name) VALUES ('game','${tag} Game') RETURNING id`,
    )
  ).rows[0]!;
  await db.query(
    `INSERT INTO entities (entity_type, canonical_name) VALUES ('mechanic','${tag} Mechanic')`,
  );
  await db.query(
    `INSERT INTO source_items (source_type, title, state, privacy_mode, submitted_by, idempotency_key) VALUES ('url','${tag} review','linked','metadata_only','joel','p6-find')`,
  );
  await db.query(
    `INSERT INTO claims (subject_entity_id, claim_type, claim_class, claim_text, confidence, state) VALUES ($1,'x','factual','${tag} is great','confirmed','proposed')`,
    [game.id],
  );
  const proj = (
    await db.query<{ id: string }>(
      `INSERT INTO projects (name, slug) VALUES ('${tag} Project','findable-proj') RETURNING id`,
    )
  ).rows[0]!;
  await db.query(
    `INSERT INTO assets (project_id, engine, asset_type, path_or_uri, content_hash) VALUES ($1,'godot','sprite','${tag}.png','h')`,
    [proj.id],
  );
  await db.query(
    `INSERT INTO code_blocks (project_id, engine, language, module_name, file_path, content_hash) VALUES ($1,'godot','gdscript','${tag}Module','f.gd','h')`,
    [proj.id],
  );

  const res = await globalSearch(tag);
  for (const kind of ['source', 'claim', 'game', 'mechanic', 'asset', 'code', 'project'] as const) {
    assert.ok(res.byKind[kind] >= 1, `globally searchable: ${kind} (got ${res.byKind[kind]})`);
  }
});

test('G4: provider fallback works with no agent change (primary refuses → secondary answers)', async () => {
  const schema = z.object({ ok: z.boolean() });
  const refuser: ProviderAdapter = {
    identity: { providerKey: 'primary', displayName: 'Primary' },
    async isAvailable() {
      return true;
    },
    async completeStructured() {
      return {
        output: undefined as never,
        citations: [],
        policyNotes: [],
        usage: { provider: 'primary', model: 'x', tokensIn: 0, tokensOut: 0, costUsdEstimate: 0 },
        outputHash: '',
        refused: true,
      };
    },
  };
  const backup = new MockProvider(() => ({ ok: true }));

  const { result, providerKey } = await completeWithFallback(
    {
      schema,
      model: 'default',
      messages: [{ role: 'user', content: 'go' }],
      promptVersion: 'v0',
      schemaVersion: 'v0',
      credentialHandle: 'h',
    },
    { adapters: [refuser, backup] },
  );
  assert.equal(providerKey, 'mock', 'failed over to the secondary provider');
  assert.equal(result.refused, false);
  assert.deepEqual(result.output, { ok: true }, 'the secondary produced the structured output');

  // All providers refusing → an honest error, not a fabricated answer.
  await assert.rejects(
    () =>
      completeWithFallback(
        {
          schema,
          model: 'default',
          messages: [{ role: 'user', content: 'go' }],
          promptVersion: 'v0',
          schemaVersion: 'v0',
          credentialHandle: 'h',
        },
        { adapters: [refuser] },
      ),
    /refused/,
  );
});

test('G5: backup/restore recovers full state', async () => {
  const { entityId } = await captureApproveSteam();
  const before = {
    entities: Number(
      (await db.query<{ n: string }>(`SELECT count(*)::text n FROM entities`)).rows[0]!.n,
    ),
    claims: Number(
      (await db.query<{ n: string }>(`SELECT count(*)::text n FROM claims`)).rows[0]!.n,
    ),
    dossiers: Number(
      (await db.query<{ n: string }>(`SELECT count(*)::text n FROM game_dossiers`)).rows[0]!.n,
    ),
  };
  assert.ok(
    before.entities >= 1 && before.claims >= 1 && before.dossiers >= 1,
    'state exists to back up',
  );

  const snapshot = await backupAll();
  await db.exec('TRUNCATE entities CASCADE'); // simulate data loss (cascades to claims/dossiers)
  assert.equal(
    Number((await db.query<{ n: string }>(`SELECT count(*)::text n FROM entities`)).rows[0]!.n),
    0,
    'data lost',
  );

  const restored = await restoreAll(snapshot);
  assert.ok(restored.rowsRestored >= 3, 'rows restored');
  const after = {
    entities: Number(
      (await db.query<{ n: string }>(`SELECT count(*)::text n FROM entities`)).rows[0]!.n,
    ),
    claims: Number(
      (await db.query<{ n: string }>(`SELECT count(*)::text n FROM claims`)).rows[0]!.n,
    ),
    dossiers: Number(
      (await db.query<{ n: string }>(`SELECT count(*)::text n FROM game_dossiers`)).rows[0]!.n,
    ),
  };
  assert.deepEqual(
    after,
    before,
    'backup/restore recovered full state (entities, claims, dossiers)',
  );
  // The restored game keeps its id (FKs intact).
  const sameId = await db.query(`SELECT 1 FROM entities WHERE id=$1`, [entityId]);
  assert.equal(sameId.rows.length, 1, 'ids preserved across restore (FK integrity)');
});

test('eval suite: a clean approved dossier passes the regression gate', async () => {
  await captureApproveSteam();
  const report = await runEvalSuite();
  assert.equal(
    report.passed,
    true,
    `eval suite passes (${report.criticalFailures} critical failures)`,
  );
  assert.ok(
    report.checks.find((c) => c.name === 'dossier_schema_valid')?.passed,
    'schema-validity check passed',
  );
  assert.ok(
    report.checks.find((c) => c.name === 'no_approved_with_blockers')?.passed,
    'approval-integrity check passed',
  );
});
