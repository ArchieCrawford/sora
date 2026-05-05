import 'dotenv/config'
import fs from 'fs'
import path from 'path'
import sharp from 'sharp'
import OpenAI from 'openai'
import { fileURLToPath } from 'url'

const OPENAI_API_KEY = process.env.OPENAI_API_KEY
const API_URL = 'https://api.openai.com/v1/videos'
const POLL_INTERVAL_MS = 5000

if (!OPENAI_API_KEY) {
  throw new Error('OPENAI_API_KEY is not set')
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const openaiClient = new OpenAI({ apiKey: OPENAI_API_KEY })

// Path to your house-only reference image inside the project
const HOUSE_IMAGE_PATH = path.join(__dirname, '..', 'assets', 'house_photo.jpeg')

async function createVideoJob(scene, model, defaultSize, defaultSeconds) {
  const seconds = String(scene.seconds || defaultSeconds)
  const size = defaultSize
  const sizeParts = size.split('x').map((value) => parseInt(value, 10)).filter((value) => !Number.isNaN(value))
  const targetWidth = sizeParts[0]
  const targetHeight = sizeParts[1]

  const payload = {
    model,
    prompt: scene.prompt,
    seconds,
    size
  }

  // Read the house image if it exists
  let houseImageBuffer = null
  try {
    houseImageBuffer = fs.readFileSync(HOUSE_IMAGE_PATH)
  } catch (err) {
    console.warn(
      `Warning: could not read house reference image at ${HOUSE_IMAGE_PATH}. Continuing without input_reference.`
    )
  }

  // We’ll send multipart/form-data: JSON fields + optional file
  const form = new FormData()
  form.append('model', payload.model)
  form.append('prompt', payload.prompt)
  form.append('seconds', payload.seconds)
  form.append('size', payload.size)

  if (houseImageBuffer) {
    try {
      const resizedBuffer = targetWidth && targetHeight
        ? await sharp(houseImageBuffer)
            .resize(targetWidth, targetHeight, { fit: 'cover' })
            .jpeg()
            .toBuffer()
        : await sharp(houseImageBuffer).jpeg().toBuffer()

      const blob = new Blob([resizedBuffer], { type: 'image/jpeg' })
      form.append('input_reference', blob, 'house_photo.jpeg')
      // Match the requested video resolution so the API accepts the reference.
    } catch (err) {
      console.warn(`Warning: failed to preprocess house reference image: ${err.message}`)
    }
  }

  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OPENAI_API_KEY}`
      // NOTE: do NOT set Content-Type manually; fetch + FormData will handle it.
    },
    body: form
  })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Video create failed for scene ${scene.id}: ${res.status} ${body}`)
  }

  const json = await res.json()
  return json
}

async function waitForVideoCompletion(videoId) {
  while (true) {
    const job = await openaiClient.videos.retrieve(videoId)
    if (job.status === 'completed') return job
    if (job.status === 'failed') {
      const message = job.error?.message || `Video job ${videoId} failed`
      throw new Error(message)
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
}

async function downloadVideo(videoId) {
  const response = await openaiClient.videos.downloadContent(videoId, { variant: 'video' })
  const arrayBuffer = await response.arrayBuffer()
  return Buffer.from(arrayBuffer)
}

export { createVideoJob, waitForVideoCompletion, downloadVideo }
