/** The signed-in Drishya Playground: apps, uploads, launches and account. */

const auth = () => window.DrishyaAuth;
const $ = (id) => document.getElementById(id);
const enc = (value) => encodeURIComponent(String(value));

const state = {
  user: null,
  apps: [],
  uploads: [],
  appsLoaded: false,
  uploadsLoaded: false,
  authCard: null,
  busy: { apps: false, files: false },
  loadedFor: null,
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

async function readJson(response) {
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { detail: text };
  }
  if (!response.ok) {
    const error = new Error(data.detail || `Request failed (${response.status}).`);
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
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
  if ($("pg-gate")) $("pg-gate").hidden = signedIn;
  if ($("pg-side")) $("pg-side").hidden = signedIn;
  if ($("pg-app")) $("pg-app").hidden = !signedIn;
  if (signedIn) {
    const name = (state.user.name || state.user.email || "there").trim().split(/\s+/)[0];
    if ($("pg-name")) $("pg-name").textContent = name;
  }
}

function renderApps() {
  const grid = $("pg-apps-grid");
  const status = $("pg-apps-status");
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
        if (state.busy.apps) return;
        state.busy.apps = true;
        if (status) status.textContent = app.connected ? `Disconnecting ${app.name}…` : `Opening ${app.name} sign-in…`;
        try {
          if (app.connected) {
            const result = await window.DrishyaCowork?.disconnectApp?.(app.appId, app.name);
            state.apps = window.DrishyaCowork?.apps?.length ? window.DrishyaCowork.apps : state.apps;
            state.appsLoaded = true;
            renderApps();
            if (result?.disconnected === false && status) status.textContent = result.detail || `${app.name} is still connected.`;
            else if (result?.ok && status) status.textContent = `${app.name} disconnected.`;
            else if (result?.error && status) status.textContent = result.error;
          } else {
            const result = await window.DrishyaCowork?.connectApp?.(app.appId, app.name);
            if (result?.connected) {
              state.apps = window.DrishyaCowork?.apps?.length ? window.DrishyaCowork.apps : state.apps;
              state.appsLoaded = true;
              showAuthCard(null);
              renderApps();
              if (status) status.textContent = `${app.name} connected.`;
            } else if (result?.authUrl) {
              showAuthCard({ appId: app.appId, name: app.name, authUrl: result.authUrl }, app.name);
              if (status) status.textContent = `${app.name} sign-in is ready.`;
            } else if (result?.error && status) {
              status.textContent = result.error;
            }
          }
        } finally {
          state.busy.apps = false;
        }
      });
      return button;
    }),
  );
}

