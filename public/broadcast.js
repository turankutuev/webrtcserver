import {
  $, browserSummary, connectSignaling, describeError, formatBitrate, lanStartBitrate, preferCodec, report, stereoOpus,
} from './common.js';

const ui = {
  preview: $('#preview'),
  previewEmpty: $('#previewEmpty'),
  status: $('#status'),
  liveDot: $('#liveDot'),
  viewerCount: $('#viewerCount'),
  rows: $('#viewerRows'),
  start: $('#startBtn'),
  stop: $('#stopBtn'),
  hint: $('#hint'),
  watchUrl: $('#watchUrl'),
  copyUrl: $('#copyUrl'),
  source: $('#source'),
  resolution: $('#resolution'),
  fps: $('#fps'),
  bitrate: $('#bitrate'),
  bitrateOut: $('#bitrateOut'),
  mode: $('#mode'),
  codec: $('#codec'),
  audioSource: $('#audioSource'),
  audioInputs: $('#audioInputs'),
  findAudio: $('#findAudio'),
  micSource: $('#micSource'),
  micInputs: $('#micInputs'),
  micNote: $('#micNote'),
  mixControls: $('#mixControls'),
  gameVol: $('#gameVol'),
  gameVolOut: $('#gameVolOut'),
  micVol: $('#micVol'),
  micVolOut: $('#micVolOut'),
  micMute: $('#micMute'),
  keyField: $('#keyField'),
  streamKey: $('#streamKey'),
};

const SETTINGS_KEY = 'lan-stream-settings';
const STREAM_KEY_KEY = 'lan-stream-key';
const IS_LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
/** Filled from /api/status: where the HTTPS broadcast page lives, if anywhere. */
let secureBroadcastUrl = '';

const state = {
  stream: null,
  signaling: null,
  /** viewerId -> { pc, ip, videoSender, pending: [], stats: {...}, prev } */
  peers: new Map(),
  statsTimer: null,
  testPattern: null,
  /** Set when sound capture failed and we fell back to video only. */
  audioError: null,
  /** Saved device choices not listed yet (names need the microphone permission): { audioSource, micSource } */
  pending: {},
  /** Game + microphone mixer: { ctx, gameGain, micGain, inputs: [tracks], micLabel } */
  mix: null,
  audioCtx: null,
  micMuted: false,
  /** True while Sound was switched to "No sound" automatically (never saved). */
  autoNoSound: false,
};

// ---------- settings ----------

function settings() {
  return {
    source: ui.source.value,
    resolution: Number(ui.resolution.value),
    fps: Number(ui.fps.value),
    bitrate: Number(ui.bitrate.value) * 1e6,
    mode: ui.mode.value,
    codec: ui.codec.value,
    audio: ui.audioSource.value, // 'system' | 'none' | 'dev:<deviceId>'
    mic: ui.micSource.value, // 'off' | 'dev:<deviceId>'
  };
}

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    for (const [k, v] of Object.entries(s)) {
      const el = ui[k];
      if (!el) continue;
      if ((el === ui.audioSource || el === ui.micSource) && ![...el.options].some((o) => o.value === v)) {
        state.pending[k] = v;
        continue;
      }
      if (el.type === 'checkbox') el.checked = !!v;
      else el.value = v;
    }
  } catch { /* ignore */ }
  ui.bitrateOut.textContent = ui.bitrate.value + ' Mbps';
  updateMixUi();
}

