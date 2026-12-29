/** Drishya Co-work: the in-product side workspace backed by Sarvam Managed Agents. */

const state = {
  context: null,
  uploads: [],
  selectedUploads: new Set(),
  sessionId: null,
  busy: false,
  apps: [],
  open: false,
  authCard: null,
};
let drawer = null;
let lastFocus = null;

const auth = () => window.DrishyaAuth;
const enc = (value) => encodeURIComponent(String(value));

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "html") node.innerHTML = value;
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

function sessionKey() {
  return `drishya-cowork-session-${auth()?.user?.id || "guest"}`;
}

function loadSession() {
  try {
    return localStorage.getItem(sessionKey());
  } catch {
    return null;
  }
}

function saveSession(id) {
  state.sessionId = id;
  try {
    if (id) localStorage.setItem(sessionKey(), id);
    else localStorage.removeItem(sessionKey());
  } catch {}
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

function ensureDrawer() {
  if (drawer) return drawer;
  drawer = el("div", { id: "cowork-drawer", class: "cw-backdrop", hidden: true });
  drawer.innerHTML = `
    <aside class="cw-panel" role="dialog" aria-modal="true" aria-labelledby="cw-title">
      <header class="cw-head">
        <div class="cw-head-title">
          <span class="cw-eyebrow"><span class="cowork-orb" aria-hidden="true"></span> Drishya Co-work</span>
          <h2 id="cw-title">Your study &amp; teaching sidekick</h2>
          <p id="cw-context-label">No page context yet</p>
        </div>
        <button class="sheet-close" id="cw-close" type="button" aria-label="Close Drishya Co-work">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
        </button>
      </header>
      <div class="cw-top-actions">
        <button type="button" class="cw-mini-btn" id="cw-new-chat">New chat</button>
        <button type="button" class="cw-mini-btn" id="cw-refresh-apps">Refresh apps</button>
        <span class="cw-identity" id="cw-identity"></span>
      </div>
      <section class="cw-apps" aria-label="Connected apps">
        <div class="cw-apps-head">
          <div><strong>Apps you connect</strong><small>OAuth sign-in stays linked to your account only.</small></div>
          <span class="cw-apps-status" id="cw-apps-status"></span>
        </div>
        <div class="cw-app-grid" id="cw-app-grid"></div>
        <p class="cw-auth-link" id="cw-auth-card" hidden></p>
      </section>
      <section class="cw-files" aria-label="Files for this run">
        <div class="cw-apps-head">
          <div><strong>Files for this run</strong><small>PDFs, slides, images or text, up to 12 MB each.</small></div>
          <label class="cw-mini-btn cw-upload-label">Attach file<input id="cw-file" type="file" multiple hidden></label>
        </div>
        <div class="cw-file-list" id="cw-file-list"></div>
        <p class="cw-file-status" id="cw-file-status" role="status"></p>
      </section>
      <div class="cw-messages" id="cw-messages" role="log" aria-live="polite"></div>
      <div class="cw-compose">
        <div class="cw-quick" id="cw-quick">
          <button type="button" data-prompt="Make an accessible study pack from this context: study notes, a practice quiz with answers, a short revision plan, and an accessible pack checklist. Keep the same language as the source.">Study pack</button>
          <button type="button" data-prompt="Turn this context into clear study notes in the same language.">Notes</button>
          <button type="button" data-prompt="Make a short practice quiz with answers from this context.">Quiz</button>
          <button type="button" data-prompt="Make a 7-day revision plan from this context.">Revision plan</button>
        </div>
        <textarea id="cw-input" rows="2" maxlength="12000" placeholder="Ask Drishya Co-work to explain, draft, make a study pack, or use a connected app…"></textarea>
        <div class="cw-compose-row">
          <span class="cw-hint" id="cw-hint">Results stream from Drishya Co-work. External app changes wait for your approval.</span>
          <button type="button" class="btn btn-primary btn-small" id="cw-send">Send</button>
        </div>
      </div>
    </aside>`;
  document.body.append(drawer);
  drawer.addEventListener("click", (event) => {
    if (event.target === drawer) close();
  });
  drawer.querySelector("#cw-close").onclick = close;
  drawer.querySelector("#cw-new-chat").onclick = () => startNewChat();
  drawer.querySelector("#cw-refresh-apps").onclick = () => refreshApps(true);
  drawer.querySelector("#cw-send").onclick = () => send();
  drawer.querySelector("#cw-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  });
  for (const button of drawer.querySelectorAll("#cw-quick button")) {
    button.addEventListener("click", () => send(button.dataset.prompt));
  }
  drawer.querySelector("#cw-file").addEventListener("change", async (event) => {
    await uploadFiles([...event.target.files]);
    event.target.value = "";
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && drawer && !drawer.hidden) close();
  });
  return drawer;
}

function setHint(text) {
  const node = drawer?.querySelector("#cw-hint");
  if (node) node.textContent = text;
}

function updateIdentity() {
  const user = auth()?.user;
  const identity = drawer?.querySelector("#cw-identity");
  if (identity) identity.textContent = user ? `${user.name || user.email} · ${user.role === "teacher" ? "Teacher" : "Student"}` : "";
}

function welcomeMessage() {
  const messages = drawer.querySelector("#cw-messages");
  messages.replaceChildren(
    el(
      "div",
      { class: "cw-welcome" },
      el("span", { class: "cw-welcome-icon", text: "✦" }),
      el("h3", { text: "Ask Drishya Co-work" }),
      el("p", { text: "Use the current page, lecture or files as context. Connect an app to draft a Doc, Notion page, Slack update, email or calendar entry. Those stay drafts until you approve them." }),
    ),
  );
}

function startNewChat() {
  saveSession(null);
  welcomeMessage();
  setHint("Results stream from Drishya Co-work. External app changes wait for your approval.");
}

function setContextLabel() {
  const node = drawer?.querySelector("#cw-context-label");
  if (!node) return;
  if (state.context?.title) {
    const extra = state.context.language ? ` · ${state.context.language}` : "";
    node.textContent = `Context: ${state.context.title}${extra}`;
  } else {
    node.textContent = "No page context yet. Attach a file or ask directly";
  }
}

function renderApps() {
  const grid = drawer.querySelector("#cw-app-grid");
  const status = drawer.querySelector("#cw-apps-status");
  if (!grid) return;
  if (!state.apps.length) {
    grid.replaceChildren(el("p", { class: "cw-empty", text: "Connect an app to let Drishya Co-work draft documents, updates or calendar entries." }));
    if (status) status.textContent = "";
    return;
  }
  const connected = state.apps.filter((app) => app.connected).length;
  if (status) status.textContent = `${connected} of ${state.apps.length} connected`;
  grid.replaceChildren(
    ...state.apps.map((app) => {
      const button = el("button", {
        type: "button",
        class: `cw-app-card${app.connected ? " is-connected" : ""}`,
        "data-app": app.appId,
        title: app.blurb,
      });
      button.append(
        el("span", { class: "cw-app-mark", "aria-hidden": "true", text: app.name.slice(0, 1) }),
        el("span", { class: "cw-app-copy" }, el("strong", { text: app.name }), el("small", { text: app.connected ? "Connected" : "Connect" })),
      );
      button.addEventListener("click", () => connectApp(app.appId, app.name));
      return button;
    }),
  );
}

async function refreshApps(showMessage = false) {
  if (!auth()?.user) return;
  const status = drawer?.querySelector("#cw-apps-status");
  if (status && drawer && !drawer.hidden) status.textContent = "Checking…";
  try {
    const response = await fetch(`/api/cowork/apps${showMessage ? "?refresh=1" : ""}`, { credentials: "same-origin" });
    const data = await readJson(response);
    state.apps = data.apps || [];
    renderApps();
    if (showMessage && state.authCard) {
      const app = state.apps.find((item) => item.appId === state.authCard.appId || item.name === state.authCard.name);
      const card = drawer?.querySelector("#cw-auth-card");
      if (app?.connected) {
        state.authCard = null;
        if (card) {
          card.hidden = true;
          card.replaceChildren();
        }
        setHint(`${app.name} connected to your Drishya account.`);
      } else {
        setHint(`${state.authCard.name} is not connected yet. Finish the sign-in and press “I've connected” again.`);
      }
    } else if (showMessage) {
      setHint("App connection status refreshed.");
    }
    document.dispatchEvent(new CustomEvent("drishya-apps", { detail: state.apps }));
  } catch (error) {
    if (status) status.textContent = error.status === 401 ? "Sign in required" : "";
    if (error.status === 401) auth()?.open("signin", "Sign in to connect apps with Drishya Co-work.");
    else setHint(error.message);
  }
}

async function disconnectApp(appId, name) {
  try {
    const data = await fetch(`/api/cowork/apps/${enc(appId)}/disconnect`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).then(readJson);
    await refreshApps();
    if (data.disconnected === false || data.connected) {
      setHint(data.detail || `${name} is still connected. Remove Drishya in ${name}'s account settings to revoke access.`);
      return;
    }
    setHint(`${name} disconnected from your account.`);
  } catch (error) {
    setHint(error.message);
  }
}

async function connectApp(appId, name) {
  if (!auth()?.requireAuth(`Sign in to connect ${name}.`)) return;
  const existing = state.apps.find((app) => app.appId === appId);
  if (existing?.connected) {
    await disconnectApp(appId, name);
    return;
  }
  const card = drawer?.querySelector("#cw-auth-card");
  if (card) {
    card.hidden = false;
    card.textContent = `Preparing a secure sign-in link for ${name}…`;
  }
  setHint(`Creating a private ${name} sign-in link…`);
  try {
    const response = await fetch(`/api/cowork/apps/${enc(appId)}/connect`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await readJson(response);
    if (data.connected || !data.authUrl) {
      state.authCard = null;
      if (card) {
        card.hidden = true;
        card.replaceChildren();
      }
      await refreshApps(true);
      if (data.connected) setHint(`${name} is already connected to your account.`);
      return;
    }
    state.authCard = { appId, name };
    if (card) {
      card.hidden = false;
      card.replaceChildren(
        el("span", { text: `${name} sign-in is ready.` }),
        el("a", { href: data.authUrl, target: "_blank", rel: "noopener noreferrer", class: "cw-auth-open", text: `Open secure ${name} sign-in ↗` }),
        el("button", { type: "button", class: "cw-mini-btn", text: "I've connected", onclick: () => refreshApps(true) }),
      );
    }
    document.dispatchEvent(
      new CustomEvent("drishya-auth-request", { detail: { appId, slug: data.slug, name, authUrl: data.authUrl, expiresIn: data.expiresIn } }),
    );
    window.open(data.authUrl, "_blank", "noopener,noreferrer");
    setHint(`Finish signing in to ${name}, then press “I've connected”.`);
  } catch (error) {
    if (error.status === 401) auth()?.open("signin", "Sign in to connect apps.");
    else setHint(error.message);
    state.authCard = null;
    if (card) {
      card.hidden = true;
      card.replaceChildren();
    }
  }
}

async function loadUploads(selectIds = []) {
  if (!auth()?.user) return;
  try {
    const response = await fetch("/api/uploads", { credentials: "same-origin" });
    const data = await readJson(response);
    state.uploads = data.uploads || [];
    if (selectIds.length) for (const id of selectIds) state.selectedUploads.add(id);
    renderFiles();
  } catch (error) {
    if (error.status === 401) auth()?.open("signin", "Sign in to attach files.");
  }
}

function renderFiles() {
  const list = drawer?.querySelector("#cw-file-list");
  if (!list) return;
  if (!state.uploads.length) {
    list.replaceChildren(el("p", { class: "cw-empty", text: "No files yet. Attach a PDF, slide deck, image or text file." }));
    return;
  }
  list.replaceChildren(
    ...state.uploads.slice(0, 12).map((upload) => {
      const label = el("label", { class: "cw-file" });
      const input = el("input", { type: "checkbox", checked: state.selectedUploads.has(upload.id), "data-upload": upload.id });
      input.addEventListener("change", () => {
        if (input.checked) state.selectedUploads.add(upload.id);
        else state.selectedUploads.delete(upload.id);
      });
      const remove = el("button", {
        type: "button",
        class: "cw-file-remove",
        "aria-label": `Delete ${upload.name}`,
        text: "×",
        onclick: async (event) => {
          event.preventDefault();
          await fetch(`/api/uploads/${enc(upload.id)}`, { method: "DELETE", credentials: "same-origin" }).catch(() => {});
          state.selectedUploads.delete(upload.id);
          state.uploads = state.uploads.filter((item) => item.id !== upload.id);
          renderFiles();
          document.dispatchEvent(new CustomEvent("drishya-uploads", { detail: state.uploads }));
        },
      });
      label.append(input, el("span", { class: "cw-file-name", text: upload.name }), el("small", { text: `${Math.max(1, Math.round(upload.size / 1024))} KB` }), remove);
      return label;
    }),
  );
}

async function uploadFiles(files) {
  if (!auth()?.requireAuth("Sign in to upload files for Drishya Co-work.")) return [];
  if (!files.length) return [];
  const status = drawer?.querySelector("#cw-file-status");
  const uploaded = [];
  for (const file of files) {
    if (status) status.textContent = `Uploading ${file.name}…`;
    const form = new FormData();
    form.append("file", file, file.name);
    try {
      const response = await fetch("/api/uploads", { method: "POST", credentials: "same-origin", body: form });
      const data = await readJson(response);
      if (data.upload) {
        uploaded.push(data.upload);
        state.selectedUploads.add(data.upload.id);
      }
    } catch (error) {
      if (status) status.textContent = error.message;
      if (error.status === 401) auth()?.open("signin", "Sign in to upload files.");
    }
  }
  if (status) status.textContent = uploaded.length ? `Attached ${uploaded.length} file${uploaded.length === 1 ? "" : "s"} for the next run.` : "";
  await loadUploads();
  document.dispatchEvent(new CustomEvent("drishya-uploads", { detail: state.uploads }));
  return uploaded;
}

function addMessage(role, text = "") {
  const messages = drawer.querySelector("#cw-messages");
  if (messages.querySelector(".cw-welcome")) messages.replaceChildren();
  const bubble = el("article", { class: `cw-msg cw-msg-${role}` });
  bubble.append(el("span", { class: "cw-msg-role", text: role === "user" ? "You" : "Drishya Co-work" }));
  const body = el("div", { class: "cw-msg-body" });
  const textNode = el("div", { class: "cw-msg-text" });
  if (text) textNode.textContent = text;
  body.append(textNode);
  bubble.append(body);
  messages.append(bubble);
  messages.scrollTop = messages.scrollHeight;
  return { bubble, body, textNode };
}

function addStatus(assistant, text) {
  const row = el("div", { class: "cw-tool-row" }, el("span", { class: "cw-tool-dot", "aria-hidden": "true" }), el("span", { text }));
  assistant.body.append(row);
  assistant.bubble.scrollIntoView({ block: "end" });
  return row;
}

function addLinkCard(assistant, content) {
  assistant.body.append(content);
  assistant.bubble.scrollIntoView({ block: "end" });
}

function finishBusy() {
  state.busy = false;
  const button = drawer?.querySelector("#cw-send");
  if (button) button.disabled = false;
  drawer?.classList.remove("is-busy");
  if (/(is working|Continuing the run)…$/.test(drawer?.querySelector("#cw-hint")?.textContent || "")) setHint("App changes wait for your approval.");
}

function setBusy() {
  state.busy = true;
  const button = drawer?.querySelector("#cw-send");
  if (button) button.disabled = true;
  drawer?.classList.add("is-busy");
}

function appendText(assistant, delta) {
  if (!delta) return;
  assistant.textNode.textContent += delta;
  assistant.bubble.scrollIntoView({ block: "end" });
}

const MAX_AUTO_CONTINUES = 2;

function offerContinue(assistant) {
  addStatus(assistant, "This run stopped before it finished. Nothing was lost. Continue to get the rest.");
  const button = el("button", { type: "button", class: "cw-mini-btn", text: "Continue", "data-continue": "1" });
  const row = el("div", { class: "cw-approval-actions" }, button);
  button.addEventListener("click", async () => {
    if (state.busy) return;
    row.remove();
    await continueRun(assistant);
  });
  assistant.body.append(row);
  assistant.bubble.scrollIntoView({ block: "end" });
}

// A long pack can pass the agent's limit for one turn. Carry on in the same
// session a couple of times before asking the person to press Continue.
async function resumeIfCut(assistant) {
  if (!assistant.cutOff) return;
  assistant.cutOff = false;
  if (!state.sessionId || !assistant.bubble.isConnected) return; // "New chat" was pressed
  const waiting = assistant.body.querySelector(".cw-approval, .cw-clarify, .cw-auth-request, .cw-error");
  if (waiting || (assistant.autoContinues || 0) >= MAX_AUTO_CONTINUES) return offerContinue(assistant);
  assistant.autoContinues = (assistant.autoContinues || 0) + 1;
  addStatus(assistant, "This is a long one. Carrying on…");
  await continueRun(assistant);
}

async function continueRun(assistant) {
  if (!state.sessionId) {
    setHint("Start a new run first, then continue it.");
    return;
  }
  setBusy();
  setHint("Continuing the run…");
  if (assistant.textNode.textContent.trim()) assistant.textNode.textContent = `${assistant.textNode.textContent.trimEnd()}\n\n`;
  try {
    const response = await fetch("/api/cowork/run", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: state.sessionId, message: "Please continue from where you stopped." }),
    });
    if (!response.ok) throw new Error((await readJson(response)).detail || "Drishya Co-work could not continue.");
    await consumeStream(response, assistant);
  } catch (error) {
    assistant.body.append(el("p", { class: "cw-error", text: error.message }));
    offerContinue(assistant);
  } finally {
    if (state.busy) finishBusy();
  }
}

