# WA HD Share

Prepare photos & videos so **WhatsApp Status compression barely touches them**.

## The idea (and the honest truth)

WhatsApp *always* re-encodes status media on upload — there is no way to post a
byte-identical original, and no official API for posting statuses at all. What
ruins quality is the *double hit*: your camera file is far above WhatsApp's
target specs, so its compressor downscales and re-encodes it aggressively.

This tool removes that hit by converting your media **locally** to exactly
WhatsApp's own targets before you post:

| Media | What WhatsApp does | What this tool produces |
|---|---|---|
| Photo (default path) | downscales to ~1600px + recompresses | JPEG capped at 1600px, quality 92, lightly sharpened |
| Photo (HD path) | caps at ~4096px, milder compression | JPEG capped at 4096px — pair with the HD toggle |
| Photo (status frame) | crops/letterboxes in the 9:16 viewer | 1080×1920 canvas with blurred fill — displays edge-to-edge |
| Video | transcodes toward 720p H.264, 90s max | H.264/AAC MP4 at 720p (~2 Mbps) or 1080p (~4 Mbps), 30fps, faststart; auto-split into 90s parts |

When WhatsApp receives a file already at its target, its re-encode pass has
almost nothing left to destroy — that's as close to "original quality" as the
platform allows.

## Run it

```bash
npm install
npm start
```

Then open http://localhost:8137, drop in a photo or video, download the
optimized file, and get it onto your phone.

- **Photos** are processed entirely in the browser (canvas pipeline).
- **Videos** use the bundled native ffmpeg via the local server (fast). If the
  page is served without the server (e.g. static hosting), it automatically
  falls back to ffmpeg.wasm in the browser — much slower but works anywhere.
- Nothing is ever uploaded off your machine.

## Deploying (use it from your phone anytime)

The app deploys to Vercel (or any static host) as a **static site** —
`vercel.json` is already configured; just import the GitHub repo in Vercel and
deploy. Do not deploy `server.js` as a serverless function: it's a long-running
server, and Vercel's ~4.5 MB request-body cap would break video uploads anyway.

On the hosted version:
- **Photos: full functionality** — the whole image pipeline runs in your
  phone's browser. Nothing is uploaded anywhere.
- **Videos: works but slow** — falls back to in-browser ffmpeg.wasm. For real
  video work, run `npm run lan` on your PC and use the Wi-Fi address instead.

## Posting so the quality survives

1. Move the optimized file to your phone **losslessly** — USB cable, AirDrop,
   Google Drive/Files, or send it to yourself *as a document* in WhatsApp.
   (Don't send it as a normal photo/video in another chat app first — most of
   them compress too.)
2. In WhatsApp: **Settings → Storage and data → Media upload quality → HD
   quality** (one-time).
3. **Status → add status**, pick the file. If an **HD** button shows in the
   preview, tap it and choose *HD quality*.
4. Stubborn-case trick: send the file to yourself (your own chat) with HD
   selected, then long-press the message → **Forward → My Status**. The
   forward reuses the already-uploaded HD copy and skips a second compression
   pass.

## Project layout

- `index.html` / `app.css` / `app.js` — the web app (image pipeline + video UI)
- `server.js` — static file server + `POST /api/convert` running native ffmpeg
  (`ffmpeg-static`); sends COOP/COEP headers so the wasm fallback can use
  SharedArrayBuffer
- `vendor/` — self-hosted ffmpeg.wasm single-thread build (fallback path).
  Self-hosted because CDN loading breaks its worker; single-thread because the
  multithreaded core crashes ("function signature mismatch") on libx264 in
  Chromium.