function saveSettings() {
  const s = {};
  for (const k of ['source', 'resolution', 'fps', 'bitrate', 'mode', 'codec', 'audioSource', 'micSource', 'gameVol', 'micVol']) {
    s[k] = ui[k].type === 'checkbox' ? ui[k].checked : ui[k].value;
  }
  if (state.autoNoSound && s.audioSource === 'none') s.audioSource = 'system';
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

function degradation(mode) {
  return mode === 'motion' ? 'maintain-framerate' : mode === 'detail' ? 'maintain-resolution' : 'balanced';
}

function scaleFor(track, targetHeight) {
  const h = track?.getSettings().height;
  if (!targetHeight || !h || h <= targetHeight) return 1;
  return h / targetHeight;
}

// ---------- capture ----------

async function capture(s) {
  state.audioError = null;
  let stream;
  if (s.source === 'test') {
    state.testPattern = makeTestPattern(s.fps);
    stream = state.testPattern.stream;
  } else {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error(
        secureBroadcastUrl
          ? `Screen capture needs HTTPS. Open ${secureBroadcastUrl} instead.`
          : 'Screen capture needs HTTPS or localhost, and HTTPS is off on this server. Run the server on this PC, or enable HTTPS on it.',
      );
    }
    stream = await captureScreen(s.fps, s.audio === 'system');
  }
  if (s.audio.startsWith('dev:')) await addInputAudio(stream, s.audio.slice(4));
  if (s.mic !== 'off') {
    if (s.mic === s.audio) state.micError = new Error('the microphone is the same device as Sound');
    else await addMic(stream, s.mic.slice(4));
  }
  return stream;
}

/** Mixes a microphone with the game sound (if any) into the stream's single audio track. */
async function addMic(stream, deviceId) {
  let mic;
  try {
    mic = await navigator.mediaDevices.getUserMedia({
      // A voice: let the browser clean it up.
      audio: { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    state.micError = err;
    report('broadcaster', `microphone failed (${describeError(err)})`);
    return;
  }
  const ctx = state.audioCtx || new AudioContext({ latencyHint: 'interactive' });
  state.audioCtx = ctx;
  const out = ctx.createMediaStreamDestination();
  out.channelCount = 2;
  const gameGain = ctx.createGain();
  const micGain = ctx.createGain();
  const game = stream.getAudioTracks()[0];
  if (game) ctx.createMediaStreamSource(new MediaStream([game])).connect(gameGain).connect(out);
  ctx.createMediaStreamSource(mic).connect(micGain).connect(out);

  const micTrack = mic.getAudioTracks()[0];
  state.mix = { ctx, gameGain, micGain, inputs: [game, micTrack].filter(Boolean), micLabel: micTrack?.label || '?' };
  applyMixLevels();
  if (game) stream.removeTrack(game);
  stream.addTrack(out.stream.getAudioTracks()[0]);
  await ctx.resume().catch(() => {});
}

function applyMixLevels() {
  ui.gameVolOut.textContent = Math.round(ui.gameVol.value * 100) + '%';
  ui.micVolOut.textContent = Math.round(ui.micVol.value * 100) + '%';
  ui.micMute.setAttribute('aria-pressed', String(state.micMuted));
  ui.micMute.textContent = state.micMuted ? 'Mic muted: click to unmute' : 'Mute mic';
  if (!state.mix) return;
  const now = state.mix.ctx.currentTime;
  // Short ramps avoid clicks when moving the sliders.
  state.mix.gameGain.gain.setTargetAtTime(Number(ui.gameVol.value), now, 0.02);
  state.mix.micGain.gain.setTargetAtTime(state.micMuted ? 0 : Number(ui.micVol.value), now, 0.02);
}

function updateMixUi() {
  ui.mixControls.hidden = ui.micSource.value === 'off';
  applyMixLevels();
}

async function captureScreen(fps, withSystemSound) {
  const options = (withAudio) => ({
    video: { frameRate: { ideal: fps, max: fps }, cursor: 'always' },
    // Plain `true`: extra audio constraints make capture fail on some Windows setups.
    audio: withAudio,
    // Chrome/Edge hints; other browsers ignore them.
    systemAudio: withAudio ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    monitorTypeSurfaces: 'include',
  });
  if (!withSystemSound) return navigator.mediaDevices.getDisplayMedia(options(false));
  try {
    return await navigator.mediaDevices.getDisplayMedia(options(true));
  } catch (err) {
    // NotAllowedError = the user cancelled the picker.
    if (err.name === 'NotAllowedError') throw err;
    // Typically "NotReadableError: Could not start audio source": Windows would not let
    // the browser record the sound output. Don't open a second picker by ourselves:
    // Chrome only allows the picker right after a click. Let the user choose.
    err.systemSoundFailed = true;
    throw err;
  }
}

/** Adds sound from an audio input (Stereo Mix, virtual cable, microphone) to the stream. */
async function addInputAudio(stream, deviceId) {
  try {
    const input = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: deviceId },
        // Game sound, not a voice call: no processing.
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
      },
    });
    for (const t of input.getAudioTracks()) stream.addTrack(t);
  } catch (err) {
    state.audioError = err;
    report('broadcaster', `audio input failed (${describeError(err)})`);
  }
}

