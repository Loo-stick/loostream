import axios from 'axios';
import https from 'https';
import { extractStream, detectExtractor, ExtractorConfig, ExtractorId } from '../extractors';
import { cached } from '../cache';
import { makeEndpointConfig } from '../endpoint-config';
import { makeDnsSafeAgent } from '../dns-resolve';
import { probeHlsResolution } from '../hls-resolution';

// Papadustream (papadustream-v2.watch) — agrégateur FR films+séries, stack Laravel/Livewire.
// Embeds INLINE dans le HTML (wire:snapshot du watch-component, JSON server_name/version/link).
// AUCUN captcha, AUCUN login.
//
// Le front DLE (v2.papadustream.city) est toujours gaté Cloudflare Turnstile.
// Le front Laravel (papadustream-v2.watch) = adresse officielle via passerelle .info.
//
// Protocole :
//   Films :  GET /movie/<slug>              → HTML + wire:snapshot{videos:[...]}
//   Séries : GET /episode/<slug>/<s>-<e>    → idem
//   Slug = titre FR slugifié (accents enlevés, minuscules, tirets).
//
// Hôtes embed :
//   • vidzy (.cc/.org)       → extracteur vidzy existant
//   • uqload (.is)           → extracteur uqload existant
//   • kakaflix.lol/voe3/...  → relais redirect → voe
//   • kakaflix.lol/doood/... → relais redirect → doodstream

const STREAMS_TTL_MS = 15 * 60 * 1000;
const EMPTY_TTL_MS = 5 * 60 * 1000;
const REQ_TIMEOUT_MS = 15000;
const WRAPPER_TIMEOUT_MS = 5000;
const WRAPPER_DEAD_TTL_MS = 10 * 60 * 1000;

const siteEndpoints = makeEndpointConfig('papadustream-endpoints.json', 'PAPADUSTREAM_ENDPOINTS_CONFIG', {
  base: 'https://papadustream-v2.watch',
});
export const reloadPapadustreamEndpoints = siteEndpoints.reload;
export const getPapadustreamEndpoints = siteEndpoints.get;
const BASE = () => siteEndpoints.get().base.replace(/\/+$/, '');

const agent = makeDnsSafeAgent();
const insecureAgent = new https.Agent({ rejectUnauthorized: false });
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface PapadustreamStream {
  url: string;
  quality: string;
  language: string;   // VF | VOSTFR
  server: string;
  headers?: Record<string, string>;
}

interface EmbedEntry {
  server: string;
  version: string;   // VF | VOSTFR
  link: string;
}

// --- Slugification -----------------------------------------------------------

function slugify(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

// --- HTML fetch + Livewire snapshot parsing -----------------------------------

const HEADERS: Record<string, string> = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'fr-FR,fr;q=0.9',
};

async function fetchPage(url: string): Promise<string | null> {
  try {
    const { data, status } = await axios.get<string>(url, {
      headers: HEADERS,
      timeout: REQ_TIMEOUT_MS,
      responseType: 'text',
      transformResponse: (v: any) => v,
      validateStatus: () => true,
      maxRedirects: 4,
      httpsAgent: agent,
    });
    if (status < 200 || status >= 400 || typeof data !== 'string') return null;
    return data;
  } catch { return null; }
}

