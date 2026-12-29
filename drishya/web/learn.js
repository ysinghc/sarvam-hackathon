/** Learn from a link: a YouTube or MIT OpenCourseWare lecture that stops at each graph, diagram, map, photo or formula.
 *
 * YouTube does not let a page read its video, so the student shares this tab and we look at the player in it.
 * Nothing is downloaded. A picture that is new and holds still is sent to be described, as in drishya/frames.py.
 */
import { api, playSound } from "./sound.js";

const $ = (id) => document.getElementById(id);
const SMALL = [160, 90];
const PIXEL_STEP = 24; // a pixel has changed when its grey level moves by more than this (0-255)
const NEW_PICTURE = 0.03; // share of changed pixels that ends a still stretch
const SAME_PICTURE = 0.01; // below this, the student has already heard it
const HOLD = 2000; // ms a picture must stay
const SETTLE = 3500; // ms for YouTube's own title and buttons to fade after it starts to play
const LONGEST_WAIT = 60_000; // ms for one description. A figure with four charts took 17 to 40 seconds
const BETWEEN = 5000; // ms between two requests, so a restless video cannot use up the day's limit

const voice = new Audio();
const bell = new Audio("/api/chime");
const small = Object.assign(document.createElement("canvas"), { width: SMALL[0], height: SMALL[1] });
const tab = Object.assign(document.createElement("video"), { muted: true, playsInline: true });

let youtube = null;
let lecture = null; // { language, title, cues }
let moments = [];
let current = null; // the visual that was heard last
let mode = "idle"; // idle, narrating, asking, thinking
let turn = 0; // goes up when a sound is interrupted, so an old one cannot carry on
let still = null; // { pixels, since, sent }
let seen = [];
let looking = false;
let lastLook = 0;
let playingSince = 0;
let recorder = null;

const say = (text) => ($("status").textContent = text);
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const playing = () => youtube?.getPlayerState?.() === YT.PlayerState.PLAYING;

export function youtubeId(text) {
  let url;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  let id = null;
  if (host === "youtu.be") id = parts[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = url.searchParams.get("v") ?? (["embed", "live", "shorts", "v"].includes(parts[0]) ? parts[1] : null);
  }
  return /^[\w-]{11}$/.test(id ?? "") ? id : null;
}

/** Where a link asks to start, in seconds: t=90, t=90s or t=1h2m3s. */
export function startOf(text) {
  const params = new URL(text.trim()).searchParams;
  const [, h, m, s] = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(params.get("t") ?? params.get("start") ?? "") ?? [];
  return Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
}

function readCaptions(text) {
  const seconds = (stamp) => stamp.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  return [...text.matchAll(/([\d:.]+) --> ([\d:.]+).*\n((?:.+\n?)+)/g)].map((m) => ({ start: seconds(m[1]), end: seconds(m[2]), text: m[3].replace(/\s+/g, " ").trim() }));
}

