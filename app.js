/* WA HD Share — client-side WhatsApp Status media optimizer.
 * Strategy: WhatsApp always re-encodes status media. We can't prevent that,
 * but if the file is already at (or below) WhatsApp's own target specs,
 * its compressor makes only a near-lossless pass. So we resize/re-encode
 * to those exact targets locally, before WhatsApp ever sees the file.
 */

// ---------- WhatsApp target specs ----------
const SPECS = {
  image: {
    hd: { longEdge: 4096, quality: 0.92 },       // WhatsApp "HD quality" path
    standard: { longEdge: 1600, quality: 0.92 }, // default upload path
    frame: { w: 1080, h: 1920, quality: 0.92 },  // status viewport
  },
  video: {
    hd:   { longEdge: 1920, maxrate: "4000k", bufsize: "8000k", crf: "21" },
    safe: { longEdge: 1280, maxrate: "2000k", bufsize: "4000k", crf: "23" },
    maxSeconds: 90, // status length limit
  },
};

// ffmpeg.wasm is self-hosted in /vendor so everything is same-origin
// (cross-origin CDN loading breaks its worker) and the app works offline.
const FFMPEG_BASE = "vendor";
const ASSET_VERSION = "?v=2"; // busts cached copies served before COOP/COEP headers existed

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const dropzone = $("dropzone");
const fileInput = $("fileInput");
const optionsCard = $("optionsCard");
const imageOptions = $("imageOptions");
const videoOptions = $("videoOptions");
const fileMeta = $("fileMeta");
const processBtn = $("processBtn");
const progressCard = $("progressCard");
const progressLabel = $("progressLabel");
const barFill = $("barFill");
const resultCard = $("resultCard");
const resultsEl = $("results");
const againBtn = $("againBtn");
const jpegQuality = $("jpegQuality");
const jpegQualityVal = $("jpegQualityVal");
const durationWarning = $("durationWarning");
const longVideoChoice = $("longVideoChoice");
const engineStatus = $("engineStatus");

let currentFile = null;
let currentKind = null; // "image" | "video"
let currentVideoInfo = null; // { duration, width, height }
let objectUrls = [];

// ---------- File selection ----------
dropzone.addEventListener("click", () => fileInput.click());
dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") fileInput.click();
});
["dragover", "dragenter"].forEach((ev) =>
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  })
);
["dragleave", "drop"].forEach((ev) =>
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
  })
);
dropzone.addEventListener("drop", (e) => {
  const file = e.dataTransfer.files?.[0];
  if (file) handleFile(file);
});
fileInput.addEventListener("change", () => {
  if (fileInput.files?.[0]) handleFile(fileInput.files[0]);
});
jpegQuality.addEventListener("input", () => (jpegQualityVal.textContent = jpegQuality.value));
againBtn.addEventListener("click", resetUI);

function resetUI() {
  currentFile = null;
  currentKind = null;
  currentVideoInfo = null;
  objectUrls.forEach((u) => URL.revokeObjectURL(u));
  objectUrls = [];
  resultsEl.innerHTML = "";
  optionsCard.hidden = true;
  resultCard.hidden = true;
  progressCard.hidden = true;
  dropzone.hidden = false;
  fileInput.value = "";
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
  return n + " B";
}
function fmtTime(s) {
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return m ? `${m}m ${sec}s` : `${sec}s`;
}

