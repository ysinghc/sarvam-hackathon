export const COWORK_URL = "https://indus.sarvam.ai/indus";

export const OUTPUTS = [
  { id: "notes", label: "Study notes" },
  { id: "quiz", label: "Practice quiz" },
  { id: "plan", label: "Revision plan" },
  { id: "accessible", label: "Accessible pack" },
];

const DESTINATIONS = {
  download: {
    label: "Download .md",
    verb: "Download the study pack as Markdown",
    line: "Save the draft locally and bring it into Indus Cowork whenever you connect your apps.",
  },
  docs: {
    label: "Google Docs draft",
    verb: "Create a Google Doc draft for approval",
    line: "Indus Cowork creates a Google Doc through your connected account and leaves it as a draft for your approval.",
  },
  notion: {
    label: "Notion page draft",
    verb: "Create a Notion page draft for approval",
    line: "Indus Cowork creates a Notion page through your connected account and leaves it as a draft for your approval.",
  },
  slack: {
    label: "Slack update draft",
    verb: "Prepare a Slack update draft for approval",
    line: "Indus Cowork prepares a Slack update and waits for your approval before posting anything.",
  },
};

const SCHEDULES = {
  once: "Run once when I approve the draft",
  weekdays: "Every weekday at 8:00 AM",
  weekly: "Every Monday at 8:00 AM",
  exam: "Every Sunday at 6:00 PM before the exam week",
};

const clean = (value, limit = 240) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
};

const sentences = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?।])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 14);

const dayLabel = (offset) => {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return date.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
};

