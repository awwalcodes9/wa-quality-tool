/* wa-hd-share local server.
 * Serves the static app and exposes POST /api/convert, which runs native
 * ffmpeg (bundled via ffmpeg-static) so video conversion takes seconds
 * instead of the minutes ffmpeg.wasm needs. Everything stays on localhost —
 * media never leaves this machine.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

let ffmpegPath = null;
try {
  ffmpegPath = require("ffmpeg-static");
} catch {
  console.warn("ffmpeg-static not installed — /api/convert disabled, app will fall back to in-browser ffmpeg.wasm (slow). Run: npm install");
}

const PORT = process.env.PORT || 8137;
const ROOT = __dirname;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

// Mirrors SPECS.video in app.js
const VIDEO_SPECS = {
  hd: { longEdge: 1920, maxrate: "4000k", bufsize: "8000k", crf: "21" },
  safe: { longEdge: 1280, maxrate: "2000k", bufsize: "4000k", crf: "23" },
};

function targetDims(w, h, cap) {
  const scale = Math.min(1, cap / Math.max(w, h));
  const tw = Math.max(2, Math.round((w * scale) / 2) * 2);
  const th = Math.max(2, Math.round((h * scale) / 2) * 2);
  return { tw, th, scaled: scale < 1 };
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (urlPath === "/") urlPath = "/index.html";
  const filePath = path.join(ROOT, path.normalize(urlPath));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      // Enables SharedArrayBuffer for the ffmpeg.wasm fallback path
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
}

function handleConvert(req, res) {
  const q = new URL(req.url, "http://x").searchParams;
  const spec = VIDEO_SPECS[q.get("mode")] || VIDEO_SPECS.safe;
  const ss = parseFloat(q.get("ss")) || 0;
  const t = parseFloat(q.get("t")) || 0;
  const w = parseInt(q.get("w"), 10) || 0;
  const h = parseInt(q.get("h"), 10) || 0;

  const id = crypto.randomBytes(8).toString("hex");
  const inFile = path.join(os.tmpdir(), `wahd-in-${id}`);
  const outFile = path.join(os.tmpdir(), `wahd-out-${id}.mp4`);
  const cleanup = () => {
    for (const f of [inFile, outFile]) fs.unlink(f, () => {});
  };

  const ws = fs.createWriteStream(inFile);
  req.pipe(ws);
  ws.on("error", () => {
    cleanup();
    res.writeHead(500).end("write failed");
  });
  ws.on("finish", () => {
    const filters = ["fps=30"];
    if (w && h) {
      const { tw, th, scaled } = targetDims(w, h, spec.longEdge);
      if (scaled) filters.push(`scale=${tw}:${th}`);
    } else {
      const L = spec.longEdge;
      filters.push(`scale=trunc(iw*min(1\\,${L}/max(iw\\,ih))/2)*2:trunc(ih*min(1\\,${L}/max(iw\\,ih))/2)*2`);
    }

    const args = ["-y"];
    if (ss > 0) args.push("-ss", String(ss));
    args.push("-i", inFile);
    if (t > 0) args.push("-t", String(t));
    args.push(
      "-vf", filters.join(","),
      "-c:v", "libx264",
      "-profile:v", "main",
      "-level", "4.0",
      "-pix_fmt", "yuv420p",
      "-preset", "veryfast",
      "-crf", spec.crf,
      "-maxrate", spec.maxrate,
      "-bufsize", spec.bufsize,
      "-c:a", "aac",
      "-b:a", "128k",
      "-ar", "44100",
      "-movflags", "+faststart",
      outFile
    );

    const proc = spawn(ffmpegPath, args);
    let stderr = "";
    proc.stderr.on("data", (d) => (stderr += d));
    proc.on("error", (err) => {
      cleanup();
      res.writeHead(500, { "Content-Type": "text/plain" }).end("ffmpeg spawn failed: " + err.message);
    });
    proc.on("close", (code) => {
      if (code !== 0) {
        cleanup();
        console.error(stderr.slice(-2000));
        res.writeHead(500, { "Content-Type": "text/plain" }).end("ffmpeg failed:\n" + stderr.slice(-800));
        return;
      }
      fs.readFile(outFile, (err, data) => {
        cleanup();
        if (err) {
          res.writeHead(500).end("read output failed");
          return;
        }
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": data.length });
        res.end(data);
      });
    });
  });
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/health")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, native: Boolean(ffmpegPath) }));
  } else if (req.url.startsWith("/api/convert") && req.method === "POST") {
    if (!ffmpegPath) {
      res.writeHead(503).end("native ffmpeg unavailable");
      return;
    }
    handleConvert(req, res);
  } else if (req.method === "GET" || req.method === "HEAD") {
    serveStatic(req, res);
  } else {
    res.writeHead(405).end();
  }
});

// Default binds to localhost only. `npm run lan` (or --lan) also listens on
// your Wi-Fi address so you can open the tool from your phone's browser —
// the phone then downloads optimized files straight into its own gallery.
const lan = process.argv.includes("--lan");
server.listen(PORT, lan ? "0.0.0.0" : "127.0.0.1", () => {
  console.log(`wa-hd-share running at http://localhost:${PORT}`);
  if (lan) {
    for (const ifaces of Object.values(os.networkInterfaces())) {
      for (const iface of ifaces || []) {
        if (iface.family === "IPv4" && !iface.internal) {
          console.log(`  on your phone (same Wi-Fi): http://${iface.address}:${PORT}`);
        }
      }
    }
  }
  console.log(`native ffmpeg: ${ffmpegPath ? ffmpegPath : "NOT AVAILABLE (wasm fallback will be used)"}`);
});