async function handleFile(file) {
  const kind = file.type.startsWith("image/")
    ? "image"
    : file.type.startsWith("video/")
    ? "video"
    : null;
  if (!kind) {
    alert("Please choose a photo or a video.");
    return;
  }
  currentFile = file;
  currentKind = kind;

  resultCard.hidden = true;
  dropzone.hidden = true;
  optionsCard.hidden = false;
  imageOptions.hidden = kind !== "image";
  videoOptions.hidden = kind !== "video";
  durationWarning.hidden = true;
  longVideoChoice.hidden = true;

  let metaText = `${file.name} · ${fmtBytes(file.size)}`;

  if (kind === "video") {
    try {
      currentVideoInfo = await probeVideo(file);
      metaText += ` · ${currentVideoInfo.width}×${currentVideoInfo.height} · ${fmtTime(currentVideoInfo.duration)}`;
      if (currentVideoInfo.duration > SPECS.video.maxSeconds + 1) {
        const parts = Math.ceil(currentVideoInfo.duration / SPECS.video.maxSeconds);
        durationWarning.textContent = `⚠ This video is ${fmtTime(currentVideoInfo.duration)} — WhatsApp Status caps at 90 seconds. Choose what to do:`;
        durationWarning.hidden = false;
        longVideoChoice.hidden = false;
        longVideoChoice.querySelector('input[value="split"]').closest(".opt").querySelector("small").textContent =
          `Creates ${parts} clips of up to 90s each — post them in order.`;
      }
    } catch {
      currentVideoInfo = null;
      metaText += " · (could not read duration — will still try to convert)";
    }
  }
  fileMeta.textContent = metaText;
}

function probeVideo(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.onloadedmetadata = () => {
      // Some recordings (e.g. MediaRecorder webm) report Infinity/NaN duration
      const duration = Number.isFinite(v.duration) ? v.duration : 0;
      const info = { duration, width: v.videoWidth, height: v.videoHeight };
      URL.revokeObjectURL(url);
      resolve(info);
    };
    v.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("metadata"));
    };
    v.src = url;
  });
}

// ---------- Processing ----------
processBtn.addEventListener("click", async () => {
  if (!currentFile) return;
  $("errorBox").hidden = true;
  processBtn.disabled = true;
  optionsCard.hidden = true;
  progressCard.hidden = false;
  setProgress(0, "Starting…");
  try {
    const outputs =
      currentKind === "image" ? await processImage(currentFile) : await processVideo(currentFile);
    showResults(outputs);
  } catch (err) {
    console.error(err);
    const errorBox = $("errorBox");
    errorBox.textContent = "⚠ Something went wrong: " + (err?.message || err);
    errorBox.hidden = false;
    optionsCard.hidden = false;
  } finally {
    processBtn.disabled = false;
    progressCard.hidden = true;
  }
});

function setProgress(frac, label) {
  barFill.style.width = Math.round(frac * 100) + "%";
  if (label) progressLabel.textContent = label;
}

// ---------- Image pipeline ----------

// The more an image was shrunk, the softer it looks; scale the compensation
// with the shrink factor. Tuned so the result survives WhatsApp's own
// JPEG ~75 re-encode without looking oversharpened.
function sharpenAmount(scale) {
  return Math.min(0.6, 0.25 + 0.45 * (1 - scale));
}

