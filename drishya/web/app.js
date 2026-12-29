const $ = (id) => document.getElementById(id);
const player = $("player");
const playerShell = $("player-shell");
const watchView = $("watch");
const browseView = $("browse");
const voice = new Audio();
const bell = new Audio("/api/chime");

let lecture = null;
let currentEditionMeta = null;
let startData = null;
let heard = -1;
let mode = "idle";
let turn = 0;
let recorder = null;
let recording = "";
let recordingStream = null;
let listenToken = 0;
let posed = -1;
let names = {};
let scrubbing = false;
let limitToastShown = false;

let hudTimer = null;
let hudRaf = 0;
let hudAudio = null;
let hudStarted = 0;

const clock = (s) => {
  const value = Math.max(0, Number(s) || 0);
  return `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, "0")}`;
};
const say = (text) => ($("status").textContent = text);
const own = (code) =>
  code === "od-IN" ? "ଓଡ଼ିଆ" : new Intl.DisplayNames([code], { type: "language" }).of(code.slice(0, 2));

function findEdition(id) {
  for (const lectureEntry of startData?.lectures ?? []) {
    for (const edition of lectureEntry.editions ?? []) {
      if (edition.id === id) return { ...edition, owner: lectureEntry };
    }
  }
  return null;
}

async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof body.detail === "string" ? body.detail : "Something went wrong. Please try again.");
    error.status = response.status;
    error.code = body.code;
    throw error;
  }
  return body;
}

function notify(message) {
  say(message);
  window.showToast?.(message, "error");
}

function showUsage(info) {
  if (!info) return;
  const limit = Number(info.limit ?? 0);
  const remaining = Math.max(0, Number(info.remaining ?? limit - (info.used ?? 0)));
  for (const id of ["usage", "usage-watch"]) {
    const badge = $(id);
    if (!badge) continue;
    badge.dataset.empty = remaining <= 0 ? "true" : "false";
    badge.textContent = remaining > 0 ? `${remaining} of ${limit} Sarvam credits left for the live demo` : "API usage limit set for abuse protection has been reached.";
  }
  if (remaining > 0) {
    limitToastShown = false;
    return;
  }
  if (!limitToastShown) {
    limitToastShown = true;
    window.showToast?.("API usage limit set for abuse protection has been reached. Please try again later.", "error");
  }
}

async function refreshUsage() {
  try {
    showUsage(await api("/api/credits"));
  } catch {
    return;
  }
}

async function encodeWav(blob) {
  const data = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(data);
  } finally {
    ctx.close?.();
  }
  const input = decoded.getChannelData(0);
  const rate = decoded.sampleRate;
  let samples = input;
  if (rate !== 16000) {
    const length = Math.max(1, Math.round((input.length * 16000) / rate));
    samples = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const at = (i * rate) / 16000;
      const low = Math.floor(at);
      const high = Math.min(input.length - 1, low + 1);
      samples[i] = input[low] + (input[high] - input[low]) * (at - low);
    }
  }
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const write = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 16000 * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  const out = new Int16Array(buffer, 44);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function setCurrentGraph(index) {
  const el = $("current-graph");
  if (!el || !lecture) return;
  if (index >= 0 && lecture.moments[index]) {
    el.textContent = `Visual ${index + 1} of ${lecture.moments.length} · ${lecture.moments[index].kind || "visual"}`;
    return;
  }
  const count = lecture.moments.length;
  el.textContent = count
    ? `${count} ${count === 1 ? "visual" : "visuals"} described in ${names[lecture.language]}. Press play to begin.`
    : "No visuals were found in this lecture.";
}

