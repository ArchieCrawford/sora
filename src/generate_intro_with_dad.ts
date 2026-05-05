// @ts-nocheck

import OpenAI from "openai";
import { toFile } from "openai/uploads";
import fs from "fs";
import path from "path";

import "dotenv/config";

const PIPELINE_ARG = process.argv[2];
const PIPELINE_FILE = path.resolve(
  process.cwd(),
  PIPELINE_ARG || process.env.PIPELINE_FILE || "sora_pipeline.json"
);
const OUTPUT_SUBDIR =
  process.env.OUTPUT_SUBDIR ||
  path.basename(PIPELINE_FILE, path.extname(PIPELINE_FILE)) ||
  "generate_intro_with_dad";
const OUTPUT_DIR = path.resolve(process.cwd(), "outputs", OUTPUT_SUBDIR);
const PREPARED_REFERENCE_DIR = path.resolve(OUTPUT_DIR, "_prepared_references");
const POLL_INTERVAL_MS = 5000;
const FORCE_REGENERATE = process.env.FORCE_REGENERATE === "1";
const RESIZE_REFERENCES = process.env.RESIZE_REFERENCES !== "0";
const SUPPORTED_DURATIONS = new Set(["4", "8", "12", "16", "20"]);
const SUPPORTED_SIZES_BY_MODEL = {
  "sora-2": new Set(["720x1280", "1280x720"]),
  "sora-2-pro": new Set(["720x1280", "1280x720", "1024x1792", "1792x1024", "1080x1920", "1920x1080"]),
};
const MIME_MAP = {
  ".jpeg": { mime: "image/jpeg", format: "jpeg" },
  ".jpg": { mime: "image/jpeg", format: "jpeg" },
  ".png": { mime: "image/png", format: "png" },
  ".webp": { mime: "image/webp", format: "webp" },
  ".mp4": { mime: "video/mp4" },
};

const IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
let sharpModulePromise;

async function getSharp() {
  if (!sharpModulePromise) {
    sharpModulePromise = import("sharp")
      .then((module) => module.default)
      .catch((error) => {
        throw new Error(
          `Failed to load sharp. Install a runtime-compatible sharp build before using image references. ${error?.message || error}`
        );
      });
  }

  return sharpModulePromise;
}

function getMimeMeta(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext];
}

function parseSize(size) {
  if (!size) return null;
  const match = size.match(/^(\d+)x(\d+)$/i);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { width, height };
}

function loadPipeline() {
  if (!fs.existsSync(PIPELINE_FILE)) {
    throw new Error(`Missing pipeline file: ${PIPELINE_FILE}`);
  }
  const raw = fs.readFileSync(PIPELINE_FILE, "utf8");
  return JSON.parse(raw);
}

function buildReferenceMetadata(referenceImages = {}) {
  const metadata = {};
  for (const [key, value] of Object.entries(referenceImages)) {
    const config =
      typeof value === "string"
        ? { path: value }
        : value && typeof value === "object"
          ? value
          : null;
    if (!config?.path) {
      throw new Error(`Reference image "${key}" must be a string path or an object with a "path".`);
    }

    const relativePath = config.path;
    const absolutePath = path.resolve(process.cwd(), relativePath);
    if (!fs.existsSync(absolutePath)) {
      throw new Error(`Missing reference image for "${key}": ${absolutePath}`);
    }
    const mimeMeta = getMimeMeta(absolutePath);
    if (!mimeMeta) {
      throw new Error(`Unsupported file type for "${key}": ${absolutePath}`);
    }
    metadata[key] = {
      absolutePath,
      fit: config.fit || "cover",
      background: config.background || "#000000",
      ...mimeMeta,
    };
  }
  return metadata;
}

function buildCharacterMetadata(characters = {}) {
  const metadata = {};

  for (const [key, value] of Object.entries(characters)) {
    if (typeof value === "string") {
      metadata[key] = { id: value, name: null };
      continue;
    }

    if (!value || typeof value !== "object") {
      throw new Error(`Character "${key}" must be a string ID or an object with an "id".`);
    }

    if (!value.id || typeof value.id !== "string") {
      throw new Error(`Character "${key}" is missing a valid "id".`);
    }

    metadata[key] = {
      id: value.id,
      name: value.name || value.prompt_name || null,
    };
  }

  return metadata;
}