function describeCapture(stream) {
  const v = stream.getVideoTracks()[0];
  const vs = v?.getSettings() || {};
  const parts = [`video "${v?.label || '?'}" ${vs.width || '?'}x${vs.height || '?'}${vs.displaySurface ? ' ' + vs.displaySurface : ''}`];
  const audio = stream.getAudioTracks();
  if (!audio.length) parts.push('NO audio track');
  for (const t of audio) {
    const as = t.getSettings();
    parts.push(`audio "${t.label || '?'}" ${t.readyState}${t.muted ? ' muted' : ''} ${as.sampleRate || '?'}Hz ${as.channelCount || '?'}ch`);
  }
  if (state.mix) parts.push(`mixed with microphone "${state.mix.micLabel}"`);
  return parts.join('; ');
}

function systemSoundHelp(err) {
  return (
    `System sound could not be captured (${describeError(err)}). Sound is now set to “No sound”: press ` +
    'Start streaming again to stream without sound. To fix it: ' + (inputHelp(err) || '') +
    ' If that is already on: in the output device’s properties set the format to 2 channel, 16 bit, 48000 Hz and ' +
    'turn off spatial sound and exclusive mode.'
  );
}

function audioHelp(err) {
  const reason = err ? ` (${describeError(err)})` : '';
  return (
    `Streaming without sound${reason}. Try: in Windows Sound settings pick a working output device and turn off ` +
    '“Allow applications to take exclusive control” for it, then restart the browser. If system sound keeps failing, ' +
    'set Sound to an audio input such as Stereo Mix or a virtual cable.'
  );
}

/** What to do about a failed audio capture, by error type (Windows wording). */
function inputHelp(err) {
  switch (err?.name) {
    case 'NotReadableError':
    case 'AbortError':
      return 'Windows is blocking audio recording for Chrome. Open Windows Settings › Privacy & security › Microphone ' +
        'and turn on “Microphone access”, “Let apps access your microphone” and “Let desktop apps access your ' +
        'microphone”. Then restart Chrome (type chrome://restart in the address bar) and try again.';
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Chrome blocked the microphone for this page. Click the icon left of the address bar › Site settings › ' +
        'Microphone › Allow, then reload the page.';
    case 'NotFoundError':
      return 'Windows reports no recording devices. Plug in the microphone, or enable it in Control Panel › Sound › ' +
        'Recording (right-click › Show disabled devices › Enable).';
    default:
      return '';
  }
}

// Inputs that carry what the PC plays (not microphones).
const LOOPBACK = /stereo mix|what u hear|cable output|vb-audio|voicemeeter|loopback/i;

