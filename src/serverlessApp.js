// Express app for serverless hosting (Netlify Functions).
// No local file persistence: library list comes from OpenAI's API,
// downloads are streamed through the function.
import express from "express";
import multer from "multer";
import OpenAI from "openai";
import { toFile } from "openai/uploads";

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

export function createApp() {
  const app = express();
  app.use(express.json({ limit: "5mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, has_key: Boolean(process.env.OPENAI_API_KEY), serverless: true });
  });

  // List videos from OpenAI's API
  app.get("/api/videos", async (_req, res) => {
    try {
      const list = await client.videos.list({ limit: 25, order: "desc" });
      const items = (list.data || list.items || []).map(serializeJob);
      res.json(items);
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  // Create a new video
  app.post("/api/videos", upload.single("input_reference"), async (req, res) => {
    try {
      const { model, size, seconds, prompt, characters } = req.body;
      if (!prompt || !prompt.trim()) return res.status(400).json({ error: "prompt is required" });

      const payload = { model: model || "sora-2", prompt: prompt.trim() };
      if (size) payload.size = size;
      if (seconds) payload.seconds = String(seconds);

      if (characters) {
        try {
          const arr = JSON.parse(characters);
          if (Array.isArray(arr)) {
            const cleaned = arr
              .map((c) => (typeof c === "string" ? { id: c } : c))
              .filter((c) => c && typeof c.id === "string" && c.id.trim())
              .slice(0, 2);
            if (cleaned.length) payload.characters = cleaned;
          }
        } catch {
          return res.status(400).json({ error: "characters must be a JSON array" });
        }
      }

      if (req.file) {
        payload.input_reference = await toFile(req.file.buffer, req.file.originalname || "ref.png", {
          type: req.file.mimetype || "image/png",
        });
      }

      const job = await client.videos.create(payload);
      res.json(serializeJob(job, { prompt: payload.prompt, job_kind: "create" }));
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.post("/api/videos/:id/extend", async (req, res) => {
    try {
      const { prompt, seconds } = req.body || {};
      if (!prompt || !prompt.trim()) return res.status(400).json({ error: "prompt is required" });
      const body = { video: { id: req.params.id }, prompt: prompt.trim() };
      if (seconds) body.seconds = String(seconds);
      const job = await client.videos.extensions.create(body);
      res.json(serializeJob(job, { prompt: body.prompt, job_kind: "extend", parent_video_id: req.params.id }));
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.post("/api/videos/:id/edit", async (req, res) => {
    try {
      const { prompt } = req.body || {};
      if (!prompt || !prompt.trim()) return res.status(400).json({ error: "prompt is required" });
      const job = await client.videos.edits.create({ video: { id: req.params.id }, prompt: prompt.trim() });
      res.json(serializeJob(job, { prompt: prompt.trim(), job_kind: "edit", parent_video_id: req.params.id }));
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.get("/api/videos/:id", async (req, res) => {
    try {
      const job = await client.videos.retrieve(req.params.id);
      res.json(serializeJob(job));
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  // Stream the binary content through the function. Works for thumbnails
  // and most short clips; large MP4s may exceed Netlify's 6MB response cap.
  app.get("/api/videos/:id/download", async (req, res) => {
    const variant = String(req.query.variant || "video");
    try {
      const content = await client.videos.downloadContent(req.params.id, { variant });
      const buf = Buffer.from(await content.arrayBuffer());
      const headers = {
        video: { type: "video/mp4", ext: "mp4" },
        thumbnail: { type: "image/webp", ext: "webp" },
        spritesheet: { type: "image/jpeg", ext: "jpg" },
      }[variant] || { type: "application/octet-stream", ext: "bin" };
      res.setHeader("Content-Type", headers.type);
      res.setHeader("Content-Disposition", `attachment; filename="${req.params.id}.${headers.ext}"`);
      res.send(buf);
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.delete("/api/videos/:id", async (req, res) => {
    try {
      await client.videos.delete(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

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
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  return app;
}

function serializeJob(job, extra = {}) {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress ?? 0,
    model: job.model || null,
    size: job.size || null,
    seconds: job.seconds || null,
    prompt: extra.prompt || job.prompt || "",
    created_at: job.created_at || Math.floor(Date.now() / 1000),
    error: job.error?.message || null,
    has_local_video: false,
    has_local_thumbnail: false,
    has_input_reference: false,
    input_reference_filename: null,
    characters: [],
    parent_video_id: extra.parent_video_id || null,
    job_kind: extra.job_kind || "create",
  };
}
