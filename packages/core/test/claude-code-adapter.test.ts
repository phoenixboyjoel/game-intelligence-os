// claude-code-adapter.test.ts — the no-API-key provider (Claude via the Claude Code CLI login).
// The CLI subprocess is injected so these run hermetically (no real `claude` spawn, no network).
//   * isAvailable() reflects whether the `claude` CLI responds
//   * completeStructured() parses structured_output / fenced result text and re-validates the schema
//   * refusals (CLI error / non-JSON / is_error) map to refused:true (→ NA, never fabricated)
//   * end-to-end: it drives the real Dossier Composer enrichment with NO ANTHROPIC_API_KEY

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { pgliteDb, migrateUp, type Db } from '@gios/db';
import { dossier } from '@gios/shared';
import { setDbHandle } from '../src/db/pool.js';
import { createSource } from '../src/services/source-service.js';
import { drain } from '../src/queue/worker.js';
import { makeSteamFetcher, type HttpGet } from '../src/adapters/steam.js';
import {
  ClaudeCodeAdapter,
  extractJson,
  type ClaudeRunner,
} from '../src/providers/claude-code-adapter.js';
import { probeEnrichmentStatus } from '../src/providers/registry.js';

const schema = z.object({ ok: z.boolean(), name: z.string() });
const baseReq = {
  schema,
  model: 'default',
  messages: [{ role: 'user' as const, content: 'go' }],
  promptVersion: 'v0',
  schemaVersion: 'v0',
  credentialHandle: 'claude-code',
};

/** A runner that answers --version, and returns a caller-supplied envelope for -p calls. */
function runnerWith(envelope: unknown, code = 0): ClaudeRunner {
  return async ({ args }) => {
    if (args.includes('--version'))
      return { stdout: 'claude 2.1.139 (Claude Code)', stderr: '', code: 0 };
    return {
      stdout: typeof envelope === 'string' ? envelope : JSON.stringify(envelope),
      stderr: '',
      code,
    };
  };
}

test('extractJson pulls JSON out of fenced / prose-wrapped model text', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here you go: {"a":1,"b":[2,3]} cheers'), { a: 1, b: [2, 3] });
  assert.deepEqual(extractJson('[{"x":1}]'), [{ x: 1 }]);
  assert.equal(extractJson('not json at all'), undefined);
});

test('isAvailable() is true when the claude CLI responds to --version', async () => {
  const present = new ClaudeCodeAdapter({ runner: runnerWith({ result: '{}' }) });
  assert.equal(await present.isAvailable(), true);
  const absent = new ClaudeCodeAdapter({
    runner: async () => ({ stdout: '', stderr: 'not found', code: -1 }),
  });
  assert.equal(await absent.isAvailable(), false);
});