async function listAudioInputs(ask) {
  let probeError = null;
  if (ask) {
    // Device names are only visible after the microphone permission is granted.
    try {
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((t) => t.stop());
    } catch (err) {
      probeError = err; // keep going: the permission may be granted even if the default device failed
    }
  }
  try {
    const preferred = LOOPBACK;
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const devices = all
      .filter((d) => d.label && !['default', 'communications'].includes(d.deviceId))
      .sort((a, b) => Number(preferred.test(b.label)) - Number(preferred.test(a.label)));
    ui.audioInputs.replaceChildren(...devices.map((d) => new Option(d.label, 'dev:' + d.deviceId)));
    ui.audioInputs.hidden = !devices.length;
    // Loopback devices (Stereo Mix, cables) are not microphones.
    const mics = devices.filter((d) => !preferred.test(d.label));
    ui.micInputs.replaceChildren(...mics.map((d) => new Option(d.label, 'dev:' + d.deviceId)));
    ui.micInputs.hidden = !mics.length;
    ui.micNote.hidden = mics.length > 0;
    for (const [k, el] of [['audioSource', ui.audioSource], ['micSource', ui.micSource]]) {
      const v = state.pending[k];
      if (v && [...el.options].some((o) => o.value === v)) {
        el.value = v;
        delete state.pending[k];
      }
    }
    updateMixUi();
    const names = devices.map((d) => d.label).join(' | ');
    if (!ask) {
      report('broadcaster', `page opened: ${browserSummary()}; sound=${ui.audioSource.selectedOptions[0]?.text}; ` +
        (devices.length ? `audio inputs: ${names}` : `${all.length} audio input(s), names hidden until “Show audio inputs” is pressed`));
      return;
    }

    report('broadcaster', `list audio inputs: ${browserSummary()}; permission check ${probeError ? 'FAILED ' + describeError(probeError) : 'ok'}; ` +
      `${all.length} input(s) seen, ${devices.length} with names: ${names || 'none'}`);
    if (probeError && !devices.length) {
      setHint(`Could not list audio inputs (${describeError(probeError)}). ${inputHelp(probeError)}`, true);
    } else if (devices.length) {
      setHint(`Found ${devices.length} audio input(s). Pick game sound under Sound, and your microphone under Microphone.` +
        (probeError ? ` (Note: the default input failed: ${describeError(probeError)}. ${inputHelp(probeError)})` : ''), !!probeError);
      ui.micSource.focus();
    } else {
      setHint('No audio inputs found. Plug in the microphone, enable Stereo Mix (Control Panel › Sound › Recording › ' +
        'right-click › Show disabled devices), or install a virtual cable.', true);
    }
  } catch (err) {
    if (ask) {
      report('broadcaster', `list audio inputs failed: ${describeError(err)}`);
      setHint('Could not list audio inputs: ' + describeError(err), true);
    }
  }
}

/** Moving test card with a millisecond clock, so you can eyeball latency on a viewer. */
function makeTestPattern(fps) {
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d');
  const bars = ['#c0c0c0', '#c0c000', '#00c0c0', '#00c000', '#c000c0', '#c00000', '#0000c0'];
  let frame = 0;
  let raf = 0;

  function draw() {
    const { width: w, height: h } = canvas;
    const bw = w / bars.length;
    bars.forEach((c, i) => {
      ctx.fillStyle = c;
      ctx.fillRect(i * bw, 0, bw + 1, h * 0.62);
    });
    ctx.fillStyle = '#111';
    ctx.fillRect(0, h * 0.62, w, h * 0.38);

    const x = (frame * 12) % w;
    ctx.fillStyle = '#fff';
    ctx.fillRect(x, h * 0.62, 24, h * 0.38);

    const now = new Date();
    const clock = now.toLocaleTimeString([], { hour12: false }) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    ctx.font = '600 120px ui-monospace, Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#000';
    ctx.fillRect(w / 2 - 460, h * 0.81 - 85, 920, 170);
    ctx.fillStyle = '#fff';
    ctx.fillText(clock, w / 2, h * 0.81);
    ctx.font = '500 36px ui-monospace, Menlo, Consolas, monospace';
    ctx.fillText(`TEST PATTERN · frame ${frame}`, w / 2, h * 0.31);
    frame++;
    raf = requestAnimationFrame(draw);
  }
  draw();
  const stream = canvas.captureStream(fps);
  return {
    stream,
    stop() {
      cancelAnimationFrame(raf);
      stream.getTracks().forEach((t) => t.stop());
    },
  };
}

