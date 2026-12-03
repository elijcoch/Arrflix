const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const aliases: Record<string, string> = { jp: 'ja', jap: 'ja', pob: 'pt', pb: 'pt', sp: 'es' };
const labelLanguages = new Map<string, string>([
  ['mandarin', 'zh'], ['brazilian portuguese', 'pt'], ['portuguese brazilian', 'pt'],
]);
let labelLanguagesLoaded = false;

function fromLabel(label: string): string | undefined {
  if (!labelLanguagesLoaded) {
    for (const first of 'abcdefghijklmnopqrstuvwxyz') {
      for (const second of 'abcdefghijklmnopqrstuvwxyz') {
        const code = first + second;
        const name = languageNames.of(code);
        if (name) labelLanguages.set(name.toLowerCase(), new Intl.Locale(code).language);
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
    const canonical = new Intl.Locale(aliases[base] ?? base).language;
    if (canonical && !['und', 'mul', 'zxx'].includes(canonical) && languageNames.of(canonical)) return canonical;
  }
  return fromLabel(language?.trim() || label.trim()) ?? fromLabel(label.trim()) ?? 'und';
}

export function trackLanguageLabel(language: string): string {
  return language === 'und' ? 'Unknown language' : languageNames.of(language) ?? language;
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