function resolveCharacterEntry(entry, characterMetadata, sceneId, index) {
  if (typeof entry === "string") {
    const referencedCharacter = characterMetadata[entry];
    if (referencedCharacter) {
      return referencedCharacter;
    }

    if (entry.startsWith("char_")) {
      return { id: entry, name: null };
    }

    throw new Error(`Scene ${sceneId} references unknown character "${entry}".`);
  }

  if (!entry || typeof entry !== "object") {
    throw new Error(`Scene ${sceneId} has an invalid character entry at index ${index}.`);
  }

  if (entry.ref) {
    const referencedCharacter = characterMetadata[entry.ref];
    if (!referencedCharacter) {
      throw new Error(`Scene ${sceneId} references unknown character "${entry.ref}".`);
    }

    return {
      id: referencedCharacter.id,
      name: entry.name || entry.prompt_name || referencedCharacter.name || null,
    };
  }

  if (!entry.id || typeof entry.id !== "string") {
    throw new Error(`Scene ${sceneId} has a character entry without a valid "id".`);
  }

  return {
    id: entry.id,
    name: entry.name || entry.prompt_name || null,
  };
}

function resolveSceneCharacters(scene, characterMetadata, prompt) {
  const rawCharacters = scene.characters || scene.character_refs || scene.focus_characters || [];
  if (!Array.isArray(rawCharacters) || !rawCharacters.length) {
    return [];
  }

  const resolvedCharacters = rawCharacters.map((entry, index) =>
    resolveCharacterEntry(entry, characterMetadata, scene.id, index)
  );

  if (resolvedCharacters.length > 2) {
    console.warn(
      `Scene ${scene.id} requested ${resolvedCharacters.length} characters, but the API currently supports up to 2. Using the first 2.`
    );
  }

  const selectedCharacters = resolvedCharacters.slice(0, 2);

  for (const character of selectedCharacters) {
    if (character.name && !prompt.includes(character.name)) {
      console.warn(
        `Scene ${scene.id} references character ${character.id} with prompt token "${character.name}", but that token was not found in the prompt.`
      );
    }
  }

  return selectedCharacters.map((character) => ({ id: character.id }));
}

function warnIfModelSizeLooksInvalid(model, size, sceneId) {
  const supportedSizes = SUPPORTED_SIZES_BY_MODEL[model];
  if (!supportedSizes || supportedSizes.has(size)) {
    return;
  }

  console.warn(
    `Scene ${sceneId} is using size ${size} with model ${model}. Current docs list ${model} sizes as: ${Array.from(
      supportedSizes
    ).join(", ")}. The API may reject this job.`
  );
}

async function loadReferenceFile(referenceMetadata, referenceName, targetSize) {
  const entry = referenceMetadata[referenceName];
  if (!entry) {
    throw new Error(`Reference "${referenceName}" was not defined in pipeline.`);
  }

  const { absolutePath, mime: mimeType, format, fit, background } = entry;
  const filename = path.basename(absolutePath);
  const parsedSize = RESIZE_REFERENCES && targetSize && IMAGE_MIME_TYPES.has(mimeType) ? targetSize : null;
  const needsImageProcessing = Boolean(parsedSize);

  if (!needsImageProcessing) {
    return toFile(fs.createReadStream(absolutePath), filename, { type: mimeType });
  }

  const sharp = await getSharp();
  const metadata = await sharp(absolutePath).metadata();

  if (metadata.width === parsedSize.width && metadata.height === parsedSize.height) {
    return toFile(fs.createReadStream(absolutePath), filename, { type: mimeType });
  }

  if (!fs.existsSync(PREPARED_REFERENCE_DIR)) {
    fs.mkdirSync(PREPARED_REFERENCE_DIR, { recursive: true });
  }

  const preparedPath = path.join(
    PREPARED_REFERENCE_DIR,
    `${referenceName}-${parsedSize.width}x${parsedSize.height}-${fit}.png`
  );

  console.log(
    `Preparing reference ${referenceName} from ${metadata.width || "unknown"}x${metadata.height || "unknown"} to ${parsedSize.width}x${parsedSize.height} using fit=${fit}`
  );

  await sharp(absolutePath)
    .resize(parsedSize.width, parsedSize.height, { fit, background })
    .png()
    .toFile(preparedPath);

  const preparedMetadata = await sharp(preparedPath).metadata();
  if (preparedMetadata.width !== parsedSize.width || preparedMetadata.height !== parsedSize.height) {
    throw new Error(
      `Prepared reference ${preparedPath} is ${preparedMetadata.width}x${preparedMetadata.height}, expected ${parsedSize.width}x${parsedSize.height}`
    );
  }

  return toFile(fs.createReadStream(preparedPath), path.basename(preparedPath), { type: "image/png" });
}

