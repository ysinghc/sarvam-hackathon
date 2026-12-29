/** The page reader: open a photo or a PDF, hear it part by part, and ask about it. */
import { api, onTakeOver, playSound, takeOver } from "./sound.js";
import { call } from "./talk.js";
import { bindExplorer, canExplore, closeExplorer, explorerOpen, openExplorer, setExplorerEnabled } from "./explorer.js";
import { tableCaption } from "./explorer-table.js";

const $ = (id) => document.getElementById(id);
const PDF = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/";
const LONGEST_SIDE = 2200; // pixels sent for one page
const AHEAD = 4; // how many parts are explained before the student reaches them
const SIZES = [1.2, 1.5, 1.9, 2.4, 3.1, 4];
const NAMES = { table: "Table", picture: "Picture", formula: "Formula" };

const voice = new Audio();
const bell = new Audio("/api/chime");
let book = null; // { title, count, page(number) }
let page = null; // the open page: { number, language, printed, text, parts, blob, bitmap, asked }
let at = { part: 0, piece: 0 };
let mode = "idle"; // idle, reading, asking, thinking, talking
let agent = null; // the Voice Agent for calls, when this site has one
let names = {}; // language codes and their English names
let hangUp = null;
let turn = 0; // goes up when the reader is interrupted, so old sound cannot carry on
let recorder = null;
let size = Number(localStorage.getItem("drishya-size") ?? 1);

const say = (text) => ($("page-status").textContent = text);
const toast = (message, tone = "error") => window.showToast?.(message, tone);

let qHudTimer = null;
let qHudRaf = 0;
let qHudAudio = null;
let qHudStart = 0;
let callTimer = null;
let callStart = 0;

function stopQuestionMeter() {
  if (qHudTimer) {
    clearInterval(qHudTimer);
    qHudTimer = null;
  }
  if (qHudRaf) {
    cancelAnimationFrame(qHudRaf);
    qHudRaf = 0;
  }
  if (qHudAudio) {
    try {
      qHudAudio.close();
    } catch {
      qHudAudio = null;
    }
    qHudAudio = null;
  }
}

function hideQuestionHud() {
  stopQuestionMeter();
  const hud = $("page-hud");
  if (hud) hud.hidden = true;
  for (const bar of $("page-hud-bars")?.children ?? []) bar.style.height = "30%";
}

function showQuestionThinking(text) {
  stopQuestionMeter();
  const hud = $("page-hud");
  if (!hud) return;
  hud.hidden = false;
  hud.dataset.state = "thinking";
  $("page-hud-label").textContent = text;
  $("page-hud-time").textContent = "";
}

function showQuestionListening(stream) {
  stopQuestionMeter();
  const hud = $("page-hud");
  hud.hidden = false;
  hud.dataset.state = "listening";
  $("page-hud-label").textContent = "Listening. Ask about this page, then press Q to send.";
  $("page-hud-time").textContent = "0:00 / 0:25";
  qHudStart = performance.now();
  qHudTimer = setInterval(() => {
    const elapsed = Math.min(25, (performance.now() - qHudStart) / 1000);
    $("page-hud-time").textContent = `${Math.floor(elapsed / 60)}:${String(Math.floor(elapsed % 60)).padStart(2, "0")} / 0:25`;
  }, 200);
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    qHudAudio = new Ctx();
    const source = qHudAudio.createMediaStreamSource(stream);
    const analyser = qHudAudio.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.75;
    source.connect(analyser);
    const bins = new Uint8Array(analyser.frequencyBinCount);
    const bars = [...$("page-hud-bars").children];
    const step = () => {
      if (!qHudAudio) return;
      analyser.getByteFrequencyData(bins);
      bars.forEach((bar, i) => {
        const value = bins[Math.min(bins.length - 1, 2 + i * 3)] / 255;
        bar.style.height = `${Math.round(Math.max(10, Math.min(100, 10 + value * 115)))}%`;
      });
      qHudRaf = requestAnimationFrame(step);
    };
    step();
  } catch {
    qHudRaf = 0;
  }
}

function hideCallHud() {
  if (callTimer) {
    clearInterval(callTimer);
    callTimer = null;
  }
  const hud = $("call-hud");
  if (hud) hud.hidden = true;
}

function showCallHud(label) {
  const hud = $("call-hud");
  if (!hud) return;
  hud.hidden = false;
  $("call-label").textContent = label;
  $("call-time").textContent = "0:00 / 3:00";
  if (callTimer) clearInterval(callTimer);
  callStart = performance.now();
  callTimer = setInterval(() => {
    const elapsed = Math.min(180, (performance.now() - callStart) / 1000);
    $("call-time").textContent = `${Math.floor(elapsed / 60)}:${String(Math.floor(elapsed % 60)).padStart(2, "0")} / 3:00`;
  }, 500);
}

