// seed.ts
// Idempotent seed for @gios/db.
//
// Seeds:
//   1. freshness_policies — the Appendix C "Source Freshness Matrix" (verbatim durations/reasons),
//      which drives stale_after computation for claims and market_signals (docs/plan/09 §10.4).
//   2. A single sample source_item (PR-001 evidence ledger) so a fresh database has a non-empty
//      ledger to exercise the §13 source views against.
//
// Run AFTER migrations: `pnpm --filter @gios/db migrate && pnpm --filter @gios/db seed`.
// Every insert is ON CONFLICT DO NOTHING / idempotent so re-seeding is safe.

import { Client } from 'pg';
import { connectionString } from './config.js';

// Appendix C — Source Freshness Matrix (docs/plan/09 §10.4 seed; matches _extracted_full.txt
// lines 2326-2337 verbatim). INTERVAL bounds; expires=false => "No routine expiry".
const FRESHNESS_POLICIES: ReadonlyArray<{
  field_key: string;
  min_interval: string | null;
  max_interval: string | null;
  expires: boolean;
  reason: string;
}> = [
  {
    field_key: 'current_players',
    min_interval: '1 hour',
    max_interval: '24 hours',
    expires: true,
    reason: 'Volatile activity metric.',
  },
  {
    field_key: 'review_count',
    min_interval: '7 days',
    max_interval: '30 days',
    expires: true,
    reason: 'Fast near launch, slower later.',
  },
  {
    field_key: 'price_discount',
    min_interval: '24 hours',
    max_interval: '7 days',
    expires: true,
    reason: 'Sales change frequently.',
  },
  {
    field_key: 'tags',
    min_interval: '30 days',
    max_interval: '30 days',
    expires: true,
    reason: 'Discovery metadata can change.',
  },
  {
    field_key: 'release_date_prelaunch',
    min_interval: '7 days',
    max_interval: '30 days',
    expires: true,
    reason: 'Dates can slip.',
  },
  {
    field_key: 'release_date_postlaunch',
    min_interval: null,
    max_interval: null,
    expires: false,
    reason: 'Stable once platform-confirmed.',
  },
  {
    field_key: 'youtube_stats',
    min_interval: '24 hours',
    max_interval: '7 days',
    expires: true,
    reason: 'Attention metrics update.',
  },
  {
    field_key: 'x_engagement',
    min_interval: '1 hour',
    max_interval: '24 hours',
    expires: true,
    reason: 'Volatile, access-tier dependent.',
  },
  {
    field_key: 'internal_files',
    min_interval: null,
    max_interval: null,
    expires: true,
    reason: 'Re-check on hash change, not time.',
  },
  {
    field_key: 'legal_api_docs',
    min_interval: '30 days',
    max_interval: '90 days',
    expires: true,
    reason: 'Verify before shipping.',
  },
];

async function seedFreshnessPolicies(client: Client): Promise<void> {
  for (const p of FRESHNESS_POLICIES) {
    await client.query(
      `INSERT INTO freshness_policies (field_key, min_interval, max_interval, expires, reason)
       VALUES ($1, $2::interval, $3::interval, $4, $5)
       ON CONFLICT (field_key) DO NOTHING`,
      [p.field_key, p.min_interval, p.max_interval, p.expires, p.reason],
    );
  }
  console.log(`Seeded ${FRESHNESS_POLICIES.length} freshness_policies (Appendix C).`);
}

async function seedSampleSourceItem(client: Client): Promise<void> {
  // A single public, NA-friendly sample source. privacy_mode defaults to the §1/§15 local-only
  // floor. idempotency_key makes re-seeding a no-op via the partial unique index uq_source_items_idem.
  const idempotencyKey = 'seed:sample:godot-blog-2026';
  const res = await client.query(
    `INSERT INTO source_items
       (source_type, original_url, canonical_url, platform, title, raw_text,
        state, source_tier, adapter_name, adapter_version, submitted_by,
        privacy_mode, external_ids, idempotency_key)
     VALUES
       ('url',
        'https://godotengine.org/article/sample',
        'https://godotengine.org/article/sample',
        'web',
        'Sample source: Godot engine article',
        'Seed evidence-ledger row. Replace or delete; demonstrates that a source_item exists immediately on capture (PR-001).',
        'extracted', 'tier_1', 'generic_web', '0.1.0', 'system',
        'local_only', '{}'::jsonb, $1)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING id`,
    [idempotencyKey],
  );
  if (res.rowCount && res.rowCount > 0) {
    console.log(`Seeded sample source_item ${res.rows[0].id}.`);
  } else {
    console.log('Sample source_item already present; skipped.');
  }
}

async function main(): Promise<void> {
  const client = new Client({ connectionString: connectionString() });
  await client.connect();
  try {
    await seedFreshnessPolicies(client);
    await seedSampleSourceItem(client);
    console.log('Seed complete.');
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
