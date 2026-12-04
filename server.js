#!/usr/bin/env node
'use strict';

/*
 * LAN screen streaming server.
 *
 * - Serves the broadcaster page (/broadcast) and the viewer page (/).
 * - Relays WebRTC signaling between the broadcaster and the viewers
 *   (Server-Sent Events down, HTTP POST up). No npm dependencies.
 * - Video never passes through this server: it goes peer-to-peer
 *   from the broadcasting browser to each viewer over the LAN.
 * - OBS can stream instead (WHIP to /whip). That stream goes to MediaMTX,
 *   which sends it to the viewers (WHEP via /whep). This server checks the
 *   stream key and tells viewers which stream is live.
 * - Listens on HTTP (viewers) and HTTPS (broadcaster on another PC:
 *   browsers only allow screen capture on localhost or HTTPS).
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const PORT = Number(process.env.PORT) || 8080;
const HTTPS_PORT = process.env.HTTPS_PORT === undefined ? 8443 : Number(process.env.HTTPS_PORT);
const HOST = process.env.HOST || '0.0.0.0';
const STREAM_KEY = process.env.STREAM_KEY || '';
const ALLOW_REMOTE_BROADCAST = process.env.ALLOW_REMOTE_BROADCAST === '1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const TLS_CERT = process.env.TLS_CERT || path.join(DATA_DIR, 'certs', 'cert.pem');
const TLS_KEY = process.env.TLS_KEY || path.join(DATA_DIR, 'certs', 'key.pem');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 256 * 1024;
// MediaMTX (OBS streaming). Empty = OBS streaming off.
const MEDIA_URL = (process.env.MEDIA_URL || '').replace(/\/+$/, '');
const MEDIA_API = (process.env.MEDIA_API || '').replace(/\/+$/, '');
const MEDIA_PATH = 'live';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

/** id -> { id, token, role, res, ip, localIp, heartbeat } */
const clients = new Map();
let broadcasterId = null;
let httpsEnabled = false;
let obsLive = false;

// ---------- helpers ----------

function cleanIp(addr) {
  if (!addr) return '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function isLoopback(addr) {
  const a = cleanIp(addr);
  return a === '::1' || a.startsWith('127.');
}

// Virtual adapters (Docker, VMs, VPN bridges) are not useful addresses for viewers.
const VIRTUAL_IFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|cni|flannel|podman|lxc|lxd|zt|utun|bridge)/i;

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_IFACE.test(name)) continue;
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  // Typical home/office LAN ranges first.
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

