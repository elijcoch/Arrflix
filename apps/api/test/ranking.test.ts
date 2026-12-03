import { DEFAULT_PLAYBACK_PREFERENCES, normalizePlaybackPreferences } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';
import { audioLanguageTier, detectTitleLanguage, parseReleaseLanguages, rankStreamSources, selectBestVideoFile, type RawCandidateSource } from '../src/lib/ranker';

let counter = 0;
function candidate(title: string, sizeGb: number, extra: Partial<RawCandidateSource> = {}): RawCandidateSource {
  counter += 1;
  return {
    id: title, provider: 'torrentio', sourceType: 'torrent', title, infoHash: counter.toString(16).padStart(40, '0'),
    sizeBytes: sizeGb * 1e9, cached: true, seeders: 20, ...extra,
  };
}

const movie = { mediaType: 'movie' as const, runtimeMinutes: 110, originalLanguage: 'en' };

describe('release language parsing', () => {
  it('separates audio tracks from subtitle languages', () => {
    expect(parseReleaseLanguages('Movie.2019.4K.HDR.2160p.BDRemux Ita Eng x265-NAHOM')).toMatchObject({ audio: ['it', 'en'], subs: [] });
    expect(parseReleaseLanguages('Movie.2023.BDRip Sub Ita Eng x265-NAHOM')).toMatchObject({ audio: [], subs: ['it', 'en'] });
    expect(parseReleaseLanguages('Dune 1984 Eng Subs 1080p')).toMatchObject({ audio: [], subs: ['en'] });
    expect(parseReleaseLanguages('Show.S01E01.E-AC3+AC3.ITA.ENG.SUBS.mkv').audio).toEqual(['it', 'en']);
    expect(parseReleaseLanguages('The.Thing.1982.BDRemux.2160p.33xRus.5xEng.mkv').audio).toEqual(['ru', 'en']);
    expect(parseReleaseLanguages('Movie.2023.2160p.BluRay.ENG.JAP.DDP5.1').dual).toBe(true);
    expect(parseReleaseLanguages('It.2017.1080p.BluRay.x264').audio).toEqual([]);
  });
});

