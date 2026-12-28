const state = { user: null, accounts: { used: 0, max: 5 }, loaded: false, available: true };
let modal = null;
let authMode = "signin";
let authMessage = "";
let returnFocus = null;

async function request(path, { method = "GET", body, headers = {} } = {}) {
  const init = { method, credentials: "same-origin", headers: { ...headers } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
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

function emit() {
  window.dispatchEvent(new CustomEvent("drishya-auth", { detail: { user: state.user, accounts: state.accounts } }));
}

async function refresh() {
  try {
    const data = await request("/api/auth/session");
    state.user = data.user ?? null;
    state.accounts = data.accounts ?? state.accounts;
    state.available = true;
  } catch (error) {
    state.user = null;
    if (error.status === 404) state.available = false;
  } finally {
    state.loaded = true;
    updateNav();
    renderModal();
    emit();
  }
  return state.user;
}

function mountNav() {
  const nav = document.querySelector(".site-nav");
  if (!nav || document.getElementById("auth-slot")) return;
  const slot = document.createElement("div");
  slot.id = "auth-slot";
  slot.className = "auth-slot";
  const button = document.createElement("button");
  button.type = "button";
  button.id = "auth-button";
  button.className = "auth-button";
  button.setAttribute("aria-haspopup", "dialog");
  button.addEventListener("click", () => open(state.user ? "account" : "signin"));
  slot.append(button);
  const toggle = nav.querySelector(".theme-toggle");
  if (toggle) nav.insertBefore(slot, toggle);
  else nav.append(slot);
}

function updateNav() {
  const button = document.getElementById("auth-button");
  if (!button) return;
  const user = state.user;
  button.classList.toggle("is-signed-in", Boolean(user));
  if (user) {
    const first = (user.name || user.email || "Account").trim().split(/\s+/)[0];
    button.textContent = first.slice(0, 14);
    button.title = `${user.email} · account`;
    button.setAttribute("aria-label", `Account for ${user.email}`);
  } else {
    button.textContent = "Sign in";
    button.title = "Sign in or create an account";
    button.setAttribute("aria-label", "Sign in or create an account");
  }
}

function ensureModal() {
  if (modal) return modal;
  modal = document.createElement("div");
  modal.id = "auth-modal";
  modal.className = "auth-backdrop";
  modal.hidden = true;
  modal.innerHTML = `
    <section class="auth-card" role="dialog" aria-modal="true" aria-labelledby="auth-title">
      <header class="auth-head">
        <div class="auth-brand"><span class="brand-mark" lang="hi">दृश्य</span><span>Playground accounts</span></div>
        <button class="sheet-close" id="auth-close" type="button" aria-label="Close account dialog">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
        </button>
      </header>
      <div class="auth-body" id="auth-body"></div>
    </section>`;
  document.body.append(modal);
  modal.addEventListener("click", (event) => {
    if (event.target === modal) close();
  });
  modal.querySelector("#auth-close").addEventListener("click", close);
  document.addEventListener("keydown", (event) => {
    if (!modal || modal.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  return modal;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function renderModal() {
  if (!modal || modal.hidden) return;
  const body = modal.querySelector("#auth-body");
  if (!body) return;
  const { used, max } = state.accounts || { used: 0, max: 5 };
  if (state.user && authMode !== "signin" && authMode !== "signup") {
    const user = state.user;
    body.innerHTML = `
      <div class="auth-account">
        <span class="auth-avatar" aria-hidden="true">${escapeHtml((user.name || user.email || "D").trim().slice(0, 1).toUpperCase())}</span>
        <h2 id="auth-title">${escapeHtml(user.name || "Your account")}</h2>
        <p class="auth-sub">${escapeHtml(user.email)} · ${user.role === "teacher" ? "Teacher" : "Student"} · Member since ${new Date(user.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</p>
      </div>
      ${authMessage ? `<p class="auth-message" role="status">${escapeHtml(authMessage)}</p>` : ""}
      <div class="auth-actions">
        <a class="btn btn-primary" href="playground.html">Open playground</a>
        <a class="btn" href="cowork.html">Drishya Co-work for teachers</a>
        <button class="btn" type="button" id="auth-signout">Sign out</button>
      </div>
      <div class="auth-danger">
        <h3>Delete account and all data</h3>
        <p>This removes your Drishya account, sessions, uploads, uploaded files and Drishya Co-work conversations and connected-app credentials. Type <strong>DELETE</strong> and enter your password to confirm.</p>
        <form class="auth-form" id="auth-delete-form">
          <label for="auth-delete-password">Password</label>
          <input id="auth-delete-password" name="password" type="password" autocomplete="current-password" required>
          <label for="auth-delete-confirm">Type DELETE</label>
          <input id="auth-delete-confirm" name="confirmation" type="text" autocomplete="off" placeholder="DELETE" required>
          <button class="btn btn-danger" type="submit">Delete account and all data</button>
          <p class="auth-message" id="auth-delete-message" role="alert"></p>
        </form>
      </div>`;
    body.querySelector("#auth-signout").addEventListener("click", signOut);
    body.querySelector("#auth-delete-form").addEventListener("submit", deleteAccount);
    return;
  }

  const signup = authMode === "signup";
  const full = used >= max;
  body.innerHTML = `
    <div class="auth-tabs" role="tablist" aria-label="Account">
      <button type="button" role="tab" id="auth-tab-signin" aria-selected="${!signup}" class="${!signup ? "is-active" : ""}">Sign in</button>
      <button type="button" role="tab" id="auth-tab-signup" aria-selected="${signup}" class="${signup ? "is-active" : ""}">Create account</button>
    </div>
    <h2 id="auth-title">${signup ? "Create your Drishya account" : "Welcome back to Drishya"}</h2>
    <p class="auth-sub">${signup ? "An account is for Drishya Co-work, saved files and connected apps. Lectures, pages, questions and calls work without one." : "Sign in to connect apps, save files and use Drishya Co-work in your playground."}</p>
    ${authMessage ? `<p class="auth-message" role="alert">${escapeHtml(authMessage)}</p>` : ""}
    ${signup && full ? `<p class="auth-message" role="alert">All ${max} preview accounts have been claimed. Sign in with an existing account.</p>` : ""}
    <form class="auth-form" id="${signup ? "auth-signup-form" : "auth-signin-form"}">
      ${signup ? `<label for="auth-name">Name</label><input id="auth-name" name="name" type="text" autocomplete="name" maxlength="60" placeholder="Your name" required>` : ""}
      <label for="auth-email">Email</label>
      <input id="auth-email" name="email" type="email" autocomplete="email" maxlength="180" placeholder="you@example.com" required>
      <label for="auth-password">Password</label>
      <input id="auth-password" name="password" type="password" autocomplete="${signup ? "new-password" : "current-password"}" minlength="8" maxlength="128" placeholder="${signup ? "At least 8 characters" : "Your password"}" required>
      ${signup ? `<label for="auth-role">I am joining as</label><select id="auth-role" name="role"><option value="student">Student</option><option value="teacher">Teacher</option></select>` : ""}
      <button class="btn btn-primary" type="submit" ${signup && full ? "disabled" : ""}>${signup ? "Create account" : "Sign in"}</button>
      <p class="auth-fine">${used} of ${max} preview accounts used. Passwords are hashed and never stored in plain text. You can delete your account and all its data from this menu at any time.</p>
    </form>`;
  body.querySelector("#auth-tab-signin").addEventListener("click", () => {
    authMode = "signin";
    authMessage = "";
    renderModal();
  });
  body.querySelector("#auth-tab-signup").addEventListener("click", () => {
    authMode = "signup";
    authMessage = "";
    renderModal();
  });
  const form = body.querySelector("form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    authMessage = "";
    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    const formData = new FormData(form);
    try {
      const endpoint = signup ? "/api/auth/signup" : "/api/auth/signin";
      const payload = {
        email: String(formData.get("email") || "").trim(),
        password: String(formData.get("password") || ""),
      };
      if (signup) {
        payload.name = String(formData.get("name") || "").trim();
        payload.role = String(formData.get("role") || "student");
      }
      const data = await request(endpoint, { method: "POST", body: payload });
      state.user = data.user;
      state.accounts = data.accounts ?? state.accounts;
      state.loaded = true;
      authMessage = "";
      updateNav();
      emit();
      afterAuth();
    } catch (error) {
      authMessage = error.message;
      renderModal();
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

function afterAuth() {
  window.location.assign("playground.html?welcome=1");
}

function open(mode = "signin", message = "") {
  returnFocus = document.activeElement;
  authMode = mode === "account" ? "account" : mode === "signup" ? "signup" : "signin";
  authMessage = message || "";
  const dialog = ensureModal();
  dialog.hidden = false;
  document.body.classList.add("sheet-open");
  renderModal();
  const focusTarget = dialog.querySelector("input, button");
  focusTarget?.focus();
}

function close() {
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  document.body.classList.remove("sheet-open");
  returnFocus?.focus?.();
  returnFocus = null;
}

async function signOut() {
  try {
    await request("/api/auth/signout", { method: "POST", body: {} });
  } catch {}
  state.user = null;
  authMessage = "You have been signed out.";
  updateNav();
  emit();
  if (location.pathname.endsWith("/playground.html") || location.pathname.endsWith("/cowork.html")) {
    window.location.assign("index.html");
  } else {
    renderModal();
  }
}

async function deleteAccount(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const message = form.querySelector("#auth-delete-message");
  const button = form.querySelector('button[type="submit"]');
  const data = new FormData(form);
  if (String(data.get("confirmation") || "").trim().toUpperCase() !== "DELETE") {
    message.textContent = "Type DELETE to confirm.";
    return;
  }
  button.disabled = true;
  message.textContent = "Deleting your account, uploads and Co-work data…";
  try {
    await request("/api/auth/account", {
      method: "DELETE",
      body: { password: String(data.get("password") || ""), confirmation: String(data.get("confirmation") || "") },
    });
    try {
      if (state.user?.id) localStorage.removeItem(`drishya-cowork-session-${state.user.id}`);
    } catch {}
    state.user = null;
    state.accounts = { ...state.accounts, used: Math.max(0, state.accounts.used - 1) };
    window.location.assign("index.html?deleted=1");
  } catch (error) {
    message.textContent = error.message;
    button.disabled = false;
  }
}

function requireAuth(reason = "Sign in to continue.") {
  if (state.user) return true;
  // The local FastAPI server has no accounts.
  if (!state.available && ["localhost", "127.0.0.1"].includes(location.hostname)) return true;
  open("signin", reason);
  return false;
}

function toastIfNeeded() {
  const params = new URLSearchParams(location.search);
  if (params.get("deleted") === "1") {
    setTimeout(() => window.showToast?.("Your account and all its data were deleted.", "info"), 500);
    history.replaceState(null, "", location.pathname);
  }
}

window.DrishyaAuth = {
  get user() {
    return state.user;
  },
  get available() {
    return state.available;
  },
  get accounts() {
    return state.accounts;
  },
  get ready() {
    return readyPromise;
  },
  request,
  refresh,
  requireAuth,
  open,
  close,
};
document.addEventListener("drishya-auth", () => {});

mountNav();
const readyPromise = refresh();
setTimeout(toastIfNeeded, 0);