function setMode(next) {
  mode = next;
  watchView.classList.toggle("narrating", mode === "narrating");
  watchView.classList.toggle("asking", mode === "asking");
  watchView.classList.toggle("thinking", mode === "thinking");
  const busy = heard < 0 || mode === "thinking";
  const moment = lecture?.moments?.[heard];
  for (const [name, task] of Object.entries(tasks)) {
    const live = mode === "asking" && recording === name;
    $(name).classList.toggle("live", live);
    $(name).firstElementChild.textContent = live ? "Send" : name === "practice" && posed === heard && posed >= 0 ? "Answer it" : task.label;
    $(name).disabled = busy || (mode === "asking" && !live);
    const chip = $("chip-" + name);
    if (chip) chip.disabled = $(name).disabled;
  }
  if (moment && !busy && !moment.practice) $("practice").disabled = true;
  if ($("practice").disabled) $("chip-practice").disabled = true;
  $("teacher").disabled = busy || mode === "asking" || !moment?.teacher;
  $("chip-teacher").disabled = $("teacher").disabled;
  $("repeat").disabled = heard < 0 || mode === "asking" || mode === "thinking";
  const moving = !player.paused || mode === "narrating";
  playerShell.classList.toggle("playing", moving);
  playerShell.classList.toggle("asking", mode === "asking");
  playerShell.classList.toggle("thinking", mode === "thinking");
  $("player-play").classList.toggle("is-playing", moving);
  $("player-play").setAttribute("aria-label", moving ? "Pause" : "Play");
}

function stopHudMeter() {
  if (hudTimer) {
    clearInterval(hudTimer);
    hudTimer = null;
  }
  if (hudRaf) {
    cancelAnimationFrame(hudRaf);
    hudRaf = 0;
  }
  if (hudAudio) {
    try {
      hudAudio.close();
    } catch {
      hudAudio = null;
    }
    hudAudio = null;
  }
}

function hideHud() {
  stopHudMeter();
  const hud = $("listen-hud");
  if (hud) hud.hidden = true;
  for (const bar of $("voice-bars")?.children ?? []) bar.style.height = "30%";
}

function showThinkingHud(text) {
  stopHudMeter();
  const hud = $("listen-hud");
  if (!hud) return;
  hud.hidden = false;
  hud.dataset.state = "thinking";
  $("listen-label").textContent = text || "Thinking…";
}

function startListeningHud(task, stream) {
  stopHudMeter();
  const hud = $("listen-hud");
  hud.hidden = false;
  hud.dataset.state = "listening";
  $("listen-label").textContent = task.listening;
  $("listen-time").textContent = "0:00 / 0:25";
  hudStarted = performance.now();
  hudTimer = setInterval(() => {
    const elapsed = Math.min(25, (performance.now() - hudStarted) / 1000);
    $("listen-time").textContent = `${clock(elapsed)} / 0:25`;
  }, 200);
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    hudAudio = new Ctx();
    const source = hudAudio.createMediaStreamSource(stream);
    const analyser = hudAudio.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.75;
    source.connect(analyser);
    const bins = new Uint8Array(analyser.frequencyBinCount);
    const bars = [...$("voice-bars").children];
    const step = () => {
      if (!hudAudio) return;
      analyser.getByteFrequencyData(bins);
      bars.forEach((bar, i) => {
        const value = bins[Math.min(bins.length - 1, 2 + i * 3)] / 255;
        bar.style.height = `${Math.round(Math.max(10, Math.min(100, 10 + value * 115)))}%`;
      });
      hudRaf = requestAnimationFrame(step);
    };
    step();
  } catch {
    hudRaf = 0;
  }
}

function playSound(audio, url) {
  return new Promise((resolve) => {
    if (url) audio.src = url;
    audio.currentTime = 0;
    audio.onended = () => resolve(true);
    audio.onerror = () => resolve(false);
    audio.onpause = () => audio.ended || resolve(false);
    audio.play().catch(() => resolve(false));
  });
}

function hush() {
  turn += 1;
  voice.pause();
  bell.pause();
  $("caption").hidden = true;
}

function captionFor(text) {
  const sentences = text.split(/(?<=[.!?।])\s+/);
  $("caption").textContent = sentences[0];
  voice.ontimeupdate = () => {
    if (!voice.duration) return;
    let left = (voice.currentTime / voice.duration) * text.length;
    const now = sentences.find((sentence) => (left -= sentence.length + 1) < 0) ?? sentences.at(-1);
    if ($("caption").textContent !== now) $("caption").textContent = now;
  };
}

