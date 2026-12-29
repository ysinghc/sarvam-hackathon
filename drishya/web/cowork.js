/**
 * Drishya Co-work shell: connects cowork-store, cowork-api, cowork-view, and cowork-rail.
 * Mounts in page mode on cowork.html ([data-cowork-page]) and as a drawer everywhere else.
 */

import { STATES, MAX_AUTO_CONTINUES, isActive, createStore } from "./cowork-store.js";
import { createCoworkApi, artifactUrl } from "./cowork-api.js";
import { createCoworkView } from "./cowork-view.js";
import { createCoworkRail } from "./cowork-rail.js";

const auth = () => window.DrishyaAuth;
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

const store = createStore();
const api = createCoworkApi();

let view = null;
let rail = null;
let drawerBackdrop = null;
let drawerPanel = null;
let pageMount = null;
let railFetchedForUser = null;
let loadedUserId = null;
let lastFocus = null;
let activeMode = "drawer";

function sessionKey() {
  return `drishya-cowork-session-${auth()?.user?.id || "guest"}`;
}

function loadSavedSessionId() {
  try {
    return localStorage.getItem(sessionKey());
  } catch {
    return null;
  }
}

function saveSessionId(id) {
  try {
    if (id) localStorage.setItem(sessionKey(), id);
    else localStorage.removeItem(sessionKey());
  } catch {}
}

function getFocusable(container) {
  if (!container) return [];
  return [...container.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')].filter(
    (node) => !node.hidden && node.offsetParent !== null,
  );
}

