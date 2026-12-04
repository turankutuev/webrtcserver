// Shared helpers for the broadcaster and viewer pages.

export const $ = (sel, root = document) => root.querySelector(sel);

/** Opens the signaling channel. Returns { es, post(to, type, data), token() }. */
export function connectSignaling(role, handlers, params = {}) {
  let token = null;
  const qs = new URLSearchParams({ role, ...params });
  const es = new EventSource(`/events?${qs}`);

  es.addEventListener('hello', (e) => {
    const msg = JSON.parse(e.data);
    token = msg.token;
    handlers.hello?.(msg);
  });

  for (const name of ['rejected', 'kicked', 'live', 'offline', 'viewers', 'viewer-joined', 'viewer-left', 'signal']) {
    es.addEventListener(name, (e) => handlers[name]?.(JSON.parse(e.data)));
  }

  es.onerror = () => handlers.disconnected?.();

  async function post(to, type, data) {
    if (!token) return;
    try {
      await fetch('/signal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, to, type, data }),
      });
    } catch {
      /* server unreachable; EventSource will reconnect */
    }
  }

  return { es, post, close: () => es.close() };
}

export function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  if (bps >= 1e6) return (bps / 1e6).toFixed(1) + ' Mbps';
  return Math.round(bps / 1e3) + ' kbps';
}

/** Moves the preferred codec to the front of a transceiver's codec list. */
export function preferCodec(transceiver, mime) {
  if (!mime || !transceiver.setCodecPreferences) return;
  const caps = RTCRtpReceiver.getCapabilities?.('video') || RTCRtpSender.getCapabilities?.('video');
  if (!caps) return;
  const want = caps.codecs.filter((c) => c.mimeType.toLowerCase() === mime.toLowerCase());
  if (!want.length) return;
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== mime.toLowerCase());
  try {
    transceiver.setCodecPreferences([...want, ...rest]);
  } catch (err) {
    console.warn('setCodecPreferences failed', err);
  }
}

/**
 * WebRTC normally starts around 300 kbps and ramps up over ~15 s, which is meant
 * for the internet. On a LAN we can start near the target right away (Chrome/Edge).
 */
export function lanStartBitrate(sdp, kbps) {
  const nl = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(nl);
  const pts = lines
    .map((l) => l.match(/^a=rtpmap:(\d+) (VP8|VP9|H264|H265|AV1)\//i)?.[1])
    .filter(Boolean);
  const hint = `x-google-start-bitrate=${Math.round(kbps)}`;
  const withFmtp = new Set();
  const out = lines.map((l) => {
    const m = l.match(/^a=fmtp:(\d+) (.*)$/);
    if (m && pts.includes(m[1]) && !m[2].includes('x-google-start-bitrate')) {
      withFmtp.add(m[1]);
      return `${l};${hint}`;
    }
    return l;
  });
  return out
    .flatMap((l) => {
      const pt = l.match(/^a=rtpmap:(\d+) /)?.[1];
      return pt && pts.includes(pt) && !withFmtp.has(pt) ? [l, `a=fmtp:${pt} ${hint}`] : [l];
    })
    .join(nl);
}

/** Asks for stereo, high-bitrate Opus (game audio, not a voice call). */
export function stereoOpus(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!m) return sdp;
  const pt = m[1];
  return sdp.replace(new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`), (line, params) => {
    const extra = ['stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=256000']
      .filter((p) => !params.includes(p.split('=')[0] + '='));
    return extra.length ? `a=fmtp:${pt} ${params};${extra.join(';')}` : line;
  });
}