export function buildStudyPack(context, options = {}) {
  const requestedOutputs = Array.isArray(options.outputs) ? options.outputs : ["notes", "quiz", "plan"];
  const outputs = OUTPUTS.map((item) => item.id).filter((id) => requestedOutputs.includes(id));
  const destinationKey = DESTINATIONS[options.destination] ? options.destination : "download";
  const destination = DESTINATIONS[destinationKey];
  const scheduleKey = SCHEDULES[options.schedule] ? options.schedule : "once";
  const title = clean(context.title, 120) || "Page study pack";
  const language = clean(context.languageName || context.language, 50) || "English";
  const sourceTitle = clean(context.sourceTitle || context.credit, 100);
  const parts = Array.isArray(context.parts) ? context.parts : [];
  const pageNumber = Number(context.pageNumber) || 1;
  const pageCount = Number(context.pageCount) || 1;

  const candidates = [];
  for (const part of parts) {
    const pieces = (part.pieces || []).map((piece) => (typeof piece === "string" ? piece : piece?.text)).filter(Boolean);
    const value = part.kind === "heading" ? part.text : pieces[0] || part.text || pieces.slice(0, 2).join(" ");
    const text = clean(value, 240);
    if (text && !candidates.some((item) => item.text === text)) candidates.push({ kind: part.kind, text });
  }
  if (candidates.length < 3) {
    for (const sentence of sentences(context.text)) {
      const text = clean(sentence, 220);
      if (text && !candidates.some((item) => item.text === text)) candidates.push({ kind: "text", text });
      if (candidates.length >= 4) break;
    }
  }
  const fallback = parts.map((part) => clean(part.text || (part.pieces || []).map((p) => p?.text || p).join(" "), 200)).filter(Boolean);
  for (const text of fallback) {
    if (candidates.length >= 4) break;
    if (!candidates.some((item) => item.text === text)) candidates.push({ kind: "text", text });
  }

  const pictures = parts.filter((part) => part.kind === "picture").length;
  const tables = parts.filter((part) => part.kind === "table").length;
  const formulas = parts.filter((part) => part.kind === "formula").length;
  const mediaBits = [pictures && `${pictures} picture${pictures === 1 ? "" : "s"}`, tables && `${tables} table${tables === 1 ? "" : "s"}`, formulas && `${formulas} formula${formulas === 1 ? "" : "s"}`].filter(Boolean);
  const mediaText = mediaBits.length ? mediaBits.join(", ") : "text only";

  const asked = [];
  for (const entry of context.asked || []) {
    const match = String(entry).match(/Question:\s*([\s\S]*?)\s*Answer:\s*([\s\S]*)/i);
    if (match) asked.push({ q: clean(match[1], 180), a: clean(match[2], 280) });
  }

  const notes = [];
  for (const item of candidates.slice(0, 4)) notes.push(item.text);
  if (!notes.length) notes.push(`This ${language} page covers “${title}”.`);
  notes.push(`Page parts: ${mediaText}.`);
  if (asked.length) notes.push(`You already asked Drishya: ${asked.map((item) => item.q).slice(-2).join("; ")}.`);

  const quiz = [];
  if (asked.length) quiz.push(asked[asked.length - 1]);
  const mediaPart = parts.find((part) => ["picture", "table", "formula"].includes(part.kind));
  if (mediaPart) {
    const pieces = (mediaPart.pieces || []).map((piece) => (typeof piece === "string" ? piece : piece?.text)).filter(Boolean);
    const description = clean(pieces.join(" ") || mediaPart.text, 240);
    quiz.push({
      q: `What does the ${mediaPart.kind} on this page show?`,
      a: description || "Use Drishya's description of that part as the answer.",
    });
  }
  quiz.push({
    q: `What is the main idea of “${title}”?`,
    a: candidates[0]?.text || `Summarise the key points of ${title}.`,
  });
  if (candidates[1] && quiz.length < 3) {
    quiz.push({
      q: `Which detail follows “${clean(candidates[0].text, 72)}”?`,
      a: candidates[1].text,
    });
  } else if (quiz.length < 3) {
    quiz.push({
      q: "Which part of the page is easy to miss when it is read quickly?",
      a: `Start with the ${mediaBits.length ? mediaText : "headings and key sentences"} and explain each one in your own words.`,
    });
  }

  const plan = [
    { day: dayLabel(0), title: "Listen and read", text: "Play the page with Drishya and read the study notes aloud (15 min)." },
    { day: dayLabel(2), title: "Test yourself", text: "Try the practice quiz without looking at your notes. Ask Drishya Q about anything that feels uncertain (10 min)." },
    { day: dayLabel(6), title: "Teach it back", text: `Explain the ${mediaBits.length ? mediaBits[0] : "main idea"} to someone else, or record a one-minute spoken summary (10 min).` },
  ];

  const accessible = [
    `Narration in ${language}; keep the printed-page box and sentence highlighting close when reviewing.`,
    `Visual context supplied by Drishya: ${mediaText}.`,
    asked.length ? `Bring your ${asked.length} earlier question${asked.length === 1 ? "" : "s"} back as spoken revision.` : "Use clear headings, spell out symbols and add short picture descriptions in any exported document.",
    "Cowork keeps every exported document, page or update as a draft until you approve it.",
  ];

  const sections = [];
  if (outputs.includes("notes")) sections.push({ id: "notes", title: "Study notes", kind: "list", items: notes });
  if (outputs.includes("quiz")) sections.push({ id: "quiz", title: "Practice quiz", kind: "quiz", items: quiz.slice(0, 3) });
  if (outputs.includes("plan")) sections.push({ id: "plan", title: "Revision plan", kind: "plan", items: plan });
  if (outputs.includes("accessible")) sections.push({ id: "accessible", title: "Accessible pack", kind: "list", items: accessible });

  const meta = [
    pageCount > 1 ? `Page ${pageNumber} of ${pageCount}` : sourceTitle ? clean(sourceTitle, 90) : null,
    language,
    `${parts.length} part${parts.length === 1 ? "" : "s"}`,
    mediaText,
  ]
    .filter(Boolean)
    .join(" · ");

  let markdown = `# ${title} — Study pack\n\n${meta}\n\n`;
  for (const section of sections) {
    markdown += `## ${section.title}\n\n`;
    if (section.kind === "quiz") {
      section.items.forEach((item, index) => {
        markdown += `${index + 1}. **${item.q}**\n   - ${item.a}\n\n`;
      });
    } else if (section.kind === "plan") {
      for (const item of section.items) markdown += `- **${item.day} · ${item.title}:** ${item.text}\n`;
      markdown += "\n";
    } else {
      for (const item of section.items) markdown += `- ${item}\n`;
      markdown += "\n";
    }
  }
  markdown += `---\nPrepared from Drishya's page context for Indus Cowork. Draft for review.\n`;

  const requested = sections.map((section) => section.title).join(", ") || "Study notes";
  const brief = [
    "You are my study partner in Indus Cowork.",
    `Turn the Drishya page context below into an accessible study pack in ${language}.`,
    "",
    "Source context",
    `- Page: ${title}`,
    meta ? `- Details: ${meta}` : null,
    context.credit ? `- Credit: ${clean(context.credit, 180)}` : null,
    "",
    "Requested outputs",
    requested,
    `Delivery: ${destination.verb}. ${destination.line}`,
    `Schedule: ${SCHEDULES[scheduleKey]}.`,
    "",
    "Accessibility requirements",
    "- Keep headings semantic and screen-reader friendly.",
    "- Spell out formulas and symbols in words where useful.",
    "- Preserve Drishya's descriptions of pictures, tables and formulas instead of dropping them.",
    "- Keep the outputs as drafts for my approval. Do not send or share anything until I approve.",
    "",
    "Page text",
    clean(context.text, 5000) || "(No plain text supplied; use the part descriptions below.)",
    "",
    "Page parts",
    ...(parts.length
      ? parts.map((part, index) => `${index + 1}. ${part.kind}: ${clean(part.text || (part.pieces || []).map((p) => p?.text || p).join(" "), 320)}`)
      : ["(none)"]),
    "",
    "Questions I already asked Drishya",
    ...(asked.length ? asked.map((item, index) => `${index + 1}. ${item.q} — ${item.a}`) : ["(none yet)"]),
    "",
    `Open this brief in Indus Cowork: ${COWORK_URL}`,
  ]
    .filter((line) => line !== null)
    .join("\n");

  return {
    title,
    meta,
    sections,
    markdown,
    brief,
    options: {
      outputs,
      destination: destinationKey,
      destinationLabel: destination.label,
      destinationLine: destination.line,
      schedule: scheduleKey,
      scheduleLabel: SCHEDULES[scheduleKey],
    },
  };
}