async function narrate(index, text, url) {
  hush();
  const mine = turn;
  player.pause();
  setMode("narrating");
  captionFor(text);
  $("caption").lang = lecture.language.replace("od-", "or-");
  $("caption").hidden = false;
  setCurrentGraph(index);
  [...$("moments").children].forEach((li, i) => li.classList.toggle("now", i === index));
  // Scroll the list only. Scrolling the page would push the lecture off a phone screen.
  const card = $("moments").children[index];
  const list = card?.closest(".gemini-scroll");
  list?.scrollTo({ top: list.scrollTop + card.getBoundingClientRect().top - list.getBoundingClientRect().top - 12, behavior: "smooth" });
  await playSound(bell);
  if (mine !== turn) return false;
  const finished = await playSound(voice, url);
  if (mine !== turn) return false;
  $("caption").hidden = true;
  setMode("idle");
  if (!finished) say("The sound stopped early. Press R to hear the description, or K to carry on with the lecture.");
  return finished;
}

async function describe(index) {
  const moment = lecture.moments[index];
  if (!moment) return;
  heard = index;
  say(`Visual ${index + 1} of ${lecture.moments.length}.`);
  const url = `/api/lectures/${lecture.id}/moments/${index}/audio`;
  if (await narrate(index, moment.narration, url)) {
    say("The lecture carries on. Press Q to ask about this visual, or P for a practice question.");
    playVideo();
  }
}

function updateScrubAt(t) {
  if (!Number.isFinite(t)) return;
  const duration = player.duration || 1;
  const pct = Math.max(0, Math.min(100, (100 * t) / duration));
  $("played").style.width = `${pct}%`;
  if (!scrubbing) $("seek").value = String(Math.round(pct * 10));
  $("time-current").textContent = clock(t);
}

function watch() {
  if (lecture && !player.paused) {
    const now = player.currentTime;
    const next = lecture.moments[heard + 1];
    if (next && now >= next.pause_at) describe(heard + 1);
  }
  if (player.duration && Number.isFinite(player.duration)) {
    updateScrubAt(player.currentTime);
    $("time-duration").textContent = clock(player.duration);
  }
  requestAnimationFrame(watch);
}

function playVideo() {
  const result = player.play();
  if (result?.catch) result.catch(() => {});
}

function togglePlay() {
  if (mode === "asking" || mode === "thinking") return;
  if (mode === "narrating") {
    hush();
    setMode("idle");
    say("Description stopped. Press K to carry on with the lecture, or R to hear it again.");
  } else if (player.paused) {
    if (player.ended) heard = -1;
    playVideo();
    say("");
  } else player.pause();
}

function nextGraph() {
  if (!lecture || mode === "asking" || mode === "thinking") return;
  const next = lecture.moments[heard + 1];
  if (!next) return say("There are no more visuals in this lecture.");
  hush();
  player.currentTime = next.pause_at;
  describe(heard + 1);
}

function jumpToGraph(index) {
  if (!lecture || mode === "asking" || mode === "thinking") return;
  const moment = lecture.moments[index];
  if (!moment) return;
  hush();
  player.pause();
  player.currentTime = moment.pause_at;
  updateScrubAt(moment.pause_at);
  describe(index);
}

function seekToTime(seconds) {
  if (!lecture) return;
  const max = player.duration || lecture.moments.at(-1)?.pause_at || 0;
  const target = Math.max(0, Math.min(seconds, max));
  if (mode === "narrating" || mode === "asking" || mode === "thinking") {
    hush();
    if (mode === "asking" && recorder?.state === "recording") recorder.stop();
    setMode("idle");
  }
  player.currentTime = target;
  heard = lecture.moments.filter((moment) => moment.pause_at <= target - 0.05).length - 1;
  updateScrubAt(target);
  setCurrentGraph(heard >= 0 ? heard : -1);
}

function seekRelative(delta) {
  if (!lecture || mode === "asking" || mode === "thinking") return;
  seekToTime((player.currentTime || 0) + delta);
}