function showUsage(info) {
  const remaining = Math.max(0, Number(info.remaining ?? 0));
  const limit = Number(info.limit ?? 0);
  for (const id of ["usage-read", "usage-read-watch"]) {
    const badge = $(id);
    if (!badge) continue;
    badge.dataset.empty = remaining <= 0 ? "true" : "false";
    badge.textContent = remaining > 0 ? `${remaining} of ${limit} Sarvam credits left for the live demo` : "API usage limit set for abuse protection has been reached.";
  }
}

async function warnIfLimit() {
  try {
    const info = await api("/api/credits");
    showUsage(info);
    if (Number(info.remaining ?? 1) <= 0) {
      toast("API usage limit set for abuse protection has been reached. Please try again later.");
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function setMode(next) {
  mode = next;
  $("page").classList.toggle("asking", mode === "asking");
  const busy = ["thinking", "asking", "talking"].includes(mode);
  $("page-play").firstChild.textContent = mode === "reading" ? "Pause " : "Play ";
  for (const id of ["page-play", "page-back", "page-next", "page-heading"]) $(id).disabled = busy || !page;
  $("page-ask").disabled = mode === "thinking" || mode === "talking" || !page;
  $("page-talk").disabled = mode === "asking" || (mode === "thinking" && !hangUp) || !page;
  $("page-talk").classList.toggle("live", mode === "talking");
  $("page-talk").firstElementChild.textContent = mode === "talking" ? "End call" : "Talk";
  $("page-ask").classList.toggle("live", mode === "asking");
  $("page-ask").firstElementChild.textContent = mode === "asking" ? "Send" : "Ask";
  $("page-turn").hidden = !book || book.count < 2;
  $("page-before").disabled = busy || !page || page.number < 2;
  $("page-after").disabled = busy || !page || page.number >= book.count;
  refreshCompanion();
}

function refreshCompanion() {
  const companion = $("page-companion");
  if (!companion) return;
  const open = !!page;
  const started = !!page?.readStarted;
  const complete = !!page?.readComplete;
  const busy = ["thinking", "asking", "talking"].includes(mode);
  for (const id of ["page-cowork", "companion-cowork", "page-cowork-main"]) {
    const button = $(id);
    if (!button) continue;
    button.disabled = !open || !started || busy;
    button.classList.toggle("is-ready", started);
    button.classList.toggle("is-complete", complete);
  }
  const askButton = $("companion-ask");
  if (askButton) askButton.disabled = !open || mode === "thinking" || mode === "talking";
  const companionTalk = $("companion-talk");
  if (companionTalk) {
    companionTalk.hidden = !agent;
    companionTalk.disabled = !open || mode === "asking" || (mode === "thinking" && !hangUp);
    companionTalk.classList.toggle("live", mode === "talking");
    companionTalk.firstElementChild.textContent = mode === "talking" ? "End call" : "Talk";
  }
  companion.classList.toggle("is-complete", open && complete);
  companion.classList.toggle("is-ready", open && started);
  const empty = $("companion-empty");
  const live = $("companion-live");
  if (empty) empty.hidden = open;
  if (live) live.hidden = !open;
  if (!open) {
    const context = $("companion-context");
    if (context) context.textContent = "Open a page to get started.";
    return;
  }
  const context = $("companion-context");
  if (context) context.textContent = complete ? `Page complete · ${book.title}` : started ? `Reading · ${book.title}` : `${book.title} · ready when you are`;
  if ($("companion-parts")) $("companion-parts").textContent = String(page.parts.length);
  if ($("companion-pictures")) $("companion-pictures").textContent = String(page.parts.filter((part) => part.kind === "picture").length);
  if ($("companion-media")) $("companion-media").textContent = String(page.parts.filter((part) => part.kind === "table" || part.kind === "formula").length);
  if ($("companion-reading")) {
    $("companion-reading").textContent = complete
      ? "You reached the end. Make a study pack or ask another question."
      : started
        ? `Now at part ${Math.min(at.part + 1, page.parts.length)} of ${page.parts.length}.`
        : "Press K to play the page; the study pack unlocks when reading starts.";
  }
  if ($("companion-hint")) {
    $("companion-hint").textContent = complete
      ? "Page complete. Turn it into notes, a quiz and a revision plan with Drishya Co-work."
      : started
        ? "Reading started. Ask, talk, or open Drishya Co-work."
        : "Press K to start reading. Drishya Co-work unlocks after the page starts playing.";
  }
}

function hush() {
  turn += 1;
  voice.pause();
  bell.pause();
}

onTakeOver("page", () => {
  hush();
  if (recorder?.state === "recording") recorder.stop();
  hideQuestionHud();
  hangUp?.();
  if (explorerOpen()) closeExplorer(false);
  if (mode === "talking") hideCallHud();
  if (mode === "reading" || mode === "talking") setMode("idle");
});

// ---- opening a page ----

function shrink(source, width, height) {
  const scale = Math.min(1, LONGEST_SIDE / Math.max(width, height));
  const canvas = new OffscreenCanvas(Math.round(width * scale), Math.round(height * scale));
  const draw = canvas.getContext("2d");
  draw.fillStyle = "#fff";
  draw.fillRect(0, 0, canvas.width, canvas.height);
  draw.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const toJpeg = (canvas, quality = 0.88) => canvas.convertToBlob({ type: "image/jpeg", quality });

async function openPhoto(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => {
    throw new Error("This file is not a picture that can be opened. Please choose a photo or a PDF.");
  });
  const canvas = shrink(bitmap, bitmap.width, bitmap.height);
  return { count: 1, image: async () => canvas };
}

async function openPdf(file) {
  const pdf = await import(`${PDF}pdf.min.mjs`);
  pdf.GlobalWorkerOptions.workerSrc = `${PDF}pdf.worker.min.mjs`;
  const opened = await pdf.getDocument({ data: await file.arrayBuffer() }).promise.catch(() => {
    throw new Error("This PDF could not be opened. It may be locked with a password.");
  });
  return {
    count: opened.numPages,
    async image(number) {
      const sheet = await opened.getPage(number);
      const plain = sheet.getViewport({ scale: 1 });
      const viewport = sheet.getViewport({ scale: LONGEST_SIDE / Math.max(plain.width, plain.height) });
      const canvas = new OffscreenCanvas(Math.round(viewport.width), Math.round(viewport.height));
      await sheet.render({ canvasContext: canvas.getContext("2d"), viewport, background: "#fff" }).promise;
      return canvas;
    },
  };
}

/** Pages are kept once they are read, and the next one can be fetched early. */
function keep(title, source, language) {
  const pages = new Map();
  return {
    title,
    count: source.count,
    page(number) {
      if (!pages.has(number)) {
        const reading = (async () => {
          const canvas = await source.image(number);
          const blob = await toJpeg(canvas);
          const form = new FormData();
          form.append("image", blob, "page.jpg");
          form.append("language", language);
          const found = await api("/api/pages", { method: "POST", body: form });
          return { ...found, number, blob, canvas, asked: [] };
        })();
        reading.catch(() => pages.delete(number)); // so that it can be tried again
        pages.set(number, reading);
      }
      return pages.get(number);
    },
  };
}

async function openSample(sample) {
  const found = await api(`/${sample.folder}/page.json`);
  const blob = await (await fetch(`/${sample.folder}/page.jpg`)).blob();
  const bitmap = await createImageBitmap(blob);
  const ready = { ...found, number: 1, blob, canvas: shrink(bitmap, bitmap.width, bitmap.height), asked: [] };
  return { title: sample.title, count: 1, credit: sample.credit, folder: sample.folder, page: async () => ready };
}

async function open(making, note) {
  takeOver("page");
  hush();
  const mine = turn;
  try {
    const next = await making;
    if (mine !== turn) return;
    book = next;
    await turnTo(1, false);
    if (note) note.textContent = "";
  } catch (error) {
    if (note) note.textContent = error.message;
    toast(error.message);
  }
}

async function turnTo(number, play = true) {
  if (explorerOpen()) closeExplorer(false);
  hush();
  const mine = turn;
  const from = book;
  setMode("thinking");
  say(book.count > 1 ? `Reading page ${number} of ${book.count}…` : "Reading the page…");
  let found;
  try {
    found = await from.page(number);
  } catch (error) {
    if (mine !== turn) return;
    setMode("idle");
    say(error.message);
    toast(error.message);
    throw error;
  }
  if (mine !== turn) return;
  page = found;
  if (!("readStarted" in page)) page.readStarted = false;
  if (!("readComplete" in page)) page.readComplete = false;
  at = { part: 0, piece: 0 };
  show();
  setMode("idle");
  const count = (kind) => page.parts.filter((part) => part.kind === kind).length;
  const things = [["picture", "pictures"], ["table", "tables"], ["formula", "formulas"]]
    .map(([one, more]) => [count(one), one, more])
    .filter(([n]) => n)
    .map(([n, one, more]) => `${n} ${n === 1 ? one : more}`);
  const explorable = page.parts.filter(canExplore);
  const exploreHint =
    (explorable.some((part) => part.kind === "picture") ? "Each picture has an Explore diagram button. " : "") +
    (explorable.some((part) => part.kind === "table") ? "Each table has an Explore table button. " : "");
  say(`${book.count > 1 ? `Page ${number} of ${book.count}. ` : ""}${things.length ? `This page has ${things.join(", ")}. ` : ""}${exploreHint}Press K to ${play ? "stop" : "listen"}.`);
  explainFrom(0);
  if (play) read();
  else {
    $("page").focus();
    $("page").scrollIntoView({ block: "start" });
  }
}

// ---- showing it ----

function fill(part) {
  const box = part.element;
  const spoken = part.pieces?.map((piece, i) => {
    const span = Object.assign(document.createElement("span"), { textContent: piece.text, className: "piece" });
    span.onclick = () => readFrom(page.parts.indexOf(part), i);
    piece.element = span;
    return span;
  });
  const body = part.body;
  body.classList.toggle("waiting", !spoken);
  if (!spoken) body.textContent = part.kind === "picture" ? "Getting a description…" : part.text && part.kind !== "table" ? part.text : "Getting this ready…";
  else if (!spoken.length) body.textContent = "This part could not be described safely, so it is left out. You can ask about it.";
  else body.replaceChildren(...spoken.flatMap((span) => [span, " "]));
  box.lang = page.language.replace("od-", "or-");
}

function show() {
  document.body.classList.add("reading-page");
  hideQuestionHud();
  hideCallHud();
  $("page").hidden = false;
  $("page-title").textContent = book.title;
  $("page-credit").textContent = book.credit ?? "";
  const picture = $("page-picture");
  URL.revokeObjectURL(picture.src);
  picture.src = URL.createObjectURL(page.blob);
  $("page-text").replaceChildren(
    ...page.parts.map((part) => {
      const box = document.createElement(part.kind === "heading" ? "h3" : "div");
      box.className = `part ${part.kind}`;
      if (NAMES[part.kind]) box.append(Object.assign(document.createElement("b"), { textContent: NAMES[part.kind], lang: "en" }));
      part.body = document.createElement(part.kind === "heading" ? "span" : "p");
      box.append(part.body);
      part.element = box;
      fill(part);
      if (canExplore(part)) {
        const alike = page.parts.filter((item) => item.kind === part.kind && canExplore(item));
        const n = alike.indexOf(part) + 1;
        const table = part.kind === "table";
        const caption = table ? tableName(part) : captionOf(part);
        const explore = document.createElement("button");
        explore.type = "button";
        explore.className = "explore-btn";
        explore.textContent = `Explore ${table ? "table" : "diagram"} ${n}${caption ? `: ${caption}` : ""}`;
        explore.onclick = () => startExplore(part, explore);
        box.append(explore);
      }
      return box;
    }),
  );
  mark();
  refreshCompanion();
}

/** Light up the sentence being read, and its place on the printed page. */
function mark() {
  $("page-text").querySelectorAll(".now").forEach((element) => element.classList.remove("now"));
  const part = page.parts[at.part];
  const [left, top, right, bottom] = part.box;
  Object.assign($("page-box").style, {
    left: `${100 * left}%`, top: `${100 * top}%`, width: `${100 * (right - left)}%`, height: `${100 * (bottom - top)}%`,
  });
  part.element.classList.add("now");
  const sentence = part.pieces?.[at.piece]?.element;
  sentence?.classList.add("now");
  if (mode === "reading") (sentence ?? part.element).scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

// ---- explaining tables and pictures ----

async function cropPart(part, canvas) {
  const [left, top, right, bottom] = part.box;
  const edge = 0.012;
  const x = Math.max(0, left - edge) * canvas.width;
  const y = Math.max(0, top - edge) * canvas.height;
  const cut = new OffscreenCanvas(
    Math.max(1, Math.round(Math.min(1, right + edge) * canvas.width - x)),
    Math.max(1, Math.round(Math.min(1, bottom + edge) * canvas.height - y)),
  );
  cut.getContext("2d").drawImage(canvas, -x, -y);
  return toJpeg(cut, 0.92);
}

/** A short name for a picture: its own caption, or a short line printed just below it. */
function captionOf(part) {
  const own = (part.text || "").trim();
  if (own) {
    const figure = own.match(/(?:figure|fig\.?|चित्र)\s*[\d.]+/i);
    return own.length <= 60 ? own : figure ? figure[0] : "";
  }
  const below = page.parts[page.parts.indexOf(part) + 1];
  return below?.kind === "text" && below.text.length <= 40 ? below.text.trim() : "";
}

/** A short name for a table: its own caption, or a "Table 2.1 …" line printed next to it. */
function tableName(part) {
  const own = tableCaption(part.text);
  if (own) return own.slice(0, 80);
  const at = page.parts.indexOf(part);
  for (const near of [page.parts[at + 1], page.parts[at - 1]]) {
    const text = (near?.text || "").trim();
    if ((near?.kind === "text" || near?.kind === "heading") && text.length <= 80 && /^(?:table|तालिका|सारणी|সারণি)\s*[\d.]/i.test(text)) return text;
  }
  return "";
}

async function startExplore(part, trigger) {
  if (!page) return;
  const about = page;
  const saved = { ...at };
  hush();
  if (recorder?.state === "recording") recorder.stop();
  hideQuestionHud();
  hangUp?.();
  hideCallHud();
  if (mode !== "idle") setMode("idle");
  if (part.kind === "table") {
    // Reuse the narration already made for this table, so that translated labels are spoken.
    if (!book?.folder && !part.pieces) {
      trigger.disabled = true;
      const label = trigger.textContent;
      trigger.textContent = "Opening the table…";
      await explain(part).catch(() => {});
      trigger.disabled = false;
      trigger.textContent = label;
      if (page !== about) return;
    }
    at = saved;
    await openExplorer({
      part,
      partIndex: about.parts.indexOf(part),
      page: about,
      language: about.language,
      sample: book?.folder || "",
      caption: tableName(part),
      spoken: (part.pieces || []).map((piece) => piece.text).join("\n"),
      trigger,
    });
    return;
  }
  const crop = about.canvas ? await cropPart(part, about.canvas) : null;
  if (page !== about) return;
  at = saved;
  await openExplorer({
    part,
    partIndex: about.parts.indexOf(part),
    page: about,
    language: about.language,
    sample: book?.folder || "",
    crop,
    trigger,
  });
}

function explain(part) {
  if (part.pieces) return Promise.resolve();
  part.asking ??= (async () => {
    const mine = page;
    const form = new FormData();
    form.append("kind", part.kind);
    form.append("text", part.text);
    form.append("page", mine.text.slice(0, 5000));
    form.append("language", mine.language);
    if (part.kind === "picture") {
      form.append("image", await cropPart(part, mine.canvas), "picture.jpg");
    }
    try {
      part.pieces = (await api("/api/pages/parts", { method: "POST", body: form })).pieces;
    } catch (error) {
      part.asking = null; // so that it can be tried again
      throw error;
    }
    if (page === mine) {
      fill(part);
      if (mine.parts[at.part] === part) mark();
    }
  })();
  return part.asking;
}

function explainFrom(start) {
  for (const part of page.parts.slice(start, start + AHEAD)) explain(part).catch(() => {});
  if (book.count > page.number && start >= page.parts.length - 5) book.page(page.number + 1).catch(() => {});
}

// ---- reading aloud ----

async function read() {
  if (explorerOpen()) closeExplorer(false);
  takeOver("page");
  hush();
  const mine = turn;
  setMode("reading");
  if (page && !page.readStarted) {
    page.readStarted = true;
    refreshCompanion();
  }
  while (page && at.part < page.parts.length) {
    const part = page.parts[at.part];
    explainFrom(at.part);
    mark();
    if (!part.pieces) {
      try {
        await explain(part);
      } catch (error) {
        if (mine !== turn) return;
        setMode("idle");
        const limited = await warnIfLimit();
        if (!limited) toast(error.message);
        return say(`${error.message} Press K to try again, or N to go on.`);
      }
      if (mine !== turn) return;
    }
    if (at.piece === 0 && NAMES[part.kind] && part.pieces.length) {
      await playSound(bell);
      if (mine !== turn) return;
    }
    while (at.piece < part.pieces.length) {
      mark();
      const after = part.pieces[at.piece + 1] ?? page.parts[at.part + 1]?.pieces?.[0];
      if (after) fetch(after.audio).catch(() => {}); // the browser keeps it, so there is no wait between sentences
      const finished = await playSound(voice, part.pieces[at.piece].audio);
      if (mine !== turn) return;
      if (!finished) {
        const limited = await warnIfLimit();
        // Ask for the sound once more, to hear from the server why it did not come. A lost connection has no reason to give.
        const why = limited ? "" : await api(part.pieces[at.piece].audio).then(() => "", (error) => (error instanceof TypeError ? "" : error.message));
        if (mine !== turn) return;
        setMode("idle");
        return say(limited ? "API usage limit set for abuse protection has been reached. Please try again." : why || "The sound stopped early. Press K to carry on.");
      }
      at.piece += 1;
    }
    at = { part: at.part + 1, piece: 0 };
  }
  if (page) page.readComplete = true;
  refreshCompanion();
  if (book.count > page.number) return turnTo(page.number + 1).catch(() => {});
  at = { part: 0, piece: 0 };
  setMode("idle");
  say("That is the end. Press Q to ask about the page, W to make a study pack, or K to hear it again.");
}

const engaged = () => ["asking", "thinking", "talking"].includes(mode);

function readFrom(part, piece = 0) {
  if (engaged()) return;
  at = { part, piece };
  say("");
  read();
}

function toggle() {
  if (!page || engaged()) return;
  if (mode === "reading") {
    hush();
    setMode("idle");
    return say("Stopped. Press K to carry on.");
  }
  say("");
  read();
}

function step(by, wanted = () => true) {
  if (!page || engaged()) return;
  let next = at.part + by;
  while (page.parts[next] && !wanted(page.parts[next])) next += by;
  if (page.parts[next]) return readFrom(next);
  if (by < 0) return readFrom(0);
  hush();
  setMode("idle");
  say(wanted.length ? "There are no more headings on this page." : "That was the last part of this page.");
}
const nextHeading = () => step(1, (part) => part.kind === "heading");

function leaf(by) {
  const number = page?.number + by;
  if (engaged() || !(number >= 1 && number <= book?.count)) return;
  turnTo(number).catch(() => {});
}

// ---- questions ----

async function ask() {
  if (!page || mode === "thinking" || mode === "talking") return;
  if (mode === "asking") return recorder?.stop();
  if (explorerOpen()) closeExplorer(false);
  takeOver("page");
  hush();
  const mine = turn;
  const about = page;
  showQuestionThinking("Waiting for microphone…");
  setMode("asking");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    hideQuestionHud();
    setMode("idle");
    return say("Drishya needs the microphone to hear you. Allow it in the browser and try again.");
  }
  const release = () => stream.getTracks().forEach((track) => track.stop());
  if (mine !== turn) {
    release();
    hideQuestionHud();
    return;
  }
  say("Listening. Ask in any Indian language, then press Q to send.");
  showQuestionListening(stream);
  const sound = [];
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (event) => sound.push(event.data);
  const limit = setTimeout(() => recorder.state === "recording" && recorder.stop(), 25000);
  recorder.onstop = async () => {
    clearTimeout(limit);
    release();
    stopQuestionMeter();
    if (mine !== turn) {
      hideQuestionHud();
      return setMode("idle");
    }
    setMode("thinking");
    showQuestionThinking("Finding the answer on the page…");
    say("Finding the answer on the page…");
    const part = about.parts[at.part];
    const form = new FormData();
    form.append("audio", new Blob(sound, { type: recorder.mimeType }), "recording");
    form.append("image", about.blob, "page.jpg");
    form.append("language", about.language);
    form.append("page", about.text);
    form.append("part", [part?.text, ...(part?.pieces ?? []).map((piece) => piece.text)].join("\n").slice(0, 4000));
    form.append("before", JSON.stringify(about.asked.slice(-3)));
    // The nearest pictures, which the server cuts out and looks at closely.
    const away = (one) => Math.abs(about.parts.indexOf(one) - about.parts.indexOf(part));
    const near = about.parts.filter((one) => one.kind === "picture").sort((a, b) => away(a) - away(b));
    form.append("boxes", JSON.stringify(near.slice(0, 4).map((one) => one.box)));
    try {
      const reply = await api("/api/pages/questions", { method: "POST", body: form });
      hideQuestionHud();
      if (mine !== turn) return;
      about.asked.push(`Question: ${reply.question} Answer: ${reply.answer}`.slice(0, 700));
      write(part, reply);
      setMode("reading");
      say("");
      let heardAll = true;
      for (const piece of reply.pieces) {
        const finished = await playSound(voice, piece.audio);
        if (mine !== turn) return;
        if (!finished) {
          heardAll = false;
          break;
        }
      }
      setMode("idle");
      if (!heardAll) {
        const limited = await warnIfLimit();
        if (limited) return say("API usage limit set for abuse protection has been reached. Please try again.");
      }
      warnIfLimit();
      say("Press K to carry on reading, or Q to ask again.");
    } catch (error) {
      hideQuestionHud();
      if (mine !== turn) return;
      setMode("idle");
      const limited = await warnIfLimit();
      if (!limited) toast(error.message);
      say(error.message);
    }
  };
  recorder.start();
}

function write(part, reply) {
  const line = (label, text, mine) => {
    const p = document.createElement("p");
    p.append(Object.assign(document.createElement("b"), { textContent: label, lang: "en" }), text);
    p.classList.toggle("q", mine);
    return p;
  };
  const box = Object.assign(document.createElement("div"), { className: "answered", lang: page.language.replace("od-", "or-") });
  if (reply.question) box.append(line("Your question", reply.question, true));
  if (reply.answer) box.append(line("Answer", reply.answer, false));
  (part?.element ?? $("page-text")).append(box);
  box.scrollIntoView({ block: "center" });
  return box;
}

// ---- a call about the page ----

async function talk() {
  if (hangUp) return hangUp();
  if (!agent || !page || engaged()) return;
  if (explorerOpen()) closeExplorer(false);
  takeOver("page");
  hush();
  const mine = turn;
  const about = page;
  const part = about.parts[at.part];
  let line = null; // the line being written, because the words come in pieces
  setMode("thinking");
  showCallHud("Calling Drishya…");
  say("Calling. Allow the microphone if the browser asks.");
  const words = {
    page: about.text,
    part: [part?.text, ...(part?.pieces ?? []).map((piece) => piece.text)].join("\n"),
    language: names[about.language],
  };
  const end = await call(agent, words, {
    onConnect() {
      if (mine !== turn || mode === "talking") return;
      setMode("talking");
      $("call-label").textContent = "On a call. Just talk.";
      callStart = performance.now();
      say("You are on a call. Just talk, and interrupt at any time. Press T to end it.");
    },
    onWords(student, text) {
      if (page !== about || !text?.trim()) return;
      if (line?.student === student) line.box.lastChild.textContent += ` ${text}`;
      else line = { student, box: write(part, student ? { question: text } : { answer: text }).lastChild };
    },
    onEnd(problem) {
      hangUp = null;
      hideCallHud();
      if (mine !== turn) return;
      setMode("idle");
      const busy = problem?.name === "RateLimitError" || /limit|busy/i.test(problem?.message ?? "");
      const why = busy ? "All the lines are busy, or today's calls are used up." : "The call could not start.";
      if (problem) {
        toast(why);
        warnIfLimit();
      }
      say(problem ? `${why} Press Q to ask a question instead.` : "The call has ended. Press K to carry on reading.");
    },
  });
  if (mine !== turn) {
    hideCallHud();
    return end();
  }
  if (mode === "talking" || mode === "thinking") hangUp = end;
  setMode(mode);
}

// ---- the size of the text ----

function resize(by) {
  size = Math.min(SIZES.length - 1, Math.max(0, size + by));
  localStorage.setItem("drishya-size", size);
  $("page-text").style.setProperty("--size", `min(${SIZES[size]}rem, ${6 + 1.2 * size}vw + .6rem)`);
  $("explorer").style.setProperty("--size", `min(${SIZES[size]}rem, ${6 + 1.2 * size}vw + .6rem)`);
  $("page-smaller").disabled = size === 0;
  $("page-larger").disabled = size === SIZES.length - 1;
  if (page && by) {
    say(`Text size ${size + 1} of ${SIZES.length}.`);
    ($("page-text").querySelector(".piece.now") ?? page.parts[at.part]?.element)?.scrollIntoView({ block: "center" });
  }
}

// ---- Drishya Co-work ----

function pageContext() {
  const parts = page.parts.map((part) => ({
    kind: part.kind,
    text: part.text ?? "",
    pieces: (part.pieces || []).map((piece) => ({ text: piece.text || "" })),
  }));
  return {
    title: book?.title || "Page",
    source: book?.credit || "",
    language: names[page.language] || page.language,
    pageNumber: page.number,
    pageCount: book?.count || 1,
    text: page.text || "",
    parts,
    asked: [...(page.asked || [])],
  };
}

function openCowork() {
  if (!page) return;
  if (!page.readStarted) {
    say("Press K to start reading first. Then you can open Drishya Co-work with this page.");
    toast("Press K to start reading first.", "info");
    return;
  }
  if (["thinking", "asking", "talking"].includes(mode)) return;
  if (!window.DrishyaAuth?.requireAuth?.("Sign in to use Drishya Co-work with this page.")) return;
  if (mode === "reading") {
    hush();
    setMode("idle");
  }
  window.DrishyaCowork?.open({
    ...pageContext(),
    prompt: "Make an accessible study pack from this page: study notes, a practice quiz with answers, a short revision plan, and an accessible pack checklist. Keep the same language as the source and preserve Drishya's picture, table and formula descriptions.",
  });
}

const keys = {
  k: toggle, n: () => step(1), b: () => step(-1), h: nextHeading, q: ask, t: talk, w: openCowork, l: () => leaf(1), j: () => leaf(-1),
  "+": () => resize(1), "=": () => resize(1), "-": () => resize(-1),
};
document.addEventListener("keydown", (event) => {
  if (explorerOpen()) return;
  if (document.body.dataset.using !== "page" || !page) return;
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.target.closest("input, select, textarea, [contenteditable='true']")) return;
  const action = keys[event.key.toLowerCase()];
  if (action) {
    event.preventDefault();
    action();
  }
});
function closePage() {
  hush();
  if (recorder?.state === "recording") recorder.stop();
  hangUp?.();
  if (explorerOpen()) closeExplorer(false);
  hideQuestionHud();
  hideCallHud();
  window.DrishyaCowork?.close();
  document.body.classList.remove("reading-page");
  document.body.dataset.using = "";
  $("page").hidden = true;
  page = null;
  book = null;
  setMode("idle");
  refreshCompanion();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

$("page-play").onclick = toggle;
$("page-next").onclick = keys.n;
$("page-back").onclick = keys.b;
$("page-heading").onclick = nextHeading;
$("page-ask").onclick = ask;
$("page-talk").onclick = talk;
$("page-cowork").onclick = openCowork;
$("companion-ask").onclick = ask;
$("companion-talk").onclick = talk;
$("companion-cowork").onclick = openCowork;
$("page-cowork-main").onclick = openCowork;
$("page-before").onclick = keys.j;
$("page-after").onclick = keys.l;
$("page-smaller").onclick = keys["-"];
$("page-larger").onclick = keys["+"];
$("page-close").onclick = closePage;
$("call-end").onclick = () => hangUp?.();
$("page-hud-send").onclick = () => {
  if (recorder?.state === "recording") recorder.stop();
};
resize(0);
refreshCompanion();

$("open-page").onsubmit = async (event) => {
  event.preventDefault();
  const file = $("page-file").files[0];
  const button = event.target.querySelector("button");
  const note = $("open-note");
  if (!file) return;
  button.disabled = true;
  note.textContent = "Reading the page. This takes about 8 seconds…";
  const pdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  const title = file.name.replace(/\.[^.]+$/, "") || "Your page";
  const language = $("page-language").value;
  await open((pdf ? openPdf(file) : openPhoto(file)).then((source) => keep(title, source, language)), note);
  button.disabled = false;
};

async function openPlaygroundUpload(id) {
  await window.DrishyaAuth?.ready;
  if (!window.DrishyaAuth?.requireAuth?.("Sign in to open your uploaded page.")) return;
  try {
    const response = await fetch(`/api/uploads/${encodeURIComponent(id)}`, { credentials: "same-origin" });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      throw new Error(problem.detail || `Could not open the uploaded page (${response.status}).`);
    }
    const blob = await response.blob();
    const disposition = response.headers.get("content-disposition") || "";
    const name = decodeURIComponent(disposition.match(/filename\*=UTF-8''([^;]+)/)?.[1] || "Your page");
    const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
    const pdf = blob.type === "application/pdf" || name.toLowerCase().endsWith(".pdf");
    const title = name.replace(/\.[^.]+$/, "") || "Your page";
    const language = $("page-language").value;
    history.replaceState(null, "", location.pathname);
    await open((pdf ? openPdf(file) : openPhoto(file)).then((source) => keep(title, source, language)), $("open-note"));
  } catch (error) {
    toast(error.message);
    say(error.message);
  }
}

export function start({ languages, pages, agent: caller, explorer, tableExplorer }) {
  agent = caller;
  names = languages;
  setExplorerEnabled(explorer === true, tableExplorer === true);
  bindExplorer({
    agent,
    names,
    onClose() {
      if (!page) return;
      mark();
      say("Back on the page. Press K to carry on reading.");
    },
  });
  $("page-talk").hidden = !agent;
  if ($("companion-talk")) $("companion-talk").hidden = !agent;
  refreshCompanion();
  $("page-language").append(...Object.entries(languages).map(([code, name]) => new Option(name, code)));
  $("page-samples").replaceChildren(
    ...pages.map((sample) => {
      const button = document.createElement("button");
      const picture = Object.assign(document.createElement("img"), { src: `img/${sample.folder.split("/").pop()}.jpg`, alt: "", loading: "lazy" });
      picture.onerror = () => picture.remove();
      button.append(
        picture,
        Object.assign(document.createElement("strong"), { textContent: sample.title }),
        Object.assign(document.createElement("span"), { textContent: sample.about }),
      );
      button.onclick = () => open(openSample(sample), $("open-note"));
      return button;
    }),
  );
  const uploadId = new URLSearchParams(location.search).get("upload");
  if (uploadId) openPlaygroundUpload(uploadId);
}
