/** Study Studio: sources, mind map, and grounded questions. */
import { api } from "./sound.js";
import { drawMap } from "./study-map.js";

const $ = (id) => document.getElementById(id);
const toast = (message, tone = "error") => window.showToast?.(message, tone);

let workspace = null;
let sources = [];
let selected = new Set();
let mapView = null;
let artifact = null;
let currentTree = null;
let focusTopic = null;
let focusEvidence = [];
let focusLabel = "";
let history = [];
let asking = false;
let poll = 0;

const status = (text) => {
  $("study-status").textContent = text;
};

async function study(path, options) {
  return api(path, { credentials: "same-origin", ...options });
}

function readySources() {
  return sources.filter((source) => source.status === "ready");
}

function chosenIds() {
  const ready = readySources().map((source) => source.id);
  const picked = ready.filter((id) => selected.has(id));
  return picked.length ? picked : ready;
}

function showPanel(name) {
  for (const panel of ["sources", "map", "chat"]) {
    $(`panel-${panel}`).classList.toggle("is-open", panel === name);
    $(`tab-${panel}`).setAttribute("aria-selected", String(panel === name));
  }
}

function renderSources() {
  const list = $("study-sources");
  list.replaceChildren();
  if (!sources.length) {
    const empty = document.createElement("li");
    empty.className = "note";
    empty.textContent = "No sources yet. Add a file, paste notes, or open a sample.";
    list.append(empty);
    return;
  }
  for (const source of sources) {
    const item = document.createElement("li");
    item.className = "study-source";
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = selected.has(source.id) || (source.status === "ready" && !selected.size);
    box.disabled = source.status !== "ready";
    box.addEventListener("change", () => {
      if (box.checked) selected.add(source.id);
      else selected.delete(source.id);
    });
    label.append(box, document.createTextNode(source.title));
    const meta = document.createElement("small");
    meta.textContent = [source.status, source.coverage || source.error].filter(Boolean).join(" · ");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Delete";
    remove.addEventListener("click", async () => {
      await study(`/api/study/workspaces/${workspace.id}/sources/${source.id}`, { method: "DELETE" });
      selected.delete(source.id);
      await refresh();
    });
    item.append(label, meta, remove);
    list.append(item);
    if (box.checked) selected.add(source.id);
  }
}

function renderSamples(samples) {
  const box = $("study-samples");
  box.replaceChildren();
  for (const sample of samples) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = sample.title;
    button.addEventListener("click", () => addSample(sample.id));
    box.append(button);
  }
}

function renderLanguages(languages) {
  const select = $("study-language");
  const keep = select.value;
  select.replaceChildren();
  for (const [code, name] of Object.entries(languages)) {
    const option = document.createElement("option");
    option.value = code;
    option.textContent = name;
    select.append(option);
  }
  const codes = [...select.options].map((option) => option.value);
  select.value = codes.includes(keep) ? keep : "en-IN";
}

function outlineItem(node) {
  const item = document.createElement("li");
  const row = document.createElement("div");
  row.className = "topic";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = node.label;
  row.append(label);
  if (node.children?.length) {
    const expand = document.createElement("button");
    expand.type = "button";
    expand.textContent = "Collapse";
    expand.setAttribute("aria-expanded", "true");
    expand.addEventListener("click", (event) => {
      event.stopPropagation();
      const open = expand.getAttribute("aria-expanded") === "true";
      expand.setAttribute("aria-expanded", String(!open));
      expand.textContent = open ? "Expand" : "Collapse";
      nested.hidden = open;
    });
    row.append(expand);
  }
  const explain = document.createElement("button");
  explain.type = "button";
  explain.textContent = "Explain";
  explain.addEventListener("click", () => askTopic(node));
  row.append(explain);
  item.append(row);
  const nested = document.createElement("ul");
  for (const child of node.children || []) nested.append(outlineItem(child));
  item.append(nested);
  return item;
}

function renderOutline(tree) {
  const box = $("study-outline");
  box.replaceChildren();
  if (!tree) return;
  const list = document.createElement("ul");
  list.append(outlineItem(tree));
  box.append(list);
}

async function showMap(payload) {
  artifact = payload;
  currentTree = payload.tree;
  $("study-map-empty").hidden = true;
  const kind = $("study-map-kind");
  kind.hidden = false;
  kind.textContent = payload.used_model
    ? "This map was generated by Sarvam from the source sections."
    : "This is an outline map. Add a Sarvam key to generate a semantic map.";
  renderOutline(payload.tree);
  try {
    if (mapView) mapView.setTree(payload.tree);
    else mapView = await drawMap($("study-map"), payload.tree, (id) => {
      const node = findNode(currentTree, id);
      if (node) askTopic(node);
    });
    mapView?.fit();
  } catch (error) {
    toast("The drawing could not load, so use the outline.");
    $("study-map-empty").hidden = false;
    $("study-map-empty").textContent = "The interactive drawing is unavailable. Use the outline to open topics.";
  }
}

function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children || []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

async function waitFor(jobId) {
  for (let i = 0; i < 700; i += 1) {
    const job = await study(`/api/study/jobs/${jobId}`);
    status(job.stage || job.status);
    if (job.status === "ready") return job;
    if (job.status === "failed") throw new Error(job.error || "That job failed.");
    await new Promise((resolve) => {
      poll = window.setTimeout(resolve, 700);
    });
  }
  throw new Error("This is taking too long. Please try again.");
}

