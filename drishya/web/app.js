const $ = (id) => document.getElementById(id);
const player = $("player");
const lectureBox = $("lecture");
const voice = new Audio();
const bell = new Audio("/api/chime");

let lecture = null; // what the server knows about the open lecture
let heard = -1; // the last graph whose description was played
let mode = "idle"; // idle, narrating, asking, thinking
let turn = 0; // goes up whenever the narrator is interrupted, so old sound cannot carry on
let recorder = null;
let names = {};

const say = (text) => ($("status").textContent = text);
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.detail === "string" ? body.detail : "Something went wrong. Please try again.");
  return body;
}

function setMode(next) {
  mode = next;
  lectureBox.classList.toggle("narrating", mode === "narrating");
  lectureBox.classList.toggle("asking", mode === "asking");
  $("ask").firstChild.textContent = mode === "asking" ? "Send question " : "Ask a question ";
  $("ask").disabled = heard < 0 || mode === "thinking";
  $("repeat").disabled = heard < 0 || mode === "asking" || mode === "thinking";
  const moving = !player.paused || mode === "narrating";
  $("play").firstChild.textContent = moving ? "Pause " : "Play ";
}

/** Play one sound. Resolves to true only if it reached its end. */
function playSound(audio, url) {
  return new Promise((resolve) => {
    if (url) audio.src = url;
    audio.currentTime = 0;
    audio.onended = () => resolve(true);
    audio.onerror = () => resolve(false);
    audio.onpause = () => audio.ended || resolve(false); // a pause also comes just before the end
    audio.play().catch(() => resolve(false));
  });
}

function hush() {
  turn += 1;
  voice.pause();
  bell.pause();
  $("caption").hidden = true;
}

async function narrate(index, text, url) {
  hush();
  const mine = turn;
  player.pause();
  setMode("narrating");
  $("caption").textContent = text;
  $("caption").lang = lecture.language;
  $("caption").hidden = false;
  [...$("moments").children].forEach((li, i) => li.classList.toggle("now", i === index));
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
  heard = index;
  say(`Graph ${index + 1} of ${lecture.moments.length}.`);
  const moment = lecture.moments[index];
  const url = `/api/lectures/${lecture.id}/moments/${index}/audio`;
  if (await narrate(index, moment.narration, url)) {
    say("The lecture carries on. Press Q to ask about this graph.");
    player.play();
  }
}

function watch() {
  if (lecture && !player.paused) {
    const now = player.currentTime;
    const next = lecture.moments[heard + 1];
    if (next && now >= next.pause_at) describe(heard + 1);
  }
  if (player.duration) $("played").style.width = `${(100 * player.currentTime) / player.duration}%`;
  requestAnimationFrame(watch);
}

function togglePlay() {
  if (mode === "asking" || mode === "thinking") return;
  if (mode === "narrating") {
    hush();
    setMode("idle");
    say("Description stopped. Press K to carry on with the lecture, or R to hear it again.");
  } else if (player.paused) {
    if (player.ended) heard = -1;
    player.play();
    say("");
  } else player.pause();
}

function nextGraph() {
  if (mode === "asking" || mode === "thinking") return;
  const next = lecture.moments[heard + 1];
  if (!next) return say("There are no more graphs in this lecture.");
  hush();
  player.currentTime = next.pause_at;
  describe(heard + 1);
}

async function askQuestion() {
  if (heard < 0 || mode === "thinking") return;
  if (mode === "asking") return recorder?.stop();
  const wasPlaying = !player.paused;
  const asked = lecture; // the student may open another lecture before the answer comes
  const about = heard;
  hush();
  player.pause();
  setMode("asking");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    if (lecture !== asked) return;
    setMode("idle");
    return say("Drishya needs the microphone to hear your question. Allow it in the browser and press Q again.");
  }
  if (lecture !== asked) return stream.getTracks().forEach((track) => track.stop());
  say("Listening. Ask in any Indian language, then press Q to send.");
  const parts = [];
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (event) => parts.push(event.data);
  const limit = setTimeout(() => recorder.stop(), 25000);
  recorder.onstop = async () => {
    clearTimeout(limit);
    stream.getTracks().forEach((track) => track.stop());
    if (lecture !== asked) return;
    setMode("thinking");
    say("Looking at the graph again…");
    const form = new FormData();
    form.append("audio", new Blob(parts, { type: recorder.mimeType }), "question");
    try {
      const reply = await api(`/api/lectures/${asked.id}/moments/${about}/questions`, { method: "POST", body: form });
      if (lecture !== asked) return;
      const item = $("moments").children[about];
      const q = Object.assign(document.createElement("p"), { className: "q", textContent: reply.question });
      const a = Object.assign(document.createElement("p"), { textContent: reply.answer });
      a.lang = lecture.language;
      item.append(q, a);
      say("");
      if (await narrate(about, reply.answer, reply.audio)) {
        say("Press Q to ask again, or K to carry on.");
        if (wasPlaying) player.play();
      }
    } catch (error) {
      if (lecture !== asked) return;
      setMode("idle");
      say(error.message);
    }
  };
  recorder.start();
}

