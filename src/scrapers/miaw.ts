import axios from 'axios';
import { extractStream, detectExtractor, ExtractorConfig } from '../extractors';
import { cached } from '../cache';
import { makeEndpointConfig } from '../endpoint-config';
import { makeDnsSafeAgent } from '../dns-resolve';
import { probeHlsResolution } from '../hls-resolution';

// Miaw (miaw.tv) — gros agrégateur FR (films/séries/animés), API JSON OUVERTE keyée TMDB,
// VF ET VOSTFR. Protocole reversé le 2026-11-10, mis à jour 2026-12-02 :
//   GET /api/watch/movie/<tmdbId>
//   GET /api/watch/series/<tmdbId>?season=<s>&episode=<e>
//     -> { data:{ players:[{ type, language, src, ... }] } }
//
// Lecteurs par priorité :
//   • miwav  (type blink, src /api/miwav/hd/*.m3u8) : 302 -> CDN miwav.net HLS STATIQUE.
//     Pas de token, pas d'expiration (max-age=14400), CORS *, okhttp OK -> DIRECT PARFAIT.
//     Couverture : films VF seulement (nov. 2026).
//   • uqload/hd (type blink, src /api/uqload/hd/*.m3u8) : 302 -> uqload.vc HLS (token 4h).
//     Large couverture (films/séries/anime, VF+VOSTFR). Passe par proxy (uqload dans
//     PROXY_FORCED_HOSTS). Le workhorse de la source miaw.
//   • vidzy  : src = vidzy.org/.../<lang> -> extractStream (extracteur vidzy existant).
//   • source : src = sharecloudy.com/iframe/<id> -> extractStream (famille sharecloudy).
//   • blink JWT (type blink, src https://miaw.tv/api/blink/v/<JWT>) : 302 -> zen-blk MP4.
//     DÉPRIORISÉ : le JWT contient un champ `net` = empreinte réseau du serveur -> le 302
//     est lié à l'IP de nipogi, injouable en direct depuis le client. Fonctionne uniquement
//     via proxy (miaw.tv dans PROXY_FORCED_HOSTS, deliver.ts). Fallback quand ni miwav
//     ni uqload/hd n'existent pour cette langue.

const STREAMS_TTL_MS = 10 * 60 * 1000;
const EMPTY_TTL_MS = 5 * 60 * 1000;
const REQ_TIMEOUT_MS = 15000;

const siteEndpoints = makeEndpointConfig('miaw-endpoints.json', 'MIAW_ENDPOINTS_CONFIG', {
  base: 'https://miaw.tv',
});
export const reloadMiawEndpoints = siteEndpoints.reload;
export const getMiawEndpoints = siteEndpoints.get;
const BASE = () => siteEndpoints.get().base.replace(/\/+$/, '');

const agent = makeDnsSafeAgent();
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface MiawStream {
  url: string;
  quality: string;
  language: string;   // VF | VOSTFR
  server: string;
  headers?: Record<string, string>;
}

interface Player { type?: string; language?: string; src?: string; }

function languageOf(lang: string): string | null {
  const l = (lang || '').toLowerCase();
  if (l === 'vostfr' || l === 'vost') return 'VOSTFR';
  if (l === 'vf') return 'VF';
  return null; // VO / autres -> écartés
}

function blinkPriority(p: Player): number {
  const src = p.src || '';
  if (p.type === 'blink' && src.startsWith('/api/miwav/')) return 0;
  if (p.type === 'blink' && src.startsWith('/api/uqload/')) return 1;
  if (p.type !== 'blink') return 2;
  if (src.startsWith('http')) return 3;
  return 4;
}

async function resolveMiawHlsRedirect(path: string): Promise<string | null> {
  try {
    const { status, headers } = await axios.get(`${BASE()}${path}`, {
      headers: { 'User-Agent': UA },
      timeout: REQ_TIMEOUT_MS,
      maxRedirects: 0,
      validateStatus: () => true,
      httpsAgent: agent,
    });
    if (status >= 300 && status < 400 && headers.location) return headers.location;
    return null;
  } catch { return null; }
}

function hostName(url: string): string {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    if (/vidzy/.test(h)) return 'vidzy';
    if (/sharecloudy|moovbob|moovtop/.test(h)) return 'sharecloudy';
    if (/miaw/.test(h)) return 'miaw';
    return h.split('.')[0] || 'miaw';
  } catch { return 'miaw'; }
}

