/** The Drishya Co-work teachers workspace page. */

const auth = () => window.DrishyaAuth;
const cw = () => window.DrishyaCowork;
const $ = (id) => document.getElementById(id);
const enc = (value) => encodeURIComponent(String(value));

const state = {
  user: null,
  apps: [],
  uploads: [],
  selected: new Set(),
  appsLoaded: false,
  uploadsLoaded: false,
  authCard: null,
  loadedFor: null,
  busyApps: false,
};

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value !== null && value !== undefined && value !== false) node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function setStatus(text) {
  const status = $("cw-page-status");
  if (status) status.textContent = text || "";
}

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value) {
  try {
    return new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  } catch {
    return "";
  }
}

function isPdf(upload) {
  return upload.type === "application/pdf" || /\.pdf$/i.test(upload.name || "");
}

function isImage(upload) {
  return /^image\//i.test(upload.type || "") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(upload.name || "");
}

function setGate() {
  const signedIn = Boolean(state.user);
  if ($("cw-page-gate")) $("cw-page-gate").hidden = signedIn;
  if ($("cw-page-side")) $("cw-page-side").hidden = signedIn;
  if ($("cw-page-app")) $("cw-page-app").hidden = !signedIn;
  if (signedIn && $("cw-page-name")) {
    $("cw-page-name").textContent = (state.user.name || state.user.email || "teacher").trim().split(/\s+/)[0];
  }
}

function renderApps() {
  const grid = $("cw-page-apps-grid");
  const status = $("cw-page-apps-status");
  if (!grid) return;
  if (!state.apps.length) {
    grid.replaceChildren(
      el("p", {
        class: "pg-empty",
        text: state.appsLoaded ? "No apps are available to connect right now." : "Checking which apps are available…",
      }),
    );
    if (status) status.textContent = "";
    return;
  }
  const connected = state.apps.filter((app) => app.connected).length;
  if (status) status.textContent = `${connected} of ${state.apps.length} connected`;
  grid.replaceChildren(
    ...state.apps.map((app) => {
      const button = el(
        "button",
        {
          type: "button",
          class: `pg-app-card${app.connected ? " is-connected" : ""}`,
          "data-app": app.appId,
          "aria-pressed": app.connected ? "true" : "false",
          title: app.connected ? `Disconnect ${app.name}` : `Connect ${app.name}`,
        },
        el("span", { class: "pg-app-mark", "aria-hidden": "true", text: (app.name || "?").slice(0, 1) }),
        el(
          "span",
          { class: "pg-app-copy" },
          el("strong", { text: app.name }),
          el("small", { text: app.blurb || "" }),
          el("em", { text: app.connected ? "Connected · click to disconnect" : "Connect with OAuth →" }),
        ),
      );
      button.addEventListener("click", async () => {
        if (state.busyApps) return;
        state.busyApps = true;
        if (status) status.textContent = app.connected ? `Disconnecting ${app.name}…` : `Opening ${app.name} sign-in…`;
        try {
          if (app.connected) await cw()?.disconnectApp?.(app.appId, app.name);
          else await cw()?.connectApp?.(app.appId, app.name);
          await loadApps();
        } finally {
          state.busyApps = false;
        }
      });
      return button;
    }),
  );
}

function showAuthCard(detail) {
  const card = $("cw-page-auth-card");
  if (!card) return;
  if (!detail?.authUrl) {
    card.hidden = true;
    card.replaceChildren();
    state.authCard = null;
    return;
  }
  const name = detail.name || "App";
  state.authCard = { ...detail, name };
  card.hidden = false;
  card.replaceChildren(
    el("span", { class: "pg-auth-card-copy" }, el("strong", { text: `${name} sign-in is ready.` }), " Finish the secure sign-in, then press “I've connected”."),
    el("a", {
      class: "btn btn-small btn-primary",
      href: detail.authUrl,
      target: "_blank",
      rel: "noopener noreferrer",
      text: `Open secure ${name} sign-in ↗`,
    }),
    el("button", {
      type: "button",
      class: "btn btn-small",
      text: "I've connected",
      onclick: () => loadApps(true),
    }),
  );
}