async function encodeJpeg(canvas, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

async function processImage(file) {
  setProgress(0.1, "Decoding photo…");
  const bitmap = await createImageBitmap(file);
  const mode = document.querySelector('input[name="imgMode"]:checked').value;
  const quality = Number(jpegQuality.value) / 100;
  const doSharpen = $("sharpen").checked;
  const base = file.name.replace(/\.[^.]+$/, "");
  const outputs = [];

  const imageResult = (canvas, blob, name, hint) => ({
    blob,
    name,
    note: `${canvas.width}×${canvas.height} · ${fmtBytes(blob.size)} (was ${fmtBytes(file.size)})${hint ? ` · ${hint}` : ""}`,
    previewUrl: URL.createObjectURL(blob),
    isVideo: false,
  });

  if (mode === "frame") {
    // Two variants, because WhatsApp's photo cap differs per upload path:
    // standard path resamples anything over 1600px, HD path allows 4096px.
    // Matching each cap exactly means WhatsApp has nothing left to resample.
    const variants = [
      { w: 900, h: 1600, suffix: "frame-standard", hint: "post WITHOUT the HD toggle" },
      { w: 1080, h: 1920, suffix: "frame-hd", hint: "post WITH the HD toggle" },
    ];
    for (const v of variants) {
      setProgress(0.3, `Rendering ${v.w}×${v.h} frame…`);
      await new Promise((r) => setTimeout(r)); // let the UI paint
      const canvas = renderStatusFrame(bitmap, v.w, v.h, doSharpen);
      const blob = await encodeJpeg(canvas, quality);
      outputs.push(imageResult(canvas, blob, `${base}-wa-${v.suffix}.jpg`, v.hint));
    }
  } else {
    const cap = SPECS.image[mode].longEdge;
    const scale = Math.min(1, cap / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = drawScaled(bitmap, w, h);
    if (doSharpen && scale < 1) {
      setProgress(0.5, "Sharpening…");
      await new Promise((r) => setTimeout(r)); // let the UI paint
      sharpenCanvas(canvas, sharpenAmount(scale));
    }
    setProgress(0.8, "Encoding JPEG…");
    const blob = await encodeJpeg(canvas, quality);
    const hint = mode === "hd" ? "post WITH the HD toggle" : "post WITHOUT the HD toggle";
    outputs.push(imageResult(canvas, blob, `${base}-wa-${mode}.jpg`, hint));
  }
  bitmap.close();
  return outputs;
}

function drawScaled(bitmap, w, h) {
  // Multi-step downscale: halve repeatedly, then finish at the target size.
  // A single big downscale in canvas produces aliased, muddy results.
  let src = bitmap;
  let sw = bitmap.width;
  let sh = bitmap.height;
  while (sw / 2 > w && sh / 2 > h) {
    const half = document.createElement("canvas");
    half.width = Math.round(sw / 2);
    half.height = Math.round(sh / 2);
    const hctx = half.getContext("2d");
    hctx.imageSmoothingEnabled = true;
    hctx.imageSmoothingQuality = "high";
    hctx.drawImage(src, 0, 0, half.width, half.height);
    src = half;
    sw = half.width;
    sh = half.height;
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, w, h);
  return canvas;
}

function renderStatusFrame(bitmap, W, H, doSharpen) {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  // Blurred cover fill as the background
  const coverScale = Math.max(W / bitmap.width, H / bitmap.height);
  const bw = bitmap.width * coverScale;
  const bh = bitmap.height * coverScale;
  ctx.filter = "blur(40px) brightness(0.55)";
  ctx.drawImage(bitmap, (W - bw) / 2, (H - bh) / 2, bw, bh);
  ctx.filter = "none";

  // Contained foreground, sharpened before compositing so the blurred
  // background doesn't pick up sharpening noise
  const fitScale = Math.min(W / bitmap.width, H / bitmap.height, 1);
  const fw = Math.round(bitmap.width * fitScale);
  const fh = Math.round(bitmap.height * fitScale);
  let fg = bitmap;
  if (fitScale < 1) {
    fg = drawScaled(bitmap, fw, fh);
    if (doSharpen) sharpenCanvas(fg, sharpenAmount(fitScale));
  }
  ctx.drawImage(fg, (W - fw) / 2, (H - fh) / 2, fw, fh);
  return canvas;
}

function sharpenCanvas(canvas, amount) {
  // Unsharp-mask-ish 3x3 convolution, blended by `amount` (0..1)
  const ctx = canvas.getContext("2d");
  const { width: w, height: h } = canvas;
  const img = ctx.getImageData(0, 0, w, h);
  const src = img.data;
  const out = new Uint8ClampedArray(src.length);
  const k = [0, -1, 0, -1, 5, -1, 0, -1, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        let acc = 0;
        for (let ky = -1; ky <= 1; ky++) {
          for (let kx = -1; kx <= 1; kx++) {
            const yy = Math.min(h - 1, Math.max(0, y + ky));
            const xx = Math.min(w - 1, Math.max(0, x + kx));
            acc += src[(yy * w + xx) * 4 + c] * k[(ky + 1) * 3 + (kx + 1)];
          }
        }
        const i = (y * w + x) * 4 + c;
        out[i] = src[i] * (1 - amount) + acc * amount;
      }
      out[(y * w + x) * 4 + 3] = 255;
    }
  }
  img.data.set(out);
  ctx.putImageData(img, 0, 0);
}

// ---------- Video pipeline (ffmpeg.wasm) ----------
let ffmpegInstance = null;

async function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error("Failed to load " + src));
    document.head.appendChild(s);
  });
}