function extractVideos(html: string): EmbedEntry[] {
  const entries: EmbedEntry[] = [];
  const seen = new Set<string>();

  // The wire:snapshot for watch-component contains the videos array.
  // Rather than parse nested Livewire JSON (tricky with HTML-entity encoding),
  // just regex all server_name/version/link objects from the whole page.
  for (const m of html.matchAll(/"server_name"\s*:\s*"([^"]+)"\s*,\s*"label"\s*:\s*"[^"]*"\s*,\s*"version"\s*:\s*"([^"]+)"\s*,\s*"embed_type"\s*:\s*"[^"]*"\s*,\s*"type"\s*:\s*"[^"]*"\s*,\s*"link"\s*:\s*"([^"]+)"/g)) {
    const link = m[3].replace(/\\\//g, '/');
    const key = `${m[2]}|${link}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ server: m[1], version: m[2].toUpperCase(), link });
  }

  // Also match HTML-entity-encoded variants (&quot; instead of ")
  for (const m of html.matchAll(/&quot;server_name&quot;\s*:\s*&quot;([^&]+)&quot;\s*,\s*&quot;label&quot;\s*:\s*&quot;[^&]*&quot;\s*,\s*&quot;version&quot;\s*:\s*&quot;([^&]+)&quot;\s*,\s*&quot;embed_type&quot;\s*:\s*&quot;[^&]*&quot;\s*,\s*&quot;type&quot;\s*:\s*&quot;[^&]*&quot;\s*,\s*&quot;link&quot;\s*:\s*&quot;([^&]+)&quot;/g)) {
    const link = m[3].replace(/\\\//g, '/');
    const key = `${m[2]}|${link}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ server: m[1], version: m[2].toUpperCase(), link });
  }

  return entries;
}

function languageOf(version: string): string | null {
  const v = version.toUpperCase();
  if (v === 'VOSTFR' || v === 'VOST') return 'VOSTFR';
  if (v === 'VF') return 'VF';
  return null;
}

// --- Kakaflix wrapper resolution (same pattern as frenchstream.ts) -----------

const WRAPPER_HOSTS = ['kakaflix.lol', 'kokoflix.lol'];
const deadWrappers = new Map<string, number>();

function isWrapper(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return WRAPPER_HOSTS.some(w => host === w || host.endsWith(`.${w}`));
  } catch { return false; }
}

function wrapperKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname.split('/').slice(0, 2).join('/')}`;
  } catch { return url; }
}

async function resolveWrapper(url: string): Promise<string> {
  const until = deadWrappers.get(wrapperKey(url));
  if (until !== undefined && Date.now() < until) return url;
  if (until !== undefined) deadWrappers.delete(wrapperKey(url));

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await axios.get(url, {
        headers: { 'User-Agent': UA, Referer: `${BASE()}/` },
        timeout: WRAPPER_TIMEOUT_MS,
        maxRedirects: 12,
        httpsAgent: insecureAgent,
        validateStatus: () => true,
      });
      const finalUrl: string | undefined = (resp.request as any)?.res?.responseUrl || (resp.request as any)?.responseURL;
      if (finalUrl && finalUrl !== url) {
        console.log(`[Papadustream] Wrapper resolved: ${new URL(url).hostname} -> ${new URL(finalUrl).hostname}`);
        return finalUrl;
      }
      return url;
    } catch (e: any) {
      const timedOut = e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT';
      if (timedOut) {
        deadWrappers.set(wrapperKey(url), Date.now() + WRAPPER_DEAD_TTL_MS);
        console.log(`[Papadustream] Wrapper timeout, cooldown: ${wrapperKey(url)}`);
        return url;
      }
    }
  }
  return url;
}

// --- Embed extraction --------------------------------------------------------

function hostName(url: string): string {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    if (/vidzy/.test(h)) return 'vidzy';
    if (/uqload/.test(h)) return 'uqload';
    if (/kakaflix|kokoflix/.test(h)) {
      if (/voe/i.test(new URL(url).pathname)) return 'voe';
      if (/doo/i.test(new URL(url).pathname)) return 'doodstream';
      return 'kakaflix';
    }
    return h.split('.')[0] || 'papadustream';
  } catch { return 'papadustream'; }
}

const HOST_FORCE_EXTRACTOR: Record<string, ExtractorId> = {
  vidzy: 'vidzy',
  uqload: 'uqload',
};

async function resolveEmbed(
  entry: EmbedEntry, extractorConfig: ExtractorConfig,
): Promise<PapadustreamStream | null> {
  const lang = languageOf(entry.version);
  if (!lang) return null;

  let embedUrl = entry.link;
  let server = hostName(embedUrl);

  // Resolve kakaflix/kokoflix wrappers to real embed
  if (isWrapper(embedUrl)) {
    embedUrl = await resolveWrapper(embedUrl);
    if (isWrapper(embedUrl)) return null; // still a wrapper = dead
    server = hostName(embedUrl);
  }

  // Try to detect/force extractor
  const forceId = HOST_FORCE_EXTRACTOR[server];
  if (!forceId && !detectExtractor(embedUrl)) return null;

  const ex = await extractStream(embedUrl, extractorConfig, forceId);
  if (!ex?.url) return null;

  // uqload hero.mp4 = placeholder quand l'embed est mort
  if (/\/static\/hero\.mp4/i.test(ex.url)) return null;

  let quality = ex.quality || 'HD';
  if (/\.m3u8/i.test(ex.url)) {
    const probe = await probeHlsResolution(ex.url, ex.headers || {});
    if (probe.dead) return null;
    if (probe.quality) quality = probe.quality;
  }

  return { url: ex.url, quality, language: lang, server, headers: ex.headers };
}

// --- Main entry point --------------------------------------------------------

export async function getPapadustreamStreams(
  mediaType: 'movie' | 'series',
  extractorConfig: ExtractorConfig,
  title: string,
  originalTitle?: string,
  year?: string,
  season?: number,
  episode?: number,
): Promise<PapadustreamStream[]> {
  if (!title) return [];
  if (mediaType === 'series' && (!season || !episode)) return [];
  const mode = extractorConfig.useMediaFlow ? 'mf' : 'loc';
  const key = mediaType === 'series'
    ? `papadustream:${mode}:${title.toLowerCase()}:${season}:${episode}`
    : `papadustream:${mode}:${title.toLowerCase()}`;
  return cached(
    key, STREAMS_TTL_MS,
    () => fetchStreams(mediaType, extractorConfig, title, originalTitle, year, season, episode),
    { scope: 'papadustream', shouldCache: r => r.length > 0, negativeTtlMs: EMPTY_TTL_MS },
  );
}

async function fetchStreams(
  mediaType: 'movie' | 'series',
  extractorConfig: ExtractorConfig,
  title: string,
  originalTitle: string | undefined,
  year: string | undefined,
  season?: number,
  episode?: number,
): Promise<PapadustreamStream[]> {
  const titles = [...new Set([title, originalTitle].filter(Boolean) as string[])];

  // Try each title slug until we find a page with embeds
  let entries: EmbedEntry[] = [];
  for (const t of titles) {
    const slug = slugify(t);
    if (!slug) continue;

    const url = mediaType === 'series'
      ? `${BASE()}/episode/${slug}/${season}-${episode}`
      : `${BASE()}/movie/${slug}`;

    const html = await fetchPage(url);
    if (!html) continue;

    entries = extractVideos(html);
    if (entries.length) break;
  }

  if (!entries.length) {
    console.log(`[Papadustream] pas de résultat pour "${titles[0]}" (${mediaType})`);
    return [];
  }

  // Deduplicate by version+link, keep VF and VOSTFR slots balanced
  const vfEntries = entries.filter(e => languageOf(e.version) === 'VF').slice(0, 4);
  const vostfrEntries = entries.filter(e => languageOf(e.version) === 'VOSTFR').slice(0, 4);
  const toResolve = [...vfEntries, ...vostfrEntries];

  const results = await Promise.all(toResolve.map(e => resolveEmbed(e, extractorConfig)));
  const streams = results.filter((s): s is PapadustreamStream => s !== null);

  console.log(`[Papadustream] ${streams.length} flux FR pour "${titles[0]}" (${mediaType})`);
  return streams;
}

export async function papadustreamProbe(): Promise<boolean> {
  const html = await fetchPage(`${BASE()}/movie/obsession`);
  return html !== null && extractVideos(html).length > 0;
}
