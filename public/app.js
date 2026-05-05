const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const jobsEl = $("#jobs");
const tpl = $("#job-card-template");
const cardById = new Map();
const pollers = new Map();
const PROGRESSING = new Set(["queued", "in_progress"]);

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data?.error || res.statusText);
  return data;
}

async function checkHealth() {
  try {
    const h = await api("/api/health");
    $("#health").textContent = h.has_key ? "API key loaded" : "⚠ no OPENAI_API_KEY";
    $("#health").style.color = h.has_key ? "var(--ok)" : "var(--danger)";
  } catch {
    $("#health").textContent = "server unreachable";
    $("#health").style.color = "var(--danger)";
  }
}

function modelSizeGuard() {
  const model = $("#model").value;
  const sizeSel = $("#size");
  for (const opt of sizeSel.options) {
    const proOnly = opt.dataset.pro === "1";
    opt.disabled = proOnly && model !== "sora-2-pro";
  }
  if (sizeSel.selectedOptions[0]?.disabled) sizeSel.value = "720x1280";
}
$("#model").addEventListener("change", modelSizeGuard);

function renderCard(job) {
  let card = cardById.get(job.id);
  if (!card) {
    card = tpl.content.firstElementChild.cloneNode(true);
    card.dataset.id = job.id;
    jobsEl.prepend(card);
    cardById.set(job.id, card);
    wireCard(card, job);
  }
  updateCard(card, job);
}

function updateCard(card, job) {
  $(".status", card).textContent = job.status;
  $(".status", card).dataset.s = job.status;
  $(".kind", card).textContent = job.job_kind || "create";
  $(".size", card).textContent = job.size || "";
  $(".seconds", card).textContent = job.seconds ? `${job.seconds}s` : "";
  $(".model", card).textContent = job.model || "";
  $(".prompt", card).textContent = job.prompt || "";
  $(".job-id", card).textContent = job.id;

  const progressEl = $(".progress", card);
  if (PROGRESSING.has(job.status)) {
    progressEl.hidden = false;
    progressEl.querySelector(".bar").style.setProperty("--p", `${job.progress || 0}%`);
    progressEl.querySelector(".pct").textContent = `${Math.round(job.progress || 0)}%`;
  } else {
    progressEl.hidden = true;
  }

  const errEl = $(".error", card);
  if (job.error) { errEl.hidden = false; errEl.textContent = job.error; } else { errEl.hidden = true; }

  const video = $("video", card);
  const thumb = $(".thumb", card);
  if (job.has_local_video) {
    video.src = `/assets/videos/${job.id}.mp4`;
    video.hidden = false; thumb.hidden = true;
  } else if (job.has_local_thumbnail) {
    thumb.src = `/assets/videos/${job.id}.thumb.webp`;
    thumb.hidden = false; video.hidden = true;
  } else {
    video.removeAttribute("src"); video.hidden = true;
    thumb.removeAttribute("src"); thumb.hidden = true;
  }

  const dl = $(".download-mp4", card);
  const dt = $(".download-thumb", card);
  const ds = $(".download-sprite", card);
  const ext = $(".extend-btn", card);
  const edt = $(".edit-btn", card);
  const isDone = job.status === "completed";
  for (const el of [dl, dt, ds, ext, edt]) el.hidden = !isDone;
  if (isDone) {
    dl.href = `/api/videos/${job.id}/download?variant=video`;
    dt.href = `/api/videos/${job.id}/download?variant=thumbnail`;
    ds.href = `/api/videos/${job.id}/download?variant=spritesheet`;
    dl.setAttribute("download", `${job.id}.mp4`);
    dt.setAttribute("download", `${job.id}.webp`);
    ds.setAttribute("download", `${job.id}.jpg`);
  }
}