function parseTime(text) {
  const value = String(text).trim();
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  const match = /^(\d+):([0-5]?\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function applyJump() {
  const parsed = parseTime($("jump-time").value);
  if (parsed === null) {
    window.showToast?.("Enter a time like 0:30 or 45.", "info");
    return;
  }
  seekToTime(parsed);
  $("jump-time").value = "";
  say(`Jumped to ${clock(parsed)}.`);
}

function toggleMute() {
  player.muted = !player.muted;
  $("mute").classList.toggle("muted", player.muted);
  $("mute").setAttribute("aria-label", player.muted ? "Unmute" : "Mute");
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.();
  else playerShell.requestFullscreen?.().catch(() => {});
}

function write(index, text, { label = "", mine = false, lang = lecture.language } = {}) {
  const bubble = document.createElement("div");
  bubble.className = `bubble ${mine ? "user" : "assistant"}`;
  bubble.lang = lang?.replace("od-", "or-");
  if (label) {
    const tag = document.createElement("span");
    tag.className = "bubble-label";
    tag.textContent = label;
    tag.lang = "en";
    bubble.append(tag);
  }
  const body = document.createElement("p");
  body.textContent = text;
  bubble.append(body);
  $("moments").children[index].append(bubble);
  bubble.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

const tasks = {
  ask: {
    label: "Ask a question",
    path: "questions",
    waiting: "Looking at the visual again…",
    listening: "Listening. Ask in any Indian language, then press Q to send.",
    async done(reply, about) {
      write(about, reply.question, { label: "Your question", mine: true });
      write(about, reply.answer, { label: "Answer" });
      return narrate(about, reply.answer, reply.audio);
    },
  },
  practice: {
    label: "Practice question",
    path: "practice",
    waiting: "Checking your answer…",
    listening: "Listening. Say your answer, then press P to send.",
    async done(reply, about) {
      posed = -1;
      write(about, reply.said, { label: "Your answer", mine: true });
      write(about, reply.reply, { label: reply.correct ? "Right" : "Not quite" });
      return narrate(about, reply.reply, reply.audio);
    },
  },
  note: {
    label: "Speak a note",
    path: "notes",
    waiting: "Writing your note…",
    listening: "Listening. Say your note, then press D to save it.",
    async done(reply, about) {
      write(about, reply.note, { label: "My note", mine: true });
      setMode("idle");
      say(`Note saved: ${reply.note}`);
      return false;
    },
  },
};

function cancelRecording() {
  listenToken += 1;
  if (recorder && recorder.state !== "inactive") {
    try {
      recorder.stop();
    } catch {
      recorder = null;
    }
  }
  if (recordingStream) {
    for (const track of recordingStream.getTracks()) track.stop();
    recordingStream = null;
  }
  recording = "";
  stopHudMeter();
  hideHud();
}

async function listen(name) {
  if (!lecture || heard < 0 || mode === "thinking") return;
  if (mode === "asking") return recording === name ? recorder?.stop() : undefined;
  const task = tasks[name];
  const wasPlaying = !player.paused;
  const asked = lecture;
  const about = heard;
  const token = ++listenToken;
  hush();
  player.pause();
  recording = name;
  showThinkingHud("Waiting for microphone…");
  setMode("asking");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    hideHud();
    if (lecture !== asked) return;
    recording = "";
    setMode("idle");
    notify("Drishya needs the microphone to hear you. Allow it in the browser and try again.");
    return;
  }
  if (token !== listenToken || lecture !== asked) {
    stream.getTracks().forEach((track) => track.stop());
    hideHud();
    return;
  }
  recordingStream = stream;
  say(task.listening);
  startListeningHud(task, stream);
  const parts = [];
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (event) => parts.push(event.data);
  const limit = setTimeout(() => recorder.stop(), 25000);
  recorder.onstop = async () => {
    clearTimeout(limit);
    stream.getTracks().forEach((track) => track.stop());
    if (recordingStream === stream) recordingStream = null;
    stopHudMeter();
    if (token !== listenToken || lecture !== asked) {
      hideHud();
      return;
    }
    setMode("thinking");
    showThinkingHud(task.waiting);
    say(task.waiting);
    try {
      const wav = await encodeWav(new Blob(parts, { type: recorder.mimeType }));
      const form = new FormData();
      form.append("audio", wav, "recording.wav");
      const reply = await api(`/api/lectures/${asked.id}/moments/${about}/${task.path}`, { method: "POST", body: form });
      refreshUsage();
      hideHud();
      if (token !== listenToken || lecture !== asked) return;
      say("");
      if (await task.done(reply, about)) {
        say("Press K to carry on.");
        if (wasPlaying) playVideo();
      }
    } catch (error) {
      refreshUsage();
      hideHud();
      if (token !== listenToken || lecture !== asked) return;
      setMode("idle");
      notify(error?.message || "The recording could not be sent. Please try again.");
    }
  };
  recorder.start();
}

async function practise() {
  if (!lecture) return;
  const moment = lecture.moments[heard];
  if (!moment?.practice || mode === "thinking") return;
  if (mode === "asking" || posed === heard) return listen("practice");
  const about = heard;
  say("Practice question.");
  const finished = await narrate(about, moment.practice, `/api/lectures/${lecture.id}/moments/${about}/audio/practice`);
  if (!finished || heard !== about) return;
  write(about, moment.practice, { label: "Practice question" });
  posed = about;
  setMode("idle");
  say("Press P to answer.");
}

async function hearTeacher() {
  if (!lecture) return;
  const moment = lecture.moments[heard];
  if (!moment?.teacher || mode === "asking" || mode === "thinking") return;
  say(`What the teacher says about this visual, in ${names[lecture.language]}.`);
  if (await narrate(heard, moment.teacher, `/api/lectures/${lecture.id}/moments/${heard}/audio/teacher`)) say("Press K to carry on.");
}

function saveNotes() {
  if (!lecture) return;
  const lines = [
    lecture.title,
    "",
    "Lecture " + (currentEditionMeta?.owner?.number ?? "") + " · " + names[lecture.language],
    "",
  ];
  [...$("moments").children].forEach((item, i) => {
    lines.push(`Visual ${i + 1}, at ${clock(lecture.moments[i].pause_at)}`);
    const narration = item.querySelector(".narration")?.textContent;
    if (narration) lines.push(narration);
    for (const bubble of item.querySelectorAll(".bubble")) {
      const label = bubble.querySelector(".bubble-label")?.textContent;
      const text = bubble.querySelector("p")?.textContent || "";
      lines.push(label ? `${label}: ${text}` : text);
    }
    if (lecture.moments[i].teacher) lines.push(`Teacher: ${lecture.moments[i].teacher}`);
    lines.push("");
  });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/plain" }));
  link.download = "drishya-notes.txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  say("Your notes are saved as a text file.");
}

function buildMoments() {
  $("moments").replaceChildren(
    ...lecture.moments.map((moment, i) => {
      const li = document.createElement("li");
      li.className = "moment-card";
      li.dataset.index = String(i);
      const head = document.createElement("div");
      head.className = "moment-head";
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "chapter";
      jump.setAttribute("aria-label", `Jump to visual ${i + 1} at ${clock(moment.pause_at)}`);
      jump.innerHTML = `<span class="chapter-icon" aria-hidden="true"></span>${clock(moment.pause_at)}`;
      jump.onclick = () => jumpToGraph(i);
      const kind = Object.assign(document.createElement("span"), {
        className: "kind-pill",
        textContent: moment.kind || "visual",
      });
      head.append(jump, kind);
      const text = Object.assign(document.createElement("p"), { className: "narration", textContent: moment.narration });
      text.lang = lecture.language.replace("od-", "or-");
      li.append(head, text);
      return li;
    }),
  );
}

function renderMarkers() {
  const marks = $("timeline");
  if (!marks) return;
  marks.replaceChildren();
  if (!lecture || !player.duration || !Number.isFinite(player.duration)) return;
  lecture.moments.forEach((moment, index) => {
    const mark = document.createElement("button");
    mark.type = "button";
    mark.className = "mark";
    mark.style.left = `${(100 * moment.pause_at) / player.duration}%`;
    mark.setAttribute("aria-label", `Jump to visual ${index + 1} at ${clock(moment.pause_at)}`);
    mark.title = `Visual ${index + 1} · ${clock(moment.pause_at)}`;
    mark.onclick = (event) => {
      event.stopPropagation();
      jumpToGraph(index);
    };
    marks.append(mark);
  });
}

function renderSelectors() {
  const lectureSelect = $("lecture-select");
  const languageSelect = $("language-select");
  if (!lectureSelect || !startData) return;
  const owner = currentEditionMeta?.owner;
  lectureSelect.replaceChildren(
    ...startData.lectures.map(
      (item) => new Option(`Lecture ${item.number} · ${item.title}`, item.id, false, item.id === owner?.id),
    ),
  );
  languageSelect.replaceChildren(
    ...(owner?.editions ?? []).map(
      (edition) =>
        new Option(
          `${own(edition.language)} · ${names[edition.language]}${edition.dubbed ? " (teacher dubbed)" : ""}`,
          edition.id,
          false,
          edition.id === currentEditionMeta.id,
        ),
    ),
  );
}

function show(found) {
  hush();
  lecture = found;
  currentEditionMeta = findEdition(found.id);
  heard = posed = -1;
  cancelRecording();
  hideHud();
  const owner = currentEditionMeta?.owner;
  $("title").textContent = lecture.title;
  const count = lecture.moments.length;
  $("subtitle").textContent = [
    owner ? `Lecture ${owner.number} · ${owner.course}` : "",
    names[lecture.language] + (currentEditionMeta?.dubbed ? " (teacher dubbed)" : ""),
    `${count} ${count === 1 ? "visual" : "visuals"}`,
  ]
    .filter(Boolean)
    .join(" · ");
  $("credit").textContent = lecture.credit;
  player.src = `/api/lectures/${lecture.id}/video`;
  player.load();
  buildMoments();
  renderSelectors();
  $("timeline").replaceChildren();
  $("time-current").textContent = "0:00";
  $("time-duration").textContent = "0:00";
  $("played").style.width = "0%";
  $("seek").value = "0";
  $("jump-time").value = "";
  setMode("idle");
  setCurrentGraph(-1);
  say(
    count
      ? `${count} ${count === 1 ? "visual" : "visuals"} described in ${names[lecture.language]}. Press play to begin.`
      : "No visuals were found in this lecture.",
  );
  document.title = `${lecture.title} · Drishya`;
}

function selectLecture(lectureEntry, scroll = false) {
  for (const row of document.querySelectorAll("#library .lib-row")) {
    const selected = row.dataset.lecture === lectureEntry.id;
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-pressed", selected ? "true" : "false");
  }
  $("sample-title").textContent = lectureEntry.clip || lectureEntry.title;
  const note = $("sample-note");
  if (note) {
    const langs = (lectureEntry.editions ?? []).filter((edition) => !edition.dubbed).map((edition) => names[edition.language]);
    const dub = (lectureEntry.editions ?? []).some((edition) => edition.dubbed) ? ", plus a Hindi dub of the whole lecture" : "";
    note.textContent = `Lecture ${lectureEntry.number}: ${lectureEntry.title}. Prepared in ${langs.join(", ")}${dub}. Pick a language to open the player.`;
  }
  $("samples").replaceChildren(...(lectureEntry.editions ?? []).map(editionButton));
  if (scroll) $("samples").scrollIntoView({ block: "center", behavior: "smooth" });
}

function renderLibrary(items) {
  const list = $("library");
  if (!list) return;
  list.replaceChildren(
    ...items.map((item) => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.lecture = item.id;
      button.className = `lib-row ${item.status === "ready" ? "ready" : "queued"}`;
      button.setAttribute("aria-pressed", "false");
      const text = document.createElement("span");
      text.className = "lib-text";
      const tag = Object.assign(document.createElement("span"), {
        className: "lib-tag",
        textContent: `Lecture ${item.number}`,
      });
      const title = Object.assign(document.createElement("span"), { className: "lib-title", textContent: item.title });
      text.append(tag, title);
      const editions = item.editions ?? [];
      const languages = editions.filter((edition) => !edition.dubbed).length;
      const badge = Object.assign(document.createElement("span"), {
        className: "lib-badge",
        textContent: item.status !== "ready" ? "Preparing" : languages > 1 ? `${languages} languages` : names[editions[0]?.language] ?? "Ready",
      });
      // The heading already says that each lecture is ready in ten languages.
      button.append(text);
      if (item.status !== "ready" || languages < 10) button.append(badge);
      button.onclick = () => {
        if (item.status === "ready") selectLecture(item, window.innerWidth < 1040);
        else window.showToast?.(`Lecture ${item.number} is in the MIT OCW library, but its descriptions are not prepared yet.`, "info");
      };
      li.append(button);
      return li;
    }),
  );
}

function editionButton(edition) {
  const button = document.createElement("button");
  const strong = Object.assign(document.createElement("strong"), { textContent: own(edition.language), lang: edition.language.replace("od-", "or-") });
  const what = `${names[edition.language]}${edition.dubbed ? ", teacher too" : ""}`;
  button.append(strong, Object.assign(document.createElement("span"), { textContent: what }));
  button.onclick = () => openWatch(edition.id);
  return button;
}

async function openWatch(editionId, updateUrl = true) {
  const meta = findEdition(editionId);
  if (!meta) {
    window.showToast?.("This lecture is not available.", "error");
    return;
  }
  $("notice").textContent = "";
  try {
    const found = await api(`/api/lectures/${encodeURIComponent(editionId)}`);
    if (updateUrl) history.replaceState(null, "", `?lecture=${encodeURIComponent(editionId)}`);
    browseView.hidden = true;
    watchView.hidden = false;
    show(found);
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (error) {
    $("notice").textContent = error.message;
    window.showToast?.(error.message, "error");
  }
}

function showBrowse() {
  cancelRecording();
  hush();
  player.pause();
  hideHud();
  setMode("idle");
  watchView.hidden = true;
  browseView.hidden = false;
  history.replaceState(null, "", location.pathname);
  if (currentEditionMeta?.owner) selectLecture(currentEditionMeta.owner, false);
  $("choose")?.scrollIntoView({ block: "start", behavior: "smooth" });
}

let start;
try {
  start = await api("/api/start");
} catch (error) {
  $("notice").textContent = error.message;
  window.showToast?.(error.message, "error");
  throw error;
}
startData = start;
names = start.languages;
renderLibrary(start.lectures ?? []);
const wanted = new URLSearchParams(location.search).get("lecture");
const wantedMeta = wanted ? findEdition(wanted) : null;
const initial = wantedMeta?.owner ?? start.lectures?.[0];
if (initial) selectLecture(initial, false);
showUsage(start.credits);

$("player-play").onclick = togglePlay;
$("big-play").onclick = togglePlay;
player.addEventListener("click", () => togglePlay());
$("repeat").onclick = () => heard >= 0 && mode !== "asking" && mode !== "thinking" && describe(heard);
$("next").onclick = nextGraph;
$("ask").onclick = () => listen("ask");
$("practice").onclick = practise;
$("teacher").onclick = hearTeacher;
$("note").onclick = () => listen("note");
$("chip-ask").onclick = () => listen("ask");
$("chip-practice").onclick = practise;
$("chip-teacher").onclick = hearTeacher;
$("chip-note").onclick = () => listen("note");
$("chip-cowork").onclick = () => {
  if (!lecture) return;
  if (!window.DrishyaAuth?.requireAuth?.("Sign in to use Drishya Co-work with this lecture.")) return;
  const moments = lecture.moments.map((moment, index) => `Visual ${index + 1} at ${clock(moment.pause_at)}: ${moment.narration}${moment.teacher ? ` Teacher: ${moment.teacher}` : ""}${moment.practice ? ` Practice: ${moment.practice}` : ""}`);
  window.DrishyaCowork?.open({
    title: lecture.title,
    source: currentEditionMeta?.owner ? `MIT OpenCourseWare Lecture ${currentEditionMeta.owner.number} · ${currentEditionMeta.owner.course}` : "MIT OpenCourseWare lecture",
    language: names[lecture.language],
    text: moments.join("\n"),
    parts: lecture.moments.map((moment, index) => ({ kind: "lecture visual", text: `Visual ${index + 1}: ${moment.narration}` })),
    prompt: "Make an accessible study pack from this lecture: study notes, a practice quiz with answers, a short revision plan, and an accessible pack checklist. Keep the same language as the lecture and preserve Drishya's descriptions of every visual.",
  });
};
$("save").onclick = saveNotes;
$("back").onclick = showBrowse;
$("listen-send").onclick = () => {
  if (recorder?.state === "recording") recorder.stop();
};
$("mute").onclick = toggleMute;
$("volume").addEventListener("input", () => {
  player.volume = Number($("volume").value);
  if (player.volume > 0 && player.muted) {
    player.muted = false;
    $("mute").classList.remove("muted");
    $("mute").setAttribute("aria-label", "Mute");
  }
});
$("speed").addEventListener("change", () => {
  player.playbackRate = Number($("speed").value) || 1;
});
$("fullscreen").onclick = toggleFullscreen;
document.addEventListener("fullscreenchange", () => {
  $("fullscreen").classList.toggle("active", Boolean(document.fullscreenElement));
});
$("jump-go").onclick = applyJump;
$("jump-time").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    applyJump();
  }
});
$("seek").addEventListener("pointerdown", () => {
  scrubbing = true;
});
$("seek").addEventListener("input", () => {
  if (!lecture || !Number.isFinite(player.duration)) return;
  const t = (Number($("seek").value) / 1000) * player.duration;
  if (mode === "narrating" || mode === "asking" || mode === "thinking") {
    hush();
    if (mode === "asking" && recorder?.state === "recording") recorder.stop();
    setMode("idle");
  }
  player.currentTime = t;
  heard = lecture.moments.filter((moment) => moment.pause_at <= t - 0.05).length - 1;
  updateScrubAt(t);
});
for (const event of ["pointerup", "pointercancel", "change"]) {
  $("seek").addEventListener(event, () => {
    scrubbing = false;
  });
}
$("lecture-select").addEventListener("change", () => {
  const chosen = startData.lectures.find((item) => item.id === $("lecture-select").value);
  if (!chosen) return;
  const language = currentEditionMeta?.language;
  const edition = (chosen.editions ?? []).find((item) => item.language === language) ?? chosen.editions?.[0];
  if (edition) openWatch(edition.id);
});
$("language-select").addEventListener("change", () => {
  openWatch($("language-select").value);
});
document.querySelector(".nav-cta")?.addEventListener("click", (event) => {
  if (!watchView.hidden) {
    event.preventDefault();
    showBrowse();
  }
});
player.onplay = player.onpause = () => setMode(mode);
player.onloadedmetadata = () => {
  $("time-duration").textContent = clock(player.duration);
  $("time-current").textContent = clock(player.currentTime);
  player.playbackRate = Number($("speed").value) || 1;
  renderMarkers();
  updateScrubAt(player.currentTime);
};
player.addEventListener("error", () => {
  if (lecture) window.showToast?.("The lecture video could not load. Please try again.", "error");
});

const keys = {
  k: togglePlay,
  r: () => heard >= 0 && mode !== "asking" && mode !== "thinking" && describe(heard),
  n: nextGraph,
  q: () => listen("ask"),
  p: practise,
  t: hearTeacher,
  d: () => listen("note"),
  m: toggleMute,
  f: toggleFullscreen,
};
document.addEventListener("keydown", (event) => {
  if (!lecture || watchView.hidden || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
  if (event.target.closest("button, input, select, textarea")) return;
  if (event.key === " " || event.code === "Space") {
    event.preventDefault();
    togglePlay();
    return;
  }
  if (event.key === "ArrowLeft") {
    event.preventDefault();
    seekRelative(-5);
    return;
  }
  if (event.key === "ArrowRight") {
    event.preventDefault();
    seekRelative(5);
    return;
  }
  const action = keys[event.key.toLowerCase()];
  if (action) {
    event.preventDefault();
    action();
  }
});

setMode("idle");
if (wantedMeta) {
  await openWatch(wanted, false);
} else if (wanted) {
  $("notice").textContent = "This lecture is not available.";
  window.showToast?.("This lecture is not available.", "error");
}
requestAnimationFrame(watch);