// ---------- start / stop ----------

async function start() {
  const s = settings();
  saveSettings();
  const key = ui.streamKey.value.trim();
  if (!IS_LOCAL) {
    if (!key) {
      setHint('Enter the stream key first.', true);
      ui.streamKey.focus();
      return;
    }
    localStorage.setItem(STREAM_KEY_KEY, key);
  }
  ui.start.disabled = true;
  setHint('');
  const soundLabel = ui.audioSource.selectedOptions[0]?.textContent || s.audio;
  const micLabel = ui.micSource.selectedOptions[0]?.textContent || s.mic;
  report('broadcaster', `start: ${browserSummary()}, source=${s.source}, sound=${soundLabel}, mic=${micLabel}`);
  state.micError = null;
  // Create the mixer now, during the click: browsers only let audio start after a user action.
  if (s.mic !== 'off') state.audioCtx = new AudioContext({ latencyHint: 'interactive' });

  let stream;
  try {
    stream = await capture(s);
  } catch (err) {
    closeMixer();
    ui.start.disabled = false;
    report('broadcaster', `capture failed: ${describeError(err)}`);
    if (err.systemSoundFailed) {
      // Prefer a cable / Stereo Mix if this PC has one: it doesn't depend on Windows' loopback.
      const loop = [...ui.audioInputs.children].find((o) => LOOPBACK.test(o.text));
      if (loop) {
        ui.audioSource.value = loop.value;
        state.autoNoSound = false;
        saveSettings();
        report('broadcaster', `system sound failed; Sound switched to "${loop.text}"`);
        setHint(`System sound can't be captured on this PC (${describeError(err)}), so Sound is now set to ` +
          `“${loop.text}”. Press Start streaming again. Game sound reaches it when the game's output device ` +
          '(or the Windows default output) is the matching cable input, such as CABLE Input.', true);
      } else {
        ui.audioSource.value = 'none'; // for this visit only; not saved
        state.autoNoSound = true;
        setHint(systemSoundHelp(err), true);
      }
      return;
    }
    if (err.name !== 'NotAllowedError') setHint(err.message || String(err), true);
    else if (state.audioError) setHint(audioHelp(state.audioError), true);
    return;
  }

  state.stream = stream;
  const video = stream.getVideoTracks()[0];
  video.contentHint = s.mode === 'detail' ? 'detail' : 'motion';
  video.addEventListener('ended', () => stop('the browser ended the screen share (Stop sharing, or the shared window closed)'));
  report('broadcaster', 'captured: ' + describeCapture(stream));

  if (state.micError) {
    setHint(`Microphone not added (${describeError(state.micError)}). Streaming without it. ${inputHelp(state.micError)}`, true);
  } else if (state.audioError) {
    setHint(audioHelp(state.audioError), true);
  } else if (state.autoNoSound && s.audio === 'none') {
    setHint('Streaming without sound: system sound capture failed on this PC. See Sound for alternatives.', true);
  } else if (s.audio === 'system' && s.source === 'screen' && !stream.getAudioTracks().length) {
    setHint('No sound was shared. Share the Entire screen and switch on “Also share system audio” in the picker, or pick an audio input under Sound.', true);
  }
  for (const track of state.mix ? state.mix.inputs : stream.getAudioTracks()) {
    // The audio device can fail after capture started (device unplugged, driver reset).
    track.addEventListener('ended', () => {
      report('broadcaster', `audio track ended: "${track.label}"`);
      if (state.stream === stream) setHint(audioHelp(null).replace('Streaming without sound', 'Sound stopped'), true);
    });
  }

  ui.preview.srcObject = stream;
  ui.previewEmpty.hidden = true;
  ui.start.hidden = true;
  ui.start.disabled = false;
  ui.stop.hidden = false;
  for (const el of [ui.source, ui.codec, ui.audioSource, ui.micSource, ui.findAudio, ui.streamKey]) el.disabled = true;

  state.signaling = connectSignaling('broadcaster', {
    hello() {
      closeAllPeers();
      setStatus('live');
    },
    rejected({ reason }) {
      stop('server rejected: ' + reason);
      setHint(reason, true);
    },
    kicked({ reason }) {
      stop('kicked: ' + reason);
      setHint(reason, true);
    },
    disconnected() {
      if (state.stream) setStatus('reconnecting');
    },
    viewers({ count }) {
      ui.viewerCount.textContent = count;
    },
    'viewer-joined'({ id, ip }) {
      createPeer(id, ip).catch((err) => console.error('offer failed', err));
    },
    'viewer-left'({ id }) {
      closePeer(id);
      renderRows();
    },
    signal: onSignal,
  }, IS_LOCAL ? {} : { key });

  state.statsTimer = setInterval(collectStats, 1000);
}

