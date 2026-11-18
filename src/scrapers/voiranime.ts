import axios from 'axios';
import { extractStream, detectExtractor, ExtractorConfig } from '../extractors';
import { cached } from '../cache';
import { applyMultiAudio } from '../multiaudio';
import { makeEndpointConfig } from '../endpoint-config';
import { titlesMatch, expandTitles } from '../matching';

// VoirAnime — anime VOSTFR/VF. Provider Onyx AnimamixProvider.
//
// ⚠️ 2026-11-18 : l'ancien domaine voir-anime.to est MORT (plus de DNS du tout).
// Le successeur vivant est **voiranime.rip**, un site REDESIGNÉ (thème "xcard",
// PAS le Madara/WordPress d'avant) → scraping entièrement réécrit.
//
// Structure voiranime.rip :
//   recherche : /catalogue/?search={titre}  → <a href="/{slug}/" class="card-base">
//                                              + titre dans <img ... alt="{titre}">
//   fiche     : /{slug}/                     → <a class="season-card" href="/{slug}/saison-{N}/">
//                                              (films inclus : une "saison-1" à 1 épisode)
//   saison    : /{slug}/saison-{N}/          → <a class="episode-card"
//                                                 href="/{slug}/saison-{N}/episode-{E}/vostfr/"
//                                                 data-langs="vostfr vf">
//   lecture   : /{slug}/saison-{N}/episode-{E}/{vostfr|vf}/
//                → <select id="epLecteurSelect">
//                     <option value="{embedUrl}" data-restricted="false">…
// Hôtes servis : vidmoly, ansembed, voe/voembed… (extraits par nos extracteurs).
//
// Scraping pur (pas d'API). Keyé par titre : on résout l'id Stremio → titre via TMDB,
// puis recherche + navigation saison/épisode.

const STREAMS_TTL_MS = 15 * 60 * 1000;
const EMPTY_TTL_MS = 5 * 60 * 1000;
const SCRAPE_TIMEOUT_MS = 15000;
const MAX_EXTRACTIONS = 6;
const MAX_CANDIDATES = 3; // au plus 3 fiches candidates à explorer par titre

const siteEndpoints = makeEndpointConfig('voiranime-endpoints.json', 'VOIRANIME_ENDPOINTS_CONFIG', {
  base: 'https://voiranime.rip',
});
export const reloadVoirAnimeEndpoints = siteEndpoints.reload;
export const getVoirAnimeEndpoints = siteEndpoints.get;
const SITE_BASE = () => siteEndpoints.get().base.replace(/\/+$/, '');

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
};

export interface VoirAnimeStream {
  url: string;
  quality: string;
  language: string;   // VF | VOSTFR
  server: string;
  headers?: Record<string, string>;
}

async function getHtml(url: string): Promise<string | null> {
  try {
    const { data, status } = await axios.get<string>(url, {
      headers: BROWSER_HEADERS, timeout: SCRAPE_TIMEOUT_MS,
      responseType: 'text', transformResponse: v => v,
      validateStatus: () => true, maxRedirects: 4, decompress: true,
    });
    if (status < 200 || status >= 400 || typeof data !== 'string') return null;
    return data;
  } catch {
    return null;
  }
}

/** URL absolue depuis un href relatif ("/slug/" -> "https://voiranime.rip/slug/"). */
function abs(href: string): string {
  if (/^https?:\/\//i.test(href)) return href;
  return SITE_BASE() + (href.startsWith('/') ? href : '/' + href);
}

function serverName(url: string, fallback: string): string {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    if (/(^|\.)mail\.ru$/.test(h)) return 'mailru';
    if (/(^|\.)ok\.ru$/.test(h) || h.includes('odnoklassniki')) return 'okru';
    return h.split('.')[0] || fallback;
  } catch {
    return (fallback || 'voiranime').toLowerCase();
  }
}