async function continuation(responseId, assistant) {
  const response = await fetch("/api/cowork/continue", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: state.sessionId, responseId }),
  });
  if (!response.ok) throw new Error((await readJson(response)).detail || "Could not continue the run.");
  await consumeStream(response, assistant);
}

async function consumeStream(response, assistant) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      for (const line of block.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        let event;
        try {
          event = JSON.parse(raw);
        } catch {
          continue;
        }
        await handleEvent(event, assistant);
      }
    }
  }
  await resumeIfCut(assistant);
}

function cleanToolCall(call) {
  const name = call.toolName || call.name || "an app action";
  let input = call.input ?? call.arguments ?? "";
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {}
  }
  const summary =
    typeof input === "object" && input
      ? Object.entries(input)
          .slice(0, 3)
          .map(([key, value]) => `${key}: ${typeof value === "string" ? value.slice(0, 80) : JSON.stringify(value).slice(0, 80)}`)
          .join(" · ")
      : String(input).slice(0, 120);
  return `${name}${summary ? `: ${summary}` : ""}`;
}

async function handleEvent(event, assistant) {
  const data = event.data || event;
  switch (event.type) {
    case "data-session":
      if (data.sessionId) saveSession(data.sessionId);
      break;
    case "text-delta":
      appendText(assistant, event.delta);
      break;
    case "tool-input-available": {
      const label = event.toolName === "request_authorization" ? "Checking app sign-in" : `Using ${event.toolName || "a tool"}`;
      addStatus(assistant, label);
      break;
    }
    case "data-auth-request": {
      const card = el("div", { class: "cw-auth-request" });
      card.append(
        el("strong", { text: `${data.displayName || "This app"} needs sign-in` }),
        el("p", { text: "Connect it to your own account, then ask again. Nothing is shared with other users." }),
      );
      if (data.authUrl) {
        card.append(el("a", { href: data.authUrl, target: "_blank", rel: "noopener noreferrer", class: "btn btn-primary btn-small", text: `Sign in to ${data.displayName || "app"} ↗` }));
      }
      addLinkCard(assistant, card);
      setHint(`Sign in to ${data.displayName || "the app"}, then ask your request again.`);
      break;
    }
    case "data-approval-closed": {
      for (const button of assistant.body.querySelectorAll(".cw-approval-actions button")) button.disabled = true;
      break;
    }
    case "data-approval-request": {
      const card = el("div", { class: "cw-approval" });
      const calls = Array.isArray(data.calls) ? data.calls : [];
      card.append(el("strong", { text: "Approve before Drishya Co-work uses an app" }));
      for (const call of calls) card.append(el("p", { text: cleanToolCall(call) }));
      const row = el("div", { class: "cw-approval-actions" });
      const approve = el("button", { type: "button", class: "btn btn-primary btn-small", text: "Approve once" });
      const deny = el("button", { type: "button", class: "btn btn-small", text: "Deny" });
      const decide = async (decision) => {
        approve.disabled = true;
        deny.disabled = true;
        const decisions = calls.length
          ? calls.map((call) => ({
              approvalId: call.approvalId || call.approval_id || call.id || call.requestId || data.requestId,
              id: call.id || call.approvalId || call.approval_id,
              requestId: data.requestId || call.requestId,
              decision,
            }))
          : [{ approvalId: data.requestId, requestId: data.requestId, decision }];
        try {
          const response = await fetch("/api/cowork/approvals", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: state.sessionId, decisions }),
          });
          const result = await readJson(response);
          if (!response.ok) throw new Error(result.detail || "Could not send your decision.");
          const failed = (result.results || []).filter((item) => !item.ok);
          if (failed.length && failed.length === (result.results || []).length) {
            throw new Error(failed[0].detail || "That approval is no longer open.");
          }
          row.replaceChildren(el("span", { class: "cw-decision", text: decision === "approve" ? "Approved" : "Denied" }));
          if (result.continuationResponseId) {
            setBusy();
            setHint("Drishya Co-work is continuing…");
            await continuation(result.continuationResponseId, assistant);
          } else {
            finishBusy();
          }
        } catch (error) {
          row.replaceChildren(el("span", { class: "cw-error", text: error.message }));
          addStatus(assistant, error.message);
          finishBusy();
        }
      };
      approve.onclick = () => decide("approve");
      deny.onclick = () => decide("deny");
      row.append(approve, deny);
      card.append(row);
      addLinkCard(assistant, card);
      break;
    }
    case "data-clarify-request": {
      const card = el("form", { class: "cw-clarify" });
      card.append(el("strong", { text: "Drishya Co-work needs one detail" }));
      const questions = Array.isArray(data.questions) ? data.questions : [];
      for (const question of questions) {
        const wrap = el("label", { class: "cw-clarify-field" }, el("span", { text: question.prompt || question.id }));
        if (question.inputType === "choice" && Array.isArray(question.choices)) {
          const select = el("select", { name: question.id });
          for (const choice of question.choices) select.append(el("option", { value: choice, text: choice }));
          wrap.append(select);
        } else {
          wrap.append(el("input", { name: question.id, type: "text", required: true }));
        }
        card.append(wrap);
      }
      const answer = el("button", { type: "submit", class: "btn btn-primary btn-small", text: "Send answer" });
      card.append(answer);
      card.addEventListener("submit", async (event) => {
        event.preventDefault();
        answer.disabled = true;
        const answers = {};
        for (const field of card.querySelectorAll("input, select")) answers[field.name] = field.value;
        try {
          const response = await fetch("/api/cowork/clarify", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: state.sessionId, requestId: data.requestId, answers }),
          });
          if (!response.ok) throw new Error((await readJson(response)).detail || "Could not send the answer.");
          await consumeStream(response, assistant);
        } catch (error) {
          addStatus(assistant, error.message);
          finishBusy();
        }
      });
      addLinkCard(assistant, card);
      break;
    }
    case "data-file-shared": {
      const card = el("div", { class: "cw-artifact" });
      const name = data.filename || "Drishya artifact";
      card.append(
        el("span", { class: "cw-artifact-icon", "aria-hidden": "true", text: "↓" }),
        el("strong", { text: name }),
        el("small", { text: data.caption || data.mimeType || "Shared file · download to review" }),
      );
      if (state.sessionId && data.artifactId) {
        const params = data.filename ? `?filename=${enc(data.filename)}` : "";
        card.append(el("a", { class: "cw-mini-btn", href: `/api/cowork/sessions/${enc(state.sessionId)}/artifacts/${enc(data.artifactId)}/download${params}`, text: "Download" }));
      }
      addLinkCard(assistant, card);
      break;
    }
    case "data-turn-limit":
      assistant.cutOff = true;
      break;
    case "data-output-error":
    case "error":
      assistant.body.append(el("p", { class: "cw-error", text: event.errorText || event.message || data.message || "Drishya Co-work could not finish that run." }));
      finishBusy();
      break;
    case "finish":
      if (data && (data.finishReason === "length" || data.finishReason === "max_tokens")) {
        assistant.cutOff = true;
      }
      finishBusy();
      break;
    default:
      break;
  }
}

