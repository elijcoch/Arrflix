#!/usr/bin/env node
/**
 * Builds the free live TV lineups: for each country, the channels Samsung TV Plus, Plex, The Roku
 * Channel (US) and Pluto TV offer there (free, ad-supported services), merged so a channel carried
 * by several services becomes one channel with several streams, sorted into categories, tagged
 * with their home country when it isn't this one (CBC News in the US lineup), and stored in D1.
 *
 * Channel data comes from Matt Huisman's i.mjh.nz project, which publishes each service's lineup.
 * It's processed here (not in the Worker) because the files are a few MB of JSON, more than a
 * Worker on the free plan may spend CPU on per request.
 *
 *   node scripts/live-lineup.mjs            # production database (run by `npm run deploy`)
 *   node scripts/live-lineup.mjs --local    # local development database
 *   node scripts/live-lineup.mjs --dry-run  # print a summary only
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const SOURCES = {
  samsung: 'https://github.com/matthuisman/i.mjh.nz/raw/refs/heads/master/SamsungTVPlus/.channels.json.gz',
  plex: 'https://github.com/matthuisman/i.mjh.nz/raw/refs/heads/master/Plex/.channels.json.gz',
  pluto: 'https://github.com/matthuisman/i.mjh.nz/raw/refs/heads/master/PlutoTV/.channels.json.gz',
  roku: 'https://i.mjh.nz/Roku/.channels.json',
};

// Order decides which service's logo and description a merged channel uses.
const SERVICE_ORDER = ['samsung', 'roku', 'plex', 'pluto'];

// First match wins. Group names from the services ("News & Opinion", "En Español"…) and, for
// services without groups, channel names.
const GENRES = [
  ['Latino', /latino|espa[nñ]ol|spanish|en espa|novelas|telemundo|univision|vix\b|pel[ií]culas|f[uú]tbol|noticias|deportes|\bcine\b|\btelevisa|\bazteca|\bestrella\b/i],
  ['News', /news|opinion|weather|noticias|politic|france 24|al jazeera|\bdw\b|\bcgtn\b|nhk world|trt world|\bwion\b|\bndtv\b|tv5\s?monde info/i],
  ['Sports', /sport|basketball|football|soccer|poker|golf|racing|fight|wrestl|\bmma\b|\bufc\b|boxing|outdoor|fishing|hunting|motor|nfl|nba|nhl|mlb|pfl/i],
  ['Kids', /kid|famil|cartoon|toon|anime|junior|baby|animation/i],
  ['Music', /music|karaoke|concert|hits\b|radio|stingray|xite|vevo/i],
  ['Crime', /crime|mystery|mysteries|investigat|justice|detective|forensic|cops|court/i],
  ['Comedy', /comedy|sitcom|laugh|funny/i],
  ['Classic TV', /classic|retro|throwback|westerns?|nostalgi|vintage/i],
  ['Reality', /reality|game show|competition|daytime|talk|celebrity|dating/i],
  ['Lifestyle', /food|home|lifestyle|travel|cook|kitchen|garden|fashion|diy|style|auto|car\b/i],
  ['Documentaries', /history|science|nature|animal|documentar|discovery|space|planet|wild/i],
  ['Movies', /movie|film|cinema|thriller|horror|sci-?fi|action/i],
  ['Drama', /drama|soap/i],
];

const CATEGORY_ORDER = ['News', 'Sports', 'Movies', 'Entertainment', 'Drama', 'Comedy', 'Crime', 'Reality', 'Classic TV', 'Documentaries', 'Lifestyle', 'Kids', 'Music', 'Latino'];

// Channels from another country that lineups carry (news networks mostly), by name.
const ORIGINS = [
  ['ca', /\bCBC\b|\bCTV\b|Global News|CityNews|Radio-Canada|\bTVA\b|\bCPAC\b/i],
  ['gb', /\bBBC\b|Sky News(?! Australia)|GB News|\bITV\b|Channel 4|TalkTV|Times Radio|\bSTV\b/i],
  ['au', /ABC Australia|Sky News Australia|9News|7NEWS|10 News First|\bSBS\b|ABC News Australia/i],
  ['nz', /\bTVNZ\b|\bRNZ\b|Newshub/i],
  ['de', /\bDW\b|Deutsche Welle|\bWELT\b|\bn-tv\b|\bZDF\b|\bARD\b/i],
  ['fr', /France 24|TV5\s?Monde|\bBFM/i],
  ['eu', /Euronews/i],
  ['in', /\bWION\b|\bNDTV\b|Republic (TV|World)|Aaj Tak|Times Now|India Today/i],
  ['qa', /Al Jazeera/i],
  ['jp', /\bNHK\b/i],
  ['cn', /\bCGTN\b/i],
  ['tr', /\bTRT\b/i],
  ['kr', /Arirang|KBS World/i],
  ['il', /\bi24\b/i],
  ['ie', /\bRT[EÉ]\b/i],
];

function originFor(name, region) {
  for (const [country, pattern] of ORIGINS) if (pattern.test(name)) return country === region ? null : country;
  return null;
}

function genreFor(...labels) {
  const text = labels.filter(Boolean).join(' ');
  for (const [genre, pattern] of GENRES) if (pattern.test(text)) return genre;
  return 'Entertainment';
}

function nameKey(name) {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
}

function slug(name) {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'channel';
}

const httpsUrl = (value) => (typeof value === 'string' && /^https:\/\//i.test(value) ? value : null);
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Arrflix lineup builder' }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  return JSON.parse((bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString('utf8'));
}

/** Every service's data, fetched once. */
async function serviceData() {
  const [samsung, plex, pluto, roku] = await Promise.all(Object.values(SOURCES).map((url) => fetchJson(url)));
  return { samsung, plex, pluto, roku };
}

