import { $, browserSummary, connectSignaling, describeError, formatBitrate, report } from './common.js';

const ui = {
  player: $('#player'),
  video: $('#video'),
  overlay: $('#overlay'),
  overlayText: $('#overlayText'),
  spinner: $('#spinner'),
  stats: $('#stats'),
  controls: $('#controls'),
  live: $('#liveBadge'),
  viewerCount: $('#viewerCount'),
  sound: $('#sound'),
  mute: $('#muteBtn'),
  muteLabel: $('#muteLabel'),
  volume: $('#volume'),
  volDown: $('#volDown'),
  volUp: $('#volUp'),
  volOut: $('#volOut'),
  noSound: $('#noSound'),
  statsBtn: $('#statsBtn'),
  fsBtn: $('#fsBtn'),
};

const state = {
  signaling: null,
  pc: null,
  broadcasterId: null,
  pending: [],
  live: false,
  source: null, // 'browser' (peer-to-peer from the broadcast page) or 'obs' (MediaMTX)
  whepUrl: null,
  ownStream: null,
  retryTimer: null,
  reportTimer: null,
  prevStats: null,
};

// Sound choices are remembered between visits.
const prefs = {
  volume: clampVolume(Number(localStorage.getItem('lanStream.volume') ?? 1)),
  muted: localStorage.getItem('lanStream.muted') !== '0',
};
ui.video.volume = prefs.volume;

// ---------- signaling ----------

state.signaling = connectSignaling('viewer', {
  hello() {
    resetPeer();
    showOverlay('Waiting for the stream…');
  },
  live({ source } = {}) {
    state.live = true;
    state.source = source || 'browser';
    setBadge('connecting');
    showOverlay('Connecting to stream…');
    if (state.source === 'obs') startWhep();
    else resetPeer(); // the broadcaster sends an offer
  },
  offline() {
    state.live = false;
    state.source = null;
    resetPeer();
    setBadge('offline');
    showOverlay('The stream is offline. This page will start playing as soon as it goes live.', false);
  },
  viewers({ count }) {
    ui.viewerCount.textContent = count === 1 ? '1 viewer' : `${count} viewers`;
  },
  disconnected() {
    resetPeer();
    setBadge('offline');
    showOverlay('Lost connection to the server. Retrying…');
  },
  signal: onSignal,
});

async function onSignal({ from, type, data }) {
  try {
    if (type === 'offer') {
      resetPeer();
      state.broadcasterId = from;
      const pc = createPeer();
      await pc.setRemoteDescription(data);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      state.signaling.post(from, 'answer', pc.localDescription.toJSON());
      for (const c of state.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
    } else if (type === 'candidate' && data) {
      if (state.pc?.remoteDescription) await state.pc.addIceCandidate(data).catch(() => {});
      else state.pending.push(data);
    }
  } catch (err) {
    console.error('signal error', err);
    scheduleRejoin();
  }
}

function createPeer() {
  const pc = new RTCPeerConnection({ iceServers: [] });
  state.pc = pc;

  pc.ontrack = (e) => {
    // Ask for the smallest possible playout buffer: this is a live game, not a movie.
    try {
      if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0;
      else if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
    } catch { /* not supported */ }

    // Keep video and sound in one stream even when the sender doesn't group them.
    let stream = e.streams[0];
    if (!stream) {
      stream = state.ownStream ||= new MediaStream();
      stream.addTrack(e.track);
    }
    if (ui.video.srcObject !== stream) ui.video.srcObject = stream;
    play();
  };

  pc.onicecandidate = (e) => {
    if (e.candidate && state.broadcasterId) {
      state.signaling.post(state.broadcasterId, 'candidate', e.candidate.toJSON());
    }
  };

  pc.onconnectionstatechange = () => {
    if (state.pc !== pc) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      setBadge('live');
      hideOverlay();
      clearTimeout(state.reportTimer);
      state.reportTimer = setTimeout(reportAudio, 5000);
    } else if (st === 'disconnected') {
      setBadge('connecting');
      showOverlay('Connection interrupted…');
    } else if (st === 'failed') {
      showOverlay('Could not connect. Retrying…');
      scheduleRejoin();
    }
  };
  return pc;
}

function resetPeer() {
  clearTimeout(state.retryTimer);
  state.pending = [];
  state.prevStats = null;
  state.ownStream = null;
  if (state.whepUrl) {
    fetch(state.whepUrl, { method: 'DELETE', keepalive: true }).catch(() => {});
    state.whepUrl = null;
  }
  if (state.pc) {
    state.pc.onconnectionstatechange = null;
    state.pc.close();
    state.pc = null;
  }
  ui.video.srcObject = null;
  updateAudioUi();
}