async function loadApps(showMessage = false) {
  if (!state.user) return;
  const status = $("cw-page-apps-status");
  if (status && (showMessage || !state.apps.length)) status.textContent = "Checking…";
  try {
    const data = await auth().request(`/api/cowork/apps${showMessage ? "?refresh=1" : ""}`);
    state.apps = data.apps || [];
    state.appsLoaded = true;
    renderApps();
    if (state.authCard) {
      const app = state.apps.find((item) => item.appId === state.authCard.appId || item.name === state.authCard.name);
      if (app?.connected) {
        showAuthCard(null);
        window.showToast?.(`${app.name} connected to your Drishya account.`, "info");
      } else if (showMessage && status) {
        status.textContent = `${state.authCard.name} is not connected yet. Finish the sign-in and press “I've connected” again.`;
      }
    }
    if (showMessage && !state.authCard) window.showToast?.("App connection status refreshed.", "info");
  } catch (error) {
    if (error.status === 401) return auth()?.refresh?.();
    if (status) status.textContent = error.message;
  }
}

function renderUploads() {
  const list = $("cw-page-upload-list");
  if (!list) return;
  if (!state.uploads.length) {
    list.replaceChildren(
      el("p", {
        class: "pg-empty",
        text: state.uploadsLoaded ? "No course files yet. Upload a PDF, slide deck, image or text file above." : "Loading your course files…",
      }),
    );
    return;
  }
  list.replaceChildren(
    ...state.uploads.map((upload) => {
      const pathable = isImage(upload) || isPdf(upload);
      const meta = [formatSize(upload.size), formatDate(upload.createdAt), upload.type || "file"].filter(Boolean).join(" · ");
      const choose = el("input", {
        type: "checkbox",
        checked: state.selected.has(upload.id),
        "aria-label": `Use ${upload.name} in Drishya Co-work`,
      });
      choose.addEventListener("change", () => {
        if (choose.checked) state.selected.add(upload.id);
        else state.selected.delete(upload.id);
      });
      const actions = el("div", { class: "pg-file-actions" });
      actions.append(
        el("label", { class: "pg-file-check" }, choose, " Use in Co-work"),
        el("a", {
          class: "pg-file-btn",
          href: pathable ? `read.html?upload=${enc(upload.id)}` : `/api/uploads/${enc(upload.id)}`,
          target: pathable ? undefined : "_blank",
          rel: pathable ? undefined : "noopener noreferrer",
          text: pathable ? "Open in Drishya Path" : "Open file",
        }),
        el("button", {
          type: "button",
          class: "pg-file-btn pg-file-delete",
          text: "Delete",
          onclick: async () => {
            if (!window.confirm(`Delete ${upload.name} from your account?`)) return;
            try {
              await auth().request(`/api/uploads/${enc(upload.id)}`, { method: "DELETE" });
              state.uploads = state.uploads.filter((item) => item.id !== upload.id);
              state.selected.delete(upload.id);
              renderUploads();
              window.showToast?.(`${upload.name} deleted.`, "info");
            } catch (error) {
              window.showToast?.(error.message);
            }
          },
        }),
      );
      return el(
        "article",
        { class: "pg-file-card" },
        el("span", { class: "pg-file-icon", "aria-hidden": "true", text: isPdf(upload) ? "PDF" : isImage(upload) ? "IMG" : "DOC" }),
        el("div", { class: "pg-file-copy" }, el("strong", { text: upload.name }), el("small", { text: meta })),
        actions,
      );
    }),
  );
}

async function loadUploads(showMessage = false) {
  if (!state.user) return;
  try {
    const data = await auth().request("/api/uploads");
    state.uploads = data.uploads || [];
    state.uploadsLoaded = true;
    for (const id of [...state.selected]) {
      if (!state.uploads.some((upload) => upload.id === id)) state.selected.delete(id);
    }
    renderUploads();
    if (showMessage) window.showToast?.("Your course files are up to date.", "info");
  } catch (error) {
    if (error.status === 401) return auth()?.refresh?.();
    const list = $("cw-page-upload-list");
    if (list) list.replaceChildren(el("p", { class: "pg-empty", text: error.message }));
  }
}

