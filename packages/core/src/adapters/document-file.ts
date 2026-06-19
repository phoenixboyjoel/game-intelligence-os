/**
 * Document / file adapter (Phase 2 — 04-source-adapters.md §3.14). PDF/DOCX/Markdown/CSV/notes via
 * deterministic-first extraction. Guardrails: **prefer direct extraction over OCR**; **preserve the
 * original file**; OCR/image inferences are labeled with confidence; a **secret scan** runs before
 * summarization/upload (a detected secret is a terminal block, §15/§23); immutable per hash.
 *
 * In the TS in-process path we handle TEXT formats (md/txt/csv/json) deterministically. Binary
 * formats (real PDF/DOCX) genuinely belong to the Python fleet (Unstructured) per D-009 — for those
 * the adapter fails safely+visibly with an honest message rather than fabricating extracted text.
 */
import { readFile } from 'node:fs/promises';
import type { DbSourceTier } from '@gios/shared';
import type { Fetcher } from '../queue/worker.js';
import { redact, type AdapterFact } from './adapter-base.js';

/** Reads a local file's UTF-8 text, read-only. Injectable for hermetic tests. */
export type FileReader = (pathOrUri: string) => Promise<string>;

const defaultFileReader: FileReader = (path) => readFile(path, 'utf8');

/** Heuristic: PDF/zip(docx) magic, or a NUL byte in the first KB → binary (defer to Python). */
function looksBinary(content: string): boolean {
  if (content.startsWith('%PDF-') || content.startsWith('PK')) return true;
  const sample = content.slice(0, 1024);
  for (let i = 0; i < sample.length; i++) if (sample.charCodeAt(i) === 0) return true;
  return false;
}

/**
 * Lightweight secret scan (mirrors the Rust scanner's intent for the in-process path). A match is a
 * terminal block — the file is never summarized/uploaded and the raw secret is never stored (§23).
 */
const SECRET_PATTERNS: ReadonlyArray<{ rule: string; re: RegExp }> = [
  { rule: 'aws_access_key_id', re: /AKIA[0-9A-Z]{16}/ },
  {
    rule: 'generic_api_key',
    re: /\b(?:api[_-]?key|secret|token)\b\s*[:=]\s*['"]?[A-Za-z0-9_-]{20,}/i,
  },
  { rule: 'private_key_block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { rule: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._-]{20,}/ },
];

export function scanForSecret(text: string): { rule: string } | null {
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) return { rule: p.rule };
  return null;
}

/** A worker Fetcher backed by the document adapter. Reads the file read-only and scans for secrets. */
export function makeDocumentFileFetcher(fileReader: FileReader = defaultFileReader): Fetcher {
  return async (payload) => {
    const path = (payload.canonical_url as string | undefined) ?? '';
    if (!path)
      return {
        ok: false,
        category: 'gone_or_malformed',
        message: 'no file path for document fetch',
      };
    let content: string;
    try {
      content = await fileReader(path);
    } catch (e) {
      return {
        ok: false,
        category: 'gone_or_malformed',
        message: `document unreadable: ${redact(e)}`,
      };
    }
    if (looksBinary(content)) {
      // Honest boundary: binary parsing belongs to the Python fleet (Unstructured/OCR), not here.
      return {
        ok: false,
        category: 'parser_error',
        message:
          'binary document (PDF/DOCX) needs the Python Unstructured worker; not parsed in-process',
      };
    }
    const secret = scanForSecret(content);
    if (secret) {
      // §15/§23: terminal block. Never store the raw secret; surface only the rule that matched.
      return {
        ok: false,
        category: 'secret_detected',
        message: `secret detected (${secret.rule}); upload blocked`,
      };
    }
    return { ok: true, snapshot: { content, ext: 'txt' } };
  };
}

/**
 * Parse extracted document text into candidate facts. Deterministic only: a title from the first
 * Markdown heading / first non-empty line, and a one-sentence summary from the first paragraph. User
 * notes are annotations, NOT verified fact (§3.14) → tier defaults to 3 unless the caller pins it.
 */
export function parseDocumentFile(
  snapshotText: string,
  tier: DbSourceTier = 'tier_3',
): AdapterFact[] {
  const text = snapshotText.replace(/\r\n/g, '\n').trim();
  if (!text) return [];
  const facts: AdapterFact[] = [];
  const lines = text.split('\n');
  const headingLine = lines.find((l) => /^#{1,6}\s+\S/.test(l));
  const title = headingLine
    ? headingLine.replace(/^#{1,6}\s+/, '').trim()
    : (lines.find((l) => l.trim().length > 0) ?? '').trim().slice(0, 200);
  if (title) {
    facts.push({
      claimType: 'identity.title',
      fieldPath: 'identity.title',
      value: title,
      claimText: `Document title: ${title}`,
      quote: title,
      confidence: 'likely',
      sourceTier: tier,
      staleAfterDays: null,
    });
  }
  const firstPara = text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^#{1,6}\s+.*$/gm, '').trim())
    .find((p) => p.length > 0);
  if (firstPara) {
    const sentence = firstPara.split(/(?<=[.!?])\s/)[0]?.slice(0, 400) ?? firstPara.slice(0, 400);
    facts.push({
      claimType: 'truth.one_sentence',
      fieldPath: 'truth.one_sentence',
      value: sentence,
      claimText: `Document summary: ${sentence}`,
      quote: sentence,
      confidence: 'likely',
      sourceTier: tier,
      staleAfterDays: null,
    });
  }
  return facts;
}
