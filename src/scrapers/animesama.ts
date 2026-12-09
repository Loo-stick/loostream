import axios from 'axios';
import { cached } from '../cache';
import { makeEndpointConfig } from '../endpoint-config';
import { ExtractorConfig, detectExtractor, extractStream } from '../extractors';
import { applyMultiAudio } from '../multiaudio';
import { probeMp4Quality } from '../mp4probe';
import { Wanted, pickBest, expandTitles } from '../matching';

// AnimeSama (anime-sama.to) — source ANIME (VOSTFR + VF). HTML scraping :
//   1. Recherche : POST /template-php/defaut/fetch.php?query= -> fiches /catalogue/{slug}/
//      (fuzzy -> on tranche avec le matcher de titre strict).
//   2. Épisodes : GET /catalogue/{slug}/{saisonN|film}/{vostfr|vf}/ (page HTML)
//      -> scripts inline `var eps1 = ["lien:109343", …]` : UN tableau par LECTEUR,
//      index = épisode-1, + un jeton `epsJeton = "{id}.{timestamp}.{hash}"` (~24h).
//   3. Résolution : GET /api/lien.php?j={epsJeton}&l={id} -> URL d'embed réelle.
//   4. Extraction via nos extracteurs (sibnet, ansembed…), 1 miroir suffit par langue.
// Ancien format (titres non migrés) : {page}/episodes.js -> `var eps1 = ['url', …]`
// avec des URLs directes ; tenté en repli quand la page n'a pas de `var epsN` inline.
// Gaté sur l'anime (originalLanguage=ja) côté index.ts, comme VoirAnime.

const STREAMS_TTL_MS = 15 * 60 * 1000;
const MAX_EXTRACT = 4; // essaie au plus 4 miroirs par langue avant d'abandonner

const endpoints = makeEndpointConfig('animesama-endpoints.json', 'ANIMESAMA_ENDPOINTS_CONFIG', {
  base: 'https://anime-sama.to',
});
export const reloadAnimesamaEndpoints = endpoints.reload;
export const getAnimesamaEndpoints = endpoints.get;
const BASE = () => endpoints.get().base.replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export interface AnimeSamaStream {
  name: string;
  url: string;
  quality: string;
  language: string;
  headers?: Record<string, string>;
}

/**
 * Renvoie UNE entrée par tableau-lecteur (var epsN) pour l'épisode `idx` (0-based) :
 * une URL (ancien format) ou un `lien:ID` à résoudre via /api/lien.php (nouveau format).
 */
export function parseEpisodesJs(js: string, idx: number): string[] {
  const out: string[] = [];
  for (const m of js.matchAll(/var\s+eps\w+\s*=\s*\[([\s\S]*?)\]/g)) {
    const entries = [...m[1].matchAll(/['"]((?:https?:)?\/\/[^'"]+|lien:\d+)['"]/g)].map(u => u[1]);
    const u = entries[idx];
    if (u) out.push(u.startsWith('//') ? 'https:' + u : u);
  }
  return out;
}

export function parseEpsJeton(html: string): string | null {
  return html.match(/epsJeton\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? null;
}

const asUrl = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const u = v.trim();
  if (!/^(?:https?:)?\/\/\S+$/.test(u)) return null;
  return u.startsWith('//') ? 'https:' + u : u;
};

/** Réponse de /api/lien.php (JSON ou texte brut) -> URL d'embed, ou null (+ erreur éventuelle). */
export function parseLienResponse(body: string): { url: string | null; error?: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return { url: asUrl(body) }; }
  if (parsed && typeof parsed === 'object') {
    const o = parsed as Record<string, unknown>;
    if (o.erreur || o.error) return { url: null, error: String(o.erreur || o.error) };
    for (const v of Object.values(o)) { const u = asUrl(v); if (u) return { url: u }; }
    return { url: null };
  }
  return { url: asUrl(parsed) };
}

async function getText(url: string, referer: string): Promise<string | null> {
  try {
    const { data, status } = await axios.get<string>(url, {
      headers: { 'User-Agent': UA, Referer: referer },
      timeout: 12000, responseType: 'text', transformResponse: r => r, validateStatus: () => true,
    });
    return status >= 200 && status < 300 ? String(data) : null;
  } catch { return null; }
}

async function resolveLien(lien: string, jeton: string | null, pageUrl: string): Promise<string | null> {
  const id = lien.slice('lien:'.length);
  if (!jeton) { console.log(`[AnimeSama] lien:${id} sans epsJeton (${pageUrl})`); return null; }
  const body = await getText(`${BASE()}/api/lien.php?j=${encodeURIComponent(jeton)}&l=${id}`, pageUrl);
  if (body === null) { console.log(`[AnimeSama] lien.php injoignable pour lien:${id}`); return null; }
  const { url, error } = parseLienResponse(body);
  if (!url) console.log(`[AnimeSama] lien:${id} non résolu (${error || 'réponse inattendue'})`);
  return url;
}