function show(found) {
  hush();
  lecture = found;
  heard = -1;
  if (recorder?.state === "recording") recorder.stop(); // its question was about the lecture before
  lectureBox.hidden = false;
  $("title").textContent = lecture.title;
  $("credit").textContent = lecture.credit;
  player.src = `/api/lectures/${lecture.id}/video`;
  $("moments").replaceChildren(
    ...lecture.moments.map((moment) => {
      const li = document.createElement("li");
      const time = Object.assign(document.createElement("time"), { textContent: clock(moment.pause_at) });
      const text = Object.assign(document.createElement("p"), { textContent: moment.narration });
      text.lang = lecture.language;
      li.append(time, text);
      return li;
    }),
  );
  player.onloadedmetadata = () => {
    $("timeline").querySelectorAll("b").forEach((mark) => mark.remove());
    for (const moment of lecture.moments) {
      const mark = document.createElement("b");
      mark.style.left = `${(100 * moment.pause_at) / player.duration}%`;
      $("timeline").append(mark);
    }
  };
  setMode("idle");
  const count = lecture.moments.length;
  say(count ? `${count} ${count === 1 ? "graph" : "graphs"} described in ${names[lecture.language]}. Press K to play.` : "No graphs were found in this video.");
  lectureBox.focus();
  lectureBox.scrollIntoView({ block: "start" });
}

async function upload(event) {
  event.preventDefault();
  const button = event.target.querySelector("button");
  const note = event.target.querySelector(".note");
  button.disabled = true;
  note.setAttribute("role", "status");
  try {
    note.textContent = "Sending the video…";
    let found = await api("/api/lectures", { method: "POST", body: new FormData(event.target) });
    while (found.status === "working") {
      if (note.textContent !== `${found.step}…`) note.textContent = `${found.step}…`;
      await new Promise((wait) => setTimeout(wait, 1500));
      found = await api(`/api/lectures/${found.id}`);
    }
    if (found.status === "failed") throw new Error(found.step);
    note.textContent = "Ready.";
    show(found);
  } catch (error) {
    note.textContent = error.message;
  }
  button.disabled = false;
}

const keys = { k: togglePlay, r: () => heard >= 0 && mode !== "asking" && mode !== "thinking" && describe(heard), n: nextGraph, q: askQuestion };
document.addEventListener("keydown", (event) => {
  if (!lecture || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
  if (event.target.closest("input, select")) return;
  const action = keys[event.key.toLowerCase()];
  if (action) {
    event.preventDefault();
    action();
  }
});
$("play").onclick = togglePlay;
$("repeat").onclick = keys.r;
$("next").onclick = nextGraph;
$("ask").onclick = askQuestion;
player.onplay = player.onpause = () => setMode(mode);
$("upload").onsubmit = upload;

const start = await api("/api/start");
names = start.languages;
$("language").replaceChildren(...Object.entries(names).map(([code, name]) => new Option(name, code, code === "hi-IN", code === "hi-IN")));
$("limit").textContent = `(the first ${start.max_seconds / 60} minutes are used)`;
$("samples").replaceChildren(
  ...start.samples.map((sample) => {
    const button = document.createElement("button");
    button.append(
      Object.assign(document.createElement("strong"), { textContent: sample.title }),
      Object.assign(document.createElement("span"), { textContent: `Graphs described in ${names[sample.language]}` }),
    );
    button.onclick = async () => show(await api(`/api/lectures/${sample.id}`));
    return button;
  }),
);
requestAnimationFrame(watch);
