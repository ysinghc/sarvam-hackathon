/** The home page's language buttons: each one speaks the same graph's prepared description. */
const text = document.getElementById("hear-text");
const status = document.getElementById("hear-status");
const buttons = [...document.querySelectorAll("[data-lecture]")];
const sound = new Audio();
sound.preload = "none";
let chosen = null;

const show = (playing) => buttons.forEach((button) => button.setAttribute("aria-pressed", String(playing && button === chosen)));

async function hear(button) {
  if (button === chosen && !sound.paused) return sound.pause();
  chosen = button;
  const id = button.dataset.lecture;
  const name = button.querySelector("small").textContent;
  status.textContent = "";
  sound.src = `/api/lectures/${id}/moments/0/audio`;
  const started = sound.play();
  started.catch(() => {}); // handled below, once the text has loaded
  try {
    const response = await fetch(`/api/lectures/${id}`);
    if (!response.ok) throw new Error(String(response.status));
    const { moments } = await response.json();
    if (button !== chosen) return;
    text.textContent = moments[0].narration;
    text.lang = button.querySelector("[lang]").lang;
    await started;
  } catch (error) {
    if (button !== chosen || error.name === "AbortError") return;
    sound.pause();
    show(false);
    status.textContent = `The ${name} description did not load. Please try again.`;
  }
}

buttons.forEach((button) => button.addEventListener("click", () => hear(button)));
sound.addEventListener("play", () => {
  document.querySelectorAll("video").forEach((video) => { if (!video.muted) video.pause(); });
  show(true);
});
for (const event of ["pause", "ended"]) sound.addEventListener(event, () => show(false));