async function handleUpload(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $("cw-page-upload-status");
  const button = form.querySelector('button[type="submit"]');
  const input = $("cw-page-upload-files");
  const files = [...(input?.files || [])];
  if (!files.length) return;
  button.disabled = true;
  status.textContent = "";
  const uploaded = [];
  try {
    for (const file of files) {
      if (file.size > 12 * 1024 * 1024) throw new Error(`${file.name} is larger than 12 MB.`);
      status.textContent = `Uploading ${file.name}…`;
      const body = new FormData();
      body.append("file", file, file.name);
      const data = await auth().request("/api/uploads", { method: "POST", body });
      if (!data.upload) throw new Error("The server did not return the uploaded file.");
      uploaded.push(data.upload);
      state.selected.add(data.upload.id);
    }
    await loadUploads();
    status.textContent = `Uploaded ${uploaded.length} file${uploaded.length === 1 ? "" : "s"}. Opening Drishya Co-work…`;
    form.reset();
    cw()?.setSelectedUploads?.([...state.selected]);
    const opened = cw()?.open?.(null, { uploadIds: uploaded.map((item) => item.id) });
    if (!opened) status.textContent = "Uploaded. Sign in again to open Drishya Co-work.";
    else setStatus(`Attached ${uploaded.length} course file${uploaded.length === 1 ? "" : "s"} in the workspace.`);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function launch(prompt) {
  if (!auth()?.requireAuth("Sign in to run Drishya Co-work with your course files.")) return;
  if (!prompt) return;
  cw()?.setSelectedUploads?.([...state.selected]);
  const opened = cw()?.open?.(null, { uploadIds: [...state.selected], prompt });
  if (opened) {
    const count = state.selected.size;
    setStatus(count ? `Opened Drishya Co-work with ${count} selected course file${count === 1 ? "" : "s"}.` : "Opened Drishya Co-work. Attach files in the workspace or upload them above.");
  }
}

function applyUser(user) {
  state.user = user;
  setGate();
  if (user) {
    if (state.loadedFor !== user.id) {
      state.loadedFor = user.id;
      state.apps = [];
      state.uploads = [];
      state.selected.clear();
      state.appsLoaded = false;
      state.uploadsLoaded = false;
      showAuthCard(null);
      renderApps();
      renderUploads();
      loadApps();
      loadUploads();
    }
  } else {
    state.loadedFor = null;
    state.apps = [];
    state.uploads = [];
    state.selected.clear();
    state.appsLoaded = false;
    state.uploadsLoaded = false;
    showAuthCard(null);
  }
}

window.addEventListener("drishya-auth", (event) => {
  applyUser(event.detail?.user ?? auth()?.user ?? null);
});

document.addEventListener("drishya-apps", (event) => {
  state.apps = Array.isArray(event.detail) ? event.detail : [];
  state.appsLoaded = true;
  renderApps();
});

document.addEventListener("drishya-auth-request", (event) => {
  showAuthCard(event.detail);
});

document.addEventListener("drishya-uploads", async () => {
  if (state.user) await loadUploads();
});

function init() {
  $("cw-page-signin")?.addEventListener("click", () => auth()?.open("signin"));
  $("cw-page-signup")?.addEventListener("click", () => auth()?.open("signup"));
  $("cw-page-study")?.addEventListener("click", () => auth()?.open("signup"));
  $("cw-page-open")?.addEventListener("click", () => {
    if (!auth()?.requireAuth("Sign in to open Drishya Co-work.")) return;
    cw()?.open?.(null);
  });
  $("cw-page-account")?.addEventListener("click", () => auth()?.open("account"));
  $("cw-page-refresh-apps")?.addEventListener("click", () => loadApps(true));
  $("cw-page-refresh-files")?.addEventListener("click", () => loadUploads(true));
  $("cw-page-upload-form")?.addEventListener("submit", handleUpload);
  for (const button of document.querySelectorAll("[data-cw-page-prompt]")) {
    button.addEventListener("click", () => launch(button.dataset.cwPagePrompt));
  }
  const ready = auth()?.ready || Promise.resolve(null);
  ready.then((user) => applyUser(user || auth()?.user || null));
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