async function getFFmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  setProgress(0.02, "Loading video engine (~31 MB, cached after first use)…");
  engineStatus.textContent = "loading video engine…";
  await loadScript(`${FFMPEG_BASE}/ffmpeg.js${ASSET_VERSION}`);
  const { FFmpeg } = window.FFmpegWASM;
  const ffmpeg = new FFmpeg();
  ffmpeg.on("progress", ({ progress }) => {
    if (progress >= 0 && progress <= 1) {
      setProgress(0.1 + progress * 0.85);
    }
  });
  ffmpeg.on("log", ({ message }) => console.debug("[ffmpeg]", message));
  // Single-threaded core only: the multithreaded core (@ffmpeg/core-mt)
  // crashes with "function signature mismatch" during libx264 encodes in
  // Chromium, so it can't be trusted. Native ffmpeg via the local server is
  // the fast path; this wasm path is the slow-but-portable fallback.
  // Note: never pass classWorkerURL — ffmpeg.js then spawns a module worker,
  // whose importScripts() is illegal and the load fails ("Cannot find module").
  // The default path spawns a classic worker at vendor/814.ffmpeg.js; refresh
  // its HTTP-cache entry first so a stale header-less copy can't break COEP.
  await fetch(`${FFMPEG_BASE}/814.ffmpeg.js`, { cache: "reload" });
  await ffmpeg.load({
    coreURL: new URL(`${FFMPEG_BASE}/ffmpeg-core.js${ASSET_VERSION}`, location.href).href,
    wasmURL: new URL(`${FFMPEG_BASE}/ffmpeg-core.wasm${ASSET_VERSION}`, location.href).href,
  });
  ffmpegInstance = ffmpeg;
  engineStatus.textContent = "video engine ready";
  return ffmpeg;
}

function targetDims(w, h, cap) {
  const scale = Math.min(1, cap / Math.max(w, h));
  // H.264 requires even dimensions
  const tw = Math.max(2, Math.round((w * scale) / 2) * 2);
  const th = Math.max(2, Math.round((h * scale) / 2) * 2);
  return { tw, th, scaled: scale < 1 };
}

function planSegments() {
  const duration = currentVideoInfo?.duration ?? 0;
  const needsSplit = duration > SPECS.video.maxSeconds + 1;
  if (!needsSplit) return [{ start: 0, len: null }]; // len null = whole file
  const longMode = document.querySelector('input[name="longMode"]:checked').value;
  if (longMode === "trim") return [{ start: 0, len: SPECS.video.maxSeconds }];
  const segments = [];
  for (let t = 0; t < duration; t += SPECS.video.maxSeconds) {
    segments.push({ start: t, len: Math.min(SPECS.video.maxSeconds, duration - t) });
  }
  return segments;
}

function videoResult(blob, file, mode, seg, i, count) {
  const base = file.name.replace(/\.[^.]+$/, "");
  return {
    blob,
    name: count > 1 ? `${base}-wa-part${i + 1}.mp4` : `${base}-wa-${mode}.mp4`,
    note: `${fmtBytes(blob.size)} (was ${fmtBytes(file.size)})${seg.len != null && count > 1 ? ` · ${fmtTime(seg.len)}` : ""}`,
    previewUrl: URL.createObjectURL(blob),
    isVideo: true,
  };
}

let nativeAvailable = null;
async function hasNativeConverter() {
  if (nativeAvailable !== null) return nativeAvailable;
  try {
    const r = await fetch("api/health");
    nativeAvailable = r.ok && (await r.json()).native === true;
  } catch {
    nativeAvailable = false;
  }
  if (nativeAvailable) engineStatus.textContent = "native ffmpeg (fast)";
  return nativeAvailable;
}

async function processVideo(file) {
  const mode = document.querySelector('input[name="vidMode"]:checked').value;
  const segments = planSegments();
  if (await hasNativeConverter()) {
    return processVideoNative(file, mode, segments);
  }
  return processVideoWasm(file, mode, segments);
}

