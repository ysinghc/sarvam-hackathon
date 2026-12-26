const $ = (id) => document.getElementById(id);
const player = $("player");
const lectureBox = $("lecture");
const voice = new Audio();
const bell = new Audio("/api/chime");
const films = [...document.querySelectorAll("#demo video")];
const stopFilms = (except) => films.forEach((film) => film !== except && film.pause());

let lecture = null; // what the server knows about the open lecture
let heard = -1; // the last graph whose description was played
let mode = "idle"; // idle, narrating, asking, thinking
let turn = 0; // goes up whenever the narrator is interrupted, so old sound cannot carry on
let recorder = null;
let recording = ""; // which of `tasks` the microphone is open for
let posed = -1; // the graph whose practice question was just asked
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
  const busy = heard < 0 || mode === "thinking";
  for (const [name, task] of Object.entries(tasks)) {
    const live = mode === "asking" && recording === name;
    $(name).classList.toggle("live", live);
    $(name).firstElementChild.textContent = live ? "Send" : name === "practice" && posed === heard && posed >= 0 ? "Answer it" : task.label;
    $(name).disabled = busy || (mode === "asking" && !live);
  }
  if (!busy && !lecture.moments[heard].practice) $("practice").disabled = true;
  $("teacher").disabled = busy || mode === "asking" || !lecture.moments[heard].teacher;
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
  stopFilms();
  $("caption").hidden = true;
}

/** Show the sentence being spoken, so the caption does not cover the graph. Timed by length, which is close enough. */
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
    say("The lecture carries on. Press Q to ask about this graph, or P for a practice question.");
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

/** Add a line under a graph: what was asked, answered or noted. */
function write(index, text, { label = "", mine = false, lang = lecture.language } = {}) {
  const line = document.createElement("p");
  if (label) line.append(Object.assign(document.createElement("b"), { textContent: label, lang: "en" }));
  line.append(text);
  line.classList.toggle("q", mine);
  line.lang = lang;
  $("moments").children[index].append(line);
}

// What the student can say into the microphone. `done` gets the server's reply.
const tasks = {
  ask: {
    label: "Ask a question", path: "questions", waiting: "Looking at the graph again…",
    listening: "Listening. Ask in any Indian language, then press Q to send.",
    async done(reply, about) {
      write(about, reply.question, { label: "Your question", mine: true });
      write(about, reply.answer, { label: "Answer" });
      return narrate(about, reply.answer, reply.audio);
    },
  },
  practice: {
    label: "Practice question", path: "practice", waiting: "Checking your answer…",
    listening: "Listening. Say your answer, then press P to send.",
    async done(reply, about) {
      posed = -1;
      write(about, reply.said, { label: "Your answer", mine: true });
      write(about, reply.reply, { label: reply.correct ? "Right" : "Not quite" });
      return narrate(about, reply.reply, reply.audio);
    },
  },
  note: {
    label: "Speak a note", path: "notes", waiting: "Writing your note…",
    listening: "Listening. Say your note, then press D to save it.",
    async done(reply, about) {
      write(about, reply.note, { label: "My note", mine: true });
      setMode("idle");
      say(`Note saved: ${reply.note}`);
      return false;
    },
  },
};