function send(client, event, data) {
  if (!client || client.res.writableEnded) return;
  client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function viewers() {
  return [...clients.values()].filter((c) => c.role === 'viewer');
}

function broadcaster() {
  return broadcasterId ? clients.get(broadcasterId) : null;
}

/** Which stream viewers should play: the browser broadcaster wins over OBS. */
function liveSource() {
  return broadcaster() ? 'browser' : obsLive ? 'obs' : null;
}

/** Tells a viewer what is live now (and the broadcaster about the viewer). */
function introduce(v) {
  const source = liveSource();
  if (!source) return send(v, 'offline', {});
  send(v, 'live', { source });
  if (source === 'browser') send(broadcaster(), 'viewer-joined', { id: v.id, ip: v.ip });
}

function announceViewerCount() {
  const count = viewers().length;
  for (const c of clients.values()) send(c, 'viewers', { count });
}

function keyMatches(given) {
  if (!STREAM_KEY) return false;
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(STREAM_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Why this connection may not broadcast, or '' if it may. */
function broadcastDenied(ip, key) {
  if (isLoopback(ip) || ALLOW_REMOTE_BROADCAST) return '';
  if (!STREAM_KEY) {
    return 'Broadcasting from another PC is disabled. Set STREAM_KEY on the server, or broadcast from the server itself.';
  }
  return keyMatches(key) ? '' : 'Wrong stream key.';
}

/*
 * Chrome hides LAN IPs in ICE candidates behind random "<uuid>.local" mDNS
 * names. On many LANs (Windows, some routers) those names do not resolve and
 * the connection fails. We know each side's real IP from its HTTP connection,
 * so we put the real address back while relaying.
 */
const MDNS_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local/gi;

/** The address under which `sender` is reachable from `recipient`. */
function reachableIp(sender, recipient) {
  // A browser on the server machine itself shows up as 127.0.0.1; the recipient
  // reached the server (= that machine) on recipient.localIp.
  return isLoopback(sender.ip) ? recipient.localIp : sender.ip;
}

function unmaskMdns(data, ip) {
  if (!ip || isLoopback(ip) || ip.includes(':')) return data;
  const json = JSON.stringify(data);
  if (!json.match(MDNS_RE)) return data;
  return JSON.parse(json.replace(MDNS_RE, ip));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// ---------- SSE: /events?role=viewer|broadcaster[&key=...] ----------

function handleEvents(req, res, url) {
  const role = url.searchParams.get('role') === 'broadcaster' ? 'broadcaster' : 'viewer';
  const ip = cleanIp(req.socket.remoteAddress);
  const localIp = cleanIp(req.socket.localAddress);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true);

  if (role === 'broadcaster') {
    const reason = broadcastDenied(ip, url.searchParams.get('key'));
    if (reason) {
      log(`broadcaster rejected (${ip}): ${reason}`);
      res.write(`event: rejected\ndata: ${JSON.stringify({ reason })}\n\n`);
      res.end();
      return;
    }
  }

  const client = {
    id: crypto.randomBytes(6).toString('hex'),
    token: crypto.randomBytes(18).toString('hex'),
    role,
    res,
    ip,
    localIp,
    heartbeat: setInterval(() => res.write(': ping\n\n'), 15000),
  };
  clients.set(client.id, client);
  send(client, 'hello', { id: client.id, token: client.token, role, ip });

  if (role === 'broadcaster') {
    const old = broadcaster();
    if (old) {
      send(old, 'kicked', { reason: 'Another broadcaster took over.' });
      dropClient(old.id, { silent: true });
      old.res.end();
    }
    broadcasterId = client.id;
    log(`broadcaster connected (${ip})`);
    if (obsLive) log('browser broadcast takes over from OBS until it stops');
    for (const v of viewers()) introduce(v);
  } else {
    log(`viewer connected (${ip}) — ${viewers().length} watching`);
    introduce(client);
  }
  announceViewerCount();

  req.on('close', () => dropClient(client.id));
}

function dropClient(id, { silent = false } = {}) {
  const client = clients.get(id);
  if (!client) return;
  clearInterval(client.heartbeat);
  clients.delete(id);

  if (client.role === 'broadcaster' && broadcasterId === id) {
    broadcasterId = null;
    if (!silent) log('broadcaster disconnected' + (obsLive ? '; viewers go back to the OBS stream' : ''));
    if (!silent) for (const v of viewers()) introduce(v);
  } else if (client.role === 'viewer') {
    send(broadcaster(), 'viewer-left', { id });
    log(`viewer left (${client.ip}) — ${viewers().length} watching`);
  }
  announceViewerCount();
}

// ---------- POST /signal { token, to, type, data } ----------

async function handleSignal(req, res) {
  let msg;
  try {
    msg = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: 'bad request' });
  }
  const from = [...clients.values()].find((c) => c.token === msg.token);
  if (!from) return json(res, 401, { error: 'unknown client' });

  const type = String(msg.type || '');

  if (from.role === 'viewer') {
    const b = broadcaster();
    if (!b) return json(res, 409, { error: 'not live' });
    if (type === 'rejoin') {
      send(b, 'viewer-joined', { id: from.id, ip: from.ip });
      return json(res, 200, { ok: true });
    }
    if (type !== 'answer' && type !== 'candidate') return json(res, 400, { error: 'bad type' });
    send(b, 'signal', { from: from.id, type, data: unmaskMdns(msg.data, reachableIp(from, b)) });
    return json(res, 200, { ok: true });
  }

  // broadcaster -> one viewer
  const to = clients.get(String(msg.to || ''));
  if (!to || to.role !== 'viewer') return json(res, 404, { error: 'no such viewer' });
  if (type !== 'offer' && type !== 'candidate') return json(res, 400, { error: 'bad type' });
  send(to, 'signal', { from: from.id, type, data: unmaskMdns(msg.data, reachableIp(from, to)) });
  return json(res, 200, { ok: true });
}

// ---------- OBS: /whip (OBS) and /whep (viewers), proxied to MediaMTX ----------

async function handleMedia(req, res, url, kind) {
  if (!MEDIA_URL) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('OBS streaming is not set up on this server (MEDIA_URL is empty).');
  }
  const ip = cleanIp(req.socket.remoteAddress);
  const sub = url.pathname.slice(kind.length + 1); // '' or '/<session>'
  if (sub && !/^\/[\w-]+$/.test(sub)) {
    res.writeHead(404);
    return res.end();
  }

  // Only a new OBS session needs the key; later requests name a secret session id.
  if (kind === 'whip' && req.method === 'POST') {
    const auth = String(req.headers.authorization || '');
    const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : url.searchParams.get('key');
    const reason = broadcastDenied(ip, key);
    if (reason) {
      log(`OBS rejected (${ip}): ${reason}${key ? '' : ' (no Bearer token set in OBS)'}`);
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      return res.end(reason);
    }
  }

  let body;
  if (req.method === 'POST' || req.method === 'PATCH') {
    body = await readBody(req);
    // Chrome hides its LAN IP behind mDNS names that MediaMTX can't resolve.
    if (req.method === 'POST' && !isLoopback(ip) && !ip.includes(':')) body = body.replace(MDNS_RE, ip);
  }
  const headers = {};
  for (const h of ['content-type', 'if-match']) if (req.headers[h]) headers[h] = req.headers[h];

  let r;
  try {
    r = await fetch(`${MEDIA_URL}/${MEDIA_PATH}/${kind}${sub}`, {
      method: req.method, headers, body, signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    log(`media server not reachable (${err.cause?.code || err.message}); is the "media" container running?`);
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    return res.end('The media server is not running.');
  }
  const text = await r.text();
  if (kind === 'whip' && req.method === 'POST') {
    log(r.ok ? `OBS connected (${ip})` : `OBS connection failed (${ip}): media server said ${r.status} ${text.slice(0, 200)}`);
  } else if (kind === 'whep' && req.method === 'POST' && !r.ok) {
    log(`viewer ${ip}: could not join the OBS stream: media server said ${r.status} ${text.slice(0, 200)}`);
  }

  const out = { 'Cache-Control': 'no-store' };
  for (const h of ['content-type', 'etag', 'link', 'accept-patch']) {
    const v = r.headers.get(h);
    if (v) out[h] = v;
  }
  const loc = r.headers.get('location');
  if (loc) out.location = `/${kind}/${loc.split('?')[0].split('/').pop()}`;
  res.writeHead(r.status, out);
  res.end(text);
}

/** Polls MediaMTX: is OBS publishing? Tells viewers when that changes. */
async function pollObs() {
  let info = null;
  try {
    const r = await fetch(`${MEDIA_API}/v3/paths/get/${MEDIA_PATH}`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) info = await r.json();
  } catch { /* media server down: treat as not live */ }
  const ready = !!info?.ready;
  if (ready === obsLive) return;
  obsLive = ready;
  if (ready) {
    const tracks = (info.tracks || []).map((t) => (typeof t === 'string' ? t : t.codec || '?'));
    const audio = tracks.some((t) => /opus|g711|g722|pcm|aac|mpeg-?4 ?audio/i.test(t));
    log(`OBS stream is live: ${tracks.join(' + ') || 'no tracks'}${audio ? '' : ' (NO SOUND: add an audio source in OBS)'}` +
      (broadcaster() ? '; viewers stay on the browser broadcast until it stops' : ''));
  } else {
    log('OBS stream stopped');
  }
  if (!broadcaster()) for (const v of viewers()) introduce(v);
}

// ---------- POST /api/diag { role, msg }: browser-side events into the server log ----------

const diagBudget = new Map(); // ip -> { count, since }

async function handleDiag(req, res) {
  const ip = cleanIp(req.socket.remoteAddress);
  const now = Date.now();
  const b = diagBudget.get(ip) || { count: 0, since: now };
  if (now - b.since > 10000) Object.assign(b, { count: 0, since: now });
  b.count++;
  diagBudget.set(ip, b);
  if (b.count > 30) return json(res, 429, { error: 'slow down' });

  let msg;
  try {
    msg = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: 'bad request' });
  }
  const role = msg.role === 'broadcaster' ? 'broadcaster' : 'viewer';
  // eslint-disable-next-line no-control-regex
  const text = String(msg.msg || '').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 500);
  if (text) log(`  ${role} ${ip}: ${text}`);
  return json(res, 200, { ok: true });
}