describe('preference-aware ranking', () => {
  it('prefers a streamable 1080p encode over 4K remuxes and Italian-first releases by default', () => {
    const ranked = rankStreamSources([
      candidate('The.Thing.1982.4K.HDR.DV.2160p BDRemux Ita Eng Fre x265-NAHOM.mkv', 77),
      candidate('The.Thing.1982.4K.HDR.2160p.BDRip Ita Eng x265-NAHOM.mkv', 27),
      candidate('The Thing (1982) (2160p BluRay x265 10bit HDR Tigole).mkv', 12),
      candidate('The.Thing.1982.REMASTERED.1080p.BluRay.x264.AAC5.0-ShAaNiG.mkv', 6),
      candidate('The.Thing.1982.1080p.BluRay.x264 ITA ENG AC3-Group.mkv', 6),
    ], movie);
    expect(ranked[0]?.title).toContain('ShAaNiG');
    expect(ranked.findIndex((s) => s.title.includes('ITA ENG'))).toBeGreaterThan(0);
    expect(ranked.at(-1)?.title).toContain('BDRemux');
  });

  it('serves 4K to profiles that prefer it, without picking oversized remuxes or DV-only files', () => {
    const prefs = normalizePlaybackPreferences({ preferredQuality: '2160p' });
    const ranked = rankStreamSources([
      candidate('Movie.2024.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD-Group.mkv', 70),
      candidate('Movie.2024.2160p.WEB-DL.DV.P5.HEVC-Group.mp4', 14),
      candidate('Movie.2024.2160p.WEB-DL.HDR.x265.DDP5.1-Group.mkv', 14),
      candidate('Movie.2024.1080p.WEB-DL.x264.AAC-Group.mkv', 5),
    ], { ...movie, preferences: prefs });
    expect(ranked[0]?.title).toBe('Movie.2024.2160p.WEB-DL.HDR.x265.DDP5.1-Group.mkv');
    expect(ranked.findIndex((s) => s.title.includes('DV.P5'))).toBeGreaterThan(1);
  });

  it('respects the quality cap and penalizes AI-upscaled fakes', () => {
    const prefs = normalizePlaybackPreferences({ maxQuality: '1080p', preferredQuality: '1080p' });
    const ranked = rankStreamSources([
      candidate('Movie.2024.2160p.WEB-DL.x265-Group.mkv', 12),
      candidate('Movie.2024.1080p.AI.Upscaled.60FPS.x264-Group.mkv', 6),
      candidate('Movie.2024.720p.WEB-DL.x264.AAC-Group.mkv', 2),
    ], { ...movie, preferences: prefs });
    expect(ranked[0]?.quality).toBe('720p');
    expect(ranked.at(-1)?.quality).toBe('2160p');
  });

  it('picks original-language audio for viewers who prefer it', () => {
    const sources = [
      candidate('Parasite.2019.1080p.BluRay.x264.English.Dub.AAC-Group.mkv', 6),
      candidate('Parasite.2019.1080p.BluRay.x264.KOR.AAC-Group.mkv', 6),
    ];
    const korean = { mediaType: 'movie' as const, runtimeMinutes: 132, originalLanguage: 'ko' };
    expect(rankStreamSources(sources, korean)[0]?.title).toContain('English');
    expect(rankStreamSources(sources, {
      ...korean, preferences: { ...DEFAULT_PLAYBACK_PREFERENCES, preferOriginalAudio: true },
    })[0]?.title).toContain('KOR');
  });

  it('prefers English-titled anime releases over foreign-language ones for English profiles', () => {
    expect(detectTitleLanguage('One Piece (2000) s01e44 Una Partenza col Sorriso in volto! Addio, villaggio di Coco!')).toBe('it');
    expect(detectTitleLanguage('One Piece - 0044 - Setting Out with a Smile! Farewell, Hometown Cocoyashi Village!')).toBeNull();
    expect(detectTitleLanguage('The Office US S02E01 The Dundies 1080p')).toBeNull();
    const anime = { mediaType: 'tv' as const, isAnime: true, originalLanguage: 'ja' };
    const ranked = rankStreamSources([
      candidate('One Piece (2000) s01e44 Una Partenza col Sorriso in volto! Addio, villaggio di Coco! [Mkv - 1080p H264 - MultiLang Aac 2.0 - MultiSubs] [Restored].mkv', 0.6),
      candidate('[Erai-raws] One Piece - 044 [1080p].mkv', 0.5),
    ], anime);
    expect(ranked[0]?.title).toContain('Erai-raws');
    expect(rankStreamSources(ranked, { ...anime, preferences: { ...DEFAULT_PLAYBACK_PREFERENCES, audioLanguages: ['it'] } })[0]?.title)
      .toContain('Una Partenza');
  });

  it('finds episodes in packs that pad the season to three digits', () => {
    const pack = [43, 44, 45].map((n) => ({
      id: String(n), size: 1.2e9,
      name: `One Piece S001/One.Piece.S001E0${n}.Episode.Title.1080p.NF.WEB-DL.DDP2.0.x264-KQRM.mkv`,
    }));
    expect(selectBestVideoFile(pack, 1, 44, { absoluteEpisode: 44, relativeEpisode: 44, isAnime: true })?.id).toBe('44');
    expect(selectBestVideoFile(pack, 2, 44)).toBeNull();
  });

  it('prefers a full-quality release over a heavily compressed one at the same resolution', () => {
    const movie = { mediaType: 'movie' as const, runtimeMinutes: 130 };
    const ranked = rankStreamSources([
      candidate('Superman.2025.1080p.BluRay.x264.AAC-LAMA.mp4', 2.0),
      candidate('Superman.2025.1080p.WEB.h264-ETHEL.mkv', 9.6),
    ], movie);
    expect(ranked[0]?.title).toContain('ETHEL');
  });

  it('treats dubs in less common languages as foreign audio', () => {
    expect(parseReleaseLanguages('Bluey.S01E01.1080p.TAGALOG.HDTV.x264.mp4').audio).toEqual(['tl']);
    expect(parseReleaseLanguages('Cat.Person.2023.1080p.WEB.H264-May').audio).toEqual([]);
  });

  it('keeps theater captures as a last resort behind any proper release', () => {
    const movie = { mediaType: 'movie' as const, runtimeMinutes: 120 };
    const ranked = rankStreamSources([
      candidate('Big.Movie.2026.1080p.HDCAM.x264-GRP.mkv', 2, { cached: true }),
      candidate('Big.Movie.2026.1080p.WEB-DL.x264-GRP.mkv', 6, { cached: false, seeders: 3 }),
    ], movie);
    expect(ranked.map((s) => s.title)).toEqual(['Big.Movie.2026.1080p.WEB-DL.x264-GRP.mkv', 'Big.Movie.2026.1080p.HDCAM.x264-GRP.mkv']);
    // With nothing else available, the capture is still offered (the player warns before playing it).
    expect(rankStreamSources([candidate('Big.Movie.2026.TELESYNC.720p.mkv', 1.5, { cached: true })], movie)).toHaveLength(1);
  });

  it('picks the dub for anime when the viewer prefers English audio, even at a lower bitrate', () => {
    const anime = { mediaType: 'tv' as const, isAnime: true, originalLanguage: 'ja', runtimeMinutes: 24 };
    const ranked = rankStreamSources([
      candidate('[Erai-raws] One Piece - 044 [1080p].mkv', 0.7),
      candidate('[AnimeRG] One Piece - 044 [1080p] [Dual-Audio] [Multi-Sub] [x265] [pseudo].mkv', 0.24),
    ], anime);
    expect(ranked[0]?.title).toContain('Dual-Audio');
    const japaneseFirst = { ...anime, preferences: { ...DEFAULT_PLAYBACK_PREFERENCES, preferOriginalAudio: true } };
    expect(rankStreamSources(ranked, japaneseFirst)[0]?.title).toContain('Erai-raws');
  });

  it('prefers a capture in the viewer language over a proper release dubbed in another language', () => {
    const movie = { mediaType: 'movie' as const, runtimeMinutes: 159, originalLanguage: 'en' };
    const ranked = rankStreamSources([
      candidate('THE HUNGER GAMES SUNRISE ON THE REAPING (2026) 1080p HC DCPRip AAC5 1 [Ukr Dub]', 9.3, { cached: true }),
      candidate('The.Hunger.Games.Sunrise.on.the.Reaping.2026.1080p.CAMRip.Dublado.mkv', 4.4, { cached: true }),
      candidate('The.Hunger.Games.Sunrise.on.the.Reaping.2026.1080p.CAM.x264-DKS.mkv', 7.5, { cached: true }),
    ], movie);
    expect(ranked[0]?.title).toContain('DKS');
    expect(ranked[ranked.length - 1]?.title).toMatch(/Ukr Dub|Dublado/);
  });

  it('ranks by preferred audio language first, then quality within it', () => {
    const anime = { mediaType: 'tv' as const, isAnime: true, originalLanguage: 'ja', runtimeMinutes: 24 };
    const ranked = rankStreamSources([
      candidate('One.Piece.S001E045.1080p.NF.WEB-DL.DDP2.0.x264-KQRM.mkv', 0.6),
      candidate('[Erai-raws] One Piece - 045 [1080p].mkv', 0.8),
      candidate('One Piece - 045 - Bounty! [Eng Dub].mp4', 0.1),
      candidate('[AnimeRG] One Piece - 045 [1080p] [Dual-Audio] [Multi-Sub].mkv', 0.25),
    ], anime);
    expect(ranked.slice(0, 2).map((s) => s.title)).toEqual([
      '[AnimeRG] One Piece - 045 [1080p] [Dual-Audio] [Multi-Sub].mkv',
      'One Piece - 045 - Bounty! [Eng Dub].mp4',
    ]);
    expect(audioLanguageTier('Parasitos.2019.1080P-Dual-Lat.mp4', { originalLanguage: 'ko' })).toBe(2);
    expect(audioLanguageTier('Gisaengchung (2019) BDRip 1080p [UKR_ENG]', { originalLanguage: 'ko' })).toBe(0);
  });
});