/** An MIT page keeps its details, with the YouTube address, in data.json beside it. */
async function find(link) {
  const id = youtubeId(link);
  if (id) return { id, start: startOf(link), cues: [] };
  let url = null;
  try {
    url = new URL(link.trim());
  } catch {}
  if (url?.hostname !== "ocw.mit.edu") throw new Error("Drishya can open links from YouTube and MIT OpenCourseWare. Please paste one of those.");
  const page = await fetch(`https://ocw.mit.edu${url.pathname.replace(/\/?(index\.html)?$/, "/")}data.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const video = page?.video_metadata?.youtube_id;
  if (!video) throw new Error("This MIT page has no video of its own. Open one lecture on it and paste that link.");
  const captions = page.video_files?.video_captions_resources?.find((one) => one.language === "en")?.file;
  const cues = captions ? await fetch(new URL(captions, "https://ocw.mit.edu")).then((r) => (r.ok ? r.text() : "")).then(readCaptions).catch(() => []) : [];
  return { id: video, start: 0, cues };
}

const saidAround = (time) => (lecture.cues.filter((cue) => cue.end >= time - 40 && cue.start <= time + 5).map((cue) => cue.text).join(" ")).slice(-3500);

function loadYouTube() {
  if (window.YT?.Player) return Promise.resolve();
  return new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = resolve;
    document.head.append(Object.assign(document.createElement("script"), { src: "https://www.youtube.com/iframe_api", onerror: () => reject(new Error("YouTube could not be reached. Check your connection and try again.")) }));
  });
}

/** The part of the shared tab that holds the lecture, or null when it is not all on the screen. */
function lecturePlace() {
  const box = $("learn-player").getBoundingClientRect();
  const covered = document.querySelector(".site-header")?.getBoundingClientRect().bottom ?? 0;
  if (!tab.videoWidth || box.top < covered - 1 || box.bottom > innerHeight + 1) return null;
  const x = tab.videoWidth / innerWidth;
  const y = tab.videoHeight / innerHeight;
  return [box.left * x, box.top * y, box.width * x, box.height * y];
}

function greys(place) {
  const context = small.getContext("2d", { willReadFrequently: true });
  context.drawImage(tab, ...place, 0, 0, ...SMALL);
  const { data } = context.getImageData(0, 0, ...SMALL);
  const out = new Uint8Array(SMALL[0] * SMALL[1]);
  for (let i = 0; i < out.length; i++) out[i] = 0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2];
  return out;
}

function changed(a, b) {
  let count = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > PIXEL_STEP) count += 1;
  return count / a.length;
}

function photo(place) {
  const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(place[2]), height: Math.round(place[3]) });
  canvas.getContext("2d").drawImage(tab, ...place, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
}

function watch() {
  if (!lecture || !playing() || mode !== "idle") {
    playingSince = 0;
    still = null;
    return;
  }
  const now = performance.now();
  playingSince ||= now;
  if (now - playingSince < SETTLE) return;
  const place = lecturePlace();
  if (!place) {
    still = null;
    return say("Drishya cannot see the whole video. Scroll until all of it is on the screen.");
  }
  if ($("status").textContent.startsWith("Drishya cannot see")) say("");
  const pixels = greys(place);
  // Compared with the first picture of the stretch, so a visual that is drawn slowly still counts as a change.
  if (!still || changed(still.pixels, pixels) > NEW_PICTURE) still = { pixels, since: now, sent: false };
  if (still.sent || looking || now - still.since < HOLD || now - lastLook < BETWEEN) return;
  still.sent = true;
  if (seen.some((one) => changed(one, pixels) < SAME_PICTURE)) return;
  lastLook = now;
  look(place, pixels);
}

async function look(place, pixels) {
  const asked = lecture;
  const time = youtube.getCurrentTime();
  looking = true;
  try {
    const blob = await photo(place);
    const form = new FormData();
    form.append("image", blob, "frame.jpg");
    form.append("language", asked.language);
    form.append("said", saidAround(time));
    form.append("earlier", moments.at(-1)?.text ?? "");
    const found = await api("/api/pages/frames", { method: "POST", body: form, signal: AbortSignal.timeout(LONGEST_WAIT) });
    if (lecture !== asked) return;
    seen.push(pixels);
    if (!found.visual) return;
    if (!found.pieces.length) return say(`There is a ${found.kind} at ${clock(time)}, but Drishya could not describe it reliably.`);
    const moment = { ...found, time, blob, text: found.pieces.map((piece) => piece.text).join(" ") };
    moments.push(moment);
    show(moment);
    // The student may be asking about the visual before this one. Then this one waits in the list.
    if (mode === "idle") describe(moment);
    else say(`Another visual was described. It is number ${moments.length} in the list.`);
  } catch (error) {
    if (lecture === asked) say(error.name === "TimeoutError" ? `A picture at ${clock(time)} took too long to describe. The lecture goes on.` : error.message);
  } finally {
    looking = false;
  }
}

function show(moment) {
  const item = document.createElement("li");
  item.className = "moment-card";
  const picture = Object.assign(document.createElement("img"), { src: URL.createObjectURL(moment.blob), alt: "" });
  const words = document.createElement("div");
  const head = document.createElement("div");
  head.className = "moment-head";
  const hear = Object.assign(document.createElement("button"), { type: "button", className: "chapter", textContent: `Hear visual ${moments.length}, at ${clock(moment.time)}` });
  hear.onclick = () => mode !== "asking" && mode !== "thinking" && describe(moment);
  head.append(hear, Object.assign(document.createElement("span"), { className: "kind-pill", textContent: moment.kind }));
  words.append(head, Object.assign(document.createElement("p"), { className: "narration", lang: lecture.language.replace("od-", "or-"), textContent: moment.text }));
  item.append(picture, words);
  moment.words = words;
  $("moments").append(item);
}

function setMode(next) {
  mode = next;
  $("play").firstElementChild.textContent = playing() || mode === "narrating" ? "Pause" : "Play";
  $("repeat").disabled = !current || mode === "asking" || mode === "thinking";
  $("ask").disabled = !current || mode === "thinking";
  $("ask").classList.toggle("live", mode === "asking");
  $("ask").firstElementChild.textContent = mode === "asking" ? "Send" : "Ask a question";
}

function hush() {
  turn += 1;
  voice.pause();
  bell.pause();
}

/** Speak each sentence. True if all of them were heard. */
async function speak(pieces) {
  hush();
  const mine = turn;
  youtube.pauseVideo();
  setMode("narrating");
  let complete = await playSound(bell);
  for (const piece of pieces) {
    if (mine !== turn) return false;
    say(piece.text);
    complete = await playSound(voice, piece.audio);
    if (!complete) break;
  }
  if (mine !== turn) return false;
  setMode("idle");
  if (!complete) say("The sound stopped early. Press R to hear it again, or K to carry on with the lecture.");
  return complete;
}

async function describe(moment) {
  current = moment;
  if (await speak(moment.pieces)) {
    say("The lecture carries on. Press Q to ask about this visual.");
    youtube.playVideo();
  }
}

function togglePlay() {
  if (!lecture || mode === "asking" || mode === "thinking") return;
  if (mode === "narrating") {
    hush();
    setMode("idle");
    say("Description stopped. Press K to carry on with the lecture, or R to hear it again.");
  } else if (playing()) youtube.pauseVideo();
  else youtube.playVideo();
}

function seek(by) {
  if (!lecture || mode === "asking" || mode === "thinking") return;
  if (mode === "narrating") {
    hush();
    setMode("idle");
  }
  youtube.seekTo(Math.max(0, youtube.getCurrentTime() + by), true);
}

async function ask() {
  if (!current || mode === "thinking") return;
  if (mode === "asking") return recorder?.stop();
  hush();
  const mine = turn;
  const about = current;
  const carryOn = playing();
  youtube.pauseVideo();
  setMode("asking");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    setMode("idle");
    return say("Drishya needs the microphone to hear you. Allow it in the browser and try again.");
  }
  const release = () => stream.getTracks().forEach((track) => track.stop());
  if (mine !== turn) return release();
  say("Listening. Ask in any Indian language, then press Q to send.");
  const sound = [];
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (event) => sound.push(event.data);
  const limit = setTimeout(() => recorder.state === "recording" && recorder.stop(), 25000);
  recorder.onstop = async () => {
    clearTimeout(limit);
    release();
    if (mine !== turn) return;
    setMode("thinking");
    say("Looking at the visual again…");
    const form = new FormData();
    form.append("audio", new Blob(sound, { type: recorder.mimeType }), "recording");
    form.append("image", about.blob, "frame.jpg");
    form.append("language", lecture.language);
    form.append("facts", JSON.stringify(about.facts));
    form.append("readings", JSON.stringify(about.readings));
    form.append("said", saidAround(about.time));
    try {
      const reply = await api("/api/pages/frames/questions", { method: "POST", body: form });
      if (mine !== turn) return;
      write(about, "Your question", reply.question, "user");
      write(about, "Answer", reply.answer, "assistant");
      if (await speak(reply.pieces)) {
        say("Press K to carry on, or Q to ask again.");
        if (carryOn) youtube.playVideo();
      }
    } catch (error) {
      if (mine !== turn) return;
      setMode("idle");
      say(error.message);
    }
  };
  recorder.start();
}

function write(moment, label, text, who) {
  const bubble = document.createElement("div");
  bubble.className = `bubble ${who}`;
  bubble.append(Object.assign(document.createElement("span"), { className: "bubble-label", textContent: label }), Object.assign(document.createElement("p"), { textContent: text }));
  moment.words.append(bubble);
}

function close(message = "") {
  hush();
  if (recorder?.state === "recording") recorder.stop();
  lecture = null;
  tab.srcObject?.getTracks().forEach((track) => track.stop());
  tab.srcObject = null;
  youtube?.destroy?.();
  youtube = null;
  setMode("idle");
  $("learn").hidden = true;
  $("open").hidden = false;
  $("link-note").textContent = message;
  $("link").focus();
}

const YOUTUBE_PROBLEMS = { 2: "This YouTube link is not complete.", 100: "This video was removed or is private.", 101: "The owner of this video does not let other sites play it.", 150: "The owner of this video does not let other sites play it." };

async function open(link, language) {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("This browser cannot share its tab. Please use Chrome or Edge on a computer.");
  $("link-note").textContent = "Opening the lecture. Your browser will ask to share this tab.";
  // Asked for first, because a browser allows this only just after a key or a click.
  const sharing = navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: "browser", width: { ideal: 2560 }, height: { ideal: 1440 } }, audio: false, preferCurrentTab: true, selfBrowserSurface: "include" });
  const [shared, found] = await Promise.allSettled([sharing, find(link)]);
  const stream = shared.value;
  const stopSharing = () => stream?.getTracks().forEach((track) => track.stop());
  if (found.status === "rejected") {
    stopSharing();
    throw found.reason;
  }
  if (!stream) throw new Error("Drishya can see the lecture only when you share this tab. Press Start learning to try again.");
  if ((stream.getVideoTracks()[0].getSettings().displaySurface ?? "browser") !== "browser") {
    stopSharing();
    throw new Error("Please share this tab, not a window or the whole screen.");
  }
  try {
    await loadYouTube();
  } catch (error) {
    stopSharing();
    throw error;
  }
  stream.getVideoTracks()[0].onended = () => lecture && close("Sharing stopped, so Drishya cannot see the lecture any more. Press Start learning to go on.");
  tab.srcObject = stream;
  await tab.play();
  lecture = { language, cues: found.value.cues };
  moments = [];
  seen = [];
  still = current = null;
  $("moments").replaceChildren();
  $("lecture-title").textContent = "";
  $("open").hidden = true;
  $("learn").hidden = false;
  $("learn-player").replaceChildren(Object.assign(document.createElement("div"), { id: "youtube" }));
  scrollTo({ top: 0, behavior: "instant" });
  setMode("idle");
  say("The lecture is loading.");
  $("play").focus({ preventScroll: true });
  youtube = new YT.Player("youtube", {
    videoId: found.value.id,
    host: "https://www.youtube-nocookie.com",
    playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0, iv_load_policy: 3, start: found.value.start },
    events: {
      onReady: () => {
        youtube.getIframe().tabIndex = -1; // the keys are ours; YouTube's own player would swallow them
        $("lecture-title").textContent = youtube.getVideoData?.().title ?? "";
        youtube.playVideo();
      },
      onApiChange: () => youtube.unloadModule?.("captions"), // YouTube's captions would cover the picture
      onStateChange: ({ data }) => {
        setMode(mode);
        if (data === YT.PlayerState.PLAYING && $("status").textContent === "The lecture is loading.") say("The lecture is playing. Drishya will pause it when it has described something on the screen.");
        if (data === YT.PlayerState.ENDED) say("The lecture is over.");
      },
      onError: ({ data }) => close(YOUTUBE_PROBLEMS[data] ?? "YouTube could not play this video. Please try again."),
    },
  });
}

$("link-form").onsubmit = async (event) => {
  event.preventDefault();
  const button = $("link-form").querySelector("button");
  button.disabled = true;
  try {
    await open($("link").value, $("link-language").value);
    $("link-note").textContent = "";
  } catch (error) {
    $("link-note").textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

const again = () => current && mode !== "asking" && mode !== "thinking" && describe(current);
$("play").onclick = togglePlay;
$("back").onclick = () => seek(-10);
$("forward").onclick = () => seek(10);
$("repeat").onclick = again;
$("ask").onclick = ask;
$("stop").onclick = () => close();
const keys = { k: togglePlay, r: again, q: ask, arrowleft: () => seek(-10), arrowright: () => seek(10) };
document.addEventListener("keydown", (event) => {
  if (!lecture || event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.target.closest("input, select, textarea")) return;
  const action = keys[event.key.toLowerCase()];
  if (!action) return;
  event.preventDefault();
  action();
});
// A click on the video moves the keyboard into YouTube's page. Bring it back.
addEventListener("blur", () => setTimeout(() => document.activeElement?.tagName === "IFRAME" && $("play").focus({ preventScroll: true })));
setInterval(watch, 500);

const wanted = new URLSearchParams(location.search);
if (wanted.get("link")) $("link").value = wanted.get("link");
if ([...$("link-language").options].some((one) => one.value === wanted.get("language"))) $("link-language").value = wanted.get("language");
if (wanted.get("link")) $("link-form").querySelector("button").focus();
