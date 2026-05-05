import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { createVideoJob, waitForVideoCompletion, downloadVideo } from './soraApi.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const episodePath = path.join(__dirname, 'episode_api_over_ui.json')
const outputDir = path.join(__dirname, '..', 'outputs', 'generateEpisode')

function ensureOutputDir() {
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true })
  }
}

async function main() {
  const raw = fs.readFileSync(episodePath, 'utf8')
  const episode = JSON.parse(raw)

  const model = episode.model || 'sora-2'
  const size = episode.size || '1280x720'
  const defaultSeconds = episode.defaultSeconds || 12

  ensureOutputDir()

  const results = []

  for (const scene of episode.scenes) {
    console.log(`Creating video for scene: ${scene.id}`)
    const job = await createVideoJob(scene, model, size, defaultSeconds)
    console.log(`Scene ${scene.id} response:`)
    console.log(JSON.stringify(job, null, 2))
    const completedJob = job.status === 'completed' ? job : await waitForVideoCompletion(job.id)
    console.log(`Scene ${scene.id} completed with status: ${completedJob.status}`)

    const videoBuffer = await downloadVideo(completedJob.id)
    const videoPath = path.join(outputDir, `${scene.id}.mp4`)
    fs.writeFileSync(videoPath, videoBuffer)
    console.log(`Saved ${videoPath}`)

    const sceneResult = {
      sceneId: scene.id,
      jobId: job.id,
      initialResponse: job,
      finalResponse: completedJob,
      videoPath
    }
    results.push(sceneResult)

    const perScenePath = path.join(outputDir, `${scene.id}.json`)
    fs.writeFileSync(perScenePath, JSON.stringify(sceneResult, null, 2), 'utf8')
    console.log(`Saved ${perScenePath}`)
  }

  const summary = { episodeTitle: episode.title, results }
  const rootSummaryPath = path.join(__dirname, '..', 'episode_results.json')
  fs.writeFileSync(rootSummaryPath, JSON.stringify(summary, null, 2), 'utf8')
  console.log(`Saved episode_results.json to ${rootSummaryPath}`)

  const outputSummaryPath = path.join(outputDir, 'episode_results.json')
  fs.writeFileSync(outputSummaryPath, JSON.stringify(summary, null, 2), 'utf8')
  console.log(`Saved episode_results.json to ${outputSummaryPath}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
