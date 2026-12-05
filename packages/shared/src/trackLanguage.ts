// Language names for track pickers. Browsers and Workers have Intl.DisplayNames / Intl.Locale; the
// Android app's JavaScript engine (Hermes) does not, so a built-in table covers the common languages
// and the built-ins are only used where they exist.
type DisplayNamesLike = { of(code: string): string | undefined };
const IntlExtras = Intl as unknown as {
  DisplayNames?: new (locales: string[], options: { type: 'language'; fallback: 'none' }) => DisplayNamesLike;
  Locale?: new (tag: string) => { language: string };
};

function createDisplayNames(): DisplayNamesLike | null {
  try {
    return IntlExtras.DisplayNames ? new IntlExtras.DisplayNames(['en'], { type: 'language', fallback: 'none' }) : null;
  } catch {
    return null;
  }
}
const displayNames = createDisplayNames();

/** English names for ISO 639-1 codes, used when Intl.DisplayNames is unavailable. */
const LANGUAGE_NAMES: Record<string, string> = {
  af: 'Afrikaans', am: 'Amharic', ar: 'Arabic', az: 'Azerbaijani', be: 'Belarusian', bg: 'Bulgarian', bn: 'Bangla',
  bs: 'Bosnian', ca: 'Catalan', cs: 'Czech', cy: 'Welsh', da: 'Danish', de: 'German', el: 'Greek', en: 'English',
  es: 'Spanish', et: 'Estonian', eu: 'Basque', fa: 'Persian', fi: 'Finnish', fil: 'Filipino', fr: 'French',
  ga: 'Irish', gl: 'Galician', gu: 'Gujarati', he: 'Hebrew', hi: 'Hindi', hr: 'Croatian', hu: 'Hungarian',
  hy: 'Armenian', id: 'Indonesian', is: 'Icelandic', it: 'Italian', ja: 'Japanese', ka: 'Georgian', kk: 'Kazakh',
  km: 'Khmer', kn: 'Kannada', ko: 'Korean', ku: 'Kurdish', ky: 'Kyrgyz', la: 'Latin', lo: 'Lao', lt: 'Lithuanian',
  lv: 'Latvian', mk: 'Macedonian', ml: 'Malayalam', mn: 'Mongolian', mr: 'Marathi', ms: 'Malay', mt: 'Maltese',
  my: 'Burmese', nb: 'Norwegian Bokmål', ne: 'Nepali', nl: 'Dutch', nn: 'Norwegian Nynorsk', no: 'Norwegian',
  pa: 'Punjabi', pl: 'Polish', ps: 'Pashto', pt: 'Portuguese', ro: 'Romanian', ru: 'Russian', si: 'Sinhala',
  sk: 'Slovak', sl: 'Slovenian', so: 'Somali', sq: 'Albanian', sr: 'Serbian', sv: 'Swedish', sw: 'Swahili',
  ta: 'Tamil', te: 'Telugu', tg: 'Tajik', th: 'Thai', tk: 'Turkmen', tl: 'Tagalog', tr: 'Turkish', uk: 'Ukrainian',
  ur: 'Urdu', uz: 'Uzbek', vi: 'Vietnamese', yi: 'Yiddish', yo: 'Yoruba', zh: 'Chinese', zu: 'Zulu',
};

/** ISO 639-2 (both B and T forms) to ISO 639-1, as Intl.Locale would canonicalize them. */
const THREE_LETTER: Record<string, string> = {
  afr: 'af', amh: 'am', ara: 'ar', aze: 'az', bel: 'be', bul: 'bg', ben: 'bn', bos: 'bs', cat: 'ca', cze: 'cs',
  ces: 'cs', wel: 'cy', cym: 'cy', dan: 'da', ger: 'de', deu: 'de', gre: 'el', ell: 'el', eng: 'en', spa: 'es',
  est: 'et', baq: 'eu', eus: 'eu', per: 'fa', fas: 'fa', fin: 'fi', fre: 'fr', fra: 'fr', gle: 'ga', glg: 'gl',
  guj: 'gu', heb: 'he', hin: 'hi', hrv: 'hr', hun: 'hu', arm: 'hy', hye: 'hy', ind: 'id', ice: 'is', isl: 'is',
  ita: 'it', jpn: 'ja', geo: 'ka', kat: 'ka', kaz: 'kk', khm: 'km', kan: 'kn', kor: 'ko', kur: 'ku', kir: 'ky',
  lat: 'la', lao: 'lo', lit: 'lt', lav: 'lv', mac: 'mk', mkd: 'mk', mal: 'ml', mon: 'mn', mar: 'mr', may: 'ms',
  msa: 'ms', mlt: 'mt', bur: 'my', mya: 'my', nob: 'nb', nep: 'ne', dut: 'nl', nld: 'nl', nno: 'nn', nor: 'no',
  pan: 'pa', pol: 'pl', pus: 'ps', por: 'pt', rum: 'ro', ron: 'ro', rus: 'ru', sin: 'si', slo: 'sk', slk: 'sk',
  slv: 'sl', som: 'so', alb: 'sq', sqi: 'sq', srp: 'sr', swe: 'sv', swa: 'sw', tam: 'ta', tel: 'te', tgk: 'tg',
  tha: 'th', tuk: 'tk', tgl: 'tl', tur: 'tr', ukr: 'uk', urd: 'ur', uzb: 'uz', vie: 'vi', yid: 'yi', yor: 'yo',
  chi: 'zh', zho: 'zh', zul: 'zu', iw: 'he', in: 'id', ji: 'yi',
};