async function refresh() {
  const data = await study("/api/study/session");
  workspace = data.workspace;
  sources = data.sources;
  renderSamples(data.samples || []);
  renderLanguages(data.languages || { "en-IN": "English" });
  renderSources();
  const maps = (data.artifacts || []).filter((item) => item.kind === "mindmap");
  if (maps.length && !artifact) {
    const full = await study(`/api/study/artifacts/${maps[0].id}`);
    await showMap(full.payload);
  }
  status(data.live ? "Workspace ready. A live map uses Sarvam to build concepts from the source." : "Workspace ready. Maps can be built from the source outline without a key.");
}

async function addSample(name) {
  status("Opening the sample…");
  const result = await study(`/api/study/workspaces/${workspace.id}/samples/${name}`, { method: "POST" });
  await waitFor(result.job.id);
  selected.add(result.source.id);
  await refresh();
}

async function askTopic(node) {
  focusTopic = node.topic_id || node.id;
  focusEvidence = node.evidence_ids || [];
  focusLabel = node.label;
  $("study-focus-note").textContent = `Focus: ${node.label}. The answer will use this topic and the selected sources.`;
  $("study-question").value = `Explain ${node.label}`;
  showPanel("chat");
  mapView?.focus(node.id);
  await submitQuestion(`Explain ${node.label}`);
}

function addMessage(role, text, citations = []) {
  const item = document.createElement("div");
  item.className = `study-msg ${role === "you" ? "you" : "bot"}`;
  const body = document.createElement("p");
  body.textContent = text;
  item.append(body);
  if (citations.length) {
    const cites = document.createElement("div");
    cites.className = "study-cites";
    for (const citation of citations) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `${citation.source_title}: ${citation.locator}`;
      button.addEventListener("click", () => showPassage(citation.chunk_id));
      cites.append(button);
    }
    item.append(cites);
  }
  $("study-thread").append(item);
}

async function showPassage(chunkId) {
  const passage = await study(`/api/study/chunks/${chunkId}`);
  $("study-passage").hidden = false;
  $("study-passage-title").textContent = `${passage.source_title} · ${passage.section_path}`;
  $("study-passage-text").textContent = passage.text;
  $("study-passage").scrollIntoView({ block: "nearest" });
}

$("study-upload").addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = $("study-file").files[0];
  if (!file) return toast("Choose a file first.");
  if (!$("study-keep").checked) return toast("Please agree to keep the source for Study Studio.");
  const body = new FormData();
  body.append("file", file);
  body.append("title", file.name);
  status("Uploading…");
  try {
    const result = await study(`/api/study/workspaces/${workspace.id}/sources`, { method: "POST", body });
    await waitFor(result.job.id);
    selected.add(result.source.id);
    $("study-file").value = "";
    await refresh();
  } catch (error) {
    toast(error.message);
    status(error.message);
  }
});

$("study-paste").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = $("study-text").value.trim();
  if (!text) return toast("Paste some notes first.");
  status("Reading the notes…");
  try {
    const result = await study(`/api/study/workspaces/${workspace.id}/paste`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: $("study-title").value.trim() || "Pasted notes", text }),
    });
    await waitFor(result.job.id);
    selected.add(result.source.id);
    $("study-text").value = "";
    await refresh();
  } catch (error) {
    toast(error.message);
    status(error.message);
  }
});

$("study-make").addEventListener("click", async () => {
  const ids = chosenIds();
  if (!ids.length) return toast("Add a source that is ready.");
  status("Making the map…");
  $("study-make").disabled = true;
  try {
    const job = await study(`/api/study/workspaces/${workspace.id}/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "mindmap",
        source_ids: ids,
        language: $("study-language").value,
        focus: $("study-focus").value.trim(),
        depth: Number($("study-depth").value),
      }),
    });
    const done = await waitFor(job.id);
    const full = done.artifact || (await study(`/api/study/artifacts/${done.result_id}`));
    await showMap(full.payload);
    showPanel("map");
    status(full.payload.used_model ? "Sarvam map ready. Click a topic for an explanation." : "Outline map ready. Click a topic for an explanation.");
  } catch (error) {
    toast(error.message);
    status(error.message);
  } finally {
    $("study-make").disabled = false;
  }
});

async function submitQuestion(question) {
  if (!question || asking) return;
  asking = true;
  addMessage("you", question);
  $("study-question").value = "";
  status("Looking in the selected sources…");
  try {
    const reply = await study(`/api/study/workspaces/${workspace.id}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question,
        source_ids: chosenIds(),
        focus_topic_id: focusTopic,
        focus_label: focusLabel,
        evidence_ids: focusEvidence,
        language: $("study-language").value,
        history,
      }),
    });
    addMessage("bot", reply.answer, reply.citations || []);
    history.push({ role: "student", text: question }, { role: "tutor", text: reply.answer });
    status("Answer ready.");
  } catch (error) {
    toast(error.message);
    status(error.message);
  } finally {
    asking = false;
  }
}

$("study-ask").addEventListener("submit", async (event) => {
  event.preventDefault();
  await submitQuestion($("study-question").value.trim());
});

$("study-fit").addEventListener("click", () => mapView?.fit());
$("study-full").addEventListener("click", async () => {
  const wrap = $("study-map-wrap");
  if (document.fullscreenElement) await document.exitFullscreen();
  else await wrap.requestFullscreen();
  mapView?.fit();
});

for (const name of ["sources", "map", "chat"]) {
  $(`tab-${name}`).addEventListener("click", () => showPanel(name));
}

window.addEventListener("beforeunload", () => window.clearTimeout(poll));

showPanel("sources");
refresh().catch((error) => {
  status(error.message);
  toast(error.message);
});