function trapFocus(event, container) {
  if (event.key !== "Tab" || !container) return;
  const focusable = getFocusable(container);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

async function fetchSessionState(sessionId) {
  if (!sessionId || !auth()?.user) return;
  store.dispatch({ type: "STATE_LOADING" });
  try {
    const data = await api.loadState(sessionId);
    store.dispatch({
      type: "STATE_LOADED",
      sessionId: data.sessionId || sessionId,
      messages: data.messages || [],
      activeRun: data.activeRun || null,
      pendingApproval: data.pendingApproval || null,
    });
  } catch (error) {
    if (error.status === 401) {
      auth()?.open?.("signin", "Sign in to use Drishya Co-work.");
      return;
    }
    if (error.status === 403 || error.status === 404) {
      saveSessionId(null);
      store.dispatch({ type: "NEW_CHAT" });
      return;
    }
    store.dispatch({ type: "STATE_LOAD_FAILED", message: "Couldn't load this chat." });
  }
}

function makeStreamHandlers(runToken) {
  let limitReached = false;
  return {
    onEvent(event) {
      if (event.type === "run.queued" && event.sessionId) {
        saveSessionId(event.sessionId);
      }
      if (event.type === "run.limit_reached") {
        limitReached = true;
      }
      store.dispatch({ type: "EVENT", event, runToken });
      if (event.type === "run.limit_reached") {
        queueMicrotask(() => maybeAutoContinue(runToken));
      }
    },
    onEof() {
      if (limitReached) {
        maybeAutoContinue(runToken);
        return;
      }
      store.dispatch({ type: "STREAM_EOF", runToken });
    },
  };
}

async function maybeAutoContinue(runToken) {
  const curr = store.getState();
  if (curr.runToken !== runToken) return;
  if (curr.status !== STATES.PAUSED_LIMIT) return;
  if (!curr.sessionId || curr.pendingContinue) return;
  if ((curr.autoContinues || 0) >= MAX_AUTO_CONTINUES) return;
  const responseId = curr.limitState?.responseId || curr.activeResponseId || null;
  const beforeCount = curr.autoContinues || 0;
  store.dispatch({ type: "AUTO_CONTINUE" });
  const after = store.getState();
  if (after.autoContinues === beforeCount || after.status !== STATES.THINKING) return;
  try {
    if (responseId) {
      await api.continueRun({ sessionId: after.sessionId, responseId }, makeStreamHandlers(runToken));
    } else {
      await api.run(
        { sessionId: after.sessionId, message: "Please continue from where you stopped." },
        makeStreamHandlers(runToken),
      );
    }
  } catch (error) {
    store.dispatch({ type: "CONTINUE_FAIL", message: error.message || "Couldn't continue. Try again." });
  }
}

async function runMessage(rawText) {
  if (!auth()?.requireAuth?.("Sign in to use Drishya Co-work.")) return false;
  const before = store.getState();
  store.dispatch({ type: "SUBMIT", message: rawText });
  const after = store.getState();
  if (after.runToken === before.runToken) return false;
  const runToken = after.runToken;
  try {
    await api.run(
      {
        sessionId: after.sessionId,
        message: after.lastMessage.text,
        context: after.lastMessage.context,
        uploadIds: after.lastMessage.uploadIds,
      },
      makeStreamHandlers(runToken),
    );
    return true;
  } catch (error) {
    if (error.status === 401) {
      store.dispatch({ type: "SUBMIT_FAILED", runToken, code: "auth", message: "Sign in to use Drishya Co-work.", retryable: false });
      auth()?.open?.("signin", "Sign in to use Drishya Co-work.");
      return false;
    }
    store.dispatch({
      type: "SUBMIT_FAILED",
      runToken,
      code: error.code || "network",
      message: error.message || "Connection lost. Your message wasn't sent.",
      retryable: error.retryable !== false,
    });
    return false;
  }
}

async function retryLast() {
  if (!auth()?.requireAuth?.("Sign in to use Drishya Co-work.")) return;
  const before = store.getState();
  store.dispatch({ type: "RETRY" });
  const after = store.getState();
  if (after.runToken === before.runToken || !after.lastMessage) return;
  const runToken = after.runToken;
  try {
    await api.run(
      {
        sessionId: after.sessionId,
        message: after.lastMessage.text,
        context: after.lastMessage.context,
        uploadIds: after.lastMessage.uploadIds,
      },
      makeStreamHandlers(runToken),
    );
  } catch (error) {
    if (error.status === 401) {
      store.dispatch({ type: "SUBMIT_FAILED", runToken, code: "auth", message: "Sign in to use Drishya Co-work.", retryable: false });
      auth()?.open?.("signin", "Sign in to use Drishya Co-work.");
      return;
    }
    store.dispatch({
      type: "SUBMIT_FAILED",
      runToken,
      code: error.code || "network",
      message: error.message || "Connection lost. Your message wasn't sent.",
      retryable: error.retryable !== false,
    });
  }
}

async function cancelActiveRun() {
  const curr = store.getState();
  const sessionId = curr.sessionId;
  const runId = curr.activeRunId;
  store.dispatch({ type: "CANCEL" });
  if (store.getState().status !== STATES.CANCELLING) return;
  try {
    const result = await api.cancelRun(sessionId, runId);
    store.dispatch({ type: "CANCEL_ACK", confirmed: Boolean(result?.cancelled) });
  } catch {
    store.dispatch({ type: "CANCEL_ACK", confirmed: false });
  }
}

async function approveDecisions(requestId, decisions, decisionType) {
  const curr = store.getState();
  store.dispatch({ type: "APPROVAL_START", requestId, decision: decisionType });
  if (!store.getState().pendingDecision) return;
  const runToken = curr.runToken;
  try {
    const result = await api.approve(curr.sessionId, decisions);
    const allResults = Array.isArray(result.results) ? result.results : [];
    const failed = allResults.filter((r) => !r.ok);
    if (allResults.length && failed.length === allResults.length) {
      const detail = failed[0].detail || "That approval is no longer open.";
      const expired = /expired|no longer open|not found|404/i.test(detail);
      store.dispatch({ type: "APPROVAL_FAIL", message: detail, expired });
      return;
    }
    const label =
      decisionType === "deny" ? "Denied" : decisionType === "edit" ? "Edited and approved" : "Approved";
    store.dispatch({
      type: "APPROVAL_OK",
      decision: decisionType,
      label,
      continuationResponseId: result.continuationResponseId || null,
    });
    if (result.continuationResponseId) {
      try {
        await api.continueRun(
          { sessionId: curr.sessionId, responseId: result.continuationResponseId },
          makeStreamHandlers(runToken),
        );
      } catch (error) {
        store.dispatch({ type: "STREAM_EOF", runToken });
      }
    }
  } catch (error) {
    const expired = error.status === 404 || /expired|no longer open/i.test(error.message || "");
    store.dispatch({ type: "APPROVAL_FAIL", message: error.message, expired });
  }
}

async function submitClarify(requestId, answers) {
  const curr = store.getState();
  store.dispatch({ type: "CLARIFY_START" });
  if (!store.getState().pendingClarifySubmit) return;
  const runToken = curr.runToken;
  try {
    await api.clarify({ sessionId: curr.sessionId, requestId, answers }, makeStreamHandlers(runToken));
    store.dispatch({ type: "CLARIFY_OK", summary: "Answered question" });
  } catch (error) {
    store.dispatch({ type: "CLARIFY_FAIL", message: error.message });
  }
}

async function continuePausedLimit() {
  const curr = store.getState();
  const responseId = curr.limitState?.responseId || curr.activeResponseId;
  store.dispatch({ type: "CONTINUE" });
  if (!responseId || !store.getState().pendingContinue) return;
  const runToken = curr.runToken;
  try {
    await api.continueRun(
      { sessionId: curr.sessionId, responseId },
      makeStreamHandlers(runToken),
    );
  } catch (error) {
    store.dispatch({ type: "CONTINUE_FAIL", message: error.message });
  }
}

async function reconnectRun() {
  const curr = store.getState();
  if (curr.status !== STATES.INTERRUPTED || !curr.sessionId) return;
  const runToken = curr.runToken;
  store.dispatch({ type: "RECONNECT" });
  try {
    const stateRes = await api.loadState(curr.sessionId);
    if (!stateRes.activeRun) {
      store.dispatch({
        type: "STATE_LOADED",
        sessionId: stateRes.sessionId || curr.sessionId,
        messages: stateRes.messages || [],
        activeRun: null,
        pendingApproval: stateRes.pendingApproval || null,
      });
      return;
    }
    await api.resumeRun(
      { sessionId: curr.sessionId, runId: curr.activeRunId || stateRes.activeRun.runId, after: curr.lastSeq },
      makeStreamHandlers(runToken),
    );
  } catch (error) {
    if (error.status === 404) {
      store.dispatch({ type: "RECONNECT_FAIL", ended: true, message: "The run ended while you were away." });
    } else {
      store.dispatch({ type: "RECONNECT_FAIL", ended: false, message: "Still offline. Check your connection and try again." });
    }
  }
}

async function refreshApps(force = false) {
  if (!auth()?.user) return [];
  store.dispatch({ type: "APPS_LOADING" });
  try {
    const data = await api.apps(force);
    const apps = data.apps || [];
    store.dispatch({ type: "APPS_LOADED", apps });
    const linkCard = store.getState().authLinkCard;
    if (linkCard) {
      const matched = apps.find((a) => a.appId === linkCard.appId || a.name === linkCard.name);
      if (matched?.connected) {
        store.dispatch({ type: "CLEAR_AUTH_LINK" });
        store.dispatch({ type: "APP_ACTION_DONE", appId: matched.appId, message: "", announcement: `${matched.name} connected.` });
      } else if (force) {
        store.dispatch({
          type: "APP_ACTION_DONE",
          appId: linkCard.appId,
          message: "Not connected yet — finish sign-in and check again.",
        });
      }
    }
    return apps;
  } catch (error) {
    if (error.status === 401) {
      store.dispatch({ type: "APPS_FAILED", message: "Sign in required." });
      auth()?.open?.("signin", "Sign in to connect apps with Drishya Co-work.");
      return [];
    }
    store.dispatch({ type: "APPS_FAILED", message: error.message || "Couldn't load apps." });
    return [];
  }
}

async function checkPendingConnection(appId) {
  store.dispatch({ type: "CONNECT_CHECK_STARTED" });
  const apps = await refreshApps(true);
  const matched = apps.find((a) => a.appId === appId || a.slug === appId);
  store.dispatch({ type: "CONNECT_CHECK_DONE", connected: Boolean(matched?.connected) });
}

async function connectApp(appId, name) {
  if (!auth()?.requireAuth?.(`Sign in to connect ${name}.`)) return { ok: false };
  store.dispatch({ type: "APP_ACTION_START", appId, message: `Opening ${name} sign-in…` });
  if (store.getState().pendingAppId !== appId) return { ok: false };
  try {
    const data = await api.connectApp(appId);
    if (data.connected || !data.authUrl) {
      store.dispatch({ type: "APP_ACTION_DONE", appId, authLinkCard: null, announcement: `${name} is connected.` });
      await refreshApps(false);
      return { ok: true, connected: true };
    }
    const authLinkCard = { appId, slug: data.slug, name, authUrl: data.authUrl, expiresIn: data.expiresIn };
    store.dispatch({ type: "APP_ACTION_DONE", appId, authLinkCard, message: `${name} sign-in is ready.` });
    return { ok: true, connected: false, authUrl: data.authUrl };
  } catch (error) {
    if (error.status === 401) auth()?.open?.("signin", "Sign in to connect apps.");
    store.dispatch({ type: "APP_ACTION_DONE", appId, message: "Couldn't open sign-in. Try again." });
    return { ok: false, error: error.message };
  }
}

async function disconnectApp(appId, name) {
  if (!auth()?.requireAuth?.(`Sign in to manage ${name}.`)) return { ok: false };
  store.dispatch({ type: "APP_ACTION_START", appId, message: `Disconnecting ${name}…` });
  if (store.getState().pendingAppId !== appId) return { ok: false };
  try {
    const data = await api.disconnectApp(appId);
    await refreshApps(false);
    if (data.disconnected === false || data.connected) {
      const note = `Still connected — remove Drishya in ${name} account settings.`;
      store.dispatch({ type: "APP_ACTION_DONE", appId, message: note });
      return { ok: true, disconnected: false, connected: true, detail: note };
    }
    store.dispatch({ type: "APP_ACTION_DONE", appId, message: "", announcement: `${name} disconnected.` });
    return { ok: true, disconnected: true, connected: false };
  } catch (error) {
    store.dispatch({ type: "APP_ACTION_DONE", appId, message: "Couldn't disconnect. Try again." });
    return { ok: false, error: error.message };
  }
}

async function loadUploads(selectIds = []) {
  if (!auth()?.user) return [];
  try {
    const data = await api.uploads();
    const list = data.uploads || [];
    store.dispatch({ type: "UPLOADS_LOADED", uploads: list });
    if (selectIds.length) {
      const merged = [...new Set([...store.getState().selectedUploads, ...selectIds])];
      store.dispatch({ type: "SET_SELECTED_UPLOADS", ids: merged });
    }
    return list;
  } catch (error) {
    if (error.status === 401) auth()?.open?.("signin", "Sign in to attach files.");
    else store.dispatch({ type: "UPLOADS_FAILED", message: error.message || "Couldn't load files." });
    return [];
  }
}

async function uploadOne(file) {
  if (!auth()?.requireAuth?.("Sign in to upload files for Drishya Co-work.")) return null;
  if (!file) return null;
  if (file.size > MAX_UPLOAD_BYTES) {
    store.dispatch({ type: "UPLOAD_START", name: file.name });
    store.dispatch({ type: "UPLOAD_FAIL", name: file.name, message: `${file.name} is larger than 12 MB.` });
    return null;
  }
  store.dispatch({ type: "UPLOAD_START", name: file.name });
  if (!store.getState().pendingUpload) return null;
  try {
    const data = await api.uploadFile(file);
    if (data.upload) {
      store.dispatch({ type: "UPLOAD_OK", upload: data.upload });
      return data.upload;
    }
    store.dispatch({ type: "UPLOAD_FAIL", name: file.name, message: "Upload failed. Try again." });
    return null;
  } catch (error) {
    if (error?.name === "AbortError") {
      store.dispatch({ type: "UPLOAD_FAIL", cancelled: true });
      return null;
    }
    if (error.status === 401) auth()?.open?.("signin", "Sign in to upload files.");
    store.dispatch({ type: "UPLOAD_FAIL", name: file.name, message: error.message || "Upload failed. Try again." });
    return null;
  }
}

async function uploadFiles(files) {
  const uploaded = [];
  for (const file of files || []) {
    const item = await uploadOne(file);
    if (item) uploaded.push(item);
  }
  return uploaded;
}

async function deleteUpload(upload) {
  if (!upload?.id) return;
  if (!window.confirm(`Delete ${upload.name} from your account?`)) return;
  store.dispatch({ type: "UPLOAD_REMOVE_OPTIMISTIC", id: upload.id });
  try {
    await api.deleteUpload(upload.id);
  } catch {
    store.dispatch({ type: "UPLOAD_REMOVE_ROLLBACK", upload, message: "Couldn't delete. Try again." });
  }
}

function startNewChat() {
  api.abortStream();
  store.dispatch({ type: "NEW_CHAT" });
  saveSessionId(null);
  view?.focusComposer?.();
}

function toggleRail(force) {
  const wasOpen = store.getState().railOpen;
  const next = typeof force === "boolean" ? force : !wasOpen;
  store.dispatch({ type: "SET_RAIL_OPEN", open: next });
  if (next && auth()?.user) {
    loadUploads();
    if (railFetchedForUser !== auth().user.id) {
      railFetchedForUser = auth().user.id;
      refreshApps(false);
    }
  } else if (!next && wasOpen) {
    view?.focusRailTrigger?.();
  }
}

function makeIntents() {
  return {
    onSignIn: () => auth()?.open?.("signin"),
    onSignUp: () => auth()?.open?.("signup"),
    onClose: () => close(),
    onToggleRail: () => toggleRail(),
    onNewChat: () => startNewChat(),
    onClearContext: () => store.dispatch({ type: "CLEAR_CONTEXT" }),
    onDraftChange: (draft) => store.dispatch({ type: "SET_DRAFT", draft }),
    onSubmit: (text) => runMessage(text),
    onRetry: () => retryLast(),
    onCancel: () => cancelActiveRun(),
    onToggleActivity: (messageId) => store.dispatch({ type: "TOGGLE_ACTIVITY", messageId }),
    onReloadState: () => fetchSessionState(store.getState().sessionId || loadSavedSessionId()),
    onApprove: (reqId, decisions, type) => approveDecisions(reqId, decisions, type),
    onClarify: (reqId, answers) => submitClarify(reqId, answers),
    onCheckConnection: (appId) => checkPendingConnection(appId),
    onContinue: () => continuePausedLimit(),
    onReconnect: () => reconnectRun(),
  };
}

function makeRailIntents() {
  return {
    onClose: () => toggleRail(false),
    onClearContext: () => store.dispatch({ type: "CLEAR_CONTEXT" }),
    onToggleUpload: (id) => store.dispatch({ type: "TOGGLE_UPLOAD", id }),
    onUploadFile: (file) => uploadOne(file),
    onCancelUpload: () => {
      api.abortUpload();
      store.dispatch({ type: "UPLOAD_FAIL", cancelled: true });
    },
    onClearUploadError: () => store.dispatch({ type: "UPLOAD_CLEAR_ERROR" }),
    onDeleteUpload: (upload) => deleteUpload(upload),
    onRecheckApps: () => refreshApps(true),
    onConnectApp: (appId, name) => connectApp(appId, name),
    onDisconnectApp: (appId, name) => disconnectApp(appId, name),
  };
}

function mount() {
  if (view) return;
  pageMount = document.querySelector("[data-cowork-page]");
  if (pageMount) {
    activeMode = "page";
    view = createCoworkView({ root: pageMount, mode: "page", intents: makeIntents(), artifactUrl });
    rail = createCoworkRail({ host: document.body, mode: "page", intents: makeRailIntents() });
  } else {
    activeMode = "drawer";
    drawerBackdrop = document.createElement("div");
    drawerBackdrop.id = "cowork-drawer";
    drawerBackdrop.className = "cw-backdrop";
    drawerBackdrop.hidden = true;
    drawerPanel = document.createElement("aside");
    drawerPanel.className = "cw-panel";
    drawerPanel.setAttribute("role", "dialog");
    drawerPanel.setAttribute("aria-modal", "true");
    drawerPanel.setAttribute("aria-labelledby", "cw-title");
    drawerBackdrop.append(drawerPanel);
    drawerBackdrop.addEventListener("click", (event) => {
      if (event.target === drawerBackdrop) close();
    });
    document.body.append(drawerBackdrop);
    view = createCoworkView({ root: drawerPanel, mode: "drawer", intents: makeIntents(), artifactUrl });
    rail = createCoworkRail({ host: drawerPanel, mode: "drawer", intents: makeRailIntents() });
  }

  store.subscribe((next) => {
    if (drawerBackdrop) drawerBackdrop.hidden = !next.drawerOpen;
    view?.render(next);
    rail?.render(next);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (store.getState().railOpen) {
        event.preventDefault();
        toggleRail(false);
        return;
      }
      if (activeMode === "drawer" && store.getState().drawerOpen) {
        event.preventDefault();
        close();
      }
      return;
    }
    if (store.getState().railOpen && rail?.panel) {
      trapFocus(event, rail.panel);
    } else if (activeMode === "drawer" && store.getState().drawerOpen && drawerPanel) {
      trapFocus(event, drawerPanel);
    }
  });

  window.addEventListener("beforeunload", (event) => {
    if (isActive(store.getState().status)) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  const user = auth()?.user || null;
  if (user) {
    bootForUser(user);
  } else {
    store.dispatch({ type: "BOOTED", user: null });
    view.render(store.getState());
  }
}

function bootForUser(user) {
  if (!user) {
    loadedUserId = null;
    railFetchedForUser = null;
    api.abortStream();
    api.abortUpload();
    store.dispatch({ type: "SIGNED_OUT" });
    return;
  }
  if (loadedUserId === user.id && store.getState().status !== STATES.BOOT && store.getState().status !== STATES.SIGNED_OUT) {
    return;
  }
  loadedUserId = user.id;
  const saved = loadSavedSessionId();
  store.dispatch({ type: "BOOTED", user, sessionId: saved, loadingState: Boolean(saved) });
  view?.render(store.getState());
  if (saved) fetchSessionState(saved);
}

function open(context = null, options = {}) {
  mount();
  if (!auth()?.user) {
    auth()?.open?.("signin", "Sign in to use Drishya Co-work with your own page context, files and connected apps.");
    return false;
  }
  const prompt = options.prompt || context?.prompt || null;
  if (context) {
    const cleanContext = { ...context };
    delete cleanContext.prompt;
    store.dispatch({ type: "SET_CONTEXT", context: cleanContext });
  }
  if (Array.isArray(options.uploadIds) && options.uploadIds.length) {
    const merged = [...new Set([...store.getState().selectedUploads, ...options.uploadIds])];
    store.dispatch({ type: "SET_SELECTED_UPLOADS", ids: merged });
  }
  if (activeMode === "drawer") {
    lastFocus = document.activeElement;
    document.body.classList.add("cw-open");
    store.dispatch({ type: "SET_DRAWER_OPEN", open: true });
  }
  if (!store.getState().messages.length && !store.getState().loadingState) {
    const saved = loadSavedSessionId();
    if (saved) fetchSessionState(saved);
  }
  if (prompt) {
    runMessage(prompt);
  } else {
    setTimeout(() => view?.focusComposer?.(), 30);
  }
  return true;
}

function close() {
  if (store.getState().railOpen) {
    toggleRail(false);
    return;
  }
  if (activeMode !== "drawer" || !store.getState().drawerOpen) return;
  store.dispatch({ type: "SET_DRAWER_OPEN", open: false });
  document.body.classList.remove("cw-open");
  lastFocus?.focus?.();
  lastFocus = null;
}

window.addEventListener("drishya-auth", (event) => {
  const user = event.detail?.user ?? auth()?.user ?? null;
  mount();
  bootForUser(user);
});

window.DrishyaCowork = {
  open,
  close,
  refreshApps,
  connectApp,
  disconnectApp,
  uploadFiles,
  loadUploads,
  send: runMessage,
  startNewChat,
  get apps() {
    return store.getState().apps;
  },
  get uploads() {
    return store.getState().uploads;
  },
  get selectedUploads() {
    return [...store.getState().selectedUploads];
  },
  setContext(context) {
    store.dispatch({ type: "SET_CONTEXT", context });
  },
  setSelectedUploads(ids) {
    store.dispatch({ type: "SET_SELECTED_UPLOADS", ids });
  },
};

if (document.readyState !== "loading") mount();
else document.addEventListener("DOMContentLoaded", mount);