export function renderStudyPackPreview(container, pack) {
  if (!container) return;
  container.replaceChildren();
  if (!pack || !pack.sections.length) {
    const empty = document.createElement("div");
    empty.className = "pack-empty";
    empty.textContent = "Choose at least one output to draft a study pack.";
    container.append(empty);
    return;
  }
  const head = document.createElement("div");
  head.className = "pack-head";
  head.append(
    Object.assign(document.createElement("span"), { className: "pack-badge", textContent: "Draft for review" }),
    Object.assign(document.createElement("h3"), { textContent: pack.title }),
    Object.assign(document.createElement("p"), { className: "pack-meta", textContent: pack.meta }),
  );
  container.append(head);
  for (const section of pack.sections) {
    const card = document.createElement("section");
    card.className = "pack-section";
    card.dataset.section = section.id;
    const title = Object.assign(document.createElement("h4"), { textContent: section.title });
    if (section.kind === "quiz") {
      const list = document.createElement("ol");
      list.className = "pack-quiz";
      for (const item of section.items) {
        const li = document.createElement("li");
        const q = Object.assign(document.createElement("p"), { className: "q", textContent: item.q });
        const a = Object.assign(document.createElement("p"), { className: "a", textContent: item.a });
        li.append(q, a);
        list.append(li);
      }
      card.append(title, list);
    } else if (section.kind === "plan") {
      const list = document.createElement("ol");
      list.className = "pack-plan";
      for (const item of section.items) {
        const li = document.createElement("li");
        const when = Object.assign(document.createElement("time"), { textContent: item.day });
        const copy = document.createElement("div");
        copy.append(Object.assign(document.createElement("strong"), { textContent: item.title }), Object.assign(document.createElement("span"), { textContent: item.text }));
        li.append(when, copy);
        list.append(li);
      }
      card.append(title, list);
    } else {
      const list = document.createElement("ul");
      list.className = "pack-list";
      for (const item of section.items) list.append(Object.assign(document.createElement("li"), { textContent: item }));
      card.append(title, list);
    }
    container.append(card);
  }
  const footer = document.createElement("p");
  footer.className = "pack-foot";
  footer.textContent = pack.options.destinationLine;
  container.append(footer);
}

