// Local web UI for the Sora Videos API
// Endpoints mirror https://developers.openai.com/api/docs/guides/video-generation
import "dotenv/config";
import express from "express";
import multer from "multer";
import OpenAI from "openai";
import { toFile } from "openai/uploads";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const STORAGE_DIR = path.join(ROOT, "outputs", "web");
const VIDEO_DIR = path.join(STORAGE_DIR, "videos");
const ASSET_DIR = path.join(STORAGE_DIR, "assets");
const META_FILE = path.join(STORAGE_DIR, "jobs.json");

for (const dir of [STORAGE_DIR, VIDEO_DIR, ASSET_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

if (!process.env.OPENAI_API_KEY) {
  console.warn("[warn] OPENAI_API_KEY is not set. Create requests will fail.");
}

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 200 * 1024 * 1024 } });

function loadJobs() {
  if (!fs.existsSync(META_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(META_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveJobs(jobs) {
  fs.writeFileSync(META_FILE, JSON.stringify(jobs, null, 2));
}

function upsertJob(record) {
  const jobs = loadJobs();
  const idx = jobs.findIndex((j) => j.id === record.id);
  if (idx >= 0) jobs[idx] = { ...jobs[idx], ...record };
  else jobs.unshift(record);
  saveJobs(jobs);
  return jobs.find((j) => j.id === record.id);
}

function publicJob(record, liveStatus) {
  const merged = { ...record, ...(liveStatus || {}) };
  return {
    id: merged.id,
    status: merged.status,
    progress: merged.progress ?? 0,
    model: merged.model,
    size: merged.size,
    seconds: merged.seconds,
    prompt: merged.prompt,
    created_at: merged.created_at,
    error: merged.error || null,
    has_local_video: fs.existsSync(path.join(VIDEO_DIR, `${merged.id}.mp4`)),
    has_local_thumbnail: fs.existsSync(path.join(VIDEO_DIR, `${merged.id}.thumb.webp`)),
    has_input_reference: Boolean(merged.input_reference_filename),
    input_reference_filename: merged.input_reference_filename || null,
    characters: merged.characters || [],
    parent_video_id: merged.parent_video_id || null,
    job_kind: merged.job_kind || "create",
  };
}

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use("/public", express.static(PUBLIC_DIR));
app.use("/assets", express.static(path.join(ROOT, "assets")));
app.use("/assets/inputs", express.static(ASSET_DIR));
app.use("/assets/videos", express.static(VIDEO_DIR));

app.get("/", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, has_key: Boolean(process.env.OPENAI_API_KEY) });
});

// List local job records
app.get("/api/videos", (_req, res) => {
  const jobs = loadJobs();
  res.json(jobs.map((j) => publicJob(j)));
});

// Create a new video. Accepts multipart/form-data so we can attach input_reference.
app.post("/api/videos", upload.single("input_reference"), async (req, res) => {
  try {
    const { model, size, seconds, prompt, characters } = req.body;
    if (!prompt || !prompt.trim()) return res.status(400).json({ error: "prompt is required" });

    const payload = {
      model: model || "sora-2",
      prompt: prompt.trim(),
    };
    if (size) payload.size = size;
    if (seconds) payload.seconds = String(seconds);

    let parsedCharacters = [];
    if (characters) {
      try {
        const arr = JSON.parse(characters);
        if (Array.isArray(arr)) {
          parsedCharacters = arr
            .map((c) => (typeof c === "string" ? { id: c } : c))
            .filter((c) => c && typeof c.id === "string" && c.id.trim());
        }
      } catch {
        return res.status(400).json({ error: "characters must be a JSON array" });
      }
    }
    if (parsedCharacters.length) payload.characters = parsedCharacters.slice(0, 2);

    let storedRefName = null;
    if (req.file) {
      const ext = path.extname(req.file.originalname || "") || ".png";
      storedRefName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
      fs.writeFileSync(path.join(ASSET_DIR, storedRefName), req.file.buffer);
      payload.input_reference = await toFile(req.file.buffer, req.file.originalname || storedRefName, {
        type: req.file.mimetype || "image/png",
      });
    }

    const job = await client.videos.create(payload);
    const record = upsertJob({
      id: job.id,
      status: job.status,
      progress: job.progress ?? 0,
      model: job.model || payload.model,
      size: job.size || payload.size || null,
      seconds: job.seconds || payload.seconds || null,
      prompt: payload.prompt,
      created_at: job.created_at || Math.floor(Date.now() / 1000),
      input_reference_filename: storedRefName,
      characters: parsedCharacters,
      job_kind: "create",
    });
    res.json(publicJob(record));
  } catch (err) {
    console.error("create error:", err);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Extend a completed video
app.post("/api/videos/:id/extend", async (req, res) => {
  try {
    const { prompt, seconds } = req.body || {};
    if (!prompt || !prompt.trim()) return res.status(400).json({ error: "prompt is required" });
    const body = { video: { id: req.params.id }, prompt: prompt.trim() };
    if (seconds) body.seconds = String(seconds);
    const job = await client.videos.extensions.create(body);
    const record = upsertJob({
      id: job.id,
      status: job.status,
      progress: job.progress ?? 0,
      model: job.model || null,
      size: job.size || null,
      seconds: job.seconds || body.seconds || null,
      prompt: body.prompt,
      created_at: job.created_at || Math.floor(Date.now() / 1000),
      parent_video_id: req.params.id,
      job_kind: "extend",
    });
    res.json(publicJob(record));
  } catch (err) {
    console.error("extend error:", err);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Edit a completed video
app.post("/api/videos/:id/edit", async (req, res) => {
  try {
    const { prompt } = req.body || {};
    if (!prompt || !prompt.trim()) return res.status(400).json({ error: "prompt is required" });
    const job = await client.videos.edits.create({
      video: { id: req.params.id },
      prompt: prompt.trim(),
    });
    const record = upsertJob({
      id: job.id,
      status: job.status,
      progress: job.progress ?? 0,
      model: job.model || null,
      size: job.size || null,
      seconds: job.seconds || null,
      prompt: prompt.trim(),
      created_at: job.created_at || Math.floor(Date.now() / 1000),
      parent_video_id: req.params.id,
      job_kind: "edit",
    });
    res.json(publicJob(record));
  } catch (err) {
    console.error("edit error:", err);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Poll status (also auto-downloads the MP4 + thumbnail when completed)
app.get("/api/videos/:id", async (req, res) => {
  try {
    const job = await client.videos.retrieve(req.params.id);
    const record = upsertJob({
      id: job.id,
      status: job.status,
      progress: job.progress ?? 0,
      model: job.model,
      size: job.size,
      seconds: job.seconds,
      error: job.error?.message || null,
    });

    if (job.status === "completed") {
      const mp4Path = path.join(VIDEO_DIR, `${job.id}.mp4`);
      if (!fs.existsSync(mp4Path)) {
        try {
          const content = await client.videos.downloadContent(job.id, { variant: "video" });
          const buf = Buffer.from(await content.arrayBuffer());
          fs.writeFileSync(mp4Path, buf);
        } catch (e) {
          console.warn(`download mp4 ${job.id} failed:`, e?.message || e);
        }
      }
      const thumbPath = path.join(VIDEO_DIR, `${job.id}.thumb.webp`);
      if (!fs.existsSync(thumbPath)) {
        try {
          const content = await client.videos.downloadContent(job.id, { variant: "thumbnail" });
          const buf = Buffer.from(await content.arrayBuffer());
          fs.writeFileSync(thumbPath, buf);
        } catch {
          // thumbnails are optional
        }
      }
    }

    res.json(publicJob(record));
  } catch (err) {
    console.error("retrieve error:", err);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Force-download (or re-download) a variant
app.get("/api/videos/:id/download", async (req, res) => {
  const variant = String(req.query.variant || "video");
  const id = req.params.id;
  try {
    if (variant === "video") {
      const local = path.join(VIDEO_DIR, `${id}.mp4`);
      if (!fs.existsSync(local)) {
        const content = await client.videos.downloadContent(id, { variant: "video" });
        fs.writeFileSync(local, Buffer.from(await content.arrayBuffer()));
      }
      return res.download(local, `${id}.mp4`);
    }
    if (variant === "thumbnail") {
      const local = path.join(VIDEO_DIR, `${id}.thumb.webp`);
      if (!fs.existsSync(local)) {
        const content = await client.videos.downloadContent(id, { variant: "thumbnail" });
        fs.writeFileSync(local, Buffer.from(await content.arrayBuffer()));
      }
      return res.download(local, `${id}.webp`);
    }
    if (variant === "spritesheet") {
      const local = path.join(VIDEO_DIR, `${id}.sprite.jpg`);
      if (!fs.existsSync(local)) {
        const content = await client.videos.downloadContent(id, { variant: "spritesheet" });
        fs.writeFileSync(local, Buffer.from(await content.arrayBuffer()));
      }
      return res.download(local, `${id}.jpg`);
    }
    res.status(400).json({ error: "unknown variant" });
  } catch (err) {
    console.error("download error:", err);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// Delete from local store + remote
app.delete("/api/videos/:id", async (req, res) => {
  const id = req.params.id;
  let remoteErr = null;
  try {
    await client.videos.delete(id);
  } catch (err) {
    remoteErr = err?.message || String(err);
  }
  for (const f of [`${id}.mp4`, `${id}.thumb.webp`, `${id}.sprite.jpg`]) {
    const p = path.join(VIDEO_DIR, f);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  const jobs = loadJobs().filter((j) => j.id !== id);
  saveJobs(jobs);
  res.json({ ok: true, remote_error: remoteErr });
});

// Upload a character (non-human) source video, returns char_ id
app.post("/api/characters", upload.single("video"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "video file is required" });
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: "name is required" });
    const file = await toFile(req.file.buffer, req.file.originalname || "character.mp4", {
      type: req.file.mimetype || "video/mp4",
    });
    const character = await client.videos.characters.create({ video: file, name: name.trim() });
    res.json(character);
  } catch (err) {
    console.error("character error:", err);
    res.status(500).json({ error: err?.message || String(err) });
  }
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  console.log(`Sora UI listening on http://localhost:${PORT}`);
});