// ---------- static files ----------

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  else if (pathname === '/broadcast') pathname = '/broadcast.html';

  const file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

// ---------- request handler (shared by HTTP and HTTPS) ----------

function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const secure = !!req.socket.encrypted;

  if (req.method === 'GET' && url.pathname === '/events') return handleEvents(req, res, url);
  if (req.method === 'POST' && url.pathname === '/signal') {
    return handleSignal(req, res).catch(() => json(res, 500, { error: 'server error' }));
  }
  if (req.method === 'POST' && url.pathname === '/api/diag') {
    return handleDiag(req, res).catch(() => json(res, 500, { error: 'server error' }));
  }
  for (const kind of ['whip', 'whep']) {
    if (url.pathname === '/' + kind || url.pathname.startsWith(`/${kind}/`)) {
      return handleMedia(req, res, url, kind).catch((err) => {
        log(`${kind} error: ${err.message}`);
        if (!res.headersSent) json(res, 500, { error: 'server error' });
      });
    }
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    const ips = lanAddresses();
    return json(res, 200, {
      live: !!liveSource(),
      source: liveSource(),
      obs: MEDIA_URL ? { live: obsLive, whip: ips.map((ip) => `http://${ip}:${PORT}/whip`) } : null,
      viewers: viewers().length,
      urls: ips.map((ip) => `http://${ip}:${PORT}`),
      httpsPort: httpsEnabled ? HTTPS_PORT : null,
      remoteBroadcast: ALLOW_REMOTE_BROADCAST ? 'open' : STREAM_KEY ? 'key' : 'off',
    });
  }

  // Screen capture needs HTTPS when the broadcaster is not on this machine.
  if (
    req.method === 'GET' && url.pathname === '/broadcast' && !secure && httpsEnabled &&
    !isLoopback(req.socket.remoteAddress)
  ) {
    const host = (req.headers.host || 'localhost').replace(/:\d+$/, '');
    res.writeHead(302, { Location: `https://${host}:${HTTPS_PORT}/broadcast` });
    return res.end();
  }

  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
  res.writeHead(405);
  res.end();
}

