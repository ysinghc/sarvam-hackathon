/** Accessible diagram and table explorer: spoken explanations, highlighting, keyboard and voice. */
import { playSound } from "./sound.js";
import { bindTable, buildTable, clearTable, lightTable, looksLikeTable, moveInTable, renderTable } from "./explorer-table.js";

const $ = (id) => document.getElementById(id);
const voice = new Audio();
const ZOOMS = [1, 1.5, 2, 3];
const LONGEST_COMMAND = 15000;

let session = null; // the open explorer
let enabled = false;
let tables = false;
const isTable = (owner = session) => owner?.kind === "table";
const talkName = (owner = session) => (isTable(owner) ? "Talk to table" : "Talk to diagram");
const tourName = (owner = session) => (isTable(owner) ? "Read all rows" : "Explain all components");
let config = { agent: null, names: {}, onClose: null };
let speaking = 0; // goes up whenever sound is interrupted
let playing = false;
let queue = Promise.resolve();

function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function send(path, options = {}) {
  const response = await fetch(path, { credentials: "same-origin", ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof body.detail === "string" ? body.detail : "The explorer could not complete that request.");
    error.status = response.status;
    error.code = body.code;
    throw error;
  }
  return body;
}

function status(text, hidden = false) {
  const box = $("explorer-status");
  box.classList.toggle("sr-only", hidden);
  box.textContent = text;
}
const busy = (on) => $("explorer").setAttribute("aria-busy", on ? "true" : "false");
const nodesOf = (graph) => (graph?.nodes || []).filter((node) => node.status === "verified");
const autoRead = () => $("explorer-auto").checked;

async function signedIn(reason) {
  const auth = window.DrishyaAuth;
  if (!auth) return true;
  await auth.ready;
  if (auth.available === false) return true;
  return auth.requireAuth?.(reason) ?? true;
}

// ---- audio ----

function showPlaying(on) {
  playing = on;
  $("explorer-play").firstElementChild.textContent = on ? "Stop audio" : "Play audio";
  $("explorer").classList.toggle("speaking", on);
}

function silence() {
  speaking += 1;
  voice.pause();
  window.speechSynthesis?.cancel();
  $("explorer-answer").querySelectorAll(".now").forEach((node) => node.classList.remove("now"));
  showPlaying(false);
}

function browserVoice(text, language) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis) return resolve(false);
    const line = new SpeechSynthesisUtterance(text);
    line.lang = language === "od-IN" ? "or-IN" : language;
    line.onend = () => resolve(true);
    line.onerror = () => resolve(false);
    window.speechSynthesis.speak(line);
  });
}

async function speak(pieces) {
  silence();
  const mine = speaking;
  const owner = session;
  if (!pieces?.length || !owner) return false;
  showPlaying(true);
  let fallback = false;
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    const spans = $("explorer-answer").children;
    for (const span of spans) span.classList.remove("now");
    spans[i]?.classList.add("now");
    highlight(piece.nodeId || owner.cursor?.nodeId);
    if (pieces[i + 1]?.audio?.startsWith("/samples/")) fetch(pieces[i + 1].audio).catch(() => {});
    let finished = fallback || !piece.audio ? false : await playSound(voice, piece.audio);
    if (mine !== speaking || session !== owner) return false;
    if (!finished) {
      if (!fallback) status("Drishya's voice is unavailable right now, so your browser's voice is used.");
      fallback = true;
      finished = await browserVoice(piece.text, owner.language);
      if (mine !== speaking || session !== owner) return false;
      if (!finished) break;
    }
  }
  if (mine !== speaking) return false;
  silence();
  highlight(owner.cursor?.nodeId);
  return true;
}

function toggleAudio() {
  if (!session?.id) return;
  if (playing || session.tour) {
    stopTour();
    silence();
    highlight(session.cursor?.nodeId);
    return;
  }
  if (session.pieces?.length) speak(session.pieces);
  else step("repeat", {}, { quiet: true }).then((reply) => reply && speak(session?.pieces));
}

// ---- the diagram ----

