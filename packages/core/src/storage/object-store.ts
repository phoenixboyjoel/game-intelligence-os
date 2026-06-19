/**
 * Local content-addressed object store (02-architecture: "Object storage — local filesystem under
 * the app data dir for snapshots/media/raw payloads"). Snapshots/raw payloads are written here and
 * referenced from Postgres by an `object-store://` URI (source_items.snapshot_uri / raw_json_uri).
 *
 * Content-addressed (sha256) ⇒ storage is idempotent: identical bytes ⇒ identical URI, which is the
 * same idempotency posture the ledger uses for source capture (15-job-queue §3.2). The root is the
 * app data dir injected by the Rust core (GIOS_OBJECT_STORE_DIR); in dev/tests it falls back to a
 * local folder. The env is read per call so tests can point it at a temp dir before first use.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';

export function objectStoreRoot(): string {
  return process.env.GIOS_OBJECT_STORE_DIR ?? join(process.cwd(), '.gios-object-store');
}

function relPathFor(hash: string, ext: string): string {
  // shard by the first two hex chars to avoid huge flat directories.
  return join(hash.slice(0, 2), `${hash}.${ext}`);
}

/**
 * Resolve an object-store:// URI to a safe absolute path INSIDE the store, or throw. The store is
 * content-addressed, so every legitimate URI is exactly `object-store://<2-hex>/<64-hex>.<ext>`.
 * Validating against that strict grammar (no '..', no extra separators, no drive letters) makes
 * getObject/restoreObject path-traversal-proof even when the URI comes from an externally-supplied
 * backup file (POST /restore) — a hand-crafted `object-store://../../evil` is rejected, not written.
 */
function resolveInStore(uri: string): string {
  const rel = uri.replace(/^object-store:\/\//, '');
  if (!/^[0-9a-f]{2}\/[0-9a-f]{64}\.[A-Za-z0-9]+$/.test(rel)) {
    throw new Error(`unsafe or malformed object-store URI: ${uri}`);
  }
  return join(objectStoreRoot(), rel);
}

export interface PutResult {
  /** object-store://<shard>/<hash>.<ext> — store in source_items.snapshot_uri / raw_json_uri. */
  uri: string;
  /** sha256 of the content (also the source_items.content_hash basis). */
  hash: string;
}

/** Write content, addressed by its sha256. Re-writing identical bytes yields the same URI. */
export async function putObject(content: string | Uint8Array, ext = 'bin'): Promise<PutResult> {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  const hash = createHash('sha256').update(buf).digest('hex');
  const rel = relPathFor(hash, ext);
  const abs = join(objectStoreRoot(), rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, buf);
  return { uri: `object-store://${rel.split('\\').join('/')}`, hash };
}

/** Read content previously written via putObject(), by its object-store:// URI. */
export async function getObject(uri: string): Promise<Buffer> {
  return readFile(resolveInStore(uri));
}

/**
 * Write bytes back to the EXACT path an object-store:// URI maps to (used by restore). The store is
 * content-addressed, so this reproduces a blob at its original URI; idempotent (identical bytes ⇒
 * identical path). Unlike putObject it does not re-derive the path from a fresh hash — it honors the
 * URI verbatim so a backup's recorded URIs round-trip exactly.
 */
export async function restoreObject(uri: string, bytes: Uint8Array): Promise<void> {
  const abs = resolveInStore(uri); // rejects any traversal/malformed URI before writing
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, Buffer.from(bytes));
}