function scheduleRejoin() {
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => {
    if (!state.live) return;
    if (state.source === 'obs') startWhep();
    else state.signaling.post(null, 'rejoin', null);
  }, 2000);
}

/** Plays the OBS stream: one WHEP request to the server, which passes it to MediaMTX. */
async function startWhep() {
  resetPeer();
  state.broadcasterId = null;
  const pc = createPeer();
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  try {
    await pc.setLocalDescription(await pc.createOffer());
    await iceGathered(pc);
    if (state.pc !== pc) return;
    const res = await fetch('/whep', {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: pc.localDescription.sdp,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`server said ${res.status} ${text.slice(0, 120)}`);
    const where = res.headers.get('Location');
    if (state.pc !== pc) {
      if (where) fetch(where, { method: 'DELETE', keepalive: true }).catch(() => {});
      return;
    }
    state.whepUrl = where;
    await pc.setRemoteDescription({ type: 'answer', sdp: text });
  } catch (err) {
    if (state.pc !== pc) return;
    report('viewer', `could not join the OBS stream: ${describeError(err)}`);
    showOverlay('Could not connect. Retrying…');
    scheduleRejoin();
  }
}

function iceGathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (pc.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(resolve, 1500); // LAN addresses come first; don't wait for more
    pc.addEventListener('icegatheringstatechange', done);
  });
}

// ---------- playback ----------

async function play() {
  // Start with sound if this viewer had it on last time. Browsers may refuse sound
  // before the first click on the page; then play muted and show Unmute.
  ui.video.muted = !(hasAudio() && !prefs.muted);
  try {
    await ui.video.play();
  } catch (err) {
    if (err.name === 'AbortError') return; // a newer stream replaced this one
    if (err.name === 'NotAllowedError' && !ui.video.muted) {
      ui.video.muted = true;
      try {
        await ui.video.play();
        updateAudioUi();
        return;
      } catch (err2) {
        err = err2;
      }
    }
    report('viewer', `play() failed: ${describeError(err)}`);
    // Autoplay blocked even when muted (rare). Wait for a click.
    showOverlay('Click to start watching', false);
    ui.overlay.addEventListener('click', () => { hideOverlay(); play(); }, { once: true });
  }
  updateAudioUi();
}

// ---------- sound controls ----------

function hasAudio() {
  return !!ui.video.srcObject?.getAudioTracks().length;
}

function clampVolume(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, Math.round(v * 100) / 100)) : 1;
}

function updateAudioUi() {
  const has = hasAudio();
  ui.sound.hidden = !has;
  ui.noSound.hidden = has || !ui.video.srcObject;
  const silent = ui.video.muted || ui.video.volume === 0;
  ui.mute.setAttribute('aria-pressed', String(silent));
  ui.mute.title = ui.video.muted ? 'Unmute (M)' : 'Mute (M)';
  ui.muteLabel.hidden = !ui.video.muted;
  const pct = Math.round(ui.video.volume * 100);
  ui.volume.value = pct;
  ui.volOut.textContent = ui.video.muted ? 'muted' : `${pct}%`;
}

function setMuted(muted) {
  if (!hasAudio()) return;
  prefs.muted = muted;
  localStorage.setItem('lanStream.muted', muted ? '1' : '0');
  ui.video.muted = muted;
  if (!muted) {
    if (ui.video.volume === 0) setVolume(0.5);
    ui.video.play().catch(() => {});
    setTimeout(reportAudio, 3000);
  }
  updateAudioUi();
}

function setVolume(v) {
  v = clampVolume(v);
  ui.video.volume = v;
  prefs.volume = v;
  localStorage.setItem('lanStream.volume', String(v));
  if (v > 0 && ui.video.muted) setMuted(false);
  else updateAudioUi();
}

const step = (d) => setVolume(ui.video.volume + d);
ui.mute.addEventListener('click', () => setMuted(!ui.video.muted));
ui.volDown.addEventListener('click', () => step(-0.1));
ui.volUp.addEventListener('click', () => step(0.1));
ui.volume.addEventListener('input', () => setVolume(Number(ui.volume.value) / 100));
ui.sound.addEventListener('wheel', (e) => {
  e.preventDefault();
  step(e.deltaY < 0 ? 0.05 : -0.05);
}, { passive: false });