function canonicalLanguage(base: string): string {
  if (THREE_LETTER[base]) return THREE_LETTER[base]!;
  try {
    if (IntlExtras.Locale) return new IntlExtras.Locale(base).language;
  } catch {
    // Fall through to the code as given.
  }
  return base;
}

function languageName(code: string): string | undefined {
  try {
    const name = displayNames?.of(code);
    if (name && name !== code) return name;
  } catch {
    // Invalid code for DisplayNames; use the table.
  }
  return LANGUAGE_NAMES[code];
}

const aliases: Record<string, string> = { jp: 'ja', jap: 'ja', pob: 'pt', pb: 'pt', sp: 'es' };
const labelLanguages = new Map<string, string>([
  ['mandarin', 'zh'], ['cantonese', 'zh'], ['brazilian portuguese', 'pt'], ['portuguese brazilian', 'pt'],
  ['castilian', 'es'], ['latin american spanish', 'es'], ['farsi', 'fa'], ['flemish', 'nl'],
]);
let labelLanguagesLoaded = false;

function fromLabel(label: string): string | undefined {
  if (!labelLanguagesLoaded) {
    for (const [code, name] of Object.entries(LANGUAGE_NAMES)) labelLanguages.set(name.toLowerCase(), code);
    if (displayNames) {
      for (const first of 'abcdefghijklmnopqrstuvwxyz') {
        for (const second of 'abcdefghijklmnopqrstuvwxyz') {
          const code = first + second;
          const name = languageName(code);
          if (name && !labelLanguages.has(name.toLowerCase())) labelLanguages.set(name.toLowerCase(), canonicalLanguage(code));
        }
      }
    }
    labelLanguagesLoaded = true;
  }
  const name = label.toLowerCase().match(/^[a-z]+(?:\s+[a-z]+){0,2}/)?.[0] ?? '';
  const words = name.split(' ');
  while (words.length) {
    const code = labelLanguages.get(words.join(' '));
    if (code) return code;
    words.pop();
  }
}

export function normalizeTrackLanguage(language?: string, label = ''): string {
  const tag = language?.trim().toLowerCase().replace(/_/g, '-') ?? '';
  if (/^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(tag)) {
    const base = tag.split('-')[0]!;
    const canonical = canonicalLanguage(aliases[base] ?? base);
    if (canonical && !['und', 'mul', 'zxx'].includes(canonical) && languageName(canonical)) return canonical;
  }
  return fromLabel(language?.trim() || label.trim()) ?? fromLabel(label.trim()) ?? 'und';
}

export function trackLanguageLabel(language: string): string {
  return language === 'und' ? 'Unknown language' : languageName(language) ?? language;
}

export function isSecondaryTrack(label: string): boolean {
  return /\b(?:commentary|descriptive(?: audio)?|audio description|describes-video|describes-music-and-sound|forced|signs(?:\s+(?:and|&)\s+songs)?|sdh|hearing impaired)\b/i.test(label);
}

export interface LanguageTrack {
  language?: string;
  label: string;
  isDefault?: boolean;
  secondary?: boolean;
  priority?: number;
}

export function groupTracksByLanguage<T extends LanguageTrack>(tracks: readonly T[]) {
  const grouped = new Map<string, T[]>();
  for (const track of tracks) {
    const language = normalizeTrackLanguage(track.language, track.label);
    const group = grouped.get(language);
    if (group) group.push(track);
    else grouped.set(language, [track]);
  }
  return Array.from(grouped, ([language, candidates]) => ({
    language,
    label: trackLanguageLabel(language),
    candidates: candidates.sort((a, b) =>
      Number(Boolean(a.secondary)) - Number(Boolean(b.secondary)) ||
      (a.priority ?? 0) - (b.priority ?? 0) ||
      Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)),
    ),
  }));
}