// Recherche -> slug retenu via le matcher (titres FR + original + EN ; pas d'année).
async function findSlug(titles: string[]): Promise<string | null> {
  const base = BASE();
  const wanted: Wanted = { titles: expandTitles(titles) };
  for (const t of titles) {
    try {
      const { data } = await axios.post<string>(
        `${base}/template-php/defaut/fetch.php`,
        `query=${encodeURIComponent(t)}`,
        {
          headers: { 'User-Agent': UA, Referer: `${base}/`, 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 12000, responseType: 'text', transformResponse: r => r,
        },
      );
      const items: { title: string; item: string }[] = [];
      for (const m of String(data).matchAll(/href="[^"]*\/catalogue\/([a-z0-9-]+)\/?"[\s\S]*?asn-search-result-title">([\s\S]*?)<\/h3>/gi)) {
        items.push({ item: m[1], title: m[2].replace(/<[^>]+>/g, '').trim() });
      }
      const best = pickBest(wanted, items);
      if (best) return best.item;
    } catch { /* titre suivant */ }
  }
  return null;
}

async function fetchAnimeSamaStreams(
  mediaType: 'movie' | 'series', titles: string[], season: number | undefined,
  episode: number | undefined, extractorConfig: ExtractorConfig,
): Promise<AnimeSamaStream[]> {
  const base = BASE();
  const slug = await findSlug(titles);
  if (!slug) { console.log(`[AnimeSama] Aucun match pour "${titles[0]}"`); return []; }

  const seasonPath = mediaType === 'movie' ? 'film' : `saison${season}`;
  const idx = mediaType === 'movie' ? 0 : (episode! - 1);
  const streams: AnimeSamaStream[] = [];

  for (const lang of ['vostfr', 'vf']) {
    const pageUrl = `${base}/catalogue/${slug}/${seasonPath}/${lang}/`;
    const html = await getText(pageUrl, `${base}/catalogue/${slug}/`);
    const jeton = html ? parseEpsJeton(html) : null;
    let entries = html ? parseEpisodesJs(html, idx) : [];
    if (!entries.length && !(html && /var\s+eps\w+\s*=\s*\[/.test(html))) {
      const js = await getText(`${pageUrl}episodes.js`, `${base}/catalogue/${slug}/`);
      if (js) entries = parseEpisodesJs(js, idx);
    }

    // Lecteurs qu'on sait extraire, dédoublonnés par hôte ; les `lien:ID` ne révèlent
    // leur hôte qu'une fois résolus, d'où la résolution au fil de l'eau.
    const seenHost = new Set<string>();
    let tried = 0;
    for (const entry of entries) {
      if (tried >= MAX_EXTRACT) break;
      const u = entry.startsWith('lien:') ? await resolveLien(entry, jeton, pageUrl) : entry;
      if (!u || !detectExtractor(u)) continue;
      let h = ''; try { h = new URL(u).hostname; } catch { continue; }
      if (seenHost.has(h)) continue;
      seenHost.add(h);
      tried++;
      const ex = await extractStream(u, extractorConfig).catch(() => null);
      if (ex?.url) {
        // Qualité réelle : HLS -> applyMultiAudio (plus bas) ; MP4 (sibnet) -> sonde
        // du conteneur (moov/tkhd), sinon 'HD' générique.
        let quality = ex.quality || 'HD';
        if (ex.format !== 'hls' && !/\.m3u8/i.test(ex.url)) {
          const probed = await probeMp4Quality(ex.url, ex.headers).catch(() => null);
          if (probed) quality = probed;
        }
        streams.push({ name: 'AnimeSama', url: ex.url, quality, language: lang === 'vf' ? 'VF' : 'VOSTFR', headers: ex.headers });
        break; // une source suffit par langue
      }
    }
  }
  console.log(`[AnimeSama] "${titles[0]}" ${seasonPath} -> ${streams.length} stream(s)`);
  return streams;
}

export async function getAnimeSamaStreams(
  mediaType: 'movie' | 'series', titles: string[], season: number | undefined,
  episode: number | undefined, extractorConfig: ExtractorConfig,
): Promise<AnimeSamaStream[]> {
  const uniq = [...new Set(titles.filter(Boolean))];
  if (!uniq.length) return [];
  if (mediaType === 'series' && (!season || !episode)) return [];
  const mode = extractorConfig.useMediaFlow ? 'mf' : 'loc';
  const key = `animesama:${mode}:${mediaType}:${uniq[0].toLowerCase()}:${season || ''}:${episode || ''}`;
  return cached(
    key, STREAMS_TTL_MS,
    async () => { const s = await fetchAnimeSamaStreams(mediaType, uniq, season, episode, extractorConfig); return applyMultiAudio(s); },
    { scope: 'animesama', shouldCache: r => r.length > 0 },
  );
}
