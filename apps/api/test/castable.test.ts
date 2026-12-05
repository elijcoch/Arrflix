import { describe, expect, it } from 'vitest';
import { castFileExtension, isCastable, type StreamSource } from '@arrflix/shared';

function source(title: string, overrides: Partial<StreamSource> = {}) {
  return {
    sourceType: 'torrent' as const,
    title,
    fileName: `${title}.mp4`,
    quality: '1080p' as const,
    videoCodec: 'h264' as const,
    audioCodec: 'aac' as const,
    ...overrides,
  };
}

describe('isCastable', () => {
  it('accepts 1080p H.264 with AAC or Dolby Digital', () => {
    expect(isCastable(source('Movie.2010.1080p.BluRay.x264.AAC-GRP'))).toBe(true);
    expect(isCastable(source('Movie.2010.1080p.WEB-DL.DDP5.1.H.264-FLUX', { audioCodec: 'eac3' }))).toBe(true);
  });

  it('rejects files a TV cannot play as-is', () => {
    expect(isCastable(source('Movie.2010.1080p.x265', { videoCodec: 'hevc' }))).toBe(false);
    expect(isCastable(source('Movie.2010.1080p.BluRay.DTS.x264', { audioCodec: 'dts' }))).toBe(false);
    expect(isCastable(source('Movie.2010.2160p.WEB.H264', { quality: '2160p' }))).toBe(false);
    expect(isCastable(source('Movie.2010.1080p.HDR.WEB.H264'))).toBe(false);
    expect(isCastable(source('Movie.2010.1080p.10bit.x264'))).toBe(false);
    expect(isCastable(source('Movie.2010.1080p.BluRay.TrueHD.Atmos.x264', { audioCodec: 'unknown' }))).toBe(false);
  });

  it('withholds the badge for direct MKV and unknown containers', () => {
    expect(isCastable(source('Movie', { fileName: 'Movie.MKV ' }))).toBe(false);
    expect(isCastable(source('Movie.mkv', { fileName: null }))).toBe(false);
    expect(isCastable(source('Movie.1080p.H264', { fileName: null }))).toBe(false);
    expect(isCastable(source('Movie.M4V ', { fileName: null }))).toBe(true);
  });

  it('prefers the resolved file and URL over the release metadata', () => {
    const advertisedMp4 = source('Movie');
    const actualMkv = { format: 'direct', fileName: 'Episode.mkv', url: '/api/stream/direct/handle' } as const;
    expect(castFileExtension(advertisedMp4, actualMkv)).toBe('mkv');
    expect(isCastable(advertisedMp4, actualMkv)).toBe(false);

    const directUrl = { format: 'direct', fileName: '', url: 'https://cdn.example.test/Episode.MKV?fixture=1' } as const;
    expect(castFileExtension(advertisedMp4, directUrl)).toBe('mkv');
    expect(isCastable(advertisedMp4, directUrl)).toBe(false);
    expect(isCastable(source('Movie.mkv', { fileName: 'Movie.mkv' }), { ...actualMkv, fileName: 'Episode.mp4' })).toBe(true);
  });

  it('allows compatible HLS from an MKV and library titles with server conversion', () => {
    const mkv = source('Movie', { fileName: 'Movie.mkv' });
    expect(isCastable(mkv, { format: 'hls', fileName: 'Movie.mkv' })).toBe(true);
    const library = source('Movie', { sourceType: 'library', fileName: 'Movie.mkv', videoCodec: 'hevc', audioCodec: 'dts' });
    expect(isCastable(library)).toBe(true);
    expect(isCastable(library, { format: 'direct', fileName: 'Movie.mkv' })).toBe(false);
  });
});
