import { describe, expect, it } from 'vitest';
import { selectSyncedSubtitles, subtitleSync, type CachedSubtitleCandidate } from '../src/lib/subtitles';

function sub(id: string, releaseNames: string[], extra: Partial<CachedSubtitleCandidate> = {}): CachedSubtitleCandidate {
  return {
    track: { id, language: 'en', label: `EN — ${releaseNames[0]}`, format: 'vtt', url: `/api/subtitles/vtt?provider=opensubtitles&fileId=${id}`, source: 'opensubtitles' },
    releaseName: releaseNames.join(' '), releaseNames, hi: false, aiTranslated: false, trusted: false, downloads: 1000, ratings: 0,
    ...extra,
  };
}

const FILE = 'The.Matrix.1999.REMASTERED.PROPER.1080p.BluRay.H264.AAC-RARBG.mp4';

describe('subtitle sync', () => {
  it('only trusts hash matches, the same release, or the same group on the same source', () => {
    expect(subtitleSync(sub('1', ['anything'], { hashMatch: true }), FILE)).toBe('hash');
    expect(subtitleSync(sub('2', ['The.Matrix.1999.REMASTERED.PROPER.1080p.BluRay.H264.AAC-RARBG']), FILE)).toBe('release');
    expect(subtitleSync(sub('3', ['The.Matrix.1999.720p.BluRay.x264-RARBG']), FILE)).toBe('release');
    expect(subtitleSync(sub('4', ['The.Matrix.1999.1080p.WEB-DL.x264-RARBG']), FILE)).toBeNull();
    expect(subtitleSync(sub('5', ['The.Matrix.1999.1080p.BluRay.x264-SPARKS']), FILE)).toBeNull();
    expect(subtitleSync(sub('6', ['[Erai-raws] One Piece - 44 [eng]']), '[Erai-raws] One Piece - 044 [1080p].mkv')).toBe('release');
    expect(subtitleSync(sub('7', ['The.Matrix.1999.1080p.BluRay.x264-SPARKS']), null)).toBeNull();
  });

  it('auto-selects only a verified subtitle and keeps one labeled guess for languages without one', () => {
    const tracks = selectSyncedSubtitles([
      sub('popular', ['The.Matrix.1999.1080p.BluRay.x264-SPARKS'], { downloads: 900_000 }),
      sub('match', ['The.Matrix.1999.REMASTERED.PROPER.1080p.BluRay.H264.AAC-RARBG'], { downloads: 10 }),
      sub('es-a', ['The.Matrix.1999.DVDRip'], { track: { ...sub('x', ['']).track, id: 'es-a', language: 'es' } }),
      sub('es-b', ['The.Matrix.1999.WEB'], { track: { ...sub('x', ['']).track, id: 'es-b', language: 'es' }, downloads: 1 }),
    ], FILE);
    expect(tracks.map((t) => t.id)).toEqual(['match', 'es-a']);
    expect(tracks[0]).toMatchObject({ synced: 'release', isDefault: true });
    expect(tracks[1]).toMatchObject({ synced: null, isDefault: false });
    expect(tracks[1]!.label).toContain('may be out of sync');
  });
});