async function send(preset = null) {
  if (!auth()?.requireAuth("Sign in to use Drishya Co-work with your own files and apps.")) return;
  if (state.busy) return;
  const input = drawer.querySelector("#cw-input");
  const text = (preset ?? input.value).trim();
  if (!text && !state.context && !state.selectedUploads.size) {
    setHint("Add a question, page context or file first.");
    return;
  }
  if (!preset) input.value = "";
  const userText = text || "Use the attached Drishya context and files.";
  addMessage("user", userText).bubble.scrollIntoView({ block: "end" });
  const assistant = addMessage("assistant");
  setBusy();
  setHint("Drishya Co-work is working…");
  try {
    const response = await fetch("/api/cowork/run", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: state.sessionId,
        message: text || "Please use the attached Drishya context and files to help me.",
        context: state.context,
        uploadIds: [...state.selectedUploads],
      }),
    });
    if (response.status === 401) {
      finishBusy();
      auth()?.open("signin", "Sign in to use Drishya Co-work.");
      return;
    }
    if (!response.ok) throw new Error((await readJson(response)).detail || "Drishya Co-work could not start.");
    await consumeStream(response, assistant);
    if (!assistant.textNode.textContent.trim() && !assistant.body.querySelector(".cw-error, .cw-auth-request, .cw-approval, .cw-clarify, .cw-artifact")) {
      assistant.textNode.textContent = "Done.";
    }
  } catch (error) {
    assistant.body.append(el("p", { class: "cw-error", text: error.message }));
    finishBusy();
  } finally {
    if (state.busy) finishBusy();
  }
}