/** The countries any service has a lineup for. */
function serviceRegions({ samsung, plex, pluto }) {
  const regions = new Set(['us', ...Object.keys(samsung?.regions ?? {}), ...Object.keys(pluto?.regions ?? {})]);
  for (const ch of Object.values(plex?.channels ?? {})) for (const region of ch.regions ?? []) regions.add(region);
  return [...regions].filter((region) => /^[a-z]{2}$/.test(region)).sort();
}

/** One country's channels as { service, id, name, logo, description, group, number, extra }. */
function serviceChannels({ samsung, plex, pluto, roku }, region) {
  const out = [];
  for (const [id, ch] of Object.entries(samsung?.regions?.[region]?.channels ?? {})) {
    out.push({ service: 'samsung', id, name: ch.name, logo: ch.logo, description: ch.description, group: ch.group, number: ch.chno });
  }
  for (const [id, ch] of Object.entries(plex?.channels ?? {})) {
    if (!Array.isArray(ch.regions) || !ch.regions.includes(region) || !ch.grid_key) continue;
    out.push({ service: 'plex', id, name: ch.name, logo: ch.logo, description: ch.description, group: ch.group ?? ch.genre, number: ch.chno, extra: ch.grid_key });
  }
  for (const [id, ch] of Object.entries(pluto?.regions?.[region]?.channels ?? {})) {
    out.push({ service: 'pluto', id, name: ch.name, logo: ch.logo, description: ch.description, group: ch.group, number: ch.chno });
  }
  if (region === 'us') {
    for (const [id, ch] of Object.entries(roku?.channels ?? {})) {
      out.push({ service: 'roku', id, name: ch.name, logo: ch.logo, description: ch.description, group: ch.group ?? (Array.isArray(ch.groups) ? ch.groups[0] : undefined), number: ch.chno });
    }
  }
  return out.filter((ch) => typeof ch.name === 'string' && ch.name.trim() && /^[\w-]{3,80}$/.test(ch.id));
}

/** Request headers Plex and Pluto TV need to serve a country's feeds (from the same data). */
function regionHeaders({ plex, pluto }, region) {
  const pick = (headers) => {
    const value = headers && (headers['X-Forwarded-For'] ?? headers['x-forwarded-for']);
    return typeof value === 'string' && /^[\d.]+$/.test(value) ? value : undefined;
  };
  const out = {};
  const plexIp = pick(plex?.regions?.[region]?.headers);
  const plutoIp = pick(pluto?.regions?.[region]?.headers);
  if (plexIp) out.plex = plexIp;
  if (plutoIp) out.pluto = plutoIp;
  return out;
}