function highlight(nodeId) {
  const owner = session;
  if (!owner) return;
  if (isTable(owner)) return lightTable(nodeId);
  const node = nodesOf(owner.graph).find((item) => item.id === nodeId);
  const spots = $("explorer-spots");
  let lit = null;
  for (const spot of spots.children) {
    const on = spot.dataset.node === nodeId;
    spot.classList.toggle("lit", on);
    if (on) lit = spot;
  }
  spots.classList.toggle("focused", Boolean(lit));
  $("explorer-caption").textContent = !node
    ? "The whole diagram. Click a part of it to hear about that part."
    : lit
      ? `Highlighted: ${node.label}`
      : `${node.label} has no marked place on this diagram.`;
  if (lit && owner.zoom > 0) {
    const view = $("explorer-view");
    view.scrollTo({
      left: lit.offsetLeft + lit.offsetWidth / 2 - view.clientWidth / 2,
      top: lit.offsetTop + lit.offsetHeight / 2 - view.clientHeight / 2,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }
}

function zoom(by) {
  if (!session) return;
  session.zoom = Math.max(0, Math.min(ZOOMS.length - 1, session.zoom + by));
  $("explorer-stage").style.width = `${ZOOMS[session.zoom] * 100}%`;
  $("explorer-view").classList.toggle("zoomed", session.zoom > 0);
  $("explorer-zoom-out").disabled = session.zoom === 0;
  $("explorer-zoom-in").disabled = session.zoom === ZOOMS.length - 1;
  highlight(session.cursor?.nodeId);
}

function drawDiagram() {
  const spots = nodesOf(session.graph)
    .filter((node) => node.evidence?.bbox)
    .map((node) => {
      const [left, top, right, bottom] = node.evidence.bbox;
      const spot = make("div", { className: "explorer-spot", title: node.label }, make("span", { textContent: node.label }));
      spot.dataset.node = node.id;
      spot.dataset.area = String((right - left) * (bottom - top));
      spot.classList.toggle("low", top < 0.12);
      spot.classList.toggle("right", left > 0.6);
      Object.assign(spot.style, {
        left: `${left * 100}%`, top: `${top * 100}%`, width: `${(right - left) * 100}%`, height: `${(bottom - top) * 100}%`,
      });
      spot.onclick = () => act("select_component", { nodeId: node.id });
      return spot;
    })
    // Large regions first, so that small ones inside them can still be clicked.
    .sort((a, b) => b.dataset.area - a.dataset.area);
  $("explorer-spots").replaceChildren(...spots);
}

// ---- rendering ----

function build() {
  const graph = session.graph;
  if (isTable()) {
    $("explorer-title").textContent = `Explore table: ${graph.title}`;
    for (const id of ["explorer-answer", "explorer-choices"]) $(id).lang = session.language;
    buildTable(graph, session.language, act, status);
    const limits = graph.limitations || [];
    $("explorer-limits").hidden = !limits.length;
    $("explorer-limits").textContent = limits.join(" ");
    $("explorer-body").hidden = false;
    return;
  }
  const nodes = nodesOf(graph);
  $("explorer-title").textContent = `Explore diagram: ${graph.title}`;
  for (const id of ["explorer-answer", "explorer-components", "explorer-links", "explorer-target", "explorer-choices"]) $(id).lang = session.language;
  $("explorer-image").alt = `Diagram: ${graph.title}`;
  $("explorer-components").replaceChildren(
    ...nodes.map((node, i) => {
      const button = make("button", { type: "button" }, make("span", { className: "explorer-number", textContent: String(i + 1) }), node.label);
      button.firstChild.setAttribute("aria-hidden", "true");
      button.dataset.node = node.id;
      button.onclick = () => act("select_component", { nodeId: node.id });
      return make("li", {}, button);
    }),
  );
  $("explorer-names").replaceChildren(...nodes.map((node) => make("option", { value: node.label })));
  $("explorer-target").replaceChildren(new Option("Choose a component", ""), ...nodes.map((node) => new Option(node.label, node.id)));
  const limits = graph.limitations || [];
  $("explorer-limits").hidden = !limits.length;
  $("explorer-limits").textContent = limits.join(" ");
  drawDiagram();
  $("explorer-body").hidden = false;
}

function linksOf(nodeId) {
  const graph = session.graph;
  const ids = new Set(nodesOf(graph).map((node) => node.id));
  const label = (id) => graph.nodes.find((node) => node.id === id)?.label;
  const edges = graph.edges.filter((edge) => edge.status === "verified" && ids.has(edge.from) && ids.has(edge.to));
  return {
    outgoing: edges.filter((edge) => edge.direction === "directed" && edge.from === nodeId).map((edge) => ({ edge, to: label(edge.to) })),
    incoming: edges.filter((edge) => edge.direction === "directed" && edge.to === nodeId).map((edge) => ({ edge, to: label(edge.from), backward: true })),
    undirected: edges
      .filter((edge) => edge.direction === "undirected" && (edge.from === nodeId || edge.to === nodeId))
      .map((edge) => ({ edge, to: label(edge.from === nodeId ? edge.to : edge.from) })),
  };
}

function renderLinks(nodeId) {
  const box = $("explorer-links");
  box.hidden = !nodeId;
  if (!nodeId) return box.replaceChildren();
  const links = linksOf(nodeId);
  const groups = [
    ["Leads to", links.outgoing],
    ["Comes from", links.incoming],
    ["Connected with", links.undirected],
  ].filter(([, items]) => items.length);
  if (!groups.length) return box.replaceChildren(make("p", { className: "note", lang: "en", textContent: "No verified connections for this component." }));
  box.replaceChildren(
    ...groups.map(([title, items]) =>
      make(
        "div",
        {},
        make("h3", { textContent: title, lang: "en" }),
        make(
          "ul",
          {},
          ...items.map(({ edge, to, backward }) => {
            const button = make("button", { type: "button", textContent: to });
            button.onclick = () => act("follow_edge", backward ? { edgeId: edge.id, backward: true } : { edgeId: edge.id });
            return make("li", {}, button);
          }),
        ),
      ),
    ),
  );
}

function renderCursor() {
  if (isTable()) return renderTable(session.cursor);
  const nodes = nodesOf(session.graph);
  const nodeId = session.cursor?.nodeId || null;
  const index = nodes.findIndex((node) => node.id === nodeId);
  for (const button of $("explorer-components").querySelectorAll("button")) {
    if (button.dataset.node === nodeId) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
  $("explorer-where").textContent = index < 0 ? `Overview · ${nodes.length} components` : `Component ${index + 1} of ${nodes.length}`;
  $("explorer-explain").disabled = index < 0;
  $("explorer-connections").disabled = index < 0;
  $("explorer-back").disabled = !session.cursor?.history?.length;
  $("explorer-prev").disabled = index === 0;
  $("explorer-next").disabled = index === nodes.length - 1;
  renderLinks(index < 0 ? null : nodeId);
  highlight(nodeId);
}

function showReply(reply, action) {
  session.revision = reply.revision;
  if (reply.state) session.state = reply.state;
  session.cursor = reply.cursor;
  session.pieces = reply.pieces?.length ? reply.pieces : [{ text: reply.spokenText, nodeId: reply.cursor?.nodeId, audio: "" }];
  $("explorer-answer").replaceChildren(...session.pieces.map((piece) => make("span", { className: "explorer-line", textContent: `${piece.text} ` })));
  const choices = reply.result?.choices || [];
  $("explorer-choices").hidden = !choices.length;
  $("explorer-choices").replaceChildren(
    ...choices.map((choice) => {
      const button = make("button", { type: "button", textContent: choice.label });
      button.onclick = () =>
        choice.action
          ? act(choice.action, choice.args || {})
          : action === "follow_path"
            ? act("follow_path", { targetId: choice.id })
            : act("select_component", { nodeId: choice.id });
      return button;
    }),
  );
  renderCursor();
}

// ---- actions ----

function act(action, args = {}) {
  stopTour();
  return step(action, args);
}

function step(action, args = {}, { quiet = false } = {}) {
  const owner = session;
  if (!owner?.id) return Promise.resolve(null);
  const focused = document.activeElement;
  const work = async () => {
    if (session !== owner) return null;
    silence();
    busy(true);
    const post = () =>
      send(`/api/explorers/${owner.id}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, args, expectedRevision: owner.revision, requestId: crypto.randomUUID(), keep: owner.keep, state: owner.state }),
        signal: owner.abort.signal,
      });
    try {
      let reply;
      try {
        reply = await post();
      } catch (error) {
        if (error.status !== 409) throw error;
        const fresh = await send(`/api/explorers/${owner.id}`, { signal: owner.abort.signal });
        owner.revision = fresh.revision;
        if (fresh.state) owner.state = fresh.state;
        reply = await post();
      }
      if (session !== owner) return null;
      showReply(reply, action);
      keepFocus(focused);
      if (!quiet) announce(reply);
      return reply;
    } catch (error) {
      if (session === owner) status(error.message);
      return null;
    } finally {
      if (session === owner) busy(false);
    }
  };
  queue = queue.then(work, work);
  return queue;
}

function keepFocus(before) {
  if (!before || before === document.body) return;
  if (!before.isConnected || before.disabled) {
    const other = {
      "explorer-next": "explorer-prev", "explorer-prev": "explorer-next",
      "table-next-row": "table-prev-row", "table-prev-row": "table-next-row",
      "table-next-col": "table-prev-col", "table-prev-col": "table-next-col",
    };
    const fallback = $(other[before.id] || "explorer-play");
    (fallback.disabled ? $("explorer-play") : fallback).focus();
  }
}

function announce(reply) {
  if (session.hangUp) return status("");
  if (autoRead()) {
    status(reply.heard ? `You said: ${reply.heard}` : "");
    speak(session.pieces);
  } else {
    // The answer is already on screen; this only tells a screen reader about it.
    status(reply.spokenText, true);
  }
}

function stopTour() {
  if (!session?.tour) return;
  session.tour = null;
  $("explorer-tour").textContent = tourName();
}

async function tour() {
  if (!session?.id) return;
  if (session.tour) {
    stopTour();
    silence();
    highlight(session.cursor?.nodeId);
    return;
  }
  const owner = session;
  const mine = {};
  owner.tour = mine;
  $("explorer-tour").textContent = isTable(owner) ? "Stop reading" : "Stop explaining";
  const table = isTable(owner);
  const nodes = table ? owner.graph.rows : nodesOf(owner.graph);
  const current = table ? owner.cursor?.rowId : owner.cursor?.nodeId;
  const start = Math.max(0, nodes.findIndex((node) => node.id === current));
  for (const node of nodes.slice(start)) {
    if (session !== owner || owner.tour !== mine) return;
    const reply = table
      ? await step("read_row", { rowId: node.id }, { quiet: true })
      : await step("explain_component", { nodeId: node.id }, { quiet: true });
    if (!reply || session !== owner || owner.tour !== mine) break;
    status("");
    const finished = await speak(owner.pieces);
    if (!finished || owner.tour !== mine) break;
  }
  if (session === owner && owner.tour === mine) stopTour();
}

// ---- voice input ----

async function toWav(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    ctx.close?.();
  }
  const input = decoded.getChannelData(0);
  const length = Math.max(1, Math.round((input.length * 16000) / decoded.sampleRate));
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const write = (at, text) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, length * 2, true);
  const out = new Int16Array(buffer, 44);
  for (let i = 0; i < length; i++) {
    const value = Math.max(-1, Math.min(1, input[Math.min(input.length - 1, Math.floor((i * decoded.sampleRate) / 16000))]));
    out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function talkLabel(text, live = false) {
  $("explorer-talk").firstElementChild.textContent = text;
  $("explorer-talk").classList.toggle("live", live);
}

async function talk() {
  const owner = session;
  if (!owner?.id) return;
  if (owner.hangUp) return owner.hangUp();
  if (owner.recorder?.state === "recording") return owner.recorder.stop();
  if (owner.listening) return;
  if (!(await signedIn(`Sign in to talk to this ${owner.kind}.`)) || session !== owner) return;
  stopTour();
  silence();
  if (config.agent) {
    owner.listening = true;
    try {
      const grant = await send(`/api/explorers/${owner.id}/voice-session`, { method: "POST" });
      if (session !== owner) return;
      if (grant.voiceTool) return await startCall(owner, grant);
    } catch (error) {
      if (session === owner) status(error.message);
      return;
    } finally {
      owner.listening = false;
    }
  }
  await listen(owner);
}

async function listen(owner) {
  owner.listening = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    owner.listening = false;
    if (session === owner) status("Drishya needs the microphone to hear you. Allow it in the browser and try again.");
    return;
  }
  const release = () => stream.getTracks().forEach((track) => track.stop());
  if (session !== owner) {
    release();
    return;
  }
  const chunks = [];
  const recorder = new MediaRecorder(stream);
  owner.recorder = recorder;
  recorder.ondataavailable = (event) => chunks.push(event.data);
  const limit = setTimeout(() => recorder.state === "recording" && recorder.stop(), LONGEST_COMMAND);
  recorder.onstop = async () => {
    clearTimeout(limit);
    release();
    owner.recorder = null;
    if (session !== owner) return;
    talkLabel(talkName(owner));
    status("Listening back to your request…");
    busy(true);
    try {
      const form = new FormData();
      form.append("audio", await toWav(new Blob(chunks, { type: recorder.mimeType })), "recording.wav");
      await queue;
      if (owner.keep) {
        form.append("keep", owner.keep);
        form.append("state", owner.state || "");
      }
      const reply = await send(`/api/explorers/${owner.id}/listen`, { method: "POST", body: form, signal: owner.abort.signal });
      if (session !== owner) return;
      showReply(reply, reply.cursor?.lastAction);
      announce(reply);
    } catch (error) {
      if (session === owner) status(error.message);
    } finally {
      owner.listening = false;
      if (session === owner) busy(false);
    }
  };
  recorder.start();
  talkLabel("Send", true);
  status(
    isTable(owner)
      ? "Listening. Say next row, read column, highest, average, compare two rows, or the name of a row. Then press Send."
      : "Listening. Say next, go back, connections, or the name of a component. Then press Send.",
  );
}

async function startCall(owner, grant) {
  const { startExplorerCall } = await import("./talk.js");
  if (session !== owner) return;
  status(`Calling the ${owner.kind}. Allow the microphone if the browser asks.`);
  let timer = 0;
  const end = await startExplorerCall(
    config.agent,
    {
      page: owner.page.text || "",
      part: isTable(owner) ? `Table: ${owner.graph.title}. ${owner.graph.overview}`.trim() : owner.graph.overview,
      language: config.names[owner.language] || owner.language,
      explorer: isTable(owner) ? "table" : "1",
      explorer_id: owner.id,
      explorer_capability: grant.capability,
    },
    {
      onConnect() {
        if (session !== owner || owner.connected) return;
        owner.connected = true;
        talkLabel("End call", true);
        status(
          isTable(owner)
            ? "On a call with the table. Ask for a row, a column, a comparison, or the highest value."
            : "On a call with the diagram. Ask for a component, its connections, or to go back.",
        );
      },
      onEnd(problem) {
        clearTimeout(timer);
        owner.hangUp = null;
        owner.connected = false;
        fetch(`/api/explorers/${owner.id}/voice-session`, { method: "DELETE", credentials: "same-origin" }).catch(() => {});
        if (session !== owner) return;
        talkLabel(talkName(owner));
        status(problem ? "The call could not start. The buttons still work." : `The ${owner.kind} call has ended.`);
      },
    },
  );
  if (session !== owner) return end();
  owner.hangUp = end;
  const tick = async () => {
    if (session !== owner || !owner.hangUp) return;
    try {
      const fresh = await send(`/api/explorers/${owner.id}`, { signal: owner.abort.signal });
      if (session === owner && fresh.revision !== owner.revision) {
        showReply({ revision: fresh.revision, cursor: fresh.cursor, spokenText: fresh.cursor.lastSpoken, pieces: [] });
        owner.pieces = [];
      }
    } catch {
      /* the call carries on */
    }
    timer = setTimeout(tick, 1200);
  };
  tick();
}

// ---- keyboard ----

function onKey(event) {
  if (!session) return;
  // The sign-in dialog handles its own keys.
  const auth = $("auth-modal");
  if (auth && (!auth.hidden || auth.contains(event.target))) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopImmediatePropagation();
    closeExplorer();
    return;
  }
  if (event.key === "Tab") {
    const focusable = [...$("explorer").querySelectorAll("button, [href], input, select, textarea, [tabindex='0']")].filter(
      (node) => !node.disabled && node.offsetParent !== null,
    );
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1);
    const at = document.activeElement;
    if (!$("explorer").contains(at) || at === $("explorer-title")) {
      if (event.shiftKey || !$("explorer").contains(at)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    } else if (event.shiftKey && at === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && at === last) {
      event.preventDefault();
      first.focus();
    }
    return;
  }
  if (!session.id || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
  if (event.target.closest?.("input[type=text], select, textarea")) return;
  const keys = isTable()
    ? {
        k: toggleAudio,
        n: () => moveInTable("row", 1),
        b: () => moveInTable("row", -1),
        l: () => moveInTable("column", 1),
        j: () => moveInTable("column", -1),
        t: talk,
      }
    : {
        k: toggleAudio,
        n: () => act("next_component"),
        b: () => act("previous_component"),
        t: talk,
      };
  const run = keys[event.key.toLowerCase()];
  if (run) {
    event.preventDefault();
    run();
  }
}

// ---- opening and closing ----

export const explorerOpen = () => Boolean(session);
export const setExplorerEnabled = (value, withTables = value) => {
  enabled = Boolean(value);
  tables = enabled && Boolean(withTables);
};
export const canExplore = (part) =>
  enabled && (part?.kind === "picture" || (tables && part?.kind === "table" && (part.explorable ??= looksLikeTable(part.text))));

function showKind(kind) {
  const table = kind === "table";
  $("explorer-diagram").hidden = table;
  $("explorer-table").hidden = !table;
  document.querySelector(".explorer-audio").setAttribute("aria-label", table ? "Table audio" : "Diagram audio");
  const key = (name) => make("kbd", { textContent: name });
  $("explorer-help").replaceChildren(
    ...(table
      ? ["Move through the cells to hear each value. ", key("K"), " plays or stops the audio, ", key("N"), " and ", key("B"), " change rows, ", key("L"), " and ", key("J"), " change columns, and ", key("Esc"), " returns to the page."]
      : ["Choose a component to hear it explained. ", key("K"), " plays or stops the audio, ", key("N"), " and ", key("B"), " move between components, and ", key("Esc"), " returns to the page."]),
  );
  $("explorer-answer").replaceChildren();
  $("explorer-choices").replaceChildren();
  $("explorer-choices").hidden = true;
  $("explorer-where").textContent = "";
}

export async function openExplorer({ part, partIndex, page, language, sample, crop, trigger, caption = "", spoken = "" }) {
  const kind = part.kind === "table" ? "table" : "diagram";
  if (session) closeExplorer(false);
  await window.DrishyaAuth?.ready;
  if (!sample && !(await signedIn(`Sign in to explore a new ${kind}.`))) return;
  if (session) closeExplorer(false);
  const owner = { id: null, kind, page, partIndex, language, trigger, zoom: 0, abort: new AbortController(), pieces: [] };
  session = owner;
  const dialog = $("explorer");
  $("page-text").before(dialog);
  dialog.hidden = false;
  document.body.classList.add("exploring");
  showKind(kind);
  $("explorer-title").textContent = `Explore ${kind}`;
  $("explorer-body").hidden = true;
  $("explorer-query").value = "";
  talkLabel(talkName(owner));
  $("explorer-tour").textContent = tourName(owner);
  $("explorer-figure").hidden = !crop;
  if (crop) {
    owner.image = URL.createObjectURL(crop);
    $("explorer-image").src = owner.image;
  }
  $("explorer-stage").style.width = "100%";
  $("explorer-view").classList.remove("zoomed");
  $("explorer-zoom-out").disabled = true;
  $("explorer-zoom-in").disabled = false;
  dialog.scrollIntoView({ block: "start" });
  $("explorer-title").focus({ preventScroll: true });
  status(sample || kind === "table" ? `Opening the ${kind}…` : "Preparing the diagram. This can take up to half a minute…");
  busy(true);

  const form = new FormData();
  form.append("kind", kind);
  form.append("page", String(page.number || 1));
  form.append("partIndex", String(partIndex));
  form.append("bbox", JSON.stringify(part.box));
  form.append("language", language);
  if (kind === "table") {
    form.append("caption", caption.slice(0, 160));
    form.append("table", part.text || "");
    form.append("spoken", spoken.slice(0, 60000));
  } else {
    form.append("caption", (part.text || "").slice(0, 300));
    form.append("context", (page.text || "").slice(0, 1500));
    if (crop) form.append("image", crop, "diagram.jpg");
  }
  if (sample) form.append("sample", sample);
  try {
    const created = await send("/api/explorers", { method: "POST", body: form, signal: owner.abort.signal });
    if (session !== owner) return;
    Object.assign(owner, { keep: created.keep, state: created.state, id: created.explorerId, revision: created.revision, graph: created.artifact, cursor: created.cursor, language: created.language || language });
    build();
    renderCursor();
    status("");
    await step("overview");
  } catch (error) {
    if (session === owner) status(`${error.message} Press Esc to go back to the page.`);
  } finally {
    if (session === owner) busy(false);
  }
}

export function closeExplorer(restore = true) {
  const owner = session;
  if (!owner) return;
  stopTour();
  silence();
  session = null;
  owner.abort.abort();
  if (owner.recorder?.state === "recording") owner.recorder.stop();
  owner.hangUp?.();
  if (owner.image) URL.revokeObjectURL(owner.image);
  $("explorer-image").removeAttribute("src");
  clearTable();
  $("explorer").hidden = true;
  document.body.classList.remove("exploring");
  if (restore) {
    owner.trigger?.focus();
    config.onClose?.();
  }
}

export function bindExplorer(options) {
  config = { ...config, ...options };
  document.addEventListener("keydown", onKey);
  let user = window.DrishyaAuth?.user?.id ?? null;
  window.addEventListener("drishya-auth", (event) => {
    const now = event.detail?.user?.id ?? null;
    // Explorers belong to one account, so a change of account ends the open one.
    if (now !== user && session) closeExplorer(false);
    user = now;
  });
  const auto = $("explorer-auto");
  auto.checked = localStorage.getItem("drishya-explorer-audio") !== "off";
  auto.onchange = () => {
    localStorage.setItem("drishya-explorer-audio", auto.checked ? "on" : "off");
    if (!auto.checked) {
      stopTour();
      silence();
    } else if (session?.pieces?.length && !session.hangUp) {
      status("");
      speak(session.pieces);
    }
  };
  bindTable();
  $("explorer-close").onclick = () => closeExplorer();
  $("explorer-play").onclick = toggleAudio;
  $("explorer-tour").onclick = tour;
  $("explorer-talk").onclick = talk;
  $("explorer-overview-btn").onclick = () => act("overview");
  $("explorer-next").onclick = () => act("next_component");
  $("explorer-prev").onclick = () => act("previous_component");
  $("explorer-connections").onclick = () => act("connections");
  $("explorer-back").onclick = () => act("back");
  $("explorer-repeat").onclick = () => act("repeat");
  $("explorer-explain").onclick = () => act("explain_component");
  $("explorer-zoom-in").onclick = () => zoom(1);
  $("explorer-zoom-out").onclick = () => zoom(-1);
  $("explorer-contrast").onclick = (event) => {
    const on = $("explorer-view").classList.toggle("contrast");
    event.currentTarget.setAttribute("aria-pressed", String(on));
  };
  $("explorer-find").onsubmit = (event) => {
    event.preventDefault();
    act("find_component", { query: $("explorer-query").value });
  };
  $("explorer-path").onsubmit = (event) => {
    event.preventDefault();
    const targetId = $("explorer-target").value;
    if (!targetId) return status("Choose the component you want to reach.");
    act("follow_path", { targetId });
  };
}
