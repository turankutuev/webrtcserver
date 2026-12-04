# LAN Screen Stream

Stream one PC's screen (and system sound) to any number of browsers on the same
local network, with low latency. Made for LAN game nights: put it on the LAN server,
stream the game PC, everyone watches in a browser.

- **Two ways to stream.** With **OBS Studio** (recommended for games: it records the game's sound
  directly, encodes once, and the server copies the stream to every viewer), or straight from
  **Chrome/Edge** with nothing to install.
- **Viewers install nothing.** Any browser on the LAN: Chrome, Edge, Firefox, Safari, phones.
- **No npm packages.** Plain Node.js, plus the MediaMTX container for OBS.
- **Low latency.** WebRTC over the LAN: about 0.2–0.5 s with OBS, 50–150 ms from the browser.

```
 OBS (game PC) ──WHIP :8080/whip──►  LAN server (Docker)  ──WebRTC──►  Viewers (any browser)
                                     web + signaling :8080/:8443        http://SERVER:8080
                                     MediaMTX, media on UDP 8189

 or: Chrome/Edge https://SERVER:8443/broadcast ── video peer-to-peer to each viewer ──►
```

## Deploy on the LAN server (Docker)

Needs a Linux server with Docker and the Compose plugin. Host networking is used so the
server sees real LAN addresses. See [Windows server](#windows-server) if the server runs Windows.

```bash
git clone https://github.com/<you>/lan-screen-stream.git
cd lan-screen-stream
cp .env.example .env
nano .env                      # set STREAM_KEY to something long
docker compose up -d --build
docker compose logs            # shows the URLs
```

This starts two containers: `lan-screen-stream` (web pages, signaling, stream key) and
`lan-screen-stream-media` (MediaMTX, receives OBS and sends it to the viewers).

If the server has a firewall, open the ports (example for `ufw`):

```bash
sudo ufw allow 8080/tcp && sudo ufw allow 8443/tcp && sudo ufw allow 8189/udp
```

Update after a `git push`:

```bash
git pull && docker compose up -d --build
```

## Stream with OBS (recommended for games)

Needs OBS Studio 30 or newer on the game PC (<https://obsproject.com>).

1. **Picture:** Sources › + › *Game Capture* (or *Display Capture*).
2. **Game sound:** Sources › + › *Application Audio Capture* › pick the game (e.g. `[cs2.exe]`).
   This records only the game, and works even where browsers can't capture system sound.
   Mute *Desktop Audio* in the Audio Mixer so the sound isn't doubled.
3. **Commentary (optional):** Settings › Audio › *Mic/Auxiliary Audio* = your microphone.
4. **Settings › Stream:** Service *WHIP*, Server `http://<server-ip>:8080/whip`,
   Bearer Token = the stream key from `.env`.
5. **Settings › Output:** Output Mode *Advanced* › Streaming: encoder *NVIDIA NVENC H.264*
   (or AMD/Intel H.264), Rate Control *CBR*, Bitrate *8000–12000 Kbps*, Keyframe Interval *1 s*.
   **Settings › Video:** Output resolution 1920×1080, 60 FPS.
6. Press **Start Streaming**. Viewers' pages start playing by themselves.

The server log shows `OBS connected` and `OBS stream is live: H264 + Opus`. If it says
`NO SOUND`, add an audio source in OBS. While a browser broadcast is running it has priority;
viewers go back to OBS when it stops.

## Stream from the browser (no OBS)

1. Open `https://<server-ip>:8443/broadcast` in **Chrome or Edge**.
   (Opening `http://<server-ip>:8080/broadcast` redirects there.)
2. The first time, the browser warns about the certificate, because the server made its own.
   Click **Advanced → Proceed to …**. This is needed because browsers only allow screen capture over HTTPS.
3. Enter the **stream key** from `.env`. The page remembers it.
4. Press **Start streaming** and pick the screen or game window.
   For game sound, pick **Entire screen** and tick **Share system audio**.

Keep that browser open (it can be in the background) while you play.

## Watch

Open `http://<server-ip>:8080` on any PC, laptop or phone on the LAN.
The page starts playing as soon as the stream goes live, and reconnects by itself.

- **F** or double-click: fullscreen
- **S**: stats (resolution, fps, bitrate, decoder, buffer, round-trip time, packet loss)
- **Sound buttons** at the bottom: speaker (mute/unmute), **−** / **+**, and a volume slider
  (the mouse wheel over them works too). The page remembers the volume and whether sound was on.
  The first visit starts muted because browsers block autoplay with sound; click **Unmute**.
  *No sound in this stream* means the streamer isn't sending any.
- **M**: mute/unmute, **↑** / **↓**: volume

## Stream settings

| Setting | What it does |
| --- | --- |
| Source | Screen/window, or a test pattern with a millisecond clock to check that viewers can connect and to eyeball latency. |
| Output resolution | Scales the video down before encoding. 1080p is a good default. |
| Frame rate | 60 fps for games. 120 only if the browser allows it. |
| Bitrate per viewer | 8–15 Mbps looks good at 1080p60. On a gigabit LAN you can go higher. |
| When the network or CPU can't keep up | “Keep frame rate” for games, “Keep sharpness” for text. |
| Video codec | H.264 is usually hardware encoded (NVENC, Quick Sync, AMF), so it costs the game the least. |
| Sound | *System sound* (Chrome/Edge on Windows, when sharing the entire screen), *No sound*, or an audio input such as Stereo Mix or a virtual cable (press *Show audio inputs* first). |
| Microphone (commentary) | Adds a microphone on top of the game sound. *Game volume*, *Mic volume* and *Mute mic* work while live. |

Resolution, frame rate, bitrate and the frame-rate/sharpness choice can be changed while live.
Source, codec, sound and the key need Stop → Start.

The broadcast page lists every viewer with bitrate, resolution, fps, encoder,
and what limits quality (`cpu` or `bandwidth`) if anything.

## How many viewers?

With OBS, the game PC encodes and uploads once; the server copies the stream to each viewer, so
dozens of viewers are fine on a wired LAN.

From the browser, the streaming PC encodes a separate copy for each viewer. That keeps latency low
and needs no media server, but costs encoder time per viewer:

- With hardware H.264, 5–10 viewers at 1080p60 is usually fine.
- For more, lower to 720p or 30 fps and watch the “Limited by” column. `cpu` means you are at the limit.
- If the game PC needs every frame, stream a spectator view from a second PC instead.

## Configuration

Set in `.env` (Docker) or as environment variables (plain Node):

| Variable | Default | Meaning |
| --- | --- | --- |
| `STREAM_KEY` | none | Key the broadcaster must enter when not on the server itself. Required in Docker. |
| `PORT` | `8080` | HTTP port (viewers). |
| `HTTPS_PORT` | `8443` | HTTPS port (broadcaster on another PC). `0` turns HTTPS off. |
| `TLS_CERT`, `TLS_KEY` | `DATA_DIR/certs/*.pem` | Use your own certificate. Without them a self-signed one is made on first start (needs `openssl`; the Docker image has it). |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where the generated certificate is stored. |
| `HOST` | `0.0.0.0` | Address to listen on. |
| `ALLOW_REMOTE_BROADCAST` | off | `1` lets any PC broadcast without a key. Not recommended. |
| `MEDIA_URL`, `MEDIA_API` | empty (compose sets them) | MediaMTX's WebRTC and API addresses. Empty turns OBS streaming off. |

`mediamtx.yml` configures MediaMTX. Its HTTP side listens only on 127.0.0.1, so OBS and viewers
must go through this server (`/whip`, `/whep`), which checks the stream key. Media uses UDP 8189.

## Other ways to run it

### Windows server

Docker Desktop on Windows only supports host networking from version 4.34, after
*Settings → Resources → Network → Enable host networking*. Simpler: run it with Node directly.

1. Install Node.js LTS from <https://nodejs.org>.
2. Install OpenSSL for HTTPS (it comes with Git for Windows; make sure `openssl` works in a terminal),
   or set `TLS_CERT`/`TLS_KEY` to an existing certificate.
3. In the project folder:

   ```bat
   set STREAM_KEY=your-long-key
   node server.js
   ```

4. Allow Node.js on **Private networks** when Windows Firewall asks.

### Everything on the game PC

Without a separate server: double-click `start.bat` (Windows) or run `./start.sh` on the game PC.
It opens `http://localhost:8080/broadcast`, which needs no HTTPS and no key.
Viewers use the address printed in the console.

## Push to GitHub

Create an empty repository on GitHub (no README, no .gitignore), then in this folder:

```bash
git remote add origin https://github.com/<you>/lan-screen-stream.git
git push -u origin main
```

`.env` and `data/` are git-ignored, so the stream key and certificate stay out of the repository.

## Troubleshooting

**OBS: "Failed to connect" / "Could not access the specified channel or stream key".**
The Bearer Token must be the `STREAM_KEY`. The server log says `OBS rejected … Wrong stream key`.
"Network error" or a log line `media server not reachable`: check `docker compose ps` shows both containers.

**OBS is live, viewers stay on "Connecting to stream…".** UDP port 8189 on the server is blocked
(`sudo ufw allow 8189/udp`), or the viewer's network blocks UDP.

**OBS stream has no sound.** Add *Application Audio Capture* for the game in OBS and check its meter
moves in the Audio Mixer. The server log line `OBS stream is live: …` lists the tracks.

**Viewers see “Connecting to stream…” forever.**
The game PC or a viewer PC blocks WebRTC traffic. On Windows, set the network to *Private*
(Settings → Network → your adapter → Network profile type → Private) and allow Chrome/Edge on
private networks. Try the test pattern first to rule out capture problems.

**Viewers can't open the page at all.**
Check they use the server IP from `docker compose logs`, that ports 8080/8443 are open on
the server firewall, and that the container is running (`docker compose ps`).

**“Wrong stream key.”** The key must match `STREAM_KEY` in `.env`. After changing `.env`,
run `docker compose up -d` to apply it.

**“Screen capture needs HTTPS.”** Use the `https://…:8443/broadcast` link the page shows.

**“Could not start audio source” / “Streaming without sound”.**
Windows would not let the browser record the sound output. The page switches Sound to *No sound*;
press Start again to stream the picture without sound. To get sound back: in Windows Sound
settings select a working output device (speakers or headphones plugged in), turn off
*Allow applications to take exclusive control* for it, set its default format to
2 channel, 16 bit, 48000 Hz, turn off spatial sound, close apps that hold the audio device,
restart the browser, then Stop and Start again.

If system sound still fails, use an audio input instead:
1. Enable **Stereo Mix**: Control Panel › Sound › Recording, right-click › *Show disabled devices*,
   right-click *Stereo Mix* › *Enable*. (Not every sound card has it; a free virtual cable such as
   VB-CABLE works everywhere: set the cable as the Windows output and pick *CABLE Output* here.)
2. On the broadcast page press **Show audio inputs…**, allow the microphone prompt, and choose it under **Sound**.
   (If system sound fails while such an input exists, the page switches Sound to it by itself.)
3. With VB-CABLE you can send only the game into the stream: Windows Settings › Sound › *Volume mixer*
   (Windows 10: *App volume and device preferences*) › the game › Output = *CABLE Input*. To keep hearing it,
   open `mmsys.cpl` › Recording › *CABLE Output* › Listen › *Listen to this device* through your headphones.

**Still no sound? Check the log.** Both pages report what happens to the sound:
`docker compose logs --tail 50` shows lines like `sound sent … bytes, input level 0.000 (SILENT…)`
(the observer captures silence: wrong device) or `player MUTED (Unmute not clicked yet)` (viewer side).

**Black screen when capturing a fullscreen game.**
Some games in exclusive fullscreen can't be captured. Switch the game to *borderless window*,
or share the entire screen instead of the window.

**No sound.** System audio works when sharing the entire screen in Chrome/Edge on Windows.
On macOS, browsers can't capture system audio from a screen share.

**The test pattern stutters at 1–3 fps.** It is drawn by the page, so the browser slows it
down when the tab is hidden. Keep the tab visible while testing. Real screen capture is not affected.

**New certificate** (for example after the server IP changed):
`docker compose down && docker volume rm lan-screen-stream_stream-data && docker compose up -d`
(the volume name is `<folder-name>_stream-data`).

## Files

```
server.js            HTTP/HTTPS server, signaling relay, OBS proxy and stream key check (no dependencies)
public/              broadcaster page (broadcast.*), viewer page (index.html, viewer.js), shared code, styles
Dockerfile           node:22-alpine image, runs as non-root, healthcheck
compose.yaml         host networking, cert volume, settings from .env, MediaMTX for OBS
mediamtx.yml         MediaMTX settings (WHIP in from OBS, WHEP out to viewers)
.env.example         copy to .env
start.bat, start.sh  run everything on one PC without Docker
```
