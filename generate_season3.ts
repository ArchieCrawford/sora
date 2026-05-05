// @ts-nocheck
import 'dotenv/config'
import fs from 'fs'
import path from 'path'
import OpenAI from 'openai'

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 10 * 60 * 1000 })
const OPENAI_API_KEY = process.env.OPENAI_API_KEY
const API_URL = 'https://api.openai.com/v1/videos'

const POLL_INTERVAL_MS = 20000
const SUPPORTED_DURATIONS = new Set(['4', '8', '12'])
const MAX_RETRIES = 12

async function withRetry(fn, label) {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err) {
      attempt += 1
      const message = err?.message || String(err)
      if (attempt >= MAX_RETRIES) {
        throw new Error(`${label} failed after ${attempt} attempts: ${message}`)
      }
      const jitter = Math.floor(Math.random() * 750)
      const backoff = Math.min(120000, 2000 * attempt * attempt + jitter)
      console.warn(`${label} attempt ${attempt} failed: ${message}. Retrying in ${backoff}ms...`)
      await new Promise((resolve) => setTimeout(resolve, backoff))
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForVideoCompletion(videoId) {
  while (true) {
    const video = await withRetry(() => client.videos.retrieve(videoId), 'poll video')
    if (video.status === 'completed') return video
    if (video.status === 'failed') {
      throw new Error(video.error?.message ?? 'Video generation failed')
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

async function createVideoBuffer(params) {
  const job = await withRetry(async () => {
    const form = new FormData()
    form.append('model', params.model)
    form.append('prompt', params.prompt)
    form.append('seconds', params.seconds)
    form.append('size', params.size)

    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`
      },
      body: form
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error(`create video request failed: ${res.status} ${text}`)
    }
    const job = await res.json()
    if (!job?.id) throw new Error(`create video response missing id: ${JSON.stringify(job)}`)
    fs.writeFileSync(path.join(params.outputDir, `${params.shotId}.job.json`), JSON.stringify(job, null, 2))
    return job
  }, 'create video')

  const completedJob = job.status === 'completed' ? job : await waitForVideoCompletion(job.id)

  const response = await withRetry(
    () => client.videos.downloadContent(completedJob.id, { variant: 'video' }),
    'download video'
  )
  const arrayBuffer = await response.arrayBuffer()
  return Buffer.from(arrayBuffer)
}

function normalizeStory(raw, inputBaseName) {
  const meta = raw.meta || {}
  const title = meta.title || meta.series_title || 'Untitled Episode'
  const season = meta.season || 1
  const style = meta.style || meta.global_style || 'cinematic realism'
  const default_seconds = String(meta.default_seconds || '8')
  const size = meta.size || '1280x720'
  const model = meta.model || 'sora-2'

  const characters = raw.characters || {}
  const locations = raw.locations || {}

  const scenes = (raw.scenes || []).map((scene) => {
    const sceneId = scene.id || scene.scene_id || 'scene'
    const location = scene.location || scene.location_id || 'unknown_location'
    const beats = scene.beats || scene.title || 'No beats provided'

    const shots = (scene.shots || []).map((shot: any) => {
      const shotId = shot.id || shot.shot_id || `${sceneId}_shot`
      return {
        id: shotId,
        seconds: String(shot.seconds || default_seconds),
        focus_characters: shot.focus_characters || [],
        camera: shot.camera || 'cinematic camera',
        action: shot.action || 'visual action',
        audio: shot.audio,
        dialogue: shot.dialogue || []
      }
    })

    return { id: sceneId, title: scene.title || sceneId, location, beats, shots }
  })

  const outDir = path.join(process.cwd(), 'outputs', inputBaseName)

  return { meta: { title, season, style, default_seconds, size, model }, characters, locations, scenes, outDir }
}

function coerceDuration(seconds, sceneId, shotId) {
  if (SUPPORTED_DURATIONS.has(seconds)) return seconds
  console.warn(
    `Shot ${shotId} in ${sceneId} requested ${seconds}s, but only 4/8/12 are supported. Using 8s instead.`
  )
  return '8'
}

function buildPrompt(story, scene, shot) {
  const location = story.locations[scene.location] || { description: 'A nondescript location' }
  const chars = (shot.focus_characters || []).map((id: string) => story.characters[id]).filter(Boolean)
  const charBlock = chars
    .map((c: any) => {
      const desc = c.description || c.identity_lock?.appearance || 'Character description'
      const outfit = c.outfit || c.wardrobe_lock?.outfits?.[c.wardrobe_lock?.default_outfit_id] || 'outfit'
      return `${c.short_name || id}: ${desc}. Outfit: ${outfit}.`
    })
    .join(' ')

  const dialogue = (shot.dialogue || [])
    .map((d: any) => `${d.character}: "${d.line}"`)
    .join(' ')

  const prompt = `
High-end cinematic episode, consistent characters and outfits across the series.

Series title: ${story.meta.title}, Season ${story.meta.season}
Scene: ${scene.id} - ${scene.title}
Scene beats: ${scene.beats}

Characters in this shot:
${charBlock || 'Primary characters as established previously.'}

Location:
${location.description}

Camera style:
${shot.camera}

Visual action in this shot:
${shot.action}

Dialogue to reflect in lip-sync and acting:
${dialogue || 'Natural dialogue matching the described characters.'}

Audio and tone:
${shot.audio || 'audio that matches the scene, with cinematic sound design and subtle music'}

Overall visual style:
${story.meta.style}
`.trim()
  return prompt
}

async function main() {
  const inputPath = process.argv[2]
  if (!inputPath) {
    throw new Error('Usage: node generate_season3.ts <episode.json>')
  }

  const storyPath = path.resolve(process.cwd(), inputPath)
  const inputBaseName = path.basename(storyPath, path.extname(storyPath))
  const OUTPUT_DIR = path.resolve('outputs', inputBaseName)

  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true })
  }

  const raw = fs.readFileSync(storyPath, 'utf8')
  const story = normalizeStory(JSON.parse(raw), inputBaseName)

  for (const scene of story.scenes) {
    for (const shot of scene.shots) {
      const seconds = coerceDuration(shot.seconds || story.meta.default_seconds, scene.id, shot.id)
      const prompt = buildPrompt(story, scene, shot)

      const buffer = await createVideoBuffer({
        model: story.meta.model,
        prompt,
        size: story.meta.size,
        seconds,
        outputDir: OUTPUT_DIR,
        shotId: shot.id
      })
      const filename = path.join(OUTPUT_DIR, `${shot.id}.mp4`)
      fs.writeFileSync(filename, buffer)
      console.log(`Saved ${filename}`)
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
