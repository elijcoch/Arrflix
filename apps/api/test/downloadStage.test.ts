import { describeDownloadStage } from '@arrflix/shared';
import { describe, expect, it } from 'vitest';

describe('download stage wording', () => {
  it('describes what the debrid service is doing', () => {
    expect(describeDownloadStage({ state: 'metaDL', progress: 0, isTorrent: true })).toBe('Getting the release details…');
    expect(describeDownloadStage({ state: 'queued', progress: 0 })).toBe('Queued, starting in a moment…');
    expect(describeDownloadStage({ state: 'stalled (no seeds)', progress: 0, speed: 0, seeds: 0, isTorrent: true })).toBe('Looking for people sharing this release…');
    expect(describeDownloadStage({ state: 'downloading', progress: 0.4, speed: 5e7, seeds: 12, isTorrent: true })).toBe('Downloading');
    expect(describeDownloadStage({ state: 'uploading', progress: 1 })).toBe('Download finished. Preparing the stream…');
  });
});