/** One channel per name; each service that carries it becomes one of its streams. */
function mergeChannels(entries, region) {
  const byName = new Map();
  for (const entry of entries.sort((a, b) => SERVICE_ORDER.indexOf(a.service) - SERVICE_ORDER.indexOf(b.service))) {
    const key = nameKey(entry.name);
    if (!key) continue;
    let channel = byName.get(key);
    if (!channel) {
      channel = {
        name: entry.name.trim().slice(0, 80),
        logo: httpsUrl(entry.logo),
        description: text(entry.description, 240) || null,
        genre: genreFor(entry.group, entry.name),
        groupGuess: !entry.group,
        sources: [],
      };
      byName.set(key, channel);
    }
    if (!channel.logo) channel.logo = httpsUrl(entry.logo);
    if (!channel.description) channel.description = text(entry.description, 240) || null;
    // A service with real groups knows the category better than a guess from the name.
    if (channel.groupGuess && entry.group) {
      channel.genre = genreFor(entry.group, entry.name);
      channel.groupGuess = false;
    }
    if (!channel.sources.some(([service, id]) => service === entry.service && id === entry.id)) {
      channel.sources.push(entry.extra ? [entry.service, entry.id, entry.extra] : [entry.service, entry.id]);
    }
  }
  const used = new Set();
  return [...byName.values()]
    // Category order (News, Sports…), then channels carried by more services, then by name.
    .sort((a, b) => CATEGORY_ORDER.indexOf(a.genre) - CATEGORY_ORDER.indexOf(b.genre)
      || b.sources.length - a.sources.length || a.name.localeCompare(b.name))
    .map((channel) => {
      let id = slug(channel.name);
      for (let n = 2; used.has(id); n++) id = `${slug(channel.name)}-${n}`;
      used.add(id);
      const { groupGuess: _, ...rest } = channel;
      // Only news is tagged: another country's news is what feels foreign (CBC News in the US),
      // while BBC Studios' US entertainment channels are made for the US.
      const origin = channel.genre === 'News' ? originFor(channel.name, region) : null;
      return { id, ...rest, ...(origin ? { origin } : {}) };
    });
}

const sql = (value) => (value === null || value === undefined ? 'NULL' : `'${String(value).replace(/'/g, "''")}'`);

async function main() {
  const local = process.argv.includes('--local');
  const dry = process.argv.includes('--dry-run');
  const data = await serviceData();
  const lines = ['DELETE FROM live_fast_channels;'];
  let total = 0;
  for (const region of serviceRegions(data)) {
    const channels = mergeChannels(serviceChannels(data, region), region);
    if (region === 'us' && channels.length < 100) throw new Error(`Only ${channels.length} US channels found; keeping the current lineup.`);
    if (!channels.length) continue;
    total += channels.length;
    const services = channels.flatMap((channel) => channel.sources.map(([service]) => service));
    console.log(`${region}: ${channels.length} channels (${SERVICE_ORDER.filter((s) => services.includes(s)).map((s) => `${s} ${services.filter((x) => x === s).length}`).join(', ')}), ${channels.filter((c) => c.origin).length} international`);
    // US channel IDs stay unprefixed so existing links keep working.
    const prefix = region === 'us' ? '' : `${region}.`;
    lines.push(`INSERT INTO live_fast_channels (id, position, data, region) VALUES (${sql(`${prefix}_headers`)}, -1, ${sql(JSON.stringify(regionHeaders(data, region)))}, ${sql(region)});`);
    channels.forEach((channel, position) => {
      const { id, ...rest } = channel;
      lines.push(`INSERT INTO live_fast_channels (id, position, data, region) VALUES (${sql(prefix + id)}, ${position}, ${sql(JSON.stringify(rest))}, ${sql(region)});`);
    });
  }
  if (dry) {
    console.log(`${total} channels in all.`);
    return;
  }
  lines.push(`INSERT OR REPLACE INTO live_fast_meta (id, generated_at) VALUES (1, ${Math.floor(Date.now() / 1000)});`);
  const dir = mkdtempSync(join(tmpdir(), 'arrflix-lineup-'));
  const file = join(dir, 'lineup.sql');
  try {
    writeFileSync(file, lines.join('\n'));
    execFileSync('npx', ['wrangler', 'd1', 'execute', 'arrflix-db', local ? '--local' : '--remote', '--file', file, '--yes'], {
      stdio: ['ignore', 'ignore', 'inherit'],
      shell: process.platform === 'win32',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`Saved ${total} channels to the ${local ? 'local' : 'production'} database.`);
}

main().catch((error) => {
  console.error(`Free US TV lineup not updated: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
