import { hasUnsafeOrNonFeatureTags } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';
import { labelHasPhrase, otherCourPhrases, pickKitsuTargetsForEpisode, targetCourPhrases, type AnimeMetadata } from '../src/lib/anime';
import { selectBestVideoFile } from '../src/lib/ranker';
import { episodeLabelConflicts, looksLikeNamesakeRelease } from '../src/lib/scraper';

// Jujutsu Kaisen as TMDB lists it today: one 59-episode season, while ARM still maps Season 2 to TMDB S2.
const jjk: AnimeMetadata = {
  romajiTitle: null, englishTitle: null, synonyms: [], anilistId: null, malId: null, kitsuId: 42765, episodes: null, searchTitles: ['JUJUTSU KAISEN'],
  kitsuEntries: [
    { kitsuId: 42765, anilistId: null, malId: null, tmdbSeason: 1, media: 'TV', episodeCount: 24, startDate: '2020-10-03', titles: ['Jujutsu Kaisen', 'Sorcery Fight'] },
    { kitsuId: 45857, anilistId: null, malId: null, tmdbSeason: 2, media: 'TV', episodeCount: 23, startDate: '2023-07-06', titles: ['Jujutsu Kaisen Season 2', 'Jujutsu Kaisen: Hidden Inventory / Premature Death', 'Jujutsu Kaisen: Shibuya Incident'] },
    { kitsuId: 48363, anilistId: null, malId: null, tmdbSeason: 1, media: 'TV', episodeCount: 12, startDate: '2026-01-08', titles: ['Jujutsu Kaisen: Shimetsu Kaiyū Zenpen', 'Jujutsu Kaisen Season 3: The Culling Game Part 1'] },
  ],
};
const jjkEpisodes = [
  ...Array.from({ length: 24 }, (_, i) => ({ episodeNumber: i + 1, airDate: `2020-${String(10 + Math.floor(i / 8)).padStart(2, '0')}-0${(i % 8) + 1}` })),
  ...Array.from({ length: 23 }, (_, i) => ({ episodeNumber: i + 25, airDate: `2023-${String(7 + Math.floor(i / 5)).padStart(2, '0')}-${String(6 + (i % 5)).padStart(2, '0')}` })),
  ...Array.from({ length: 12 }, (_, i) => ({ episodeNumber: i + 48, airDate: `2026-0${1 + Math.floor(i / 5)}-${String(9 + (i % 5)).padStart(2, '0')}` })),
];

function target(episode: number) {
  return pickKitsuTargetsForEpisode(jjk, {
    mediaType: 'tv', season: 1, episode, relativeEpisode: episode, absoluteEpisode: episode,
    airDate: jjkEpisodes[episode - 1]!.airDate, seasonEpisodes: jjkEpisodes, tmdbSeasons: [0, 1],
  });
}

