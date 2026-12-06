import { describe, expect, it } from 'vitest';
import { isPublicHttpUrl } from '../src/lib/publicHost';

const check = (url: string) => isPublicHttpUrl(new URL(url));

describe('isPublicHttpUrl', () => {
  it('allows public hosts and addresses', () => {
    for (const url of ['https://cdn.example.com/a.m3u8', 'http://181.119.215.61:8000/live', 'https://[2606:4700::1111]/', 'http://172.32.0.1/', 'http://100.128.0.1/']) {
      expect(check(url), url).toBe(true);
    }
  });

  it('blocks loopback, private, link-local and local names in every spelling', () => {
    for (const url of [
      'http://localhost:8787/', 'http://app.localhost/', 'http://jellyfin:8096/', 'http://nas.local/', 'http://router.lan/',
      'http://127.0.0.1/', 'http://127.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://0.0.0.0/',
      'http://10.0.0.5/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.1.1/', 'http://169.254.169.254/',
      'http://100.64.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:c0a8:101]/', 'http://[fd00::1]/',
      'http://[fe80::1]/', 'http://[64:ff9b::a00:1]/', 'http://metadata.google.internal/', 'http://localhost./',
    ]) {
      expect(check(url), url).toBe(false);
    }
  });

  it('rejects non-HTTP schemes', () => {
    expect(check('file:///etc/passwd')).toBe(false);
    expect(check('ftp://cdn.example.com/')).toBe(false);
  });
});
