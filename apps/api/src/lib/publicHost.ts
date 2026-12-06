/**
 * Whether a URL points at a public internet host, for fetches whose target comes from third
 * parties (live TV addons, their playlists and redirects). On Cloudflare a Worker can't reach
 * private networks anyway; on the Docker self-host it can, so these must not reach the LAN,
 * loopback, cloud metadata, or Docker service names such as `http://jellyfin:8096`.
 *
 * Hostnames are checked as written; a public name that resolves to a private address
 * (DNS rebinding) isn't caught here, since Workers have no DNS lookup API.
 */
export function isPublicHttpUrl(url: URL): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[')) return isPublicIpv6(host.slice(1, -1));
  // The URL parser normalizes IPv4 forms like 0x7f.1 and 2130706433 to dotted decimal.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPublicIpv4(host);
  // Single-label names (Docker services, "localhost") and reserved suffixes are local.
  if (!host.includes('.')) return false;
  return !/\.(?:localhost|local|internal|lan|home|arpa)$/.test(host);
}

function isPublicIpv4(host: string): boolean {
  const [a, b] = host.split('.').map(Number) as [number, number, number, number];
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // IETF reserved, incl. 192.0.0.0/24 and 192.0.2.0/24
    (a === 198 && (b === 18 || b === 19)) // benchmarking
  );
}

function isPublicIpv6(host: string): boolean {
  if (host === '::' || host === '::1') return false;
  // IPv4-mapped (::ffff:a.b.c.d, which the URL parser writes as ::ffff:xxxx:xxxx).
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const hi = Number.parseInt(mapped[1]!, 16);
    const lo = Number.parseInt(mapped[2]!, 16);
    return isPublicIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = Number.parseInt(host.split(':')[0] || '0', 16);
  return !(
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 || // multicast
    host.startsWith('64:ff9b:') || // NAT64, which can embed private IPv4
    first === 0 // other ::/16 forms (IPv4-compatible, unspecified)
  );
}
