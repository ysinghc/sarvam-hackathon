/** The home page: hear real parts of real pages, one graph in ten languages. */
import { playSound } from "./sound.js";

const $ = (id) => document.getElementById(id);
const page = (folder, number) => `samples/pages/${folder}/${String(number).padStart(2, "0")}.mp3`;
const row = (index) => [0.3512, 0.1275 + index * 0.0803, 0.2976, 0.0803];

// Boxes are left, top, width and height, as parts of the picture shown.
const PARTS = {
  picture: {
    image: "img/picture.jpg",
    alt: "Part of a printed biology page: a circular diagram of the cell cycle.",
    lang: "hi",
    lines: [
      [page("cell-cycle", 19), "यह कोशिका चक्र का एक वृत्ताकार आरेख है।", "This is a circular diagram of the cell cycle."],
      [page("cell-cycle", 20), "इसमें एक बड़ा घेरा है जिसे अलग-अलग रंगों के हिस्सों में बांटा गया है और लाल तीर घड़ी की दिशा में घूम रहे हैं।", "A large circle is split into coloured parts, and red arrows run clockwise."],
      [page("cell-cycle", 21), "अंतरावस्था के तीन हिस्से हैं: G₁ और G₂ जिनमें 'Cell growth' लिखा है, और S चरण जिसमें 'DNA synthesis' लिखा है।", "Interphase has three parts: G₁ and G₂, marked ‘Cell growth’, and S, marked ‘DNA synthesis’."],
      [page("cell-cycle", 22), "एक छोटा नारंगी हिस्सा 'समसूत्रीय चरण' है, जिसमें 'Mitosis' और 'कोशिकाद्रव्य विभाजन' लिखा है।", "A small orange part is the mitotic phase, marked ‘Mitosis’ and ‘Cytokinesis’."],
      [page("cell-cycle", 23), "समसूत्रीय चरण से एक तीर बाहर की ओर जाता है, जो '2 पुत्री कोशिकाओं के निर्माण' को दर्शाता है।", "An arrow leads out of it, to the formation of 2 daughter cells."],
    ].map((line) => [...line, [0.1195, 0.0048, 0.7561, 0.8255]]),
  },
  table: {
    image: "img/table.jpg",
    alt: "Part of a printed physics page: a table of materials and their index of refraction.",
    lang: "bn",
    lines: [
      [page("speed-of-light", 1), "এই সারণিতে বিভিন্ন মাধ্যমে প্রতিসরাঙ্কের মান দেওয়া হয়েছে।", "This table gives the index of refraction in different materials.", [0.3439, 0.043, 0.311, 0.889]],
      [page("speed-of-light", 3), "মাধ্যম: গ্লাস, ক্রাউন; n: 1.52.", "Medium: glass, crown. n: 1.52.", row(0)],
      [page("speed-of-light", 4), "মাধ্যম: গ্লাস, ফ্লিন্ট; n: 1.66.", "Medium: glass, flint. n: 1.66.", row(1)],
      [page("speed-of-light", 5), "মাধ্যম: 0°C তাপমাত্রায় বরফ; n: 1.309.", "Medium: ice at 0°C. n: 1.309.", row(2)],
      [page("speed-of-light", 6), "মাধ্যম: ম্যাগনেসিয়াম ফ্লোরাইড; n: 1.38.", "Medium: magnesium fluoride. n: 1.38.", row(3)],
    ],
  },
  formula: {
    image: "img/formula.jpg",
    alt: "Part of a printed physics page: the law of refraction, n₁ sin θ₁ = n₂ sin θ₂, and the text that explains it.",
    lang: "en",
    lines: [
      [page("refraction", 32), "n₁ sin θ₁ = n₂ sin θ₂", "Spoken as: n 1 sin theta 1 equals n 2 sin theta 2", [0.3866, 0.3353, 0.2207, 0.077]],
      [page("refraction", 34), "Here n₁ and n₂ are the indices of refraction for medium 1 and 2, and θ₁ and θ₂ are the angles between the rays and the perpendicular.", "", [0.0171, 0.4022, 0.9585, 0.3855]],
    ],
  },
};

let sound = new Audio();
let turn = 0; // whoever plays last wins; everyone before it stops
let reset = () => {};

function stop() {
  turn += 1;
  sound.pause();
  reset();
  reset = () => {};
}
for (const video of document.querySelectorAll("video")) video.addEventListener("play", stop);

function start(onStop) {
  stop();
  for (const video of document.querySelectorAll("video")) video.pause();
  sound = new Audio(); // a fresh one, so the last sound's pause can't stop this one
  reset = onStop;
  return turn;
}

let part = "picture";
let line = 0;

function show() {
  const { image, alt, lang, lines } = PARTS[part];
  const [, text, gloss, [left, top, width, height]] = lines[line];
  const picture = $("listen-image");
  if (picture.getAttribute("src") !== image) picture.src = image;
  picture.alt = alt;
  $("listen-text").textContent = text;
  $("listen-text").lang = lang;
  $("listen-gloss").textContent = gloss;
  Object.assign($("listen-box").style, { left: `${left * 100}%`, top: `${top * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` });
}

function playing(on) {
  $("listen").classList.toggle("on", on);
  $("listen-label").textContent = on ? "Pause" : "Play";
}

async function listen() {
  const mine = start(() => playing(false));
  $("listen-status").textContent = "";
  playing(true);
  const { lines } = PARTS[part];
  while (line < lines.length) {
    show();
    const ended = await playSound(sound, lines[line][0]);
    if (mine !== turn) return;
    if (!ended) {
      stop();
      if (sound.error) $("listen-status").textContent = "The sound did not load. Check your connection, then press Play again.";
      return;
    }
    line += 1;
  }
  line = 0;
  stop();
}

$("listen-play").addEventListener("click", () => ($("listen").classList.contains("on") ? stop() : listen()));
for (const button of $("listen-parts").children) {
  button.addEventListener("click", () => {
    part = button.dataset.part;
    line = 0;
    for (const other of $("listen-parts").children) other.setAttribute("aria-pressed", String(other === button));
    show();
    listen();
  });
}
show();

for (const button of document.querySelectorAll("[data-sound]")) {
  button.addEventListener("click", async () => {
    if (button.classList.contains("on")) return stop();
    const mine = start(() => {
      button.classList.remove("on");
      button.textContent = button.dataset.play;
    });
    button.classList.add("on");
    button.textContent = "Stop";
    await playSound(sound, button.dataset.sound);
    if (mine === turn) stop();
  });
}

const tongues = [...document.querySelectorAll("[data-lecture]")];
for (const button of tongues) {
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-pressed") === "true") return stop();
    const mine = start(() => button.setAttribute("aria-pressed", "false"));
    button.setAttribute("aria-pressed", "true");
    const { lecture, lang, name } = button.dataset;
    const words = $("tongue-text");
    $("tongue-link").href = `watch.html?lecture=${lecture}`;
    $("tongue-link").textContent = `Open the lecture in ${name}`;
    // Start the sound first: some browsers only allow it straight after the tap.
    const played = playSound(sound, `/api/lectures/${lecture}/moments/0/audio`);
    fetch(`/api/lectures/${lecture}`)
      .then((response) => response.json())
      .then(({ moments }) => {
        if (mine !== turn) return;
        words.lang = lang;
        words.textContent = moments[0].narration;
        words.scrollTop = 0;
      })
      .catch(() => {});
    const ended = await played;
    if (mine !== turn) return;
    if (!ended && sound.error) {
      words.lang = "en";
      words.textContent = `The ${name} sound did not load. Check your connection, then try again.`;
    }
    stop();
  });
}