// ---------- TLS ----------

/** Loads the TLS cert, generating a self-signed one with openssl on first start. */
function loadTls() {
  if (!HTTPS_PORT) return null;
  try {
    if (!fs.existsSync(TLS_CERT) || !fs.existsSync(TLS_KEY)) {
      fs.mkdirSync(path.dirname(TLS_CERT), { recursive: true });
      const san = ['DNS:localhost', 'IP:127.0.0.1', ...lanAddresses().map((ip) => 'IP:' + ip)].join(',');
      const base = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
        '-keyout', TLS_KEY, '-out', TLS_CERT, '-subj', '/CN=LAN Screen Stream'];
      try {
        execFileSync('openssl', [...base, '-addext', `subjectAltName=${san}`], { stdio: 'pipe' });
      } catch {
        execFileSync('openssl', base, { stdio: 'pipe' }); // old openssl without -addext
      }
      log(`generated a self-signed certificate in ${path.dirname(TLS_CERT)}`);
    }
    return { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) };
  } catch (err) {
    console.warn(
      `HTTPS disabled: no certificate and could not create one (${err.code || err.message}).\n` +
      '  Install openssl, or set TLS_CERT and TLS_KEY. Only this PC can broadcast without HTTPS.',
    );
    return null;
  }
}

// ---------- startup ----------

function log(line) {
  const t = new Date().toLocaleTimeString();
  console.log(`[${t}] ${line}`);
}

function openBrowser(url) {
  const cmd =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] :
    process.platform === 'darwin' ? ['open', [url]] :
    ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).unref();
  } catch { /* ignore */ }
}

function listen(server, port, label) {
  return new Promise((resolve) => {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`${label} port ${port} is already in use. Pick another one (${label === 'HTTP' ? 'PORT' : 'HTTPS_PORT'}=...).`);
      } else {
        console.error(err);
      }
      process.exit(1);
    });
    server.listen(port, HOST, resolve);
  });
}

async function main() {
  const servers = [http.createServer(handler)];
  await listen(servers[0], PORT, 'HTTP');

  const tls = loadTls();
  if (tls) {
    servers.push(https.createServer(tls, handler));
    await listen(servers[1], HTTPS_PORT, 'HTTPS');
    httpsEnabled = true;
  }

  const ips = lanAddresses();
  const first = ips[0] || '<server-ip>';
  console.log('');
  console.log('  LAN Screen Stream is running');
  console.log('');
  console.log('  Watch (any PC on the LAN):');
  for (const ip of ips.length ? ips : ['<server-ip>']) console.log(`      http://${ip}:${PORT}`);
  console.log('');
  console.log('  Broadcast:');
  console.log(`      from this machine:  http://localhost:${PORT}/broadcast`);
  if (httpsEnabled) {
    const how = ALLOW_REMOTE_BROADCAST ? 'no key needed' : STREAM_KEY ? 'needs the stream key' : 'disabled until STREAM_KEY is set';
    console.log(`      from another PC:    https://${first}:${HTTPS_PORT}/broadcast  (${how})`);
  }
  if (MEDIA_URL) {
    console.log('  OBS (Settings › Stream › Service: WHIP, Bearer token: the stream key):');
    console.log(`      http://${first}:${PORT}/whip`);
    setInterval(pollObs, 1000);
    pollObs();
  }
  console.log('');
  if (process.argv.includes('--open')) openBrowser(`http://localhost:${PORT}/broadcast`);

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      for (const c of clients.values()) c.res.end();
      for (const s of servers) s.close();
      process.exit(0);
    });
  }
}

main();