/** Tells the server log what this viewer receives, to find where sound gets lost. */
async function reportAudio() {
  if (!state.pc || state.pc.connectionState !== 'connected') return;
  const tracks = ui.video.srcObject?.getTracks().map((t) => t.kind).join('+') || 'nothing';
  const stats = await state.pc.getStats().catch(() => null);
  let a;
  stats?.forEach((x) => {
    if (x.type === 'inbound-rtp' && x.kind === 'audio') a = x;
  });
  const sound = a
    ? `received ${a.bytesReceived} bytes, level ${a.audioLevel != null ? a.audioLevel.toFixed(3) : '?'}`
    : 'not received';
  const player = ui.video.muted ? 'MUTED (Unmute not clicked yet)' : `unmuted, volume ${ui.video.volume}`;
  report('viewer', `${browserSummary()}: ${state.source === 'obs' ? 'OBS stream' : 'browser stream'}, playing ${tracks}; sound ${sound}; player ${player}${ui.video.paused ? ', PAUSED' : ''}`);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else ui.player.requestFullscreen?.().catch(() => ui.video.webkitEnterFullscreen?.());
}

ui.fsBtn.addEventListener('click', toggleFullscreen);
ui.video.addEventListener('dblclick', toggleFullscreen);
ui.statsBtn.addEventListener('click', () => (ui.stats.hidden = !ui.stats.hidden));

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'f' || e.key === 'F') toggleFullscreen();
  if (e.key === 's' || e.key === 'S') ui.stats.hidden = !ui.stats.hidden;
  if (e.key === 'm' || e.key === 'M') setMuted(!ui.video.muted);
  if (e.key === 'ArrowUp') { e.preventDefault(); step(0.1); }
  if (e.key === 'ArrowDown') { e.preventDefault(); step(-0.1); }
});

// Hide controls and cursor when the mouse is idle.
let idleTimer = 0;
function wake() {
  ui.player.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => ui.player.classList.add('idle'), 2500);
}
for (const ev of ['mousemove', 'mousedown', 'touchstart', 'keydown']) document.addEventListener(ev, wake, { passive: true });
wake();

// ---------- overlay / badge ----------

function showOverlay(text, spinning = true) {
  ui.overlayText.textContent = text;
  ui.spinner.hidden = !spinning;
  ui.overlay.hidden = false;
}

function hideOverlay() {
  ui.overlay.hidden = true;
}

function setBadge(kind) {
  ui.live.dataset.kind = kind;
  ui.live.textContent = { live: 'LIVE', connecting: 'CONNECTING', offline: 'OFFLINE' }[kind];
}

// ---------- stats ----------

setInterval(async () => {
  if (ui.stats.hidden || !state.pc || state.pc.connectionState !== 'connected') return;
  const report = await state.pc.getStats().catch(() => null);
  if (!report) return;
  let v, pair;
  const codecs = {};
  report.forEach((r) => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') v = r;
    if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
    if (r.type === 'codec') codecs[r.id] = r.mimeType;
  });
  if (!v) return;
  const prev = state.prevStats;
  const bps = prev ? ((v.bytesReceived - prev.bytesReceived) * 8 * 1000) / (v.timestamp - prev.timestamp) : 0;
  const lost = prev ? v.packetsLost - prev.packetsLost : 0;
  state.prevStats = { bytesReceived: v.bytesReceived, packetsLost: v.packetsLost, timestamp: v.timestamp };
  const buffer = v.jitterBufferEmittedCount ? (v.jitterBufferDelay / v.jitterBufferEmittedCount) * 1000 : NaN;
  const rtt = pair?.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : NaN;

  ui.stats.textContent = [
    `resolution  ${v.frameWidth || '?'}×${v.frameHeight || '?'}`,
    `fps         ${v.framesPerSecond ?? '?'}`,
    `bitrate     ${formatBitrate(bps)}`,
    `codec       ${(codecs[v.codecId] || '?').replace('video/', '')}${v.decoderImplementation ? ' · ' + v.decoderImplementation : ''}`,
    `buffer      ${Number.isFinite(buffer) ? buffer.toFixed(0) + ' ms' : '?'}`,
    `network rtt ${Number.isFinite(rtt) ? rtt.toFixed(1) + ' ms' : '?'}`,
    `lost / s    ${lost}`,
    `dropped     ${v.framesDropped ?? 0} frames total`,
  ].join('\n');
}, 1000);

// For debugging from the browser console.
window.lanStream = state;
