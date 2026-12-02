#!/usr/bin/env node
/**
 * Genera miei_canali.xml (lista canali per iptv-org/epg) dalle playlist dell'app.
 *
 * Perché serve: la guida XMLTV copre solo i canali elencati in miei_canali.xml.
 * Scriverlo a mano significa una riga per ogni canale nuovo. Questo script
 * prende i canali dalle playlist, li riconosce nel database iptv-org e scrive
 * site / site_id / xmltv_id corretti, poi `npm run grab` genera guide.xml.
 *
 * Sorgente canali (in ordine di priorità):
 *   1. --input=export.json   (export JSON dell'app)
 *   2. SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY nell'ambiente (tabella playlists)
 *
 * Uso:
 *   node epg-automation/generate-channels.mjs --out=miei_canali.xml
 *   node epg-automation/generate-channels.mjs --input=export.json --out=miei_canali.xml
 *
 * Le voci già presenti nel file che non vengono rigenerate (canali non
 * riconosciuti, aggiunte a mano) restano intatte.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const API = 'https://iptv-org.github.io/api';
const FETCH_TIMEOUT_MS = 60000;

const args = new Map(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.join('=')];
  })
);
const outPath = args.get('out') || 'miei_canali.xml';
const inputPath = args.get('input');
const preferredCountry = (args.get('country') || 'it').toLowerCase();

// ─── Normalizzazione (stessa logica di api/channel-lookup.js) ────────────────

function normalizeChannelName(raw) {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/@[a-z0-9]+$/i, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\b(fhd|uhd|4k|8k|h265|hevc|hdr|1080p|720p|540p|sd|hd)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

function qualityHint(raw) {
  const lower = String(raw || '').toLowerCase();
  if (/\b(4k|uhd|2160p)\b/.test(lower)) return '4k';
  if (/\b(hd|fhd|1080p|720p)\b/.test(lower)) return 'hd';
  if (/\b(sd|540p|480p)\b/.test(lower)) return 'sd';
  return null;
}

// ─── Download ────────────────────────────────────────────────────────────────

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

function createLogger() {
  const lines = [];
  return {
    log: (line = '') => {
      lines.push(line);
      console.log(line);
    },
    summary: async () => {
      const target = process.env.GITHUB_STEP_SUMMARY;
      if (!target) return;
      try {
        await writeFile(target, `${lines.join('\n')}\n`, { flag: 'a' });
      } catch {
        /* step summary is best effort */
      }
    },
  };
}

// ─── Canali dalle playlist ───────────────────────────────────────────────────

function collectFromExport(data) {
  const channels = Array.isArray(data) ? data : Array.isArray(data?.channels) ? data.channels : null;
  if (!channels) throw new Error('Formato export non riconosciuto: atteso { channels: [...] }');
  return channels
    .map((ch) => ch?.title || ch?.name || ch?.channelName || '')
    .filter(Boolean);
}