// Fast path: POST to the local server, which runs real ffmpeg on this machine.
async function processVideoNative(file, mode, segments) {
  const outputs = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    setProgress(
      (i + 0.3) / segments.length,
      segments.length > 1
        ? `Encoding part ${i + 1} of ${segments.length} (native ffmpeg)…`
        : "Encoding video (native ffmpeg — takes seconds)…"
    );
    const params = new URLSearchParams({ mode });
    if (seg.start > 0) params.set("ss", String(seg.start));
    if (seg.len != null) params.set("t", String(seg.len));
    if (currentVideoInfo) {
      params.set("w", String(currentVideoInfo.width));
      params.set("h", String(currentVideoInfo.height));
    }
    const resp = await fetch("api/convert?" + params, { method: "POST", body: file });
    if (!resp.ok) throw new Error(await resp.text());
    const blob = await resp.blob();
    if (blob.size < 1024) throw new Error("Encoding produced an empty file — the input format may be unsupported.");
    outputs.push(videoResult(blob, file, mode, seg, i, segments.length));
  }
  return outputs;
}

// Fallback path: ffmpeg.wasm in the browser (works even with no server,
// e.g. static hosting — but is far slower than native).
async function processVideoWasm(file, mode, segments) {
  const spec = SPECS.video[mode];
  const ffmpeg = await getFFmpeg();

  setProgress(0.05, "Preparing video…");
  const inputName = "input" + (file.name.match(/\.[^.]+$/)?.[0] || ".mp4");
  const data = new Uint8Array(await file.arrayBuffer());
  await ffmpeg.writeFile(inputName, data);

  // Scale args (computed in JS from probed dimensions; ffmpeg auto-rotates
  // on decode, and probeVideo already reports post-rotation dimensions)
  // fps=30 also normalizes odd inputs (e.g. screen recordings with 1000fps
  // timebases) that otherwise blow past H.264 level limits; WhatsApp targets
  // 30fps regardless.
  const filters = ["fps=30"];
  if (currentVideoInfo) {
    const { tw, th, scaled } = targetDims(currentVideoInfo.width, currentVideoInfo.height, spec.longEdge);
    if (scaled) filters.push(`scale=${tw}:${th}`);
  } else {
    // Fallback when metadata probing failed: cap both edges via expression
    filters.push(
      `scale=trunc(iw*min(1\\,${spec.longEdge}/max(iw\\,ih))/2)*2:trunc(ih*min(1\\,${spec.longEdge}/max(iw\\,ih))/2)*2`
    );
  }
  const scaleArgs = ["-vf", filters.join(",")];

  const outputs = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const outName = `out${i}.mp4`;
    const label =
      segments.length > 1
        ? `Encoding part ${i + 1} of ${segments.length} (in-browser — this is slow)…`
        : "Encoding video (in-browser — this can take a while)…";
    setProgress(0.1, label);

    const args = [];
    if (seg.start > 0) args.push("-ss", String(seg.start));
    args.push("-i", inputName);
    if (seg.len != null) args.push("-t", String(seg.len));
    args.push(
      ...scaleArgs,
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
      "-y", outName
    );
    await ffmpeg.exec(args);

    const outData = await ffmpeg.readFile(outName);
    const blob = new Blob([outData.buffer], { type: "video/mp4" });
    if (blob.size < 1024) throw new Error("Encoding produced an empty file — the input format may be unsupported.");
    await ffmpeg.deleteFile(outName);
    outputs.push(videoResult(blob, file, mode, seg, i, segments.length));
  }
  await ffmpeg.deleteFile(inputName);
  return outputs;
}

// ---------- Results ----------
function showResults(outputs) {
  resultsEl.innerHTML = "";
  for (const out of outputs) {
    objectUrls.push(out.previewUrl);
    const row = document.createElement("div");
    row.className = "result-item";
    const thumb = out.isVideo
      ? Object.assign(document.createElement("video"), { src: out.previewUrl, muted: true, playsInline: true })
      : Object.assign(document.createElement("img"), { src: out.previewUrl, alt: "" });
    thumb.className = "thumb";
    const info = document.createElement("div");
    info.className = "info";
    info.innerHTML = `<strong></strong><small></small>`;
    info.querySelector("strong").textContent = out.name;
    info.querySelector("small").textContent = out.note;
    const a = document.createElement("a");
    a.className = "dl";
    a.textContent = "Download";
    a.href = out.previewUrl;
    a.download = out.name;
    row.append(thumb, info, a);
    resultsEl.appendChild(row);
  }
  resultCard.hidden = false;
}
