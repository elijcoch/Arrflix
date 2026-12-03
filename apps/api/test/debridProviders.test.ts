import type { StreamSource } from '@arrflix/shared';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeDebridProviderId, getDebridProvider } from '../src/lib/debrid';
import { AllDebridProvider } from '../src/lib/debrid/alldebrid';
import { PremiumizeProvider } from '../src/lib/debrid/premiumize';
import { RealDebridProvider } from '../src/lib/debrid/realdebrid';
import type { AppBindings } from '../src/types';

const HASH = 'ab'.repeat(20);
const base = env as unknown as AppBindings;
const source: StreamSource = {
  id: 's1', provider: 'torrentio', sourceType: 'torrent', title: 'Example Film 2024 1080p', infoHash: HASH,
  sizeBytes: 4e9, quality: '1080p', videoCodec: 'h264', audioCodec: 'aac', audioProfile: 'en', cached: false,
  seeders: 50, score: 1,
};

function mockFetch(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => handler(new URL(String(input instanceof Request ? input.url : input)), init));
}

afterEach(() => vi.restoreAllMocks());

describe('debrid provider selection', () => {
  it('honours DEBRID_PROVIDER and otherwise picks the first configured key', () => {
    expect(activeDebridProviderId({ ...base, TORBOX_API_KEY: '' } as AppBindings)).toBeNull();
    expect(activeDebridProviderId({ ...base, TORBOX_API_KEY: '', PREMIUMIZE_API_KEY: 'pm' } as AppBindings)).toBe('premiumize');
    expect(activeDebridProviderId({ ...base, DEBRID_PROVIDER: 'Real-Debrid', REALDEBRID_API_KEY: 'rd' } as AppBindings)).toBe('realdebrid');
    expect(() => activeDebridProviderId({ ...base, DEBRID_PROVIDER: 'nope' } as AppBindings)).toThrow('Unknown DEBRID_PROVIDER');
    expect(getDebridProvider(base).id).toBe('torbox');
  });
});

describe('Real-Debrid', () => {
  const rd = () => new RealDebridProvider({ ...base, REALDEBRID_API_KEY: 'rd-token' } as AppBindings);

  it('adds a magnet, selects only video files, and streams the unrestricted file', async () => {
    let status = 'waiting_files_selection';
    const selected: string[] = [];
    const spy = mockFetch(async (url, init) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer rd-token');
      const path = url.pathname.replace('/rest/1.0', '');
      if (path === '/torrents/addMagnet') return Response.json({ id: 'RDID1' }, { status: 201 });
      if (path === '/torrents/selectFiles/RDID1') {
        selected.push(String((init?.body as URLSearchParams).get('files')));
        status = 'downloaded';
        return new Response(null, { status: 204 });
      }
      if (path === '/torrents/info/RDID1') {
        return Response.json({
          id: 'RDID1', filename: 'Example.Film', hash: HASH, bytes: 4e9, progress: status === 'downloaded' ? 100 : 0, status,
          files: [
            { id: 1, path: '/Example.Film.1080p.mkv', bytes: 4e9, selected: status === 'downloaded' ? 1 : 0 },
            { id: 2, path: '/Example.Film.nfo', bytes: 100, selected: 0 },
            { id: 3, path: '/Sample/sample.mkv', bytes: 2e7, selected: status === 'downloaded' ? 1 : 0 },
          ],
          links: ['https://real-debrid.com/d/main', 'https://real-debrid.com/d/sample'],
        });
      }
      if (path === '/unrestrict/link') {
        expect((init?.body as URLSearchParams).get('link')).toBe('https://real-debrid.com/d/main');
        return Response.json({ id: 'UNR1', filename: 'Example.Film.1080p.mkv', filesize: 4e9, download: 'https://cdn.rd.test/file.mkv', streamable: 1 });
      }
      if (path === '/streaming/transcode/UNR1') return Response.json({ error: 'unavailable' }, { status: 503 });
      throw new Error(`Unexpected ${path}`);
    });

    const provider = rd();
    const added = await provider.add(source);
    expect(added).toMatchObject({ id: 'RDID1', hash: HASH, queued: false });
    expect(selected).toEqual(['1,3']);
    const item = await provider.getById('torrent', 'RDID1');
    expect(item).toMatchObject({ ready: true, progress: 1, files: [{ id: '1' }, { id: '3' }] });
    await expect(provider.getPlayback(item!, '1', {})).resolves.toEqual({
      url: 'https://cdn.rd.test/file.mkv', format: 'direct', audioTracks: [], selectedAudioIndex: 0,
    });
    expect(spy).toHaveBeenCalled();
  });

  it('explains legal refusals and dead torrents', async () => {
    mockFetch((url) => url.pathname.endsWith('/addMagnet')
      ? Response.json({ error: 'infringing_file', error_code: 35 }, { status: 451 })
      : Response.json({ id: 'X', hash: HASH, status: 'dead', progress: 0, filename: 'x', bytes: 0 }));
    await expect(rd().add(source)).rejects.toThrow('legal reasons');
    await expect(rd().getById('torrent', 'X')).rejects.toThrow('could not download');
    await expect(rd().add({ ...source, sourceType: 'usenet' })).rejects.toThrow('Usenet');
  });
});

