import "./auth.js";
import "./cowork.js";

const header = document.querySelector(".site-header");
const toggle = document.getElementById("nav-toggle");
const playgroundMenu = document.getElementById("playground-menu");
const playgroundToggle = document.getElementById("playground-toggle");

const setPlayground = (open) => {
  if (!playgroundMenu || !playgroundToggle) return;
  playgroundMenu.classList.toggle("open", open);
  playgroundToggle.setAttribute("aria-expanded", String(open));
};

if (toggle && header) {
  const close = () => {
    header.classList.remove("nav-open");
    toggle.setAttribute("aria-expanded", "false");
    setPlayground(false);
  };
  toggle.addEventListener("click", () => {
    const open = header.classList.toggle("nav-open");
    toggle.setAttribute("aria-expanded", String(open));
    if (!open) setPlayground(false);
  });
  document.querySelectorAll(".site-nav a").forEach((link) => link.addEventListener("click", close));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });
}

if (playgroundMenu && playgroundToggle) {
  playgroundToggle.addEventListener("click", (event) => {
    event.stopPropagation();
    setPlayground(!playgroundMenu.classList.contains("open"));
  });
  document.addEventListener("click", (event) => {
    if (!playgroundMenu.contains(event.target)) setPlayground(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setPlayground(false);
  });
  playgroundMenu.querySelectorAll("a").forEach((link) => link.addEventListener("click", () => setPlayground(false)));
}

if (header) {
  const onScroll = () => header.classList.toggle("scrolled", window.scrollY > 8);
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });
}

const themeToggle = document.getElementById("theme-toggle");
const syncTheme = () => {
  const dark = document.documentElement.dataset.theme === "dark";
  if (!themeToggle) return;
  const label = dark ? "Switch to light mode" : "Switch to dark mode";
  themeToggle.setAttribute("aria-label", label);
  themeToggle.title = label;
  themeToggle.setAttribute("aria-pressed", String(dark));
};
if (themeToggle) {
  syncTheme();
  themeToggle.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("drishya-theme", next);
    } catch {}
    syncTheme();
  });
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", (event) => {
      let chosen = null;
      try {
        chosen = localStorage.getItem("drishya-theme");
      } catch {}
      if (chosen) return;
      document.documentElement.dataset.theme = event.matches ? "dark" : "light";
      syncTheme();
    });
  } catch {}
}

for (const group of document.querySelectorAll(".stagger")) {
  [...group.children].forEach((child, index) => {
    child.classList.add("reveal");
    child.style.setProperty("--i", String(index));
  });
}

const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const reveals = document.querySelectorAll(".reveal");

if (reduce || !("IntersectionObserver" in window)) {
  reveals.forEach((item) => item.classList.add("in"));
} else {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("in");
        observer.unobserve(entry.target);
      }
    },
    { threshold: 0.12, rootMargin: "0px 0px -40px 0px" },
  );
  reveals.forEach((item) => observer.observe(item));
}

const counters = [...document.querySelectorAll("[data-count]")];
if (counters.length) {
  if (reduce || !("IntersectionObserver" in window)) {
    counters.forEach((el) => {
      el.textContent = el.dataset.count;
    });
  } else {
    const countUp = (el) => {
      const target = Number(el.dataset.count);
      const started = performance.now();
      const duration = 1100;
      const tick = (now) => {
        const progress = Math.min(1, (now - started) / duration);
        const eased = 1 - Math.pow(1 - progress, 3);
        el.textContent = String(Math.round(target * eased));
        if (progress < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          countUp(entry.target);
        }
      },
      { threshold: 0.5 },
    );
    counters.forEach((el) => observer.observe(el));
  }
}

const videos = [...document.querySelectorAll("video")];
for (const video of videos) {
  video.addEventListener("play", () => {
    videos.forEach((other) => {
      if (other !== video && !other.paused) other.pause();
    });
  });
}

const toastEl = document.getElementById("toast");
let toastTimer;
window.showToast = (message, tone = "error") => {
  if (!toastEl || !message) return;
  toastEl.textContent = message;
  toastEl.dataset.tone = tone;
  toastEl.hidden = false;
  toastEl.classList.remove("show");
  void toastEl.offsetWidth;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
    toastEl.classList.remove("show");
  }, 7000);
};