async function collectFromSupabase() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;

  if (!url || !key) {
    throw new Error(
      'Nessuna sorgente canali: passa --input=export.json oppure imposta SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY'
    );
  }

  const res = await fetch(`${url}/rest/v1/playlists?select=name,channels`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Supabase ha risposto HTTP ${res.status}`);
  const rows = await res.json();

  const names = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const ch of Array.isArray(row?.channels) ? row.channels : []) {
      const name = ch?.name || ch?.title;
      if (name) names.push(name);
    }
  }
  return names;
}

async function collectChannelNames() {
  if (inputPath) {
    if (!existsSync(inputPath)) throw new Error(`File non trovato: ${inputPath}`);
    return collectFromExport(JSON.parse(await readFile(inputPath, 'utf8')));
  }
  return collectFromSupabase();
}

// ─── Matching iptv-org ──────────────────────────────────────────────────────

/** Parole che non identificano il canale: si possono togliere dal nome. */
const GENERIC_WORDS = new Set([
  'tv',
  'channel',
  'canale',
  'network',
  'live',
  'diretta',
  'television',
  'stream',
  'streaming',
  'hd',
  'sd',
  'fhd',
  'uhd',
  '4k',
  '8k',
  'h265',
  'hevc',
  'hdr',
  '1080p',
  '720p',
  '540p',
  'the',
]);

function nameTokens(raw) {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/@[a-z0-9]+$/i, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => (token === 'sports' ? 'sport' : token));
}

/** "Cielo TV" → "cielo", "RTL 102.5" → "rtl1025": stesso canale, altro nome. */
function genericlessKey(raw) {
  const key = nameTokens(raw)
    .filter((token) => !GENERIC_WORDS.has(token))
    .join('');
  return key.length >= 3 && !/^\d+$/.test(key) ? key : '';
}

function buildChannelIndex(channels) {
  const byKey = new Map();
  const byToken = new Map();

  const add = (map, key, candidate) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(candidate);
    else map.set(key, [candidate]);
  };

  for (const channel of channels) {
    if (!channel || typeof channel.id !== 'string' || channel.is_nsfw) continue;
    const name = channel.name || channel.id;
    const country = channel.id.includes('.') ? channel.id.split('.').pop().toLowerCase() : '';
    // "closed" resta in indice con priorità bassa: molti canali segnati chiusi
    // da iptv-org sono ancora in onda (es. Rai Scuola).
    const candidate = { id: channel.id, name, country, closed: Boolean(channel.closed) };

    const names = [name, ...(Array.isArray(channel.alt_names) ? channel.alt_names : [])];
    const candidateTokens = new Set();
    for (const entry of names) {
      const exact = normalizeChannelName(entry);
      const loose = genericlessKey(entry);
      add(byKey, exact, candidate);
      if (loose && loose !== exact) add(byKey, loose, candidate);
      for (const token of nameTokens(entry)) {
        if (!GENERIC_WORDS.has(token)) candidateTokens.add(token);
      }
    }
    // Un candidato conta una sola volta per token, altrimenti i suggerimenti
    // gonfiano la percentuale di corrispondenza.
    for (const token of candidateTokens) add(byToken, token, candidate);
  }

  return { byKey, byToken };
}

/** Candidati plausibili per un nome non riconosciuto (per il riepilogo). */
function suggestCandidates(index, name, limit = 2) {
  const query = [...new Set(nameTokens(name).filter((token) => !GENERIC_WORDS.has(token)))];
  if (query.length === 0) return [];

  const scored = new Map();
  for (const token of query) {
    for (const candidate of index.byToken.get(token) || []) {
      const entry = scored.get(candidate.id) || { candidate, hits: 0 };
      entry.hits += 1;
      scored.set(candidate.id, entry);
    }
  }

  if (query.length < 2) return [];

  return [...scored.values()]
    .map((entry) => ({ ...entry, ratio: entry.hits / query.length }))
    .filter((entry) => entry.ratio >= 0.75)
    .sort((a, b) => b.ratio - a.ratio || a.candidate.name.length - b.candidate.name.length)
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/** Parole finali che indicano il paese/feed: "Sky Sport F1 DE", "HGTV ITALY". */
const COUNTRY_WORDS = {
  germany: 'de',
  germania: 'de',
  austria: 'at',
  italy: 'it',
  italia: 'it',
  england: 'uk',
  uk: 'uk',
  usa: 'us',
  america: 'us',
  france: 'fr',
  francia: 'fr',
  spain: 'es',
  spagna: 'es',
  poland: 'pl',
  polonia: 'pl',
  portugal: 'pt',
  brasile: 'br',
  brazil: 'br',
  mexico: 'mx',
  argentina: 'ar',
  switzerland: 'ch',
  svizzera: 'ch',
  netherlands: 'nl',
  olanda: 'nl',
};

function splitCountrySuffix(raw) {
  const words = String(raw).trim().split(/\s+/);
  if (words.length < 2) return null;
  const last = words[words.length - 1].toLowerCase().replace(/[^a-z]/g, '');
  const country = COUNTRY_WORDS[last] || (/^[a-z]{2}$/.test(last) ? last : null);
  if (!country) return null;
  const base = words.slice(0, -1).join(' ');
  const key = normalizeChannelName(base);
  return key ? { base, key, country } : null;
}

function pickBest(candidates, rawName) {
  const raw = String(rawName).trim().toLowerCase();
  let best = null;
  let bestScore = Infinity;
  for (const candidate of candidates) {
    const score =
      (candidate.name.toLowerCase() === raw ? 0 : 2) +
      (candidate.country === preferredCountry ? 0 : 1) +
      (candidate.closed ? 1.5 : 0) +
      Math.min(candidate.name.length, 80) / 1000;
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

function matchChannelId(index, name) {
  const key = normalizeChannelName(name);
  const loose = genericlessKey(name);
  const exactCandidates = index.byKey.get(key) || [];
  const looseCandidates = loose && loose !== key ? index.byKey.get(loose) || [] : [];

  // Il paese preferito vince anche su un match esatto estero: "Cielo TV" è
  // Cielo.it, non la Cielo TV dominicana.
  const exactPreferred = exactCandidates.filter((entry) => entry.country === preferredCountry);
  const loosePreferred = looseCandidates.filter((entry) => entry.country === preferredCountry);
  const best = pickBest(
    exactPreferred.length > 0
      ? exactPreferred
      : loosePreferred.length > 0
        ? loosePreferred
        : exactCandidates.length > 0
          ? exactCandidates
          : looseCandidates,
    name
  );
  if (best) return best.id;

  // Il suffisso di paese si usa solo se quel paese esiste davvero in iptv-org,
  // altrimenti meglio nessuna guida che la guida del canale sbagliato.
  const suffix = splitCountrySuffix(name);
  if (suffix) {
    const looseBase = genericlessKey(suffix.base);
    const pool = [...(index.byKey.get(suffix.key) || []), ...(looseBase ? index.byKey.get(looseBase) || [] : [])];
    const inCountry = pool.filter((entry) => entry.country === suffix.country);
    const suffixBest = pickBest(inCountry, name);
    if (suffixBest) return suffixBest.id;
  }

  return null;
}

/** "Rai1.it@SD" → "rai1.it" */
const baseChannelId = (id) => String(id || '').split('@')[0].trim().toLowerCase();

/**
 * Mappature manuali.
 *  - "nome playlist": "IdIptvOrg" → forza l'id
 *  - "nome playlist": ""          → il canale non entra in guida
 *  - "_suppressIds": ["Id", ...]  → nessuna guida per quegli id (anche se già in lista)
 */
async function loadAliases() {
  const byName = new Map();
  const suppressIds = new Set();
  try {
    const raw = JSON.parse(await readFile(new URL('./aliases.json', import.meta.url), 'utf8'));
    for (const [name, value] of Object.entries(raw)) {
      if (name === '_suppressIds') {
        if (Array.isArray(value)) {
          for (const id of value) {
            if (typeof id === 'string' && id.trim()) suppressIds.add(baseChannelId(id));
          }
        }
        continue;
      }
      if (typeof name !== 'string' || !name.trim() || typeof value !== 'string') continue;
      byName.set(name.trim().toLowerCase(), value.trim());
    }
  } catch {
    // aliases.json assente: nessun alias
  }
  return { byName, suppressIds };
}

function buildGuideIndex(guides) {
  const index = new Map();
  for (const entry of guides) {
    if (!entry || !entry.channel || !entry.site || !entry.site_id) continue;
    const list = index.get(entry.channel);
    if (list) list.push(entry);
    else index.set(entry.channel, [entry]);
  }
  return index;
}

function pickGuideEntry(entries, quality, preferredSites) {
  const feedFor = (feed) => String(feed || '').toLowerCase();
  const scored = entries.map((entry) => {
    let score = 0;
    const feed = feedFor(entry.feed);
    if (quality && feed) score += feed === quality ? -5 : 1;
    if (Array.isArray(entry.sources) && entry.sources.length > 0) score -= 2;
    if (entry.lang === 'it') score -= 1;
    // I siti già usati nella lista hanno la precedenza: evita di pescare una
    // guida estera per lo stesso canale.
    if (preferredSites.size > 0) score += preferredSites.has(entry.site) ? -3 : 1;
    if (!entry.feed) score += 0.5; // un id feed-specifico è preferibile
    return { entry, score };
  });
  scored.sort((a, b) => a.score - b.score);
  return scored[0]?.entry ?? null;
}

// ─── XML ────────────────────────────────────────────────────────────────────

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeXml(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Attributi gestiti dallo script: tutti gli altri (logo, ecc.) sono tuoi e restano intatti. */
const MANAGED_ATTRS = new Set(['site', 'site_id', 'lang', 'xmltv_id']);

function parseExisting(xml) {
  const entries = [];
  const re = /<channel\s([^>]*)>([\s\S]*?)<\/channel>/g;
  let match;
  while ((match = re.exec(xml)) !== null) {
    const attrs = {};
    const attrRe = /([\w:-]+)="([^"]*)"/g;
    let attrMatch;
    while ((attrMatch = attrRe.exec(match[1])) !== null) {
      attrs[attrMatch[1]] = unescapeXml(attrMatch[2]);
    }
    if (!attrs.site || !attrs.site_id) continue;
    const extra = {};
    for (const [key, value] of Object.entries(attrs)) {
      if (!MANAGED_ATTRS.has(key)) extra[key] = value;
    }
    entries.push({
      site: attrs.site,
      site_id: attrs.site_id,
      lang: attrs.lang || 'it',
      xmltv_id: attrs.xmltv_id || '',
      name: unescapeXml(match[2].replace(/<[^>]*>/g, '').trim()),
      extra,
    });
  }
  return entries;
}

function renderChannelsXml(entries) {
  const seen = new Set();
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<channels>'];

  const sorted = [...entries].sort((a, b) => {
    const key = a.xmltv_id || a.name;
    const other = b.xmltv_id || b.name;
    return key.localeCompare(other, 'it');
  });

  for (const entry of sorted) {
    const dedupeKey = `${entry.site}|${entry.site_id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const xmltv = entry.xmltv_id ? ` xmltv_id="${escapeXml(entry.xmltv_id)}"` : ' xmltv_id=""';
    const extra = Object.entries(entry.extra || {})
      .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
      .join('');
    lines.push(
      `  <channel site="${escapeXml(entry.site)}" site_id="${escapeXml(entry.site_id)}" lang="${escapeXml(
        entry.lang || 'it'
      )}"${xmltv}${extra}>${escapeXml(entry.name)}</channel>`
    );
  }

  lines.push('</channels>', '');
  return lines.join('\n');
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const logger = createLogger();
  logger.log('## EPG · generazione lista canali');

  const names = Array.from(
    new Set((await collectChannelNames()).map((name) => String(name).trim()).filter(Boolean))
  );
  logger.log(`- Canali nelle playlist: **${names.length}**`);

  const existing = existsSync(outPath) ? parseExisting(await readFile(outPath, 'utf8')) : [];
  const preferredSites = new Set(existing.map((entry) => entry.site));

  const [channels, guides] = await Promise.all([
    fetchJson(`${API}/channels.json`),
    fetchJson(`${API}/guides.json`),
  ]);
  const channelIndex = buildChannelIndex(channels);
  const guideIndex = buildGuideIndex(guides);

  const { byName: aliases, suppressIds } = await loadAliases();
  const isSuppressed = (id) => suppressIds.has(baseChannelId(id));
  const matched = new Map(); // channel id → { quality, name }
  const unmatched = [];
  const excluded = []; // esclusi di proposito da aliases.json
  const suppressedNames = new Set(); // alias vuoti: canali da NON mettere in guida
  let aliasHits = 0;

  for (const name of names) {
    const aliasId = aliases.get(name.toLowerCase());
    if (aliasId !== undefined) {
      if (aliasId) {
        if (isSuppressed(aliasId)) excluded.push(name);
        else {
          matched.set(aliasId, { quality: qualityHint(name), name });
          aliasHits += 1;
        }
      } else {
        suppressedNames.add(normalizeChannelName(name));
        excluded.push(name);
      }
      continue; // alias vuoto: canale ignorato di proposito
    }

    const id = matchChannelId(channelIndex, name);

    if (!id) {
      unmatched.push(name);
      continue;
    }

    // Id volutamente escluso (es. feed estero con programmazione diversa).
    if (isSuppressed(id)) {
      excluded.push(name);
      continue;
    }
    const previous = matched.get(id);
    const quality = qualityHint(name);
    if (!previous || (quality && !previous.quality)) {
      matched.set(id, { quality: quality || previous?.quality || null, name });
    }
  }

  if (aliasHits > 0) logger.log(`- Risolti da aliases.json: **${aliasHits}**`);
  if (excluded.length > 0) {
    logger.log(`- Esclusi di proposito (nessuna guida affidabile): **${excluded.length}** — ${excluded.join(', ')}`);
  }
  logger.log(`- Riconosciuti nel database iptv-org: **${matched.size}**`);
  logger.log(`- Non riconosciuti: **${unmatched.length}**`);
  if (unmatched.length > 0) {
    logger.log('');
    logger.log('<details><summary>Canali senza id iptv-org (nessuna guida finché non vengono mappati)</summary>');
    logger.log('');
    for (const name of unmatched.sort((a, b) => a.localeCompare(b, 'it'))) {
      const suggestions = suggestCandidates(channelIndex, name);
      const hint = suggestions.length
        ? ` → possibili: ${suggestions.map((candidate) => `\`${candidate.id}\` (${candidate.name})`).join(', ')}`
        : '';
      logger.log(`- ${name}${hint}`);
    }
    logger.log('');
    logger.log(
      'Se una delle "possibili" è giusta, aggiungi la riga in `epg-automation/aliases.json` e rilancia.'
    );
    logger.log('</details>');
  }

  const entryKey = (entry) => `${entry.site}|${entry.site_id}`;
  const baseId = baseChannelId;

  const existingByName = new Map();
  const existingByBaseId = new Map();
  const existingByKey = new Map();
  for (const entry of existing) {
    existingByKey.set(entryKey(entry), entry);
    const nameKey = normalizeChannelName(entry.name);
    if (nameKey) {
      const list = existingByName.get(nameKey);
      if (list) list.push(entry);
      else existingByName.set(nameKey, [entry]);
    }
    if (entry.xmltv_id) existingByBaseId.set(baseId(entry.xmltv_id), entry);
  }

  const usedExisting = new Set();
  const generated = [];
  const withoutGuide = [];
  let filledIds = 0;

  for (const [channelId, info] of matched) {
    const entries = guideIndex.get(channelId);
    const chosen = entries && entries.length > 0 ? pickGuideEntry(entries, info.quality, preferredSites) : null;
    const xmltvId = chosen ? (chosen.feed ? `${chosen.channel}@${chosen.feed}` : chosen.channel) : null;

    // 1. Una voce già curata a mano per questo canale resta dov'è: le si
    //    aggiunge solo l'xmltv_id mancante (i 33 canali senza id della lista).
    const curatedByName = (existingByName.get(normalizeChannelName(info.name)) || []).find(
      (entry) => !usedExisting.has(entryKey(entry))
    );
    const curatedByBase = xmltvId ? existingByBaseId.get(baseId(xmltvId)) : null;
    const curated = curatedByName || (curatedByBase && !usedExisting.has(entryKey(curatedByBase)) ? curatedByBase : null);

    if (curated) {
      usedExisting.add(entryKey(curated));
      if (!curated.xmltv_id && xmltvId) {
        curated.xmltv_id = xmltvId;
        filledIds += 1;
      }
      continue;
    }

    if (!chosen || !xmltvId) {
      withoutGuide.push(info.name);
      continue;
    }

    // Se la voce rigenerata sostituisce una già presente, ne eredita nome e
    // attributi tuoi (logo, ecc.) così non si perdono.
    const prior = existingByKey.get(`${chosen.site}|${chosen.site_id}`) || existingByBaseId.get(baseId(xmltvId));

    generated.push({
      site: chosen.site,
      site_id: chosen.site_id,
      lang: chosen.lang || 'it',
      xmltv_id: xmltvId,
      name: prior?.name || chosen.site_name || info.name,
      extra: prior?.extra || {},
    });
  }

  if (filledIds > 0) {
    logger.log(`- Id aggiunti a voci già presenti: **${filledIds}**`);
  }
  if (withoutGuide.length > 0) {
    logger.log(`- Riconosciuti ma senza guida iptv-org: **${withoutGuide.length}**`);
  }

  const generatedKeys = new Set(generated.map(entryKey));
  const generatedXmltv = new Set(generated.map((entry) => entry.xmltv_id).filter(Boolean));
  const generatedBaseIds = new Set(generated.map((entry) => baseId(entry.xmltv_id)));

  const preserved = existing.filter((entry) => {
    // Alias vuoto o id escluso: la riga va tolta anche se era già in guida
    // (altrimenti il merge conserva quella sbagliata).
    if (suppressedNames.has(normalizeChannelName(entry.name))) return false;
    if (entry.xmltv_id && isSuppressed(entry.xmltv_id)) return false;
    if (usedExisting.has(entryKey(entry))) return true; // voce curata mantenuta e aggiornata
    if (generatedKeys.has(entryKey(entry))) return false;
    if (entry.xmltv_id && generatedXmltv.has(entry.xmltv_id)) return false;
    if (entry.xmltv_id && generatedBaseIds.has(baseId(entry.xmltv_id))) return false;
    return true;
  });

  const xml = renderChannelsXml([...generated, ...preserved]);
  await writeFile(outPath, xml, 'utf8');

  logger.log('');
  logger.log(`- Voci scritte in \`${outPath}\`: **${generated.length + preserved.length}**`);
  logger.log(`  - generate: ${generated.length}`);
  logger.log(`  - conservate dal file precedente: ${preserved.length}`);
  await logger.summary();
}

main().catch((err) => {
  console.error(`\n[generate-channels] ${err.message}\n`);
  process.exit(1);
});
