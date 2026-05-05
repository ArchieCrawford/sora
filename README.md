# SORA2 – API Over UI Episode Runner

This repo mirrors the "sora-episode" starter, but everything lives directly in the `SORA2/` root so you can drop it into an existing Node project or run it solo.

```
SORA2/
  package.json            # includes "generate" script
  .env / .env.example     # OpenAI key lives here
  README.md               # this file
  src/
    episode_api_over_ui.json   # episode spec from the brief
    soraApi.js                 # thin fetch wrapper
    generateEpisode.js         # drives npm run generate
    generate_intro_with_dad.ts # advanced pipeline that downloads videos
  assets/                 # reference images for the TS pipeline
  sora_pipeline.json      # richer spec used by generate_intro_with_dad
  outputs/                # generated mp4 files land here
```

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy the env file and set your key:

   ```bash
   cp .env.example .env
   # then edit .env and set OPENAI_API_KEY
   ```

## Generate videos (simple JSON runner)

The command from the instructions is available as-is:

```bash
npm run generate
```

This executes `node src/generateEpisode.js`, which:

- Reads `src/episode_api_over_ui.json`
- Calls the OpenAI `/videos` endpoint via `src/soraApi.js` once per scene
- Waits for each render to finish, downloads the MP4, and saves it to `outputs/generateEpisode/<scene>.mp4`
- Logs each response and writes `episode_results.json` in both the repo root and `outputs/generateEpisode`

## Advanced pipeline (with reference images + downloads)

For the fuller workflow already built in this repo:

```bash
node src/generate_intro_with_dad.ts
```

That TypeScript script consumes `sora_pipeline.json`, resizes the images in `assets/`, submits the jobs, polls until completion, and saves each clip under `outputs/generate_intro_with_dad/<scene>.mp4`.

### Add reusable Sora characters

`src/generate_intro_with_dad.ts` now supports top-level character IDs plus per-scene character references. Example `sora_pipeline.json` shape:

```json
{
  "meta": {
    "model": "sora-2",
    "size": "1280x720"
  },
  "reference_images": {
    "house": "assets/house_photo.jpeg"
  },
  "characters": {
    "me": {
      "id": "char_abc123_xyz",
      "name": "@me"
    },
    "dad": {
      "id": "char_def456_xyz",
      "name": "@dad"
    }
  },
  "scenes": [
    {
      "id": "scene_1_greeting",
      "duration": 8,
      "references": ["house"],
      "characters": ["me", "dad"],
      "prompt": "Cinematic handheld shot outside the house as @dad walks up to @me and smiles."
    }
  ]
}
```

Notes:

- Scene `characters` can be top-level keys like `"me"` or direct objects like `{ "id": "char_abc123_xyz", "name": "@me" }`.
- The script sends only character `id`s to `client.videos.create(...)` and uses `name` locally to warn if your prompt forgot the trigger token.
- Current OpenAI docs say characters can be combined with `input_reference`, but video extensions do not support characters.
- Current OpenAI docs also say human-likeness character uploads are blocked by default unless your account has that access enabled.

Use whichever entrypoint fits your workflow—both run against the same OpenAI project configured in `.env`.

## Web UI (Sora Studio)

Local dev with persistence:

```bash
npm run web
# open http://localhost:3000
```n
The local server (`src/server.js`) writes generated MP4s, thumbnails, and a `jobs.json` manifest under `outputs/web/` so the library survives restarts.

## Deploy to Netlify + GitHub

### 1. Push to GitHub

```bash
git init
git add .
git commit -m 'sora studio'
git branch -M main
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```n
`.gitignore` excludes `.env`, `node_modules/`, and `outputs/`. **Never commit your API key.**

### 2. Connect the repo on Netlify

- New site -> Import from GitHub -> pick this repo.
- Netlify reads `netlify.toml` (publish=`public`, functions=`netlify/functions`).
- In **Site settings -> Environment variables**, add `OPENAI_API_KEY`.
- Deploy.

The browser hits `/api/*` which is rewritten to a single Netlify Function (`netlify/functions/api.js`) that wraps an Express app (`src/serverlessApp.js`).

### Constraints on Netlify (read this)

- **Function payload caps: 6 MB request / 6 MB response.** Short 720p clips fit; `sora-2-pro` 1080p / 20s MP4s likely won't. For large downloads, run the local `npm run web` server or host on Render / Fly / a VM.
- **No persistent disk.** The serverless library list comes from the OpenAI `GET /videos` endpoint each time; nothing is cached on Netlify.
- **10s sync timeout.** Render jobs can take minutes, so the UI fires-and-polls — every poll is a fast call to `GET /videos/{id}`. Don't wait for completion inside a request handler.
- The local Express server (`npm run web`) keeps full local persistence for development and is **not** what Netlify runs.