function closeMixer() {
  state.mix?.inputs.forEach((t) => t.stop());
  state.mix = null;
  state.audioCtx?.close().catch(() => {});
  state.audioCtx = null;
}

function stop(reason = 'Stop button') {
  if (state.stream) report('broadcaster', 'stopped: ' + reason);
  clearInterval(state.statsTimer);
  state.statsTimer = null;
  state.signaling?.close();
  state.signaling = null;
  closeAllPeers();
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  closeMixer();
  state.testPattern?.stop();
  state.testPattern = null;

  ui.preview.srcObject = null;
  ui.previewEmpty.hidden = false;
  ui.start.hidden = false;
  ui.start.disabled = false;
  ui.stop.hidden = true;
  ui.viewerCount.textContent = '0';
  for (const el of [ui.source, ui.codec, ui.audioSource, ui.micSource, ui.findAudio, ui.streamKey]) el.disabled = false;
  setStatus('offline');
  renderRows();
}

// ---------- peers ----------

async function createPeer(id, ip) {
  if (!state.stream) return;
  closePeer(id);
  const s = settings();
  const pc = new RTCPeerConnection({ iceServers: [] });
  const peer = { id, ip, pc, videoSender: null, pending: [], stats: {}, prev: null };
  state.peers.set(id, peer);

  const video = state.stream.getVideoTracks()[0];
  const vt = pc.addTransceiver(video, {
    direction: 'sendonly',
    streams: [state.stream],
    sendEncodings: [{
      maxBitrate: s.bitrate,
      maxFramerate: s.fps,
      scaleResolutionDownBy: scaleFor(video, s.resolution),
      priority: 'high',
      networkPriority: 'high',
    }],
  });
  preferCodec(vt, s.codec);
  peer.videoSender = vt.sender;

  for (const track of state.stream.getAudioTracks()) {
    pc.addTransceiver(track, { direction: 'sendonly', streams: [state.stream] });
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) state.signaling?.post(id, 'candidate', e.candidate.toJSON());
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      applyEncoding(peer);
      setTimeout(() => reportPeerAudio(peer), 5000);
    }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      // The viewer notices too and asks for a fresh offer.
      if (state.peers.get(id) === peer) closePeer(id);
    }
    renderRows();
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  state.signaling?.post(id, 'offer', pc.localDescription.toJSON());
  renderRows();
}

async function onSignal({ from, type, data }) {
  const peer = state.peers.get(from);
  if (!peer) return;
  try {
    if (type === 'answer') {
      const startKbps = Math.min(settings().bitrate, 8e6) / 1000;
      const sdp = lanStartBitrate(stereoOpus(data.sdp), startKbps);
      await peer.pc.setRemoteDescription({ type: 'answer', sdp });
      for (const c of peer.pending.splice(0)) await peer.pc.addIceCandidate(c).catch(() => {});
    } else if (type === 'candidate' && data) {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data).catch(() => {});
      else peer.pending.push(data);
    }
  } catch (err) {
    console.error('signal error', err);
  }
}