async function listen(name) {
  if (heard < 0 || mode === "thinking") return;
  if (mode === "asking") return recording === name ? recorder?.stop() : undefined;
  const task = tasks[name];
  const wasPlaying = !player.paused;
  const asked = lecture; // the student may open another lecture before the answer comes
  const about = heard;
  hush();
  player.pause();
  recording = name;
  setMode("asking");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    if (lecture !== asked) return;
    setMode("idle");
    return say("Drishya needs the microphone to hear you. Allow it in the browser and try again.");
  }
  if (lecture !== asked) return stream.getTracks().forEach((track) => track.stop());
  say(task.listening);
  const parts = [];
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (event) => parts.push(event.data);
  const limit = setTimeout(() => recorder.stop(), 25000);
  recorder.onstop = async () => {
    clearTimeout(limit);
    stream.getTracks().forEach((track) => track.stop());
    if (lecture !== asked) return;
    setMode("thinking");
    say(task.waiting);
    const form = new FormData();
    form.append("audio", new Blob(parts, { type: recorder.mimeType }), "recording");
    try {
      const reply = await api(`/api/lectures/${asked.id}/moments/${about}/${task.path}`, { method: "POST", body: form });
      if (lecture !== asked) return;
      say("");
      if (await task.done(reply, about)) {
        say("Press K to carry on.");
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

/** The first press asks the question aloud. The next one opens the microphone for the answer. */
async function practise() {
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
  const moment = lecture.moments[heard];
  if (!moment?.teacher || mode === "asking" || mode === "thinking") return;
  say(`What the teacher says about this graph, in ${names[lecture.language]}.`);
  if (await narrate(heard, moment.teacher, `/api/lectures/${lecture.id}/moments/${heard}/audio/teacher`)) say("Press K to carry on.");
}

/** Everything on the page about this lecture as a text file. Nothing is kept on the server. */
function saveNotes() {
  const lines = [lecture.title, ""];
  [...$("moments").children].forEach((item, i) => {
    lines.push(`Graph ${i + 1}, at ${item.querySelector("time").textContent}`);
    for (const line of item.querySelectorAll("p")) {
      const label = line.querySelector("b")?.textContent;
      lines.push(label ? `${label}: ${line.textContent.slice(label.length)}` : line.textContent);
    }
    if (lecture.moments[i].teacher) lines.push(`Teacher: ${lecture.moments[i].teacher}`);
    lines.push("");
  });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/plain" }));
  link.download = "drishya-notes.txt";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000); // some browsers read it after the click
  say("Your notes are saved as a text file.");
}

function show(found) {
  hush();
  lecture = found;
  heard = posed = -1;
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

const keys = { k: togglePlay, r: () => heard >= 0 && mode !== "asking" && mode !== "thinking" && describe(heard), n: nextGraph, q: () => listen("ask"), p: practise, t: hearTeacher, d: () => listen("note") };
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
$("ask").onclick = keys.q;
$("practice").onclick = practise;
$("teacher").onclick = hearTeacher;
$("note").onclick = keys.d;
$("save").onclick = saveNotes;
player.onplay = player.onpause = () => setMode(mode);
player.addEventListener("play", () => stopFilms());
// Two voices at once are hard to follow, so only one demo or lecture plays at a time.
for (const film of films) {
  film.onplay = () => {
    if (mode === "narrating") {
      togglePlay(); // this also stops the film
      film.play();
    }
    player.pause();
    stopFilms(film);
  };
}
$("upload").onsubmit = upload;

const start = await api("/api/start");
names = start.languages;
$("upload").hidden = !start.uploads;
$("no-upload").hidden = start.uploads;
$("language").replaceChildren(...Object.entries(names).map(([code, name]) => new Option(name, code, code === "hi-IN", code === "hi-IN")));
$("limit").textContent = `(the first ${start.max_seconds / 60} minutes are used)`;
// Browsers do not know the name of every Indian language in its own script.
const own = (code) =>
  code === "od-IN" ? "ଓଡ଼ିଆ" : new Intl.DisplayNames([code], { type: "language" }).of(code.slice(0, 2));
$("samples").replaceChildren(
  ...start.samples.map((sample) => {
    const button = document.createElement("button");
    const strong = Object.assign(document.createElement("strong"), { textContent: own(sample.language), lang: sample.language });
    const what = sample.dubbed ? `${names[sample.language]}, teacher too` : names[sample.language];
    button.append(strong, Object.assign(document.createElement("span"), { textContent: what }));
    button.onclick = async () => show(await api(`/api/lectures/${sample.id}`));
    return button;
  }),
);
$("sample-title").textContent = start.samples[0]?.title ?? "";
requestAnimationFrame(watch);
