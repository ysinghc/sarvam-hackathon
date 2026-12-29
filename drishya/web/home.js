/** The home page's sounds. Everything here was prepared earlier, so it uses no credits. */
import { GRAPH } from "./home-graph.js";

const $ = (id) => document.getElementById(id);
const sound = new Audio();
let stopLast = () => {};

/** Play a list of sounds in order. `during(i)` runs as each one starts, `after()` once at the end or when stopped. */
async function play(urls, during, after) {
  stopLast();
  $("film").muted = true;
  showFilm();
  let live = true;
  let release = () => {};
  const stop = () => {
    if (!live) return;
    live = false;
    sound.pause();
    release();
    after();
  };
  stopLast = stop;
  try {
    for (const [i, url] of urls.entries()) {
      if (!live) return;
      during(i);
      await new Promise((resolve, reject) => {
        release = resolve;
        sound.onended = resolve;
        sound.onerror = () => reject(new Error("sound"));
        sound.src = url;
        sound.play().catch((error) => (error.name === "AbortError" ? resolve() : reject(error)));
      });
    }
    stop();
  } catch {
    if (!live) return;
    stop();
    return true; // it could not be played
  }
}

// ---- the water cycle picture ----

const CYCLE = [
  ["08", "This is a picture of the water cycle."],
  ["09", "It shows mountains on the left, the sea on the right, and the sun and clouds above."],
  ["10", "Blue arrows show how the water moves."],
  ["11", "Arrows go from the sea up to the air, for evaporation, and from the clouds down to the land, for rain and for snow and ice."],
  ["12", "Other arrows, for rivers and water flowing over land, take the water back to the sea."],
  ["13", "Some arrows show water going into the ground, flowing there and staying there."],
];
const HINDI = [...$("cycle-hindi").children].map((node) => node.textContent);
const cycle = $("cycle-play");
const press = matchMedia("(pointer: coarse)").matches ? "Tap" : "Press K";
cycle.querySelector(".play-label").textContent = `${press} to listen`;
async function listen() {
  if (cycle.classList.contains("playing")) return stopLast();
  const failed = await play(
    CYCLE.map(([name]) => `/samples/pages/water-cycle/${name}.mp3`),
    (i) => {
      cycle.classList.add("playing");
      cycle.querySelector(".play-label").textContent = `${press} to stop`;
      $("cycle-said").textContent = HINDI[i];
      $("cycle-english").textContent = CYCLE[i][1];
    },
    () => {
      cycle.classList.remove("playing");
      cycle.querySelector(".play-label").textContent = `${press} to listen`;
    },
  );
  if (failed) $("cycle-english").textContent = "The sound did not load. Please try again.";
}
cycle.addEventListener("click", listen);
document.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "k" || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.closest("input, select, textarea, dialog, [role=dialog], [contenteditable]")) return;
  event.preventDefault();
  listen();
});

// ---- one diagram, part by part ----

const partButtons = [...document.querySelectorAll("[data-part]")];
partButtons.forEach((button) =>
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-pressed") === "true") return stopLast();
    const [left, top, right, bottom] = button.dataset.box.split(" ").map(Number);
    const failed = await play(
      [`/samples/pages/explorer-audio/${button.dataset.part}.mp3`],
      () => {
        button.setAttribute("aria-pressed", "true");
        Object.assign($("part-spot").style, { inset: `${top}% ${100 - right}% ${100 - bottom}% ${left}%` });
        $("part-spot").hidden = false;
        $("part-said").textContent = button.dataset.hindi;
        $("part-english").textContent = button.dataset.english;
      },
      () => button.setAttribute("aria-pressed", "false"),
    );
    if (failed) $("part-english").textContent = "The sound did not load. Please try again.";
  }),
);

// ---- one graph, ten languages ----

const languages = [...document.querySelectorAll("[data-lecture]")];
languages.forEach((button) =>
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-pressed") === "true") return stopLast();
    const id = button.dataset.lecture;
    $("hear-status").textContent = "";
    const failed = await play(
      [`/api/lectures/${id}/moments/0/audio`],
      () => {
        button.setAttribute("aria-pressed", "true");
        $("hear-text").textContent = GRAPH[id];
        $("hear-text").lang = button.querySelector("[lang]").lang;
        $("hear-text").scrollTop = 0;
      },
      () => button.setAttribute("aria-pressed", "false"),
    );
    if (failed) $("hear-status").textContent = `The ${button.querySelector("small").textContent} description did not load. Please try again.`;
  }),
);

// ---- the film ----

const film = $("film");
function showFilm() {
  $("film-play").textContent = film.paused ? "Play" : "Pause";
  $("film-sound").textContent = film.muted ? "Play with sound" : "Turn sound off";
  $("film-sound").classList.toggle("sound", film.muted);
}
$("film-play").addEventListener("click", () => (film.paused ? film.play() : film.pause()));
$("film-sound").addEventListener("click", () => {
  if (film.muted) {
    stopLast();
    film.currentTime = 0;
    film.muted = false;
    film.play();
  } else film.muted = true;
});
for (const event of ["play", "pause", "volumechange"]) film.addEventListener(event, showFilm);
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) film.play().catch(() => {});
showFilm();