function showAuthCard(detail, appName = detail?.name) {
  const card = $("pg-auth-card");
  if (!card) return;
  if (!detail?.authUrl) {
    card.hidden = true;
    card.replaceChildren();
    state.authCard = null;
    return;
  }
  state.authCard = { ...detail, name: appName || detail.name };
  card.hidden = false;
  card.replaceChildren(
    el("span", { class: "pg-auth-card-copy" }, el("strong", { text: `${appName || "App"} sign-in is ready.` }), " Finish the secure sign-in, then come back here."),
    el("a", {
      class: "btn btn-small btn-primary",
      href: detail.authUrl,
      target: "_blank",
      rel: "noopener noreferrer",
      text: `Open secure ${appName || "app"} sign-in ↗`,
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
  const status = $("pg-apps-status");
  if (status && (showMessage || !state.apps.length)) status.textContent = "Checking…";
  try {
    const response = await fetch(`/api/cowork/apps${showMessage ? "?refresh=1" : ""}`, { credentials: "same-origin" });
    const data = await readJson(response);
    state.apps = data.apps || [];
    state.appsLoaded = true;
    renderApps();
    if (state.authCard) {
      const app = state.apps.find((item) => item.appId === state.authCard.appId || item.name === state.authCard.name);
      if (app?.connected) {
        showAuthCard(null);
        window.showToast?.(`${app.name} connected to your Drishya account.`, "info");
      } else if (showMessage) {
        if (status) status.textContent = `${state.authCard.name} is not connected yet. Finish the sign-in and press “I've connected” again.`;
      }
    }
    if (showMessage && !state.authCard) window.showToast?.("App connection status refreshed.", "info");
  } catch (error) {
    if (error.status === 401) {
      auth()?.refresh?.();
      return;
    }
    if (status) status.textContent = error.message;
  }
}

function renderUploads() {
  const list = $("pg-upload-list");
  if (!list) return;
  if (!state.uploads.length) {
    list.replaceChildren(
      el("p", {
        class: "pg-empty",
        text: state.uploadsLoaded ? "No uploaded files yet. Send a photo, PDF or course file above." : "Loading your files…",
      }),
    );
    return;
  }
  list.replaceChildren(
    ...state.uploads.map((upload) => {
      const pathable = isImage(upload) || isPdf(upload);
      const meta = [formatSize(upload.size), formatDate(upload.createdAt), upload.type || "file"].filter(Boolean).join(" · ");
      const actions = el("div", { class: "pg-file-actions" });
      actions.append(
        el("a", {
          class: "pg-file-btn",
          href: pathable ? `read.html?upload=${enc(upload.id)}` : `/api/uploads/${enc(upload.id)}`,
          target: pathable ? undefined : "_blank",
          rel: pathable ? undefined : "noopener noreferrer",
          text: pathable ? "Open in Drishya Path" : "Open file",
        }),
        el("button", {
          type: "button",
          class: "pg-file-btn",
          text: "Attach to Co-work",
          onclick: () => {
            if (!auth()?.user) return;
            window.DrishyaCowork?.open?.(null, { uploadIds: [upload.id] });
          },
        }),
        el("button", {
          type: "button",
          class: "pg-file-btn pg-file-delete",
          text: "Delete",
          onclick: async () => {
            if (!window.confirm(`Delete ${upload.name} from your account?`)) return;
            try {
              const response = await fetch(`/api/uploads/${enc(upload.id)}`, { method: "DELETE", credentials: "same-origin" });
              await readJson(response);
              state.uploads = state.uploads.filter((item) => item.id !== upload.id);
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
    const response = await fetch("/api/uploads", { credentials: "same-origin" });
    const data = await readJson(response);
    state.uploads = data.uploads || [];
    state.uploadsLoaded = true;
    renderUploads();
    if (showMessage) window.showToast?.("Your files are up to date.", "info");
  } catch (error) {
    if (error.status === 401) {
      auth()?.refresh?.();
      return;
    }
    const list = $("pg-upload-list");
    if (list) list.replaceChildren(el("p", { class: "pg-empty", text: error.message }));
  }
}

async function uploadOne(file, statusEl) {
  if (!file) throw new Error("Choose a file first.");
  if (file.size > 12 * 1024 * 1024) throw new Error("Please keep uploads under 12 MB.");
  if (statusEl) statusEl.textContent = `Uploading ${file.name}…`;
  const form = new FormData();
  form.append("file", file, file.name);
  const response = await fetch("/api/uploads", { method: "POST", credentials: "same-origin", body: form });
  const data = await readJson(response);
  if (!data.upload) throw new Error("The server did not return the uploaded file.");
  return data.upload;
}

async function handlePathSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $("pg-path-status");
  const button = form.querySelector('button[type="submit"]');
  const file = $("pg-path-file")?.files?.[0];
  if (!file) return;
  button.disabled = true;
  status.textContent = "";
  try {
    const upload = await uploadOne(file, status);
    status.textContent = "Uploaded. Opening in Drishya Path…";
    window.location.assign(`read.html?upload=${enc(upload.id)}`);
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
}

async function handleCoworkSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $("pg-cowork-status");
  const button = form.querySelector('button[type="submit"]');
  const files = [...($("pg-cowork-files")?.files || [])];
  if (!files.length) return;
  button.disabled = true;
  status.textContent = "";
  try {
    const uploaded = [];
    for (const file of files) uploaded.push(await uploadOne(file, status));
    await loadUploads();
    status.textContent = `Uploaded ${uploaded.length} file${uploaded.length === 1 ? "" : "s"}. Opening Drishya Co-work…`;
    form.reset();
    const opened = window.DrishyaCowork?.open?.(null, { uploadIds: uploaded.map((item) => item.id) });
    if (!opened) status.textContent = "Uploaded. Sign in again to open Drishya Co-work.";
    else status.textContent = `Uploaded ${uploaded.length} file${uploaded.length === 1 ? "" : "s"} and attached ${uploaded.length === 1 ? "it" : "them"} in Drishya Co-work.`;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function handleShrutiSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const status = $("pg-shruti-status");
  const button = form.querySelector('button[type="submit"]');
  const file = $("pg-shruti-file")?.files?.[0];
  if (!file) return;
  button.disabled = true;
  status.textContent = `Uploading ${file.name}…`;
  try {
    const body = new FormData();
    body.append("video", file, file.name);
    body.append("language", "hi-IN");
    const response = await fetch("/api/lectures", { method: "POST", credentials: "same-origin", body });
    const data = await readJson(response);
    if (data.id) window.location.assign(`watch.html?lecture=${enc(data.id)}`);
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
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
      state.appsLoaded = false;
      state.uploadsLoaded = false;
      state.authCard = null;
      showAuthCard(null);
      renderApps();
      renderUploads();
      loadApps();
      loadUploads();
    }
    const params = new URLSearchParams(location.search);
    if (params.get("welcome") === "1") {
      params.delete("welcome");
      const rest = params.toString();
      history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}`);
      const first = (user.name || user.email || "there").trim().split(/\s+/)[0];
      setTimeout(() => window.showToast?.(`Welcome to your Drishya playground, ${first}.`, "info"), 350);
    }
  } else {
    state.loadedFor = null;
    state.apps = [];
    state.uploads = [];
    state.appsLoaded = false;
    state.uploadsLoaded = false;
    state.authCard = null;
    showAuthCard(null);
  }
}

window.addEventListener("drishya-auth", (event) => {
  applyUser(event.detail?.user ?? auth()?.user ?? null);
});

function init() {
  $("pg-signin")?.addEventListener("click", () => auth()?.open("signin"));
  $("pg-signup")?.addEventListener("click", () => auth()?.open("signup"));
  $("pg-manage-account")?.addEventListener("click", () => auth()?.open("account"));
  for (const id of ["pg-open-cowork", "pg-launch-cowork"]) {
    $(id)?.addEventListener("click", () => {
      if (!auth()?.user) return auth()?.open("signin", "Sign in to use Drishya Co-work.");
      window.DrishyaCowork?.open?.(null);
    });
  }
  $("pg-refresh-apps")?.addEventListener("click", () => loadApps(true));
  $("pg-refresh-files")?.addEventListener("click", () => loadUploads(true));
  $("pg-path-form")?.addEventListener("submit", handlePathSubmit);
  $("pg-cowork-form")?.addEventListener("submit", handleCoworkSubmit);
  $("pg-shruti-form")?.addEventListener("submit", handleShrutiSubmit);

  const ready = auth()?.ready || Promise.resolve(null);
  ready.then((user) => applyUser(user || auth()?.user || null));
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