export async function getMiawStreams(
  tmdbId: string,
  mediaType: 'movie' | 'series',
  extractorConfig: ExtractorConfig,
  season?: number,
  episode?: number,
): Promise<MiawStream[]> {
  if (!tmdbId) return [];
  if (mediaType === 'series' && (!season || !episode)) return [];
  const mode = extractorConfig.useMediaFlow ? 'mf' : 'loc';
  const key = mediaType === 'series'
    ? `miaw:${mode}:tv:${tmdbId}:${season}:${episode}`
    : `miaw:${mode}:movie:${tmdbId}`;
  return cached(
    key, STREAMS_TTL_MS,
    () => fetchMiawStreams(tmdbId, mediaType, extractorConfig, season, episode),
    { scope: 'miaw', shouldCache: r => r.length > 0, negativeTtlMs: EMPTY_TTL_MS },
  );
}

async function fetchMiawStreams(
  tmdbId: string, mediaType: 'movie' | 'series', extractorConfig: ExtractorConfig,
  season?: number, episode?: number,
): Promise<MiawStream[]> {
  const path = mediaType === 'series'
    ? `/api/watch/series/${tmdbId}?season=${season}&episode=${episode}`
    : `/api/watch/movie/${tmdbId}`;
  let players: Player[];
  try {
    const { data, status } = await axios.get<any>(`${BASE()}${path}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${BASE()}/` },
      timeout: REQ_TIMEOUT_MS, validateStatus: () => true, httpsAgent: agent,
    });
    if (status < 200 || status >= 300) return [];
    players = data?.data?.players;
    if (!Array.isArray(players)) return [];
  } catch { return []; }

  // Trier les players : miwav > uqload/hd > extractable > blink JWT.
  // La boucle séquentielle et le dédup `miaw-native:lang` font que le premier gagne.
  const prioritized = [...players].sort((a, b) => blinkPriority(a) - blinkPriority(b));

  const seen = new Set<string>();
  const results: MiawStream[] = [];

  for (const p of prioritized) {
    const lang = languageOf(p.language || '');
    if (!lang || !p.src) continue;

    if (p.type === 'blink') {
      const src = p.src;

      // miwav HLS : /api/miwav/hd/*.m3u8 → 302 → CDN miwav.net (statique, 0 expiration)
      if (src.startsWith('/api/miwav/')) {
        const dedupe = `miaw-native:${lang}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        const cdnUrl = await resolveMiawHlsRedirect(src);
        if (!cdnUrl) continue;
        let quality = 'HD';
        const probe = await probeHlsResolution(cdnUrl, {});
        if (probe.dead) continue;
        if (probe.quality) quality = probe.quality;
        results.push({ url: cdnUrl, quality, language: lang, server: 'miaw' });
        continue;
      }

      // uqload/hd HLS : /api/uqload/hd/*.m3u8 → 302 → uqload CDN (token 4h, proxy)
      if (src.startsWith('/api/uqload/')) {
        const dedupe = `uqload-hd:${lang}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        const cdnUrl = await resolveMiawHlsRedirect(src);
        if (!cdnUrl) continue;
        let quality = 'HD';
        const probe = await probeHlsResolution(cdnUrl, {});
        if (probe.dead) continue;
        if (probe.quality) quality = probe.quality;
        results.push({ url: cdnUrl, quality, language: lang, server: 'uqload' });
        continue;
      }

      // blink JWT : URL absolue → fallback (IP-lié, ne joue qu'en proxy)
      if (src.startsWith('http')) {
        const dedupe = `miaw-native:${lang}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        results.push({ url: src, quality: 'HD', language: lang, server: 'miaw' });
        continue;
      }

      continue; // URL relative non reconnue
    }

    // vidzy / sharecloudy → extracteurs existants.
    if (!detectExtractor(p.src)) continue;
    const host = hostName(p.src);
    const dedupe = `${host}:${lang}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const ex = await extractStream(p.src, extractorConfig);
    if (!ex?.url) continue;
    let quality = ex.quality || 'HD';
    if (/\.m3u8/i.test(ex.url)) {
      const probe = await probeHlsResolution(ex.url, ex.headers || {});
      if (probe.dead) continue;
      if (probe.quality) quality = probe.quality;
    }
    results.push({ url: ex.url, quality, language: lang, server: host, headers: ex.headers });
  }

  console.log(`[Miaw] ${results.length} flux FR pour tmdb ${tmdbId} (${mediaType})`);
  return results;
}

/** Sonde de santé : l'API watch répond-elle avec des lecteurs ? */
export async function miawProbe(): Promise<boolean> {
  try {
    const { data, status } = await axios.get<any>(`${BASE()}/api/watch/movie/1263337`, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${BASE()}/` },
      timeout: REQ_TIMEOUT_MS, validateStatus: () => true, httpsAgent: agent,
    });
    return status >= 200 && status < 300 && Array.isArray(data?.data?.players);
  } catch { return false; }
}