function closePeer(id) {
  const peer = state.peers.get(id);
  if (!peer) return;
  state.peers.delete(id);
  peer.pc.onconnectionstatechange = null;
  peer.pc.close();
}

function closeAllPeers() {
  for (const id of [...state.peers.keys()]) closePeer(id);
  renderRows();
}

async function reportPeerAudio(peer) {
  if (state.peers.get(peer.id) !== peer) return;
  const sender = peer.pc.getSenders().find((x) => x.track?.kind === 'audio');
  if (!sender) {
    report('broadcaster', `viewer ${peer.ip}: connected, video only (no sound to send)`);
    return;
  }
  const stats = await sender.getStats().catch(() => null);
  let out, src;
  stats?.forEach((x) => {
    if (x.type === 'outbound-rtp') out = x;
    if (x.type === 'media-source') src = x;
  });
  const level = src?.audioLevel;
  report('broadcaster', `viewer ${peer.ip}: connected, sound sent ${out?.bytesSent ?? '?'} bytes, ` +
    `input level ${level != null ? level.toFixed(3) : '?'}${level === 0 ? ' (SILENT: nothing is playing on the captured device)' : ''}`);
}

async function applyEncoding(peer) {
  const sender = peer.videoSender;
  if (!sender || peer.pc.signalingState === 'closed') return;
  const s = settings();
  const params = sender.getParameters();
  if (!params.encodings?.length) params.encodings = [{}];
  const enc = params.encodings[0];
  enc.maxBitrate = s.bitrate;
  enc.maxFramerate = s.fps;
  enc.scaleResolutionDownBy = scaleFor(sender.track, s.resolution);
  params.degradationPreference = degradation(s.mode);
  try {
    await sender.setParameters(params);
  } catch {
    delete params.degradationPreference;
    await sender.setParameters(params).catch((err) => console.warn('setParameters failed', err));
  }
}

async function applyLiveSettings() {
  saveSettings();
  if (!state.stream) return;
  const s = settings();
  const video = state.stream.getVideoTracks()[0];
  video.contentHint = s.mode === 'detail' ? 'detail' : 'motion';
  if (!state.testPattern) {
    await video.applyConstraints({ frameRate: { ideal: s.fps, max: s.fps } }).catch(() => {});
  }
  for (const peer of state.peers.values()) applyEncoding(peer);
}

// ---------- stats ----------

async function collectStats() {
  for (const peer of state.peers.values()) {
    if (peer.pc.connectionState !== 'connected') continue;
    const report = await peer.videoSender.getStats().catch(() => null);
    if (!report) continue;
    let out;
    const codecs = {};
    report.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
      if (r.type === 'codec') codecs[r.id] = r.mimeType;
    });
    if (!out) continue;
    const prev = peer.prev;
    const bps = prev ? ((out.bytesSent - prev.bytesSent) * 8 * 1000) / (out.timestamp - prev.timestamp) : 0;
    peer.prev = { bytesSent: out.bytesSent, timestamp: out.timestamp };
    peer.stats = {
      bps,
      fps: out.framesPerSecond,
      res: out.frameWidth ? `${out.frameWidth}×${out.frameHeight}` : '—',
      encoder: [codecs[out.codecId]?.replace('video/', ''), out.encoderImplementation].filter(Boolean).join(' · '),
      limit: out.qualityLimitationReason && out.qualityLimitationReason !== 'none' ? out.qualityLimitationReason : '',
    };
  }
  renderRows();
}

function renderRows() {
  if (!state.peers.size) {
    ui.rows.innerHTML = '<tr class="empty"><td colspan="7">No one is watching yet.</td></tr>';
    return;
  }
  ui.rows.replaceChildren(
    ...[...state.peers.values()].map((p) => {
      const tr = document.createElement('tr');
      const st = p.pc.connectionState;
      const cells = [
        p.ip,
        st,
        formatBitrate(p.stats.bps),
        p.stats.res || '—',
        p.stats.fps ?? '—',
        p.stats.encoder || '—',
        p.stats.limit || '—',
      ];
      for (const [i, text] of cells.entries()) {
        const td = document.createElement('td');
        td.textContent = text;
        if (i === 1) td.className = 'state state-' + st;
        if (i === 6 && p.stats.limit) td.className = 'warn';
        tr.append(td);
      }
      return tr;
    }),
  );
}

