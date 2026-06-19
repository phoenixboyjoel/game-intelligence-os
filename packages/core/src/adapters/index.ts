/**
 * Adapter registry / fetcher router. The worker's fetcher dispatches by the fetch job's `adapter`
 * key. Phase 1 shipped Steam; Phase 2 adds YouTube, X/Twitter, IGDB, generic web/article, and
 * documents — all feeding the SAME pipeline. Adapters that need credentials (YouTube/X/IGDB) fail
 * safely as `blocked_auth` when the key is absent (the source is preserved + labeled, never lost).
 * Unknown keys report an honest "not yet available" failure until a later phase adds them.
 */
import { makeSteamFetcher } from './steam.js';
import { makeYouTubeFetcher } from './youtube.js';
import { makeXTwitterFetcher } from './x-twitter.js';
import { makeIgdbFetcher } from './igdb.js';
import { makeWebArticleFetcher } from './web-article.js';
import { makeDocumentFileFetcher } from './document-file.js';
import type { HttpGet } from './adapter-base.js';
import type { Fetcher } from '../queue/worker.js';

export {
  makeSteamFetcher,
  fetchSteamAppDetails,
  extractSteamFacts,
  parseSteamAppId,
} from './steam.js';
export * from './adapter-base.js';
export { makeYouTubeFetcher, parseYouTube, parseYouTubeVideoId } from './youtube.js';
export { makeXTwitterFetcher, parseXTwitter, parseTweetId } from './x-twitter.js';
export { makeIgdbFetcher, parseIgdb, parseIgdbQuery } from './igdb.js';
export { makeWebArticleFetcher, parseWebArticle, webArticleTier } from './web-article.js';
export { makeDocumentFileFetcher, parseDocumentFile, scanForSecret } from './document-file.js';

/**
 * Build the multi-adapter fetcher the worker uses. `httpGet` is injectable for hermetic tests; in
 * production it defaults to real HTTP and credentials come from the environment (which the Rust core
 * injects from the OS keychain — never a literal in code, 13-security §2).
 */
export function makeP1Fetcher(httpGet?: HttpGet): Fetcher {
  const steam = makeSteamFetcher(httpGet);
  const youtube = makeYouTubeFetcher(httpGet);
  const x = makeXTwitterFetcher(httpGet);
  const igdb = makeIgdbFetcher(httpGet);
  const web = makeWebArticleFetcher(httpGet);
  const document = makeDocumentFileFetcher();
  return async (payload) => {
    const adapter = String(payload.adapter ?? '');
    switch (adapter) {
      case 'steam_store':
        return steam(payload);
      case 'youtube':
        return youtube(payload);
      case 'x_twitter':
        return x(payload);
      case 'igdb':
        return igdb(payload);
      case 'web_article':
        return web(payload);
      case 'itch_io':
        // itch.io store pages are public HTML with OpenGraph/JSON-LD — the credential-free web
        // adapter handles them (P10: the classifier routed itch.io here but no adapter existed, so an
        // indie/itch store link silently dead-routed). webArticleTier() tiers itch.io tier_1 (a
        // first-party storefront = primary source, like Steam).
        return web(payload);
      case 'document_file':
        return document(payload);
      default:
        return {
          ok: false,
          category: 'gone_or_malformed',
          message: `No adapter for "${adapter || 'this source'}" yet — arrives in a later phase.`,
        };
    }
  };
}
