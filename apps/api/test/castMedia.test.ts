import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
import { createCastPlaybackUrl } from '../src/lib/castPlayback';
import type { AppBindings } from '../src/types';

const bindings = {
  ...env, DEV_USER_EMAIL: undefined, ACCESS_TEAM_DOMAIN: 'access.test', ACCESS_AUD: 'required',
} as unknown as AppBindings;
const receiver = (path: string, init?: RequestInit) => app.request(path, init, bindings);

describe('Cast media relay', () => {
  afterEach(() => vi.restoreAllMocks());

  it('passes byte ranges for the authorized direct file and rejects other file handles', async () => {
    const handle = crypto.randomUUID();
    const upstream = `https://cdn.test/media?token=${bindings.TORBOX_API_KEY}`;
    await bindings.CACHE.put(`direct:${handle}`, upstream);
    const signed = await createCastPlaybackUrl(bindings, `/api/stream/direct/${handle}`);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(url).toBe(upstream);
      expect(new Headers(init?.headers).get('Range')).toBe('bytes=1-2');
      expect(new Headers(init?.headers).get('Cookie')).toBeNull();
      return new Response('ok', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 1-2/4' } });
    });

    const denied = await receiver(signed!.replace(handle, crypto.randomUUID()));
    expect(denied.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();

    const headers = { Origin: 'https://www.gstatic.com', Range: 'bytes=1-2' };
    const media = await receiver(signed!, { headers });
    expect(media.status).toBe(206);
    expect(media.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(media.headers.get('Content-Range')).toBe('bytes 1-2/4');
    expect(await media.text()).toBe('ok');
    expect(signed).not.toContain(bindings.TORBOX_API_KEY);

    const preflight = await receiver(signed!, { method: 'OPTIONS', headers: {
      Origin: headers.Origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range',
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toMatch(/range/i);
  });

  it('resolves HLS segment URLs and strips the TorBox key from URI attributes', async () => {
    const handle = crypto.randomUUID();
    await bindings.CACHE.put(`hls:manifest:${handle}`, JSON.stringify({ hlsUrl: 'https://cdn.test/vod/playlist.m3u8' }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      '#EXTM3U\n#EXT-X-MAP:URI="/init.mp4?sig=keep-me&token=test-torbox-key"\n../segments/01.m4s\n',
    ));
    const signed = await createCastPlaybackUrl(bindings, `/api/stream/hls/${handle}/playlist.m3u8`);
    const media = await receiver(signed!, { headers: { Origin: 'https://www.gstatic.com' } });
    expect(media.status).toBe(200);
    expect(media.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await media.text()).toBe('#EXTM3U\n#EXT-X-MAP:URI="https://cdn.test/init.mp4?sig=keep-me"\nhttps://cdn.test/segments/01.m4s\n');
  });
});