// ---------- ui ----------

function setStatus(kind) {
  const text = { live: 'Live', offline: 'Offline', reconnecting: 'Reconnecting to server…' }[kind];
  ui.status.textContent = text;
  ui.status.dataset.kind = kind;
  ui.liveDot.dataset.kind = kind;
}

function setHint(text, isError = false) {
  ui.hint.textContent = text;
  ui.hint.classList.toggle('error', isError);
}

async function loadServerInfo() {
  let st = {};
  try {
    st = await (await fetch('/api/status')).json();
  } catch { /* keep defaults */ }

  const urls = st.urls || [];
  ui.watchUrl.textContent = urls[0] || location.origin;
  if (urls.length > 1) ui.watchUrl.title = 'Also: ' + urls.slice(1).join(', ');
  if (st.httpsPort) secureBroadcastUrl = `https://${location.hostname}:${st.httpsPort}/broadcast`;

  if (st.source === 'obs') {
    setHint('OBS is streaming right now. Starting here takes the viewers over from OBS until you press Stop.');
  }

  if (IS_LOCAL) return;
  ui.keyField.hidden = false;
  ui.streamKey.value = localStorage.getItem(STREAM_KEY_KEY) || '';

  if (st.remoteBroadcast === 'off') {
    setHint('This server does not accept broadcasts from other PCs. Set STREAM_KEY on the server and restart it.', true);
  } else if (!window.isSecureContext) {
    if (secureBroadcastUrl) {
      ui.hint.innerHTML = '';
      ui.hint.classList.add('error');
      const a = document.createElement('a');
      a.href = secureBroadcastUrl;
      a.textContent = secureBroadcastUrl;
      ui.hint.append('Screen capture needs HTTPS. Open ', a, ' (accept the certificate warning once). The test pattern works here.');
    } else {
      setHint('Screen capture needs HTTPS, and HTTPS is off on this server. Only the test pattern works here.', true);
    }
  }
}

ui.copyUrl.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(ui.watchUrl.textContent);
    ui.copyUrl.textContent = 'Copied';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(ui.watchUrl);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    ui.copyUrl.textContent = 'Press Ctrl+C';
  }
  setTimeout(() => (ui.copyUrl.textContent = 'Copy'), 1500);
});

ui.bitrate.addEventListener('input', () => (ui.bitrateOut.textContent = ui.bitrate.value + ' Mbps'));
for (const el of document.querySelectorAll('[data-live]')) el.addEventListener('change', applyLiveSettings);
for (const el of [ui.source, ui.codec]) el.addEventListener('change', saveSettings);
ui.micSource.addEventListener('change', () => {
  updateMixUi();
  saveSettings();
});
for (const el of [ui.gameVol, ui.micVol]) {
  el.addEventListener('input', applyMixLevels);
  el.addEventListener('change', saveSettings);
}
ui.micMute.addEventListener('click', () => {
  state.micMuted = !state.micMuted;
  applyMixLevels();
  if (state.stream) report('broadcaster', state.micMuted ? 'microphone muted' : 'microphone unmuted');
});
ui.audioSource.addEventListener('change', () => {
  state.autoNoSound = false;
  saveSettings();
});
ui.findAudio.addEventListener('click', () => listAudioInputs(true));
ui.start.addEventListener('click', start);
ui.stop.addEventListener('click', () => stop('Stop button'));

loadSettings();
setStatus('offline');
loadServerInfo();
listAudioInputs(false);

// For debugging from the browser console.
window.lanStream = state;