describe('AllDebrid', () => {
  const ad = () => new AllDebridProvider({ ...base, ALLDEBRID_API_KEY: 'ad-token' } as AppBindings);

  it('uploads, reads the file tree, and unlocks the chosen file', async () => {
    mockFetch(async (url, init) => {
      const form = init?.body as URLSearchParams;
      if (url.pathname === '/v4/magnet/upload') {
        expect(form.getAll('magnets[]')[0]).toContain(HASH);
        return Response.json({ status: 'success', data: { magnets: [{ id: 77, hash: HASH, ready: true }] } });
      }
      if (url.pathname === '/v4.1/magnet/status') {
        return Response.json({ status: 'success', data: { magnets: { id: 77, filename: 'Example', hash: HASH, size: 4e9, statusCode: 4, status: 'Ready' } } });
      }
      if (url.pathname === '/v4/magnet/files') {
        return Response.json({ status: 'success', data: { magnets: [{ id: '77', files: [
          { n: 'Example', e: [{ n: 'Example.Film.1080p.mkv', s: 4e9, l: 'https://alldebrid.com/f/main' }, { n: 'sample.mkv', s: 1e7, l: 'https://alldebrid.com/f/sample' }] },
        ] }] } });
      }
      if (url.pathname === '/v4/link/unlock') {
        expect(form.get('link')).toBe('https://alldebrid.com/f/main');
        return Response.json({ status: 'success', data: { link: 'https://cdn.ad.test/main.mkv' } });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const provider = ad();
    expect(await provider.add(source)).toMatchObject({ id: '77', queued: false });
    const item = await provider.getById('torrent', '77');
    expect(item?.files?.map((file) => file.name)).toEqual(['Example/Example.Film.1080p.mkv', 'Example/sample.mkv']);
    await expect(provider.getPlayback(item!, '0', {})).resolves.toMatchObject({ url: 'https://cdn.ad.test/main.mkv', format: 'direct' });
  });

  it('explains that AllDebrid blocks server IPs', async () => {
    mockFetch(() => Response.json({ status: 'error', error: { code: 'MAGNET_NO_SERVER', message: 'Server are not allowed' } }));
    await expect(ad().add(source)).rejects.toThrow('blocks requests from server/datacenter IPs');
  });
});

describe('Premiumize', () => {
  const pm = () => new PremiumizeProvider({ ...base, PREMIUMIZE_API_KEY: 'pm-token' } as AppBindings);

  it('plays cached releases straight from the cache without creating a transfer', async () => {
    const paths: string[] = [];
    mockFetch(async (url) => {
      paths.push(url.pathname);
      if (url.pathname === '/api/cache/check') return Response.json({ status: 'success', response: [true] });
      if (url.pathname === '/api/transfer/directdl') {
        return Response.json({ status: 'success', content: [
          { path: 'Example/sample.mkv', size: 1e7, link: 'https://cdn.pm.test/sample.mkv' },
          { path: 'Example/Example.Film.1080p.mkv', size: 4e9, link: 'https://cdn.pm.test/main.mkv' },
        ] });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const provider = pm();
    expect(await provider.checkCached('torrent', [HASH.toUpperCase()])).toEqual(new Set([HASH]));
    const added = await provider.add(source);
    expect(added.id).toBe(`cache-${HASH}`);
    const item = await provider.getById('torrent', added.id);
    expect(item).toMatchObject({ ready: true, files: [{ id: '0' }, { id: '1' }] });
    await expect(provider.getPlayback(item!, '1', {})).resolves.toMatchObject({ url: 'https://cdn.pm.test/main.mkv' });
    expect(paths).not.toContain('/api/transfer/create');
  });

  it('creates a transfer for uncached releases and reports its progress', async () => {
    mockFetch(async (url) => {
      if (url.pathname === '/api/cache/check') return Response.json({ status: 'success', response: [false] });
      if (url.pathname === '/api/transfer/create') return Response.json({ status: 'success', id: 'T1', name: 'Example' });
      if (url.pathname === '/api/transfer/list') {
        return Response.json({ status: 'success', transfers: [{ id: 'T1', name: 'Example', status: 'running', progress: 0.4, message: 'Downloading' }] });
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const provider = pm();
    expect(await provider.add(source)).toMatchObject({ id: 'T1' });
    await expect(provider.getById('torrent', 'T1', { hash: HASH })).resolves.toMatchObject({ ready: false, progress: 0.4, state: 'Downloading' });
  });
});
