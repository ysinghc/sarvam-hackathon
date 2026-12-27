/** Things that both the page reader and the lecture player use. */

export async function api(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.detail === "string" ? body.detail : "Something went wrong. Please try again.");
  return body;
}

/** Play one sound. Resolves to true only if it reached its end. */
export function playSound(audio, url) {
  return new Promise((resolve) => {
    if (url) audio.src = url;
    audio.currentTime = 0;
    audio.onended = () => resolve(true);
    audio.onerror = () => resolve(false);
    audio.onpause = () => audio.ended || resolve(false); // a pause also comes just before the end
    audio.play().catch(() => resolve(false));
  });
}

// Two voices at once are hard to follow. Whoever starts to speak calls `takeOver`, and everyone else stops.
const stops = new Map();
export const onTakeOver = (name, stop) => stops.set(name, stop);
export function takeOver(name) {
  document.body.dataset.using = name;
  for (const [other, stop] of stops) if (other !== name) stop();
}