describe('episode identity', () => {
  it('places TMDB episodes in the cour that was airing, not the next mapped entry', () => {
    expect(target(25)).toEqual([{ kitsuId: 45857, episode: 1, releaseSeason: 2 }]);
    expect(target(48)).toEqual([{ kitsuId: 48363, episode: 1, releaseSeason: 3 }]);
    expect(target(3)).toEqual([{ kitsuId: 42765, episode: 3, releaseSeason: 1 }]);
  });

  it('rejects releases labeled as a different episode, season or arc', () => {
    const ep25 = { pairs: [[1, 25], [2, 1]] as Array<[number, number]>, seasons: new Set([1, 2]), absoluteEpisode: 25, isAnime: true };
    expect(episodeLabelConflicts('JUJUTSU.KAISEN.S03E01.Execution.1080p.CR.WEB-DL.mkv', ep25)).toBe(true);
    expect(episodeLabelConflicts('Jujutsu.Kaisen.S02E01.Hidden.Inventory.1080p.AMZN.WEB-DL.mkv', ep25)).toBe(false);
    // A later season can't hold an earlier absolute episode: S10E44 is One Piece episode 380.
    const op44 = { pairs: [[1, 44]] as Array<[number, number]>, seasons: new Set([1]), absoluteEpisode: 44, isAnime: true };
    expect(episodeLabelConflicts('[A&C] One Piece S10E44 (0380) (WEB HEVC 1080p).mkv', op44)).toBe(true);
    expect(episodeLabelConflicts('One.Piece.S01E44.1080p.mkv', op44)).toBe(false);
    expect(episodeLabelConflicts('[SubsPlease] Jujutsu Kaisen - 25 (1080p).mkv', ep25)).toBe(false);
    expect(episodeLabelConflicts('Jujutsu Kaisen S01E25 1080p', ep25)).toBe(false);
    expect(episodeLabelConflicts('Jujutsu Kaisen S01E01-E30 1080p BluRay', ep25)).toBe(false);
    expect(episodeLabelConflicts('Jujutsu Kaisen Season 3 Batch', ep25)).toBe(true);

    const office = { pairs: [[2, 1]] as Array<[number, number]>, seasons: new Set([2]), absoluteEpisode: 7 };
    expect(episodeLabelConflicts('The.Office.US.S02E01.The.Dundies.1080p', office)).toBe(false);
    expect(episodeLabelConflicts('The.Office.US.S03E01.Gay.Witch.Hunt.1080p', office)).toBe(true);
    expect(episodeLabelConflicts('The Office US S01-S09 Complete 1080p', office)).toBe(false);
    expect(episodeLabelConflicts('The Office US Season 1 1080p', office)).toBe(true);
    expect(episodeLabelConflicts('The.Office.S02E01-1080p.WEB', office)).toBe(false);

    const tybw = { pairs: [[2, 14], [3, 1]] as Array<[number, number]>, seasons: new Set([2, 3]), absoluteEpisode: 380, isAnime: true };
    expect(episodeLabelConflicts('Bleach.S02E14.Episode.34.1080p.DSNP.WEB-DL.mkv', tybw)).toBe(true);
    expect(episodeLabelConflicts('[Lazy] Bleach Thousand-Year Blood War - 14 (WEB 1080p)', tybw)).toBe(false);
  });

  it('knows which arc names belong to other cours', () => {
    const forFirst = otherCourPhrases(jjk, 42765, ['JUJUTSU KAISEN', '呪術廻戦']);
    expect(labelHasPhrase('[Erai-raws] Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen - 01 [1080p]', forFirst)).toBe(true);
    expect(labelHasPhrase('[Devil] Jujutsu Kaisen - 01 (Web 1080p AAC) [Dual Audio]', forFirst)).toBe(false);
    expect(otherCourPhrases(jjk, 45857, ['JUJUTSU KAISEN']).some((p) => p.join(' ') === 'hidden inventory')).toBe(false);
    expect(targetCourPhrases(jjk, 45857, ['JUJUTSU KAISEN']).some((p) => p.join(' ') === 'shibuya incident')).toBe(true);
    expect(targetCourPhrases(jjk, 42765, ['JUJUTSU KAISEN'])).toEqual([]);

    const pack = [
      { id: '1', name: 'Demon Slayer (S01+S02+S03)/Swordsmith Village Arc/Demon Slayer Swordsmith Village Arc - 01.mkv', size: 1e9 },
      { id: '2', name: 'Demon Slayer (S01+S02+S03)/Entertainment District Arc/Demon Slayer Entertainment District Arc - 01.mkv', size: 1e9 },
    ];
    const rejectFile = (path: string) => labelHasPhrase(path, [['swordsmith', 'village']]);
    expect(selectBestVideoFile(pack, 3, 1, { isAnime: true, rejectFile })?.id).toBe('2');
    expect(selectBestVideoFile(pack, 1, 25, { isAnime: true, alternateEpisodes: [[2, 1]] })).toBeNull();
    expect(selectBestVideoFile([{ id: '9', name: 'JJK/Jujutsu.Kaisen.S02E01.Hidden.Inventory.mkv', size: 1e9 }], 1, 25, {
      isAnime: true, absoluteEpisode: 25, alternateEpisodes: [[2, 1]],
    })?.id).toBe('9');
  });

  it('does not mistake a website prefix for an executable', () => {
    expect(hasUnsafeOrNonFeatureTags('www.Torrenting.com - Home Alone 1990 BluRay 1080p/Home Alone 1990.mkv')).toBe(false);
    expect(hasUnsafeOrNonFeatureTags('Home.Alone.1990.1080p.BluRay.exe')).toBe(true);
    expect(hasUnsafeOrNonFeatureTags('Home.Alone.1990.1080p.zip\n👤 900 💾 4 GB')).toBe(true);
    expect(hasUnsafeOrNonFeatureTags('magnet:?xt=urn:btih:abc&dn=Home.Alone.1990.rar&tr=udp')).toBe(true);
    expect(hasUnsafeOrNonFeatureTags('Dune-Part-Three_IMAX_TLR-1_3840x2160_HEVC_10bit_DTS-HD_MA_AC3_51.mkv')).toBe(true);
    expect(hasUnsafeOrNonFeatureTags('DUNE - PART THREE (2026) - Trailer 2 [4K Ultra HD].mkv')).toBe(true);
    expect(hasUnsafeOrNonFeatureTags('Dune.Part.Two.2024.1080p.WEB-DL.H264.AAC-InMemoryOfEVO.mkv')).toBe(false);
  });

  it('keeps a same-named live-action show out of anime results', () => {
    const anime = { tmdbId: 37854, mediaType: 'tv' as const, isAnime: true, season: 1, episode: 1,
      episodeName: "I'm Luffy! The Man Who Will Become the Pirate King!", namesakeEpisodeTitles: ['ROMANCE DAWN'] };
    const release = (title: string) => ({ id: title, provider: 'torrentio' as const, sourceType: 'torrent' as const, title, infoHash: 'a'.repeat(40), sizeBytes: 1e9, cached: true, seeders: 5 });
    expect(looksLikeNamesakeRelease(anime, release('One.Piece.S01E01.1080p.ENG.And.ESP.LATINO.DDP5.1.Atmos.MKV-BEN.THE.MEN.mkv'))).toBe(true);
    expect(looksLikeNamesakeRelease(anime, release('One Piece.S01E01.1080p.dual-lat.cinecalidad.com.mx.mp4'))).toBe(true);
    expect(looksLikeNamesakeRelease(anime, release('One.Piece.S01E01.1080p.NF.WEB-DL.MULTi.AAC2.0.H.264.MSubs-ToonsHub.mkv'))).toBe(false);
    expect(looksLikeNamesakeRelease(anime, release('[AnimeRG] One Piece - 001 [1080p] [Dual-Audio].mkv'))).toBe(false);
    expect(looksLikeNamesakeRelease({ ...anime, namesakeEpisodeTitles: [] }, release('One.Piece.S01E01.1080p.WEB.mkv'))).toBe(false);
  });
});