export async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  document.execCommand("copy");
  area.remove();
}

export function downloadText(filename, text) {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function safeFilename(title) {
  return `${String(title || "study pack").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "study-pack"}-study-pack.md`;
}

const TEACHER_COURSES = {
  biology: {
    label: "Biology · Cell cycle",
    title: "Cell cycle and interphase",
    sourceTitle: "OpenStax Concepts of Biology · Chapter 10",
    credit: "OpenStax Concepts of Biology, © Rice University, CC BY-NC-SA 4.0",
    languageName: "Hindi + English",
    language: "hi",
    pageCount: 3,
    pageNumber: 1,
    text: "The cell cycle is the sequence of growth and division that produces two daughter cells. Interphase has three parts: G1 and G2, both marked Cell growth, and S, marked DNA synthesis. A smaller orange part is the mitotic phase, marked Mitosis and Cytokinesis. An arrow leads out of it to the formation of 2 daughter cells.",
    parts: [
      { kind: "heading", text: "The cell cycle and interphase" },
      { kind: "text", pieces: [{ text: "Interphase has three parts: G1 and G2 for cell growth, and S for DNA synthesis." }] },
      { kind: "picture", pieces: [{ text: "A circular diagram of the cell cycle split into coloured parts, with red arrows running clockwise." }] },
      { kind: "picture", pieces: [{ text: "A small orange segment marks the mitotic phase: Mitosis and Cytokinesis." }] },
    ],
    sources: [
      { name: "biology-ch10.pdf", kind: "PDF" },
      { name: "cell-cycle.jpg", kind: "Photo" },
      { name: "lecture-13.mp4", kind: "Lecture" },
    ],
  },
  physics: {
    label: "Physics · Refraction",
    title: "Refraction and Snell's law",
    sourceTitle: "OpenStax College Physics 2e · Chapter 1",
    credit: "OpenStax College Physics 2e, © Rice University, CC BY-NC-SA 4.0",
    languageName: "Bengali + English",
    language: "bn",
    pageCount: 2,
    pageNumber: 2,
    text: "The law of refraction is n1 sin θ1 = n2 sin θ2. Here n1 and n2 are the indices of refraction for medium 1 and 2, and θ1 and θ2 are the angles between the rays and the perpendicular. A crown glass ray bends more than an ice ray.",
    parts: [
      { kind: "formula", pieces: [{ text: "The law of refraction: n1 sin θ1 = n2 sin θ2." }] },
      { kind: "text", pieces: [{ text: "n1 and n2 are the indices of refraction; θ1 and θ2 are the angles between the rays and the perpendicular." }] },
      { kind: "table", pieces: [{ text: "A table of materials and indices of refraction: glass crown 1.52, glass flint 1.66, ice at 0°C 1.309." }] },
    ],
    sources: [
      { name: "physics-ch1.pdf", kind: "PDF" },
      { name: "speed-of-light.jpg", kind: "Photo" },
      { name: "slides-04.pptx", kind: "Slides" },
    ],
  },
  charts: {
    label: "Data · Reading charts",
    title: "Reading four line charts",
    sourceTitle: "MIT OCW 14.310x · Lecture 23",
    credit: "MIT OpenCourseWare 14.310x, CC BY-NC-SA 4.0",
    languageName: "Hindi + English",
    language: "hi",
    pageCount: 1,
    pageNumber: 1,
    text: "The slide contains four line charts. The x-axis is Years, from 0 to 5. The lines rise overall, with one line dipping near year 3 before recovering. The teacher says the chart is busy and has lots of similar numbers.",
    parts: [
      { kind: "heading", text: "Four small line charts about caseload" },
      { kind: "picture", pieces: [{ text: "Four line charts share an x-axis called Years from 0 to 5; one line dips at year 3 and then rises again." }] },
      { kind: "text", pieces: [{ text: "The teacher says the chart is busy and many numbers look similar; Drishya names the axis and the shape of each line." }] },
    ],
    sources: [
      { name: "lecture-23.mp4", kind: "Lecture" },
      { name: "frame-04.jpg", kind: "Frame" },
      { name: "transcript.txt", kind: "Transcript" },
    ],
  },
};

export function initTeacherStudio() {
  const root = document.getElementById("teacher-studio");
  if (!root) return;
  const preview = document.getElementById("teacher-preview");
  const status = document.getElementById("teacher-status");
  const sourceList = document.getElementById("teacher-sources");
  const summary = document.getElementById("teacher-summary");
  const delivery = document.getElementById("teacher-delivery");
  const copyBtn = document.getElementById("teacher-copy");
  const downloadBtn = document.getElementById("teacher-download");
  const openBtn = document.getElementById("teacher-open");
  const destinationSelect = document.getElementById("teacher-destination");
  const scheduleSelect = document.getElementById("teacher-schedule");
  const courseButtons = [...root.querySelectorAll("[data-course]")];
  const outputInputs = [...root.querySelectorAll('input[name="teacher-output"]')];

  let courseKey = root.querySelector("[data-course][aria-pressed='true']")?.dataset.course || "biology";
  let pack = null;

  const options = () => ({
    outputs: outputInputs.filter((input) => input.checked).map((input) => input.value),
    destination: destinationSelect?.value || "docs",
    schedule: scheduleSelect?.value || "once",
  });

  const update = () => {
    const course = TEACHER_COURSES[courseKey] || TEACHER_COURSES.biology;
    courseButtons.forEach((button) => {
      const on = button.dataset.course === courseKey;
      button.classList.toggle("is-active", on);
      button.setAttribute("aria-pressed", String(on));
    });
    if (sourceList) {
      sourceList.replaceChildren(
        ...course.sources.map((source) => {
          const item = document.createElement("span");
          item.className = "source-pill";
          item.append(Object.assign(document.createElement("i"), { className: "source-type", textContent: source.kind }), document.createTextNode(source.name));
          return item;
        }),
      );
    }
    const currentOptions = options();
    pack = buildStudyPack(course, currentOptions);
    renderStudyPackPreview(preview, pack);
    const has = pack.sections.length > 0;
    for (const button of [copyBtn, downloadBtn, openBtn]) if (button) button.disabled = !has;
    const blocked = String(!has);
    openBtn?.classList.toggle("is-disabled", !has);
    openBtn?.setAttribute("aria-disabled", blocked);
    if (summary) {
      summary.textContent = has
        ? `${pack.sections.length} output${pack.sections.length === 1 ? "" : "s"} · ${pack.options.destinationLabel} · ${pack.options.scheduleLabel}`
        : "Choose at least one output to draft the pack.";
    }
    if (delivery) delivery.textContent = pack.options.destinationLine;
    if (status) status.textContent = has ? "Draft ready for review. Nothing is shared until you approve it." : "Select an output to begin.";
  };

  courseButtons.forEach((button) => {
    button.addEventListener("click", () => {
      courseKey = button.dataset.course;
      update();
    });
  });
  outputInputs.forEach((input) => input.addEventListener("change", update));
  destinationSelect?.addEventListener("change", update);
  scheduleSelect?.addEventListener("change", update);
  copyBtn?.addEventListener("click", async () => {
    if (!pack?.sections.length) return;
    try {
      await copyText(pack.brief);
      if (status) status.textContent = "Cowork brief copied. Paste it into Indus Cowork to run the workflow.";
      window.showToast?.("Cowork brief copied.", "info");
    } catch {
      if (status) status.textContent = "Could not copy automatically. Use Download draft and bring it into Indus Cowork.";
    }
  });
  downloadBtn?.addEventListener("click", () => {
    if (!pack?.sections.length) return;
    const course = TEACHER_COURSES[courseKey] || TEACHER_COURSES.biology;
    downloadText(safeFilename(course.title), pack.markdown);
    if (status) status.textContent = "Draft downloaded. Bring it into Indus Cowork when you connect your apps.";
  });
  openBtn?.addEventListener("click", (event) => {
    if (!pack?.sections.length) {
      event.preventDefault();
      return;
    }
    copyText(pack.brief).catch(() => {});
    if (status) status.textContent = "Opening Indus Cowork and copying the brief for your draft.";
  });

  update();
}
