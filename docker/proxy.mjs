// Front door for the Docker self-host. `wrangler dev` trusts any CF-Connecting-IP header a client
// sends (it only fills it in when missing), and with --test-scheduled it lets anyone trigger the
// debrid cleanup at /__scheduled. This proxy owns the public port instead: it sets CF-Connecting-IP
// from the real connection (or from CLIENT_IP_HEADER, set by your reverse proxy) so sign-in rate
// limits can't be bypassed, and refuses wrangler's internal routes. The Worker listens on loopback only.
import http from 'node:http';
import net from 'node:net';

const listenPort = Number(process.env.PORT || 8787);
const upstreamPort = Number(process.env.UPSTREAM_PORT || 8788);
const clientIpHeader = process.env.CLIENT_IP_HEADER?.trim().toLowerCase() || '';
const INTERNAL_PATH = /^\/(?:__scheduled|cdn-cgi)(?:[/?]|$)/i;

/** Strip the IPv4-mapped IPv6 prefix Node reports for IPv4 clients. */
function plainIp(address) {
  return address?.startsWith('::ffff:') ? address.slice(7) : address || 'unknown';
}

function clientIp(req) {
  if (clientIpHeader) {
    const raw = req.headers[clientIpHeader];
    const value = Array.isArray(raw) ? raw[raw.length - 1] : raw;
    // X-Forwarded-For lists every hop; the last entry is the one your own proxy added.
    const candidate = value?.split(',').at(-1)?.trim();
    if (candidate && net.isIP(candidate)) return candidate;
  }
  return plainIp(req.socket.remoteAddress);
}

const server = http.createServer((req, res) => {
  let path = req.url || '/';
  try {
    // Decode first so encoded forms like /%5F%5Fscheduled can't slip past the check.
    path = decodeURIComponent(new URL(path, 'http://arrflix.invalid').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (INTERNAL_PATH.test(path)) {
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Not found.","code":"NOT_FOUND"}');
    return;
  }

  const headers = { ...req.headers, 'cf-connecting-ip': clientIp(req) };
  const upstream = http.request(
    { host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.rawHeaders);
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(res.headersSent ? undefined : '{"error":"Arrflix is starting. Try again shortly.","code":"UNAVAILABLE"}');
  });
  // Stop the upstream request (e.g. a video stream) when the viewer goes away.
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});

server.listen(listenPort, '0.0.0.0', () => {
  console.log(`Arrflix listening on :${listenPort}${clientIpHeader ? ` (client IP from ${clientIpHeader})` : ''}`);
});