function wireCard(card, job) {
  $(".delete-btn", card).addEventListener("click", async () => {
    if (!confirm("Delete this video locally and remotely?")) return;
    try {
      await api(`/api/videos/${job.id}`, { method: "DELETE" });
      stopPolling(job.id);
      cardById.delete(job.id);
      card.remove();
    } catch (e) { alert(e.message); }
  });

  const followForm = $(".follow-up", card);
  const cancelBtn = $(".cancel", card);
  cancelBtn.addEventListener("click", () => { followForm.hidden = true; });

  $(".extend-btn", card).addEventListener("click", () => {
    followForm.hidden = false;
    followForm.elements.kind.value = "extend";
    $(".seconds-select", card).hidden = false;
    followForm.elements.prompt.placeholder = "Continue the scene as the camera rises…";
  });
  $(".edit-btn", card).addEventListener("click", () => {
    followForm.hidden = false;
    followForm.elements.kind.value = "edit";
    $(".seconds-select", card).hidden = true;
    followForm.elements.prompt.placeholder = "Shift the color palette to teal, sand, and rust…";
  });

  followForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const kind = followForm.elements.kind.value;
    const prompt = followForm.elements.prompt.value.trim();
    if (!prompt) return;
    const body = { prompt };
    if (kind === "extend") body.seconds = followForm.elements.seconds.value;
    try {
      const newJob = await api(`/api/videos/${job.id}/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      followForm.hidden = true;
      followForm.reset();
      renderCard(newJob);
      startPolling(newJob.id);
    } catch (err) { alert(err.message); }
  });
}

function startPolling(id) {
  if (pollers.has(id)) return;
  const tick = async () => {
    try {
      const job = await api(`/api/videos/${id}`);
      renderCard(job);
      if (!PROGRESSING.has(job.status)) { stopPolling(id); return; }
    } catch (e) { console.warn("poll error", id, e); }
    pollers.set(id, setTimeout(tick, 5000));
  };
  pollers.set(id, setTimeout(tick, 1500));
}
function stopPolling(id) {
  const t = pollers.get(id);
  if (t) clearTimeout(t);
  pollers.delete(id);
}

async function loadLibrary() {
  try {
    const list = await api("/api/videos");
    jobsEl.innerHTML = "";
    cardById.clear();
    for (const job of list) {
      renderCard(job);
      if (PROGRESSING.has(job.status)) startPolling(job.id);
    }
  } catch (e) {
    jobsEl.innerHTML = `<p class="error">${e.message}</p>`;
  }
}

$("#refresh-btn").addEventListener("click", loadLibrary);

$("#create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const btn = $("#submit-btn");
  const errEl = $("#create-error");
  errEl.hidden = true;

  const fd = new FormData();
  fd.append("prompt", form.prompt.value);
  fd.append("model", form.model.value);
  fd.append("size", form.size.value);
  fd.append("seconds", form.seconds.value);
  if (form.input_reference.files[0]) fd.append("input_reference", form.input_reference.files[0]);

  const csv = (form.characters_csv?.value || "").trim();
  if (csv) {
    const ids = csv.split(",").map((s) => s.trim()).filter(Boolean).map((id) => ({ id }));
    fd.append("characters", JSON.stringify(ids));
  }

  btn.disabled = true; btn.textContent = "Submitting…";
  try {
    const job = await fetch("/api/videos", { method: "POST", body: fd }).then(async (r) => {
      const t = await r.text();
      const d = t ? JSON.parse(t) : null;
      if (!r.ok) throw new Error(d?.error || r.statusText);
      return d;
    });
    renderCard(job);
    startPolling(job.id);
    form.prompt.value = "";
    form.input_reference.value = "";
  } catch (err) {
    errEl.hidden = false; errEl.textContent = err.message;
  } finally {
    btn.disabled = false; btn.textContent = "Generate";
  }
});

$("#character-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const out = $("#character-result");
  out.textContent = "Uploading…"; out.style.color = "var(--muted)";
  const fd = new FormData();
  fd.append("name", form.name.value);
  fd.append("video", form.video.files[0]);
  try {
    const r = await fetch("/api/characters", { method: "POST", body: fd });
    const d = await r.json();
    if (!r.ok) throw new Error(d?.error || r.statusText);
    out.style.color = "var(--ok)";
    out.textContent = `Created: ${d.id || JSON.stringify(d)}`;
  } catch (err) {
    out.style.color = "var(--danger)";
    out.textContent = err.message;
  }
});

modelSizeGuard();
checkHealth();
loadLibrary();