/** Récupère la valeur d'un attribut dans une balise ouvrante "<a ...>". */
function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`, 'i'));
  return m ? m[1] : null;
}

/** Toutes les balises ouvrantes <a ...> d'un HTML. */
function anchorTags(html: string): string[] {
  return html.match(/<a\b[^>]*>/gi) || [];
}

interface Candidate { slug: string; title: string; }

/** Recherche : /catalogue/?search={kw} → fiches candidates matchées par titre. */
async function searchSite(keyword: string, wantedTitles: string[]): Promise<Candidate[]> {
  const html = await getHtml(`${SITE_BASE()}/catalogue/?search=${encodeURIComponent(keyword)}`);
  if (!html) return [];
  const wanted = expandTitles(wantedTitles);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  // Carte : <a href="/{slug}/" class="...card-base..."> … <img … alt="{titre}">
  const cardRx = /<a\s+href="([^"]+)"\s+class="[^"]*card-base[^"]*"[^>]*>[\s\S]*?alt="([^"]*)"/gi;
  for (const m of html.matchAll(cardRx)) {
    const href = m[1];
    const name = m[2].trim();
    const slug = href.replace(/^\/+|\/+$/g, '');
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    if (!titlesMatch(wanted, name)) continue;
    out.push({ slug, title: name });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

interface SeasonLink { num: number; href: string; }

/** Fiche /{slug}/ → liens de saison (season-card), numéro extrait de "saison-{N}". */
function seasonsFromAnime(html: string): SeasonLink[] {
  const out: SeasonLink[] = [];
  const seen = new Set<string>();
  for (const tag of anchorTags(html)) {
    if (!/\bseason-card\b/.test(tag)) continue;
    const href = attr(tag, 'href');
    if (!href) continue;
    const m = href.match(/\/saison-(\d+)\//i);
    const num = m ? Number(m[1]) : 1;
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ num, href: abs(href) });
  }
  return out;
}

interface EpisodeLink { num: number; href: string; langs: string[] }

/** Page saison → cartes d'épisode (episode-card), numéro de "episode-{E}", langues. */
function episodesFromSeason(html: string): EpisodeLink[] {
  const out: EpisodeLink[] = [];
  const seen = new Set<string>();
  for (const tag of anchorTags(html)) {
    if (!/\bepisode-card\b/.test(tag)) continue;
    const href = attr(tag, 'href');
    if (!href) continue;
    const m = href.match(/\/episode-(\d+)\//i);
    if (!m) continue;
    const num = Number(m[1]);
    const langs = (attr(tag, 'data-langs') || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ num, href: abs(href), langs });
  }
  return out;
}

interface AnimeEmbed { url: string; server: string; }

/** Page de lecture → embeds du <select id="epLecteurSelect"> (hors data-restricted). */
async function playersFrom(readingUrl: string): Promise<AnimeEmbed[]> {
  const html = await getHtml(readingUrl);
  if (!html) return [];
  // On isole le <select id="epLecteurSelect"> … </select> pour ne lire QUE ses options.
  const sel = html.match(/<select[^>]*id="epLecteurSelect"[^>]*>([\s\S]*?)<\/select>/i);
  const scope = sel ? sel[1] : html;
  const out: AnimeEmbed[] = [];
  const seen = new Set<string>();
  const optRx = /<option\s+value="([^"]+)"([^>]*)>/gi;
  for (const m of scope.matchAll(optRx)) {
    const url = m[1];
    if (!/^https?:\/\//i.test(url)) continue;
    if (/data-restricted="true"/i.test(m[2])) continue; // lecteur premium/verrouillé
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ url, server: serverName(url, 'voiranime') });
  }
  return out;
}

/** Filtre aux hôtes gérés, dédoublonne par serveur, extrait en parallèle. */
async function extractAll(
  embeds: AnimeEmbed[], language: string, extractorConfig: ExtractorConfig
): Promise<VoirAnimeStream[]> {
  const supported = embeds.filter(e => {
    try { return detectExtractor(e.url) !== null; } catch { return false; }
  });
  const unknown = embeds.filter(e => !supported.includes(e));
  if (unknown.length) {
    const hosts = [...new Set(unknown.map(e => e.server))].join(', ');
    console.log(`[VoirAnime] ${embeds.length} lecteur(s), ${supported.length} supporté(s) — ignorés: ${hosts}`);
  }
  if (supported.length === 0) return [];

  const seen = new Set<string>();
  const deduped = supported.filter(e => {
    if (seen.has(e.server)) return false;
    seen.add(e.server);
    return true;
  }).slice(0, MAX_EXTRACTIONS);

  const extracted = await Promise.all(deduped.map(async e => {
    try {
      const r = await extractStream(e.url, extractorConfig);
      if (!r?.url) return null;
      console.log(`[VoirAnime] Extracted ${e.server} (${language}): ${r.format}`);
      return { e, r };
    } catch {
      return null;
    }
  }));

  const streams: VoirAnimeStream[] = [];
  for (const item of extracted) {
    if (!item) continue;
    streams.push({
      url: item.r.url, quality: item.r.quality || 'HD',
      language, server: item.e.server, headers: item.r.headers,
    });
  }
  return streams;
}

/**
 * Résout les URLs de lecture (une par langue dispo) pour (slug, saison, épisode).
 * Navigation : fiche → carte de saison → page saison → carte d'épisode. Films :
 * saison-1 / premier épisode. L'URL d'une carte d'épisode pointe sur /vostfr/ ;
 * on dérive la variante /vf/ via data-langs.
 */
async function readingUrlsFor(
  slug: string, mediaType: 'movie' | 'series', season: number | undefined, episode: number | undefined
): Promise<{ lang: string; url: string }[]> {
  const animeHtml = await getHtml(`${SITE_BASE()}/${slug}/`);
  if (!animeHtml) return [];
  const seasons = seasonsFromAnime(animeHtml);
  if (seasons.length === 0) return [];

  const target = mediaType === 'series' ? (season || 1) : 1;
  const season0 =
    seasons.find(s => s.num === target) ||
    (seasons.length === 1 ? seasons[0] : seasons.find(s => s.num === 1)) ||
    null;
  if (!season0) return [];

  const seasonHtml = await getHtml(season0.href);
  if (!seasonHtml) return [];
  const eps = episodesFromSeason(seasonHtml);
  if (eps.length === 0) return [];

  const ep = mediaType === 'series'
    ? eps.find(e => e.num === episode)
    : (eps.find(e => e.num === 1) || eps[0]);
  if (!ep) return [];

  // Base sans segment de langue : /{slug}/saison-{N}/episode-{E}/
  const base = ep.href.replace(/\/(vostfr|vf)\/?$/i, '/');
  const langs = ep.langs.length ? ep.langs : ['vostfr'];
  const out: { lang: string; url: string }[] = [];
  if (langs.includes('vostfr')) out.push({ lang: 'VOSTFR', url: base + 'vostfr/' });
  if (langs.includes('vf')) out.push({ lang: 'VF', url: base + 'vf/' });
  if (out.length === 0) out.push({ lang: 'VOSTFR', url: ep.href });
  return out;
}

export async function getVoirAnimeStreams(
  id: string,
  mediaType: 'movie' | 'series',
  extractorConfig: ExtractorConfig,
  season: number | undefined,
  episode: number | undefined,
  title: string,
  originalTitle?: string,
  altTitles: string[] = []
): Promise<VoirAnimeStream[]> {
  if (!title) return [];
  if (mediaType === 'series' && !episode) return [];
  const mode = extractorConfig.useMediaFlow ? 'mf' : 'loc';
  const key = mediaType === 'series'
    ? `voiranime:${mode}:series:${id}:${season || 1}:${episode}`
    : `voiranime:${mode}:movie:${id || title.toLowerCase()}`;
  // Titre affiché (FR) d'abord — voiranime.rip indexe en français/TMDB —, puis
  // original (kanji) et alternatifs (romaji). Le matcher strict tranche ensuite.
  const titles = [...new Set([title, originalTitle, ...altTitles].filter(Boolean) as string[])];
  return cached(
    key, STREAMS_TTL_MS,
    async () => { const s = await fetchVoirAnimeStreams(mediaType, titles, season, episode, extractorConfig); return applyMultiAudio(s); },
    { scope: 'voiranime', shouldCache: r => r.length > 0, negativeTtlMs: EMPTY_TTL_MS }
  );
}

async function fetchVoirAnimeStreams(
  mediaType: 'movie' | 'series', titles: string[], season: number | undefined, episode: number | undefined, extractorConfig: ExtractorConfig
): Promise<VoirAnimeStream[]> {
  const tried = new Set<string>();
  for (const t of titles) {
    const cands = await searchSite(t, titles);
    for (const c of cands) {
      if (tried.has(c.slug)) continue;
      tried.add(c.slug);
      const readings = await readingUrlsFor(c.slug, mediaType, season, episode);
      if (readings.length === 0) continue;
      const groups = await Promise.all(readings.map(async r => {
        const embeds = await playersFrom(r.url);
        if (embeds.length === 0) return [] as VoirAnimeStream[];
        console.log(`[VoirAnime] ${r.lang} (${c.slug}): ${embeds.length} lecteur(s)`);
        return extractAll(embeds, r.lang, extractorConfig);
      }));
      const streams = groups.flat();
      if (streams.length) {
        console.log(`[VoirAnime] Returning ${streams.length} stream(s) [${c.slug}]`);
        return streams;
      }
    }
  }
  console.log(`[VoirAnime] Aucun stream pour "${titles[0]}"`);
  return [];
}