function open(context = null, options = {}) {
  if (!auth()?.user) {
    auth()?.open("signin", "Sign in to use Drishya Co-work with your own page context, files and connected apps.");
    return false;
  }
  const prompt = options.prompt || context?.prompt || null;
  const panel = ensureDrawer();
  lastFocus = document.activeElement;
  state.context = context ? { ...context } : state.context;
  if (state.context?.prompt) delete state.context.prompt;
  saveSession(loadSession() || state.sessionId);
  state.open = true;
  panel.hidden = false;
  document.body.classList.add("cw-open");
  setContextLabel();
  updateIdentity();
  if (!panel.querySelector("#cw-messages .cw-msg")) welcomeMessage();
  renderApps();
  loadUploads(Array.isArray(options.uploadIds) ? options.uploadIds : []);
  refreshApps();
  if (prompt) {
    send(prompt);
  } else {
    setTimeout(() => panel.querySelector("#cw-input")?.focus(), 30);
  }
  return true;
}

function close() {
  if (!drawer || drawer.hidden) return;
  drawer.hidden = true;
  state.open = false;
  document.body.classList.remove("cw-open");
  lastFocus?.focus?.();
  lastFocus = null;
}

window.addEventListener("drishya-auth", () => {
  updateIdentity();
  if (!auth()?.user) {
    state.apps = [];
    state.uploads = [];
    state.selectedUploads.clear();
    state.sessionId = null;
    if (drawer && !drawer.hidden) startNewChat();
  } else if (drawer && !drawer.hidden) {
    saveSession(loadSession());
    refreshApps();
    loadUploads();
  }
});

window.DrishyaCowork = {
  open,
  close,
  refreshApps,
  connectApp,
  disconnectApp,
  uploadFiles,
  send,
  startNewChat,
  get apps() {
    return state.apps;
  },
  get uploads() {
    return state.uploads;
  },
  get selectedUploads() {
    return [...state.selectedUploads];
  },
  setContext(context) {
    state.context = context;
    setContextLabel();
  },
  setSelectedUploads(ids) {
    state.selectedUploads = new Set(ids);
    renderFiles();
  },
};

if (document.readyState !== "loading") ensureDrawer();
else document.addEventListener("DOMContentLoaded", ensureDrawer);