test('completeStructured uses the CLI structured_output and re-validates the schema', async () => {
  const adapter = new ClaudeCodeAdapter({
    forceAvailable: true,
    runner: runnerWith({
      structured_output: { ok: true, name: 'liar' },
      is_error: false,
      total_cost_usd: 0.002,
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  });
  const res = await adapter.completeStructured(baseReq);
  assert.equal(res.refused, false);
  assert.deepEqual(res.output, { ok: true, name: 'liar' });
  assert.equal(res.usage.provider, 'claude_code');
  assert.equal(res.usage.tokensIn, 10);
  assert.equal(res.usage.costUsdEstimate, 0.002);
  assert.ok(res.outputHash.length === 64);
});

test('completeStructured parses fenced result text when structured_output is absent', async () => {
  const adapter = new ClaudeCodeAdapter({
    forceAvailable: true,
    runner: runnerWith({ result: '```json\n{"ok":false,"name":"x"}\n```', is_error: false }),
  });
  const res = await adapter.completeStructured(baseReq);
  assert.equal(res.refused, false);
  assert.deepEqual(res.output, { ok: false, name: 'x' });
});

test('refuses (never fabricates) on CLI error, is_error, or non-conforming output', async () => {
  const cliError = new ClaudeCodeAdapter({
    forceAvailable: true,
    runner: runnerWith({ result: '{}' }, 1),
  });
  assert.equal((await cliError.completeStructured(baseReq)).refused, true);

  const isError = new ClaudeCodeAdapter({
    forceAvailable: true,
    runner: runnerWith({ is_error: true, result: 'quota' }),
  });
  assert.equal((await isError.completeStructured(baseReq)).refused, true);

  const wrongShape = new ClaudeCodeAdapter({
    forceAvailable: true,
    runner: runnerWith({ result: '{"ok":"not-a-bool"}' }),
  });
  assert.equal((await wrongShape.completeStructured(baseReq)).refused, true);

  const garbage = new ClaudeCodeAdapter({
    forceAvailable: true,
    runner: runnerWith('not json envelope'),
  });
  assert.equal((await garbage.completeStructured(baseReq)).refused, true);
});

// ---- end-to-end: drives the real composer enrichment with NO API key ------------------------------

const APP_ID = '700330';
const STEAM = JSON.stringify({
  [APP_ID]: {
    success: true,
    data: {
      name: "Liar's Bar",
      steam_appid: 700330,
      is_free: false,
      short_description: 'social deception',
      developers: ['Curve'],
      release_date: { coming_soon: false, date: 'Sep 2, 2024' },
      platforms: { windows: true },
      genres: [{ id: '1', description: 'Indie' }],
    },
  },
});
const httpGet: HttpGet = async (url) =>
  /appdetails\?appids=700330/.test(url)
    ? { status: 200, text: STEAM }
    : { status: 404, text: '{}' };

let db: Db;
let storeDir: string;
before(async () => {
  storeDir = mkdtempSync(join(tmpdir(), 'gios-cc-store-'));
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

test('end-to-end: the Claude-Code adapter enriches a dossier with no ANTHROPIC_API_KEY', async () => {
  delete process.env.ANTHROPIC_API_KEY; // prove we do NOT depend on a key
  // A canned runner standing in for the logged-in `claude` CLI returning the composer enrichment.
  const enrichment = {
    player_fantasy: 'Outbluff the table.',
    emotional_promise: 'Tense, funny brinkmanship.',
    steal_structurally: 'Round-based hidden-info bluffing.',
    avoid: 'No single dominant strategy.',
    prototype: 'Greybox a 4-seat table.',
    differentiator: 'Party accessibility + real tension.',
    opportunity: 'Hot social-deception lane.',
  };
  const provider = new ClaudeCodeAdapter({
    forceAvailable: true,
    runner: runnerWith({ result: JSON.stringify(enrichment), is_error: false }),
  });

  await createSource({
    kind: 'url',
    url: `https://store.steampowered.com/app/${APP_ID}/`,
    submittedBy: 'joel',
    privacyMode: 'external_model_allowed', // opt into external-model egress so enrichment runs (data-boundary gate)
  });
  await drain({ fetcher: makeSteamFetcher(httpGet), provider });

  const ent = (
    await db.query<{ id: string }>(
      `SELECT id FROM entities WHERE external_ids->>'steam_appid'=$1`,
      [APP_ID],
    )
  ).rows[0]!;
  const dRow = (
    await db.query<{ dossier_json: unknown }>(
      `SELECT dossier_json FROM game_dossiers WHERE game_id=$1 ORDER BY version DESC LIMIT 1`,
      [ent.id],
    )
  ).rows[0]!;
  const d = dossier.parse(dRow.dossier_json);
  assert.equal(d.sections.player_fantasy.fantasy.claim_type, 'interpretation');
  assert.equal(d.sections.player_fantasy.fantasy.confidence, 'speculative');
  assert.ok(
    String(d.sections.player_fantasy.fantasy.value).includes('Outbluff'),
    'Claude-Code enrichment reached the dossier without an API key',
  );
});

// ---- Live-enrichment status probe (Admin banner; D-023 follow-up) -----------------------------------

test('probeAuth() reports LIVE on a success envelope', async () => {
  const a = new ClaudeCodeAdapter({ runner: runnerWith({ result: 'ok', is_error: false }) });
  const p = await a.probeAuth();
  assert.equal(p.installed, true);
  assert.equal(p.authenticated, true);
});

test('probeAuth() reports installed-but-NOT-authenticated on a 401 (points to setup-token)', async () => {
  const a = new ClaudeCodeAdapter({
    runner: runnerWith({ is_error: true, api_error_status: 401, result: 'Failed to authenticate' }),
  });
  const p = await a.probeAuth();
  assert.equal(p.installed, true);
  assert.equal(p.authenticated, false);
  assert.match(p.message, /setup-token/);
});

test('probeAuth() reports NOT installed when --version fails', async () => {
  const a = new ClaudeCodeAdapter({
    runner: async () => ({ stdout: '', stderr: 'command not found', code: 1 }),
  });
  const p = await a.probeAuth();
  assert.equal(p.installed, false);
  assert.equal(p.authenticated, false);
});

test('probeEnrichmentStatus(): claude_code authed → LIVE (keyless)', async () => {
  const cc = new ClaudeCodeAdapter({ runner: runnerWith({ result: 'ok', is_error: false }) });
  const prev = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const s = await probeEnrichmentStatus({ claudeCode: cc });
    assert.equal(s.available, true);
    assert.equal(s.defaultProvider, 'claude_code');
    assert.equal(s.authenticated, true);
  } finally {
    if (prev !== undefined) process.env.ANTHROPIC_API_KEY = prev;
  }
});

test('probeEnrichmentStatus(): 401 + no API key → OFFLINE with setup-token guidance', async () => {
  const cc = new ClaudeCodeAdapter({
    runner: runnerWith({ is_error: true, api_error_status: 401 }),
  });
  const prev = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const s = await probeEnrichmentStatus({ claudeCode: cc });
    assert.equal(s.available, false);
    assert.equal(s.defaultProvider, 'claude_code');
    assert.match(s.message, /setup-token/);
  } finally {
    if (prev !== undefined) process.env.ANTHROPIC_API_KEY = prev;
  }
});

test('probeEnrichmentStatus(): 401 but ANTHROPIC_API_KEY set → LIVE via API key', async () => {
  const cc = new ClaudeCodeAdapter({
    runner: runnerWith({ is_error: true, api_error_status: 401 }),
  });
  const prev = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-0000000000000000';
  try {
    const s = await probeEnrichmentStatus({ claudeCode: cc });
    assert.equal(s.available, true);
    assert.equal(s.defaultProvider, 'claude');
    assert.equal(s.apiKeyConfigured, true);
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prev;
  }
});
