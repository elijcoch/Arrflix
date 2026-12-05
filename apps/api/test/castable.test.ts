import { describe, expect, it } from 'vitest';
import { isCastable, type StreamSource } from '@arrflix/shared';

function source(title: string, overrides: Partial<StreamSource> = {}) {
  return {
    sourceType: 'torrent' as const,
    title,
    fileName: `${title}.mkv`,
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

  it('always accepts library titles', () => {
    expect(isCastable(source('Movie', { sourceType: 'library', videoCodec: 'hevc', audioCodec: 'dts' }))).toBe(true);
  });
});