function ensureOutputDir() {
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }
}

async function waitForCompletion(client, jobId) {
  while (true) {
    const job = await client.videos.retrieve(jobId);
    if (job.status === "completed") return job;
    if (job.status === "failed") {
      throw new Error(job.error?.message || `Video job ${jobId} failed`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

async function downloadVideo(client, jobId, targetPath) {
  const response = await client.videos.downloadContent(jobId, { variant: "video" });
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  fs.writeFileSync(targetPath, buffer);
}

async function generateIntro() {
  try {
    const pipeline = loadPipeline();
    const referenceMetadata = buildReferenceMetadata(pipeline.reference_images || {});
    const characterMetadata = buildCharacterMetadata(pipeline.characters || {});
    const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    ensureOutputDir();
    const failedScenes = [];

    for (const scene of pipeline.scenes || []) {
      const filePath = path.join(OUTPUT_DIR, `${scene.id}.mp4`);
      if (!FORCE_REGENERATE && fs.existsSync(filePath)) {
        console.log(`Skipping ${scene.id} because ${filePath} already exists`);
        continue;
      }

      try {
        const model = scene.model || pipeline.meta?.model || "sora-2";
        const size = scene.size || pipeline.meta?.size || "1280x720";
        const requestedDuration = scene.duration ? String(scene.duration) : "8";
        const duration = SUPPORTED_DURATIONS.has(requestedDuration) ? requestedDuration : "12";
        const targetSize = parseSize(size);
        const prompt = scene.prompt;
        if (!prompt) {
          console.warn(`Skipping ${scene.id} because it has no prompt`);
          continue;
        }

        warnIfModelSizeLooksInvalid(model, size, scene.id);

        if (requestedDuration !== duration) {
          console.warn(
            `Scene ${scene.id} requested ${requestedDuration}s but the current script only accepts 4/8/12/16/20. Using ${duration}s instead.`
          );
        }

        const referenceNames = scene.references || [];
        const primaryReferenceName = referenceNames[0];
        let primaryReference;
        if (primaryReferenceName) {
          primaryReference = await loadReferenceFile(referenceMetadata, primaryReferenceName, targetSize);
          const ignored = referenceNames.slice(1);
          if (ignored.length) {
            console.warn(
              `Scene ${scene.id} only supports one input_reference. Using "${primaryReferenceName}" and ignoring: ${ignored.join(", ")}`
            );
          }
        }

        const characters = resolveSceneCharacters(scene, characterMetadata, prompt);

        console.log(
          `Creating video job for ${scene.id} (${model}, ${size}, ${duration}s${characters.length ? `, ${characters.length} character(s)` : ""})`
        );
        const jobPayload = {
          model,
          size,
          seconds: duration,
          prompt,
        };

        if (primaryReference) {
          jobPayload.input_reference = primaryReference;
        }

        if (characters.length) {
          jobPayload.characters = characters;
        }

        const job = await client.videos.create(jobPayload);

        console.log(`Job created for ${scene.id}: ${job.id}`);
        console.log(`Poll with GET /v1/videos/${job.id}\n`);

        console.log(`Waiting for ${scene.id} to complete...`);
        await waitForCompletion(client, job.id);
        await downloadVideo(client, job.id, filePath);
        console.log(`Saved ${scene.id} to ${filePath}\n`);
      } catch (error) {
        failedScenes.push(scene.id);
        console.error(`Failed scene ${scene.id}:`);
        console.error(error?.message || error);
      }
    }

    if (failedScenes.length) {
      console.error(`Finished with ${failedScenes.length} failed scene(s): ${failedScenes.join(", ")}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error("Failed to generate intro scenes:");
    console.error(error?.message || error);
    process.exit(1);
  }
}

generateIntro();
