export const MANAGED_BASE = "https://chat.sarvamclaw.sarvam.ai";
export const DEFAULT_AGENT_ID = "01MAXBN6HRPTD5AJ27XKC4MRX0";
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

const PENDING_CONNECTION_MS = 12 * 60 * 1000;
const PROBE_TIMEOUT_MS = 30_000;
const PROBE_MIN_INTERVAL_MS = 10_000;
const KEEPALIVE_MS = 15_000;
const RUN_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_RUNS = 20;
const probeFlights = new Map();
const activeRunFlights = new Map();

export const COWORK_APPS = [
  {
    appId: "googledrive",
    slug: "googledrive",
    name: "Google Drive",
    blurb: "Pull course files and save study packs to Drive.",
  },
  {
    appId: "googledocs",
    slug: "googledocs",
    name: "Google Docs",
    blurb: "Create accessible documents as reviewable drafts.",
  },
  {
    appId: "notion",
    slug: "notion",
    name: "Notion",
    blurb: "Draft study pages and teaching notes in Notion.",
  },
  {
    appId: "slack-composio",
    slug: "slack",
    name: "Slack",
    blurb: "Share approved class updates with a workspace.",
  },
  {
    appId: "gmail",
    slug: "gmail",
    name: "Gmail",
    blurb: "Prepare email drafts for review before sending.",
  },
  {
    appId: "googlecalendar",
    slug: "googlecalendar",
    name: "Google Calendar",
    blurb: "Plan revision and class sessions on a calendar.",
  },
];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const fail = (status, detail, code) => json(code ? { detail, code } : { detail }, status);

const clean = (value, limit = 240) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);

const agentId = (env) => env.COWORK_AGENT_ID || DEFAULT_AGENT_ID;

async function errorText(response) {
  const raw = await response.text().catch(() => "");
  try {
    const data = JSON.parse(raw);
    return clean(data.detail || data.message || data.error || raw, 300);
  } catch {
    return clean(raw, 300);
  }
}

export async function managed(env, path, { method = "GET", body, headers = {}, signal } = {}) {
  const all = new Headers(headers);
  all.set("Authorization", `Bearer ${env.SARVAM_API_KEY || ""}`);
  all.set("X-Panja-Origin", "managed_agents");
  const init = { method, headers: all, signal };
  if (body instanceof FormData || body instanceof Blob || typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    init.body = body;
  } else if (body !== undefined) {
    all.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }
  return fetch(`${MANAGED_BASE}${path}`, init);
}

async function sha256HexBytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function credentialId(credential) {
  if (!credential || typeof credential !== "object") return "";
  return String(credential.id || credential.credentialId || credential.credential_id || "");
}

function appKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function credentialKeys(credential) {
  if (!credential || typeof credential !== "object") return [];
  const auth = credential.auth && typeof credential.auth === "object" ? credential.auth : {};
  const nested = credential.integration && typeof credential.integration === "object" ? credential.integration : {};
  const connector = credential.connector && typeof credential.connector === "object" ? credential.connector : {};
  const toolkit = credential.toolkit && typeof credential.toolkit === "object" ? credential.toolkit : {};
  const values = [
    credential.integrationId,
    credential.integration_id,
    credential.appId,
    credential.app_id,
    credential.connector,
    credential.connectorId,
    credential.slug,
    credential.toolkit,
    credential.app,
    credential.displayName,
    auth.integrationId,
    auth.integration_id,
    auth.appId,
    auth.app_id,
    nested.id,
    nested.slug,
    connector.id,
    connector.slug,
    toolkit.slug,
  ];
  return values.filter(Boolean).map((value) => (typeof value === "string" ? appKey(value) : appKey(value?.slug || value?.id || value?.name || "")));
}

function credentialMatchesApp(credential, app) {
  const keys = credentialKeys(credential);
  return keys.includes(appKey(app.appId)) || keys.includes(appKey(app.slug));
}

function normalizeCoworkState(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const now = Date.now();
  const apps = {};
  if (source.apps && typeof source.apps === "object") {
    for (const [id, connected] of Object.entries(source.apps)) {
      if (typeof connected === "boolean") apps[id] = connected;
    }
  }
  const pending = {};
  if (source.pending && typeof source.pending === "object") {
    for (const [id, expiresAt] of Object.entries(source.pending)) {
      if (Number(expiresAt) > now) pending[id] = Number(expiresAt);
    }
  }
  const runs = {};
  if (source.runs && typeof source.runs === "object") {
    const entries = Object.entries(source.runs)
      .filter(([sid, info]) => sid && info && typeof info === "object" && now - (Number(info.updatedAt) || 0) < RUN_STATE_TTL_MS)
      .sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0))
      .slice(0, MAX_TRACKED_RUNS);
    for (const [sid, info] of entries) {
      runs[sid] = {
        runId: String(info.runId || ""),
        status: String(info.status || "idle"),
        activeResponseId: info.activeResponseId ? String(info.activeResponseId) : null,
        lastSeq: Number(info.lastSeq) || 0,
        cancelled: Boolean(info.cancelled),
        updatedAt: Number(info.updatedAt) || now,
      };
    }
  }
  return { apps, pending, lastProbeAt: Number(source.lastProbeAt) || 0, runs };
}

async function readCoworkState(authStub, userId) {
  try {
    return normalizeCoworkState(await authStub.getCoworkState(userId));
  } catch {
    return normalizeCoworkState(null);
  }
}

async function saveCoworkState(authStub, userId, state) {
  const normalized = normalizeCoworkState(state);
  await authStub.saveCoworkState(userId, normalized);
  return normalized;
}

async function updateCoworkState(authStub, userId, mutate) {
  const state = await readCoworkState(authStub, userId);
  await mutate(state);
  return saveCoworkState(authStub, userId, state);
}

function appForIntegration(value) {
  const key = appKey(value);
  if (!key) return null;
  return COWORK_APPS.find((app) => appKey(app.appId) === key || appKey(app.slug) === key || appKey(app.name) === key) || null;
}

function parseSseEvents(text) {
  const events = [];
  for (const block of String(text || "").split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const raw = dataLines.join("\n").trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const event = JSON.parse(raw);
      if (event && typeof event === "object") events.push(event);
    } catch {}
  }
  return events;
}

function statusesFromEvents(events, targetApps) {
  const found = {};
  const byKey = new Map();
  for (const app of targetApps) {
    byKey.set(appKey(app.appId), app.appId);
    byKey.set(appKey(app.slug), app.appId);
    byKey.set(appKey(app.name), app.appId);
  }
  const record = (integration, status) => {
    const appId = byKey.get(appKey(integration));
    if (!appId) return;
    if (status === "connected") found[appId] = true;
    else if (status === "auth_required" || status === "not_connected") found[appId] = false;
  };
  for (const event of events) {
    if (event.type === "tool-output-available") {
      let output = event.output;
      if (typeof output === "string") {
        try {
          output = JSON.parse(output);
        } catch {
          output = null;
        }
      }
      if (output && typeof output === "object") {
        record(
          output.integration || output.integrationId || output.appId || output.app_id || output.toolkit || output.slug,
          output.status || output.authStatus || output.auth_status,
        );
      }
    } else if (event.type === "data-auth-request") {
      const data = event.data || {};
      record(data.integration || data.appId || data.app_id, data.status);
    }
  }
  return found;
}

async function credentialStatuses(env, userId) {
  const statuses = {};
  try {
    const response = await managed(env, `/v1/end-users/${encodeURIComponent(userId)}/credentials`);
    if (!response.ok) return statuses;
    const data = await response.json().catch(() => ({}));
    const list = Array.isArray(data.data) ? data.data : [];
    for (const app of COWORK_APPS) statuses[app.appId] = list.some((credential) => credentialMatchesApp(credential, app));
  } catch {}
  return statuses;
}

async function runStatusProbe(env, userId, apps) {
  if (!apps.length || !env.SARVAM_API_KEY) return {};
  let sessionId = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    sessionId = await createSession(env, userId, "Drishya connection check");
    const integrations = apps.map((app) => app.slug).join(", ");
    const response = await managed(env, "/v1/responses", {
      method: "POST",
      signal: controller.signal,
      body: {
        id: sessionId,
        agentId: agentId(env),
        message: {
          id: crypto.randomUUID(),
          role: "user",
          parts: [
            {
              type: "text",
              text: `Call request_authorization exactly once for each of these integrations: ${integrations}. Use no other tools and do not write any text.`,
            },
          ],
        },
      },
    });
    if (!response.ok) throw new Error(await errorText(response));
    const raw = await response.text();
    return statusesFromEvents(parseSseEvents(raw), apps);
  } catch (error) {
    console.warn("cowork app status probe failed", clean(error?.message || error, 180));
    return {};
  } finally {
    clearTimeout(timer);
    if (sessionId) {
      await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
    }
  }
}

export async function probeCoworkApps(env, userId, apps) {
  if (!apps.length || !env.SARVAM_API_KEY) return {};
  const key = `${userId}:${apps.map((app) => app.appId).sort().join(",")}`;
  const active = probeFlights.get(key);
  if (active) return active;
  const flight = runStatusProbe(env, userId, apps).finally(() => probeFlights.delete(key));
  probeFlights.set(key, flight);
  return flight;
}

function authEventTracker(authStub, userId) {
  return async (event) => {
    if (!event) return;
    const found = event.type === "tool-output-available" ? statusesFromEvents([event], COWORK_APPS) : {};
    let pendingApp = null;
    let pendingMs = PENDING_CONNECTION_MS;
    if (event.type === "data-auth-request") {
      const data = event.data || {};
      const app = appForIntegration(data.integration || data.appId || data.displayName);
      if (app) {
        if (data.status === "connected") found[app.appId] = true;
        else if (data.authUrl || data.status === "auth_required") {
          pendingApp = app.appId;
          const expires = Number(data.expiresIn);
          pendingMs = Number.isFinite(expires) && expires > 0 ? Math.min(expires, 900) * 1000 : PENDING_CONNECTION_MS;
        }
      }
    }
    if (!pendingApp && !Object.keys(found).length) return;
    try {
      await updateCoworkState(authStub, userId, (state) => {
        for (const [appId, connected] of Object.entries(found)) {
          state.apps[appId] = connected;
          if (connected) delete state.pending[appId];
        }
        if (pendingApp) state.pending[pendingApp] = Date.now() + pendingMs;
      });
    } catch {}
  };
}

export async function cleanupCoworkUser(env, userId) {
  const result = { sessions: 0, credentials: 0, errors: [] };
  const aid = agentId(env);
  try {
    // Delete from the front of the list each time so paging cursors cannot skip sessions.
    for (let page = 0; page < 50; page++) {
      const params = new URLSearchParams({ endUserId: userId, limit: "100" });
      const response = await managed(env, `/v1/agents/${encodeURIComponent(aid)}/conversations?${params}`);
      if (!response.ok) {
        result.errors.push(`sessions: ${await errorText(response)}`);
        break;
      }
      const data = await response.json();
      const sessions = Array.isArray(data.data) ? data.data : [];
      if (!sessions.length) break;
      let removed = 0;
      for (const session of sessions) {
        if (!session?.id) continue;
        const deleted = await managed(env, `/v1/conversations/${encodeURIComponent(session.id)}`, { method: "DELETE" });
        if (deleted.ok || deleted.status === 404) {
          result.sessions += 1;
          removed += 1;
        } else {
          result.errors.push(`session ${session.id}: ${await errorText(deleted)}`);
        }
      }
      if (!removed) break;
    }
  } catch (error) {
    result.errors.push(`sessions: ${error.message}`);
  }
  try {
    const list = await managed(env, `/v1/end-users/${encodeURIComponent(userId)}/credentials`);
    if (list.ok) {
      const data = await list.json();
      for (const credential of data.data || []) {
        const id = credentialId(credential);
        if (!id) continue;
        const deleted = await managed(env, `/v1/end-users/${encodeURIComponent(userId)}/credentials/${encodeURIComponent(id)}`, { method: "DELETE" });
        if (deleted.ok || deleted.status === 404) result.credentials += 1;
        else result.errors.push(`credential ${id}: ${await errorText(deleted)}`);
      }
    }
  } catch (error) {
    result.errors.push(`credentials: ${error.message}`);
  }
  return result;
}

export async function appStatuses(env, userId, authStub, { refresh = false } = {}) {
  let state = await readCoworkState(authStub, userId);
  const now = Date.now();
  const missing = COWORK_APPS.filter((app) => typeof state.apps[app.appId] !== "boolean");
  const pending = COWORK_APPS.filter((app) => Number(state.pending[app.appId]) > now);
  let targets = [];
  if (refresh) targets = COWORK_APPS;
  else if (missing.length || pending.length) {
    const ids = new Set([...missing.map((app) => app.appId), ...pending.map((app) => app.appId)]);
    targets = COWORK_APPS.filter((app) => ids.has(app.appId));
  }
  const recentlyProbed = state.lastProbeAt && now - state.lastProbeAt < PROBE_MIN_INTERVAL_MS;
  if (targets.length && env.SARVAM_API_KEY && !(recentlyProbed && !refresh)) {
    const found = await probeCoworkApps(env, userId, targets);
    if (Object.keys(found).length) {
      state = await updateCoworkState(authStub, userId, (draft) => {
        for (const [appId, connected] of Object.entries(found)) {
          draft.apps[appId] = connected;
          if (connected) delete draft.pending[appId];
        }
        draft.lastProbeAt = Date.now();
      });
    } else {
      try {
        state = await saveCoworkState(authStub, userId, { ...state, lastProbeAt: Date.now() });
      } catch {}
    }
  }
  const unknown = COWORK_APPS.filter((app) => typeof state.apps[app.appId] !== "boolean");
  const fallback = unknown.length && env.SARVAM_API_KEY ? await credentialStatuses(env, userId) : {};
  return COWORK_APPS.map((app) => ({
    appId: app.appId,
    slug: app.slug,
    name: app.name,
    blurb: app.blurb,
    connected: typeof state.apps[app.appId] === "boolean" ? state.apps[app.appId] : Boolean(fallback[app.appId]),
  }));
}

async function createSession(env, userId, title = "Drishya Co-work") {
  const response = await managed(env, "/v1/conversations", {
    method: "POST",
    body: { agentId: agentId(env), endUserId: userId, title: clean(title, 80) || "Drishya Co-work" },
  });
  if (!response.ok) throw new Error(await errorText(response));
  const data = await response.json();
  if (!data.id) throw new Error("The Co-work service did not return a session.");
  return data.id;
}

async function sessionOwned(env, userId, sessionId) {
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return false;
  try {
    const response = await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`);
    if (!response.ok) return false;
    const data = await response.json();
    return (data.endUserId ?? data.end_user_id) === userId;
  } catch {
    return false;
  }
}

function failCodeForStatus(status, explicit) {
  if (explicit) return explicit;
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "usage_limit";
  if (status === 429) return "rate_limit";
  if (status === 404 || status === 422 || status === 400) return "attachment";
  return "provider";
}

function appInfoForTool(toolName, fallbackApp) {
  const hay = appKey(`${fallbackApp || ""} ${toolName || ""}`);
  if (!hay) return null;
  return (
    COWORK_APPS.find((app) => {
      const idKey = appKey(app.appId);
      const slugKey = appKey(app.slug);
      return hay.includes(idKey) || hay.includes(slugKey);
    }) || null
  );
}

function isIrreversibleCall(toolName, app, args) {
  const name = String(toolName || "").toLowerCase();
  const appSlug = app?.slug || "";
  if (appSlug === "gmail" && /send|reply|forward|trash|delete/.test(name)) return true;
  if (appSlug === "slack" && /post|send|message|chat|reply|delete/.test(name)) return true;
  if (/delete|remove|trash|purge|send_email|send_message|post_message/.test(name)) return true;
  if (args && typeof args === "object" && (args.sendImmediately || args.send_immediately)) return true;
  return false;
}

function humanToolLabel(toolName, app) {
  if (!toolName) return "Working…";
  if (toolName === "request_authorization") return app ? `Checking ${app.name} sign-in` : "Checking app sign-in";
  if (app) return `Using ${app.name}`;
  const pretty = String(toolName).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return pretty ? `Using ${pretty.slice(0, 48)}` : "Using a tool";
}

function humanApprovalTitle(toolName, app) {
  const appName = app?.name || "connected app";
  const lower = String(toolName || "").toLowerCase();
  if (app?.slug === "gmail" && /send|reply|forward/.test(lower)) return `Send email via ${appName}`;
  if (app?.slug === "gmail" && /draft/.test(lower)) return `Create draft in ${appName}`;
  if (app?.slug === "slack" && /post|send|message|chat/.test(lower)) return `Post message in ${appName}`;
  if (/delete|remove|trash/.test(lower)) return `Delete item in ${appName}`;
  if (/create|insert|add|write|new/.test(lower)) return `Create item in ${appName}`;
  if (/update|edit|modify|append|patch/.test(lower)) return `Update item in ${appName}`;
  if (toolName) {
    const pretty = String(toolName).replace(/[_-]+/g, " ").trim();
    return pretty.charAt(0).toUpperCase() + pretty.slice(1);
  }
  return `Approve ${appName} action`;
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || !(trimmed.startsWith("{") || trimmed.startsWith("["))) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function redactSummaryValue(key, value) {
  const k = String(key || "").toLowerCase();
  if (/token|secret|password|authorization|auth_?url|credential|cookie|api_?key/.test(k)) return "[redacted]";
  if (typeof value === "string") {
    const trimmed = value.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/https?:\/\/\S*[?&](token|code|key|sig)=\S+/gi, "[link]");
    return clean(trimmed, 80);
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function summarizeArgs(args) {
  const parsed = parseMaybeJson(args);
  if (!parsed) return "";
  if (typeof parsed !== "object" || Array.isArray(parsed)) return clean(redactSummaryValue("", String(parsed)), 120);
  const entries = [];
  for (const [key, value] of Object.entries(parsed)) {
    const safe = redactSummaryValue(key, value);
    if (!safe) continue;
    entries.push(`${key}: ${safe}`);
    if (entries.length >= 3) break;
  }
  return clean(entries.join(" · "), 180);
}

function summarizeToolResult(output, ok) {
  const parsed = parseMaybeJson(output);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (parsed.status === "connected") return "Connected.";
    if (parsed.status === "auth_required" || parsed.status === "not_connected") return "Sign-in needed.";
    if (typeof parsed.summary === "string" && parsed.summary.trim()) return redactSummaryValue("summary", parsed.summary);
    if (typeof parsed.message === "string" && parsed.message.trim()) return redactSummaryValue("message", parsed.message);
    if (typeof parsed.error === "string" && parsed.error.trim()) return redactSummaryValue("error", parsed.error);
    if (typeof parsed.title === "string" && parsed.title.trim()) return clean(`Done: ${parsed.title}`, 100);
  }
  return ok ? "Done." : "Step did not succeed.";
}

export function classifyCoworkError(message, codeHint) {
  const lower = String(message || "").toLowerCase();
  if (codeHint) {
    const retryable = codeHint === "rate_limit" || codeHint === "network" || codeHint === "provider";
    return { code: codeHint, retryable };
  }
  if (/usage limit|credits?|quota/.test(lower)) return { code: "usage_limit", retryable: false };
  if (/too many|rate limit|slow down/.test(lower)) return { code: "rate_limit", retryable: true };
  if (/daily.*cap|today's usage cap/.test(lower)) return { code: "global_limit", retryable: false };
  if (/sign in|unauthoriz|forbidden|session.*belong|401|403/.test(lower)) return { code: "auth", retryable: false };
  if (/network|fetch failed|timed out|timeout|aborted|socket|econn/.test(lower)) return { code: "network", retryable: true };
  if (/attach|upload|file.*not found|12 mb/.test(lower)) return { code: "attachment", retryable: false };
  if (/conflict|already|no longer open|expired/.test(lower)) return { code: "conflict", retryable: false };
  return { code: "provider", retryable: true };
}

function extractResponseId(event) {
  if (!event || typeof event !== "object") return null;
  const data = event.data && typeof event.data === "object" ? event.data : {};
  const id = event.responseId || event.response_id || event.activeResponseId || event.active_response_id || data.responseId || data.response_id || data.activeResponseId || data.active_response_id;
  return id ? String(id) : null;
}

export function normalizeUpstreamEvent(event, ctx = {}) {
  if (!event || typeof event !== "object") return [];
  const data = event.data && typeof event.data === "object" ? event.data : event;
  const respId = extractResponseId(event);
  if (respId && ctx) ctx.activeResponseId = respId;
  const callNames = ctx?.callNames instanceof Map ? ctx.callNames : new Map();

  switch (event.type) {
    case "data-session":
      return [];
    case "text-delta": {
      const delta = typeof event.delta === "string" ? event.delta : typeof data.delta === "string" ? data.delta : "";
      if (!delta) return [];
      return [{ type: "text-delta", delta }];
    }
    case "tool-input-available": {
      const callId = String(event.toolCallId || event.callId || event.id || crypto.randomUUID());
      const toolName = String(event.toolName || data.toolName || "tool");
      const input = parseMaybeJson(event.input ?? data.input);
      const app = appInfoForTool(toolName, input?.integration || input?.app || input?.toolkit);
      callNames.set(callId, { toolName, app });
      return [
        {
          type: "tool_start",
          callId,
          toolName,
          label: humanToolLabel(toolName, app),
          ...(app ? { app: app.slug } : {}),
        },
      ];
    }
    case "tool-output-available": {
      const callId = String(event.toolCallId || event.callId || event.id || "");
      const known = callNames.get(callId) || {};
      const toolName = String(event.toolName || known.toolName || "tool");
      const parsed = parseMaybeJson(event.output);
      const failed =
        event.isError === true ||
        (parsed && typeof parsed === "object" && (parsed.ok === false || parsed.error === true || typeof parsed.error === "string"));
      const ok = !failed;
      return [
        {
          type: "tool_result",
          callId: callId || undefined,
          toolName,
          ok,
          summary: summarizeToolResult(event.output, ok),
        },
      ];
    }
    case "data-auth-request": {
      const matched = appForIntegration(data.integration || data.appId || data.app_id || data.displayName);
      return [
        {
          type: "awaiting_connection",
          app: matched?.appId || String(data.appId || data.integration || ""),
          displayName: data.displayName || matched?.name || "This app",
          authUrl: data.authUrl || null,
          expiresIn: Number(data.expiresIn) || 0,
          status: data.status || (data.authUrl ? "auth_required" : undefined),
        },
      ];
    }
    case "data-approval-request": {
      const rawCalls = Array.isArray(data.calls) ? data.calls : [];
      const requestId = String(data.requestId || data.id || crypto.randomUUID());
      const calls = rawCalls.map((call, idx) => {
        const toolName = String(call.toolName || call.name || call.tool?.name || "app_action");
        const args = parseMaybeJson(call.arguments ?? call.input ?? {});
        const app = appInfoForTool(toolName, call.mcpSlug || call.tool?.mcpSlug || call.app || call.integration || call.toolkit);
        const approvalId = String(call.approvalId || call.approval_id || call.id || call.requestId || requestId);
        const callId = String(call.callId || call.toolCallId || call.id || `${requestId}-${idx}`);
        return {
          callId,
          approvalId,
          requestId,
          toolName,
          app: app?.slug || String(call.app || ""),
          appName: app?.name || "",
          title: humanApprovalTitle(toolName, app),
          summary: summarizeArgs(args),
          arguments: args && typeof args === "object" ? args : {},
          irreversible: isIrreversibleCall(toolName, app, args),
        };
      });
      return [{ type: "awaiting_user_approval", requestId, calls }];
    }
    case "data-approval-closed":
      return [{ type: "approval_closed", requestId: String(data.requestId || data.id || "") }];
    case "data-clarify-request": {
      const requestId = String(data.requestId || data.id || "");
      const questions = (Array.isArray(data.questions) ? data.questions : []).map((q, i) => ({
        id: String(q.id || `q${i + 1}`),
        prompt: String(q.prompt || q.question || q.id || "Please clarify"),
        inputType: q.inputType === "choice" || Array.isArray(q.choices) ? "choice" : "text",
        ...(Array.isArray(q.choices) ? { choices: q.choices.map((c) => String(c)) } : {}),
      }));
      return [{ type: "awaiting_user_input", requestId, questions }];
    }
    case "data-file-shared":
      return [
        {
          type: "artifact_ready",
          artifactId: String(data.artifactId || data.id || ""),
          filename: String(data.filename || "drishya-artifact"),
          mimeType: String(data.mimeType || "application/octet-stream"),
          caption: String(data.caption || ""),
        },
      ];
    case "data-turn-limit":
      return [
        {
          type: "run.limit_reached",
          responseId: respId || ctx?.activeResponseId || null,
          finishReason: String(data.finishReason || "length"),
        },
      ];
    case "data-output-error":
    case "error": {
      const message = clean(event.errorText || event.message || data.message || "Drishya Co-work could not finish that run.", 240);
      const { code, retryable } = classifyCoworkError(message, event.code || data.code);
      return [{ type: "run.failed", code, message, retryable }];
    }
    case "finish": {
      const reason = String(data.finishReason || event.finishReason || "stop");
      if (reason === "length" || reason === "max_tokens") {
        return [{ type: "run.limit_reached", responseId: respId || ctx?.activeResponseId || null, finishReason: reason }];
      }
      return [{ type: "run.completed", finishReason: reason }];
    }
    default:
      return [];
  }
}

async function setRunState(authStub, userId, sessionId, patch) {
  if (!authStub || !userId || !sessionId) return;
  try {
    await updateCoworkState(authStub, userId, (state) => {
      const existing = state.runs?.[sessionId] || {};
      state.runs = state.runs || {};
      state.runs[sessionId] = {
        ...existing,
        ...patch,
        updatedAt: Date.now(),
      };
    });
  } catch {}
}

function streamFrom(
  upstream,
  {
    sessionId = null,
    runId = crypto.randomUUID(),
    created = false,
    afterSeq = 0,
    initialResponseId = null,
    dualEmit = true,
    onEvent = null,
    onState = null,
    abortController = null,
    userId = null,
  } = {},
) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reader = upstream.body.getReader();
  const ctx = { activeResponseId: initialResponseId, callNames: new Map() };
  let seq = 0;
  let closed = false;
  let terminal = false;
  let pausedForHitl = false;
  let pingTimer = null;

  const flightEntry = sessionId
    ? {
        runId,
        controller: abortController,
        cancelled: false,
        lastSeq: 0,
        activeResponseId: initialResponseId,
      }
    : null;
  if (flightEntry && sessionId) activeRunFlights.set(sessionId, flightEntry);

  const stream = new ReadableStream({
    async start(controller) {
      let buffer = "";

      const safeEnqueue = (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };

      const emitNormalized = (payload) => {
        seq += 1;
        if (flightEntry) flightEntry.lastSeq = seq;
        if (seq <= afterSeq) return;
        safeEnqueue(`id: ${seq}\ndata: ${JSON.stringify({ ...payload, runId, seq })}\n\n`);
      };

      const emitLegacy = (legacyEvent) => {
        if (!dualEmit || afterSeq > 0) return;
        safeEnqueue(`data: ${JSON.stringify(legacyEvent)}\n\n`);
      };

      const clearPing = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
      };

      pingTimer = setInterval(() => {
        safeEnqueue(": ping\n\n");
      }, KEEPALIVE_MS);

      try {
        if (sessionId) {
          emitLegacy({ type: "data-session", data: { sessionId, created } });
          emitNormalized({ type: "run.queued", sessionId, created });
        } else {
          emitNormalized({ type: "run.queued", sessionId: null, created: false });
        }
        emitNormalized({ type: "run.thinking" });
        if (onState) {
          await onState({ runId, status: "thinking", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: false });
        }

        const processBlock = async (block) => {
          const events = parseSseEvents(block);
          for (const event of events) {
            if (flightEntry?.cancelled) break;
            if (onEvent) {
              try {
                await onEvent(event);
              } catch {}
            }
            const normalized = normalizeUpstreamEvent(event, ctx);
            if (flightEntry) flightEntry.activeResponseId = ctx.activeResponseId;
            for (const item of normalized) {
              emitNormalized(item);
              if (item.type === "awaiting_user_approval") {
                pausedForHitl = true;
                if (onState) await onState({ runId, status: "awaiting_approval", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: false });
              } else if (item.type === "approval_closed") {
                pausedForHitl = false;
              } else if (item.type === "awaiting_user_input") {
                pausedForHitl = true;
                if (onState) await onState({ runId, status: "awaiting_clarify", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: false });
              } else if (item.type === "awaiting_connection") {
                pausedForHitl = true;
                if (onState) await onState({ runId, status: "awaiting_connection", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: false });
              } else if (item.type === "run.limit_reached") {
                terminal = true;
                if (onState) await onState({ runId, status: "paused_limit", activeResponseId: item.responseId || ctx.activeResponseId, lastSeq: seq, cancelled: false });
              } else if (item.type === "run.completed") {
                terminal = true;
                if (onState && !pausedForHitl) await onState({ runId, status: "completed", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: false });
              } else if (item.type === "run.failed") {
                terminal = true;
                if (onState) await onState({ runId, status: "failed", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: false });
              }
            }
            if (event.type !== "text-delta") emitLegacy(event);
          }
        };

        while (true) {
          if (flightEntry?.cancelled) {
            terminal = true;
            emitNormalized({ type: "run.cancelled" });
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            await processBlock(block);
          }
        }
        if (!flightEntry?.cancelled) {
          buffer += decoder.decode();
          for (const block of buffer.split(/\r?\n\r?\n/)) {
            if (block.trim()) await processBlock(block);
          }
        }
        if (flightEntry?.cancelled && !terminal) {
          terminal = true;
          emitNormalized({ type: "run.cancelled" });
        }
        if (!closed) {
          closed = true;
          controller.close();
        }
      } catch (error) {
        if (flightEntry?.cancelled || error?.name === "AbortError") {
          if (!terminal) {
            terminal = true;
            emitNormalized({ type: "run.cancelled" });
          }
          if (onState) await onState({ runId, status: "cancelled", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: true });
        } else {
          const message = clean(error?.message || "Stream interrupted.", 200);
          const { code, retryable } = classifyCoworkError(message);
          emitLegacy({ type: "error", errorText: message });
          emitNormalized({ type: "run.failed", code, message, retryable });
          if (onState) await onState({ runId, status: "failed", activeResponseId: ctx.activeResponseId, lastSeq: seq, cancelled: false });
        }
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
        }
      } finally {
        clearPing();
        if (sessionId && activeRunFlights.get(sessionId) === flightEntry) activeRunFlights.delete(sessionId);
        void userId;
      }
    },
    cancel() {
      closed = true;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      reader.cancel().catch(() => {});
      if (sessionId && activeRunFlights.get(sessionId) === flightEntry) activeRunFlights.delete(sessionId);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      "X-Cowork-Run-Id": runId,
    },
  });
}

function syntheticSse(events, runId = crypto.randomUUID()) {
  const encoder = new TextEncoder();
  const body = events
    .map((evt, idx) => `id: ${idx + 1}\ndata: ${JSON.stringify({ ...evt, runId, seq: idx + 1 })}\n\n`)
    .join("");
  return new Response(encoder.encode(body), {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      "X-Cowork-Run-Id": runId,
    },
  });
}

export function normalizeHistoryMessages(payload) {
  const rawList = Array.isArray(payload?.messages)
    ? payload.messages
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.items)
        ? payload.items
        : [];
  const messages = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const role = item.role === "user" ? "user" : item.role === "assistant" ? "assistant" : null;
    if (!role) continue;
    let text = "";
    const artifacts = [];
    if (typeof item.content === "string") {
      text = item.content;
    } else if (typeof item.text === "string") {
      text = item.text;
    } else if (Array.isArray(item.parts)) {
      const textParts = [];
      for (const part of item.parts) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string") textParts.push(part.text);
        else if (part.type === "file") {
          const artifactId = part.providerMetadata?.custom?.artifactId || String(part.url || "").replace(/^artifact:\/\//, "");
          if (artifactId) {
            artifacts.push({
              artifactId: String(artifactId),
              filename: String(part.filename || part.providerMetadata?.custom?.filename || "drishya-artifact"),
              mimeType: String(part.mediaType || part.mimeType || "application/octet-stream"),
              caption: "",
            });
          }
        }
      }
      text = textParts.join("\n");
    }
    if (role === "user") {
      text = typedText(text);
      if (text === CONTINUE_MESSAGE) continue;
    }
    if (!text && !artifacts.length) continue;
    messages.push({
      id: String(item.id || crypto.randomUUID()),
      role,
      text: String(text).slice(0, 24_000),
      artifacts,
    });
  }
  return messages;
}

function normalizePendingApproval(list, sessionId) {
  const pending = (Array.isArray(list) ? list : []).filter((item) => item && item.status === "pending");
  if (!pending.length) return null;
  const requestId = String(pending[0].requestId || pending[0].request_id || pending[0].id || sessionId);
  const calls = pending.map((call, idx) => {
    const toolName = String(call.toolName || call.tool_name || call.name || call.tool?.name || "app_action");
    const args = parseMaybeJson(call.arguments ?? call.input ?? {});
    const app = appInfoForTool(toolName, call.tool?.mcpSlug || call.mcpSlug || call.app || call.integration || call.toolkit);
    return {
      callId: String(call.callId || call.toolCallId || call.id || `${requestId}-${idx}`),
      approvalId: String(call.approvalId || call.approval_id || call.id || requestId),
      requestId,
      toolName,
      app: app?.slug || String(call.app || ""),
      appName: app?.name || "",
      title: humanApprovalTitle(toolName, app),
      summary: summarizeArgs(args),
      arguments: args && typeof args === "object" ? args : {},
      irreversible: isIrreversibleCall(toolName, app, args),
    };
  });
  return { requestId, calls };
}

async function waitForAuth(response, timeoutMs = 25_000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const started = Date.now();
  try {
    while (Date.now() - started < timeoutMs) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        for (const event of parseSseEvents(part)) {
          if (event.type === "data-auth-request") {
            const data = event.data || {};
            if (data.status === "connected") return { connected: true, authUrl: null, expiresIn: 0 };
            if (data.authUrl) return { connected: false, authUrl: data.authUrl, expiresIn: Number(data.expiresIn) || 0 };
          }
          if (event.type === "tool-output-available") {
            let output = event.output;
            if (typeof output === "string") {
              try {
                output = JSON.parse(output);
              } catch {
                output = null;
              }
            }
            if (output && typeof output === "object") {
              if (output.status === "connected") return { connected: true, authUrl: null, expiresIn: 0 };
              const url = output.auth_url || output.authUrl;
              if (url) return { connected: false, authUrl: url, expiresIn: Number(output.expiresIn || output.expires_in) || 0 };
            }
          }
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return null;
}

export async function attachFile(env, sessionId, upload) {
  const bytes = await upload.bytes;
  const mimeType = upload.type || "application/octet-stream";
  const linkResponse = await managed(env, "/v1/artifacts/upload-url", {
    method: "POST",
    body: { conversationId: sessionId, filename: upload.name, mimeType, sizeBytes: bytes.byteLength },
  });
  if (!linkResponse.ok) throw new Error(await errorText(linkResponse));
  const link = await linkResponse.json();
  const put = await fetch(link.uploadUrl, { method: "PUT", headers: { "Content-Type": mimeType }, body: bytes });
  if (!put.ok) throw new Error(`The file upload failed (${put.status}).`);
  const commitResponse = await managed(env, "/v1/artifacts/commit", {
    method: "POST",
    body: {
      conversationId: sessionId,
      artifactId: link.artifactId,
      storagePath: link.storagePath,
      filename: upload.name,
      mimeType,
      sizeBytes: bytes.byteLength,
      sha256Hex: await sha256HexBytes(bytes),
    },
  });
  if (!commitResponse.ok) throw new Error(await errorText(commitResponse));
  return {
    type: "file",
    mediaType: mimeType,
    filename: upload.name,
    url: `artifact://${link.artifactId}`,
    providerMetadata: { custom: { artifactId: link.artifactId, filename: upload.name } },
  };
}

const CONTEXT_HEADING = "Context supplied by Drishya (use it faithfully):";
const CONTINUE_MESSAGE = "Please continue from where you stopped."; // sent by drishya/web/cowork.js when a run is cut off

const SOURCE_SCOPE_NOTE = [
  "Source scope rules (follow strictly):",
  "- Use ONLY the user's message, the attached files, and any Drishya context below as study/source material.",
  "- NEVER treat system or runtime metadata (today's date, day of week, timezone, account info, available integrations, or authorization status) as course content.",
  "- NEVER mention 'runtime context' to the user and NEVER write quiz questions or notes about metadata/integrations unless the user explicitly asks about them.",
  "- If an attached file has multiple pages, cover its main topics across the document rather than stopping after the first few pages (unless the user asks for specific pages).",
  "- Do not output raw internal citation tags like [cite:...]. If referencing a page, write plain text like (p. 4).",
  "- When uploading a local file to a connector tool that requires a file_to_upload object with s3key (e.g. GOOGLEDRIVE_UPLOAD_FILE), call the platform `upload` tool first (or prefer GOOGLEDRIVE_CREATE_FILE_FROM_TEXT for plain text/markdown). Do not loop on extra tool_search calls to find `upload`.",
].join("\n");

/** What the person typed: a saved message also holds the scope rules before it and Drishya's context after it. */
function typedText(text) {
  let typed = String(text).trim();
  if (typed.startsWith(SOURCE_SCOPE_NOTE)) typed = typed.slice(SOURCE_SCOPE_NOTE.length);
  const context = typed.indexOf(CONTEXT_HEADING);
  return (context >= 0 ? typed.slice(0, context) : typed).trim();
}

function contextPart(context) {
  if (!context || typeof context !== "object") return "";
  const lines = [CONTEXT_HEADING];
  if (context.title) lines.push(`Title: ${clean(context.title, 180)}`);
  if (context.source) lines.push(`Source: ${clean(context.source, 220)}`);
  if (context.language) lines.push(`Language: ${clean(context.language, 50)}`);
  if (Array.isArray(context.parts)) {
    const parts = context.parts.slice(0, 32).map((part, index) => {
      const kind = clean(part?.kind || "part", 24);
      const text = clean(part?.text || part?.description || (Array.isArray(part?.pieces) ? part.pieces.map((piece) => piece?.text || piece).join(" ") : ""), 600);
      return `${index + 1}. ${kind}: ${text}`;
    });
    if (parts.length) lines.push("Parts:", ...parts);
  }
  if (context.text) lines.push("Full text:", String(context.text).replace(/\s+/g, " ").trim());
  return lines.join("\n");
}

async function getUploadFile(env, authStub, userId, id) {
  const meta = await authStub.getUpload(userId, id);
  if (!meta) return null;
  const object = await env.BUCKET.get(meta.key);
  if (!object) return null;
  return { name: meta.name, type: meta.type, bytes: object.arrayBuffer(), size: meta.size };
}

export async function handleUploadsApi(request, env, url, user, authStub) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/uploads" && method === "GET") {
    return json({ uploads: await authStub.listUploads(user.id) });
  }

  if (path === "/api/uploads" && method === "POST") {
    if ((await authStub.listUploads(user.id)).length >= 30) return fail(429, "This account has reached its upload limit (30 files). Delete a file and try again.");
    let form;
    try {
      form = await request.formData();
    } catch {
      return fail(400, "Send the file as multipart form data.");
    }
    const file = form.get("file");
    if (!(file instanceof Blob) || !file.size) return fail(422, "Choose a file to upload.");
    if (file.size > MAX_UPLOAD_BYTES) return fail(413, "Please keep uploads under 12 MB.");
    const name = clean(file.name || "upload", 120) || "upload";
    const safe = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "upload";
    const id = crypto.randomUUID();
    const key = `users/${user.id}/uploads/${id}/${safe}`;
    const type = clean(file.type || "application/octet-stream", 120);
    const bytes = await file.arrayBuffer();
    await env.BUCKET.put(key, bytes, { httpMetadata: { contentType: type } });
    const createdAt = Date.now();
    await authStub.addUpload({ id, userId: user.id, key, name, size: bytes.byteLength, type, createdAt });
    return json({ upload: { id, name, size: bytes.byteLength, type, createdAt } }, 201);
  }

  const match = /^\/api\/uploads\/([^/]+)$/.exec(path);
  if (match) {
    const id = decodeURIComponent(match[1]);
    if (method === "GET" || method === "HEAD") {
      const meta = await authStub.getUpload(user.id, id);
      if (!meta) return fail(404, "File not found.");
      const object = await env.BUCKET.get(meta.key);
      if (!object) return fail(404, "File not found.");
      return new Response(method === "HEAD" ? null : object.body, {
        status: 200,
        headers: {
          "Content-Type": meta.type || "application/octet-stream",
          "Content-Length": String(object.size),
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (method === "DELETE") {
      const meta = await authStub.deleteUpload(user.id, id);
      if (!meta) return fail(404, "File not found.");
      await env.BUCKET.delete(meta.key);
      return json({ ok: true });
    }
    return fail(405, "Method not allowed.");
  }
  return fail(404, "Not found.");
}

export async function handleCoworkApi(request, env, url, user, authStub, usageStub) {
  const path = url.pathname;
  const method = request.method;
  const aid = agentId(env);

  if (path === "/api/cowork/apps" && method === "GET") {
    const apps = await appStatuses(env, user.id, authStub, { refresh: url.searchParams.get("refresh") === "1" });
    return json({ apps, ready: Boolean(env.SARVAM_API_KEY) });
  }

  const appMatch = /^\/api\/cowork\/apps\/([^/]+)\/(connect|disconnect)$/.exec(path);
  if (appMatch) {
    const app = COWORK_APPS.find((item) => item.appId === decodeURIComponent(appMatch[1]));
    if (!app) return fail(404, "That app is not available.");
    if (appMatch[2] === "disconnect") {
      let removed = 0;
      const list = await managed(env, `/v1/end-users/${encodeURIComponent(user.id)}/credentials`);
      if (list.ok) {
        const data = await list.json();
        for (const credential of data.data || []) {
          if (!credentialMatchesApp(credential, app)) continue;
          const id = credentialId(credential);
          if (!id) continue;
          const deleted = await managed(env, `/v1/end-users/${encodeURIComponent(user.id)}/credentials/${encodeURIComponent(id)}`, { method: "DELETE" });
          if (deleted.ok || deleted.status === 404) removed += 1;
        }
      }
      if (env.SARVAM_API_KEY) {
        const found = await probeCoworkApps(env, user.id, [app]);
        const stillConnected = found[app.appId];
        if (stillConnected === true) {
          await updateCoworkState(authStub, user.id, (state) => {
            state.apps[app.appId] = true;
            delete state.pending[app.appId];
            state.lastProbeAt = Date.now();
          });
          return json({
            ok: true,
            disconnected: false,
            connected: true,
            removed,
            detail: `${app.name} is still connected. Remove Drishya's access in ${app.name}'s account settings to revoke it.`,
          });
        }
        if (stillConnected === false) {
          await updateCoworkState(authStub, user.id, (state) => {
            state.apps[app.appId] = false;
            delete state.pending[app.appId];
            state.lastProbeAt = Date.now();
          });
          return json({ ok: true, disconnected: true, connected: false, removed });
        }
      }
      if (removed) {
        await updateCoworkState(authStub, user.id, (state) => {
          state.apps[app.appId] = false;
          delete state.pending[app.appId];
          state.lastProbeAt = Date.now();
        });
        return json({ ok: true, disconnected: true, connected: false, removed });
      }
      return fail(502, "Could not confirm that the app was disconnected. Please try again.");
    }

    if (!env.SARVAM_API_KEY) return fail(500, "Drishya Co-work is not configured with a Sarvam API key.");
    const cached = await readCoworkState(authStub, user.id);
    if (cached.apps[app.appId] === true) {
      return json({ ok: true, connected: true, authUrl: null, appId: app.appId, slug: app.slug });
    }
    let sessionId;
    try {
      sessionId = await createSession(env, user.id, `Connect ${app.name}`);
    } catch (error) {
      return fail(502, error.message);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 28_000);
    try {
      const response = await managed(env, "/v1/responses", {
        method: "POST",
        signal: controller.signal,
        body: {
          id: sessionId,
          agentId: aid,
          message: {
            id: crypto.randomUUID(),
            role: "user",
            parts: [
              {
                type: "text",
                text: `I want to connect ${app.name}. Please call request_authorization for the "${app.slug}" integration so I can sign in. Do not do any other work.`,
              },
            ],
          },
        },
      });
      if (!response.ok) return fail(502, await errorText(response));
      const auth = await waitForAuth(response);
      if (auth?.connected) {
        await updateCoworkState(authStub, user.id, (state) => {
          state.apps[app.appId] = true;
          delete state.pending[app.appId];
          state.lastProbeAt = Date.now();
        });
        return json({ ok: true, connected: true, authUrl: null, appId: app.appId, slug: app.slug });
      }
      if (!auth?.authUrl) return fail(502, `${app.name} did not return a sign-in link. Please try again.`);
      const pendingMs = auth.expiresIn > 0 ? Math.min(auth.expiresIn, 900) * 1000 : PENDING_CONNECTION_MS;
      await updateCoworkState(authStub, user.id, (state) => {
        state.pending[app.appId] = Date.now() + pendingMs;
      });
      return json({ ok: true, connected: false, authUrl: auth.authUrl, expiresIn: auth.expiresIn || undefined, appId: app.appId, slug: app.slug, sessionId });
    } catch (error) {
      return fail(502, error.name === "AbortError" ? "The sign-in link took too long. Please try again." : clean(error.message, 240));
    } finally {
      clearTimeout(timer);
    }
  }

  if (path === "/api/cowork/run" && method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, "Send a JSON body.");
    }
    const message = String(body.message ?? "").trim();
    const contextText = contextPart(body.context);
    if (!message && !contextText) return fail(422, "Add a message or some Drishya context.");
    if (!env.SARVAM_API_KEY) return fail(500, "Drishya Co-work is not configured with a Sarvam API key.");

    const reserved = await usageStub.live({ who: user.id, cost: 2 });
    if (!reserved.ok) {
      if (reserved.reason === "credits") return fail(402, "The API usage limit set for abuse protection has been reached. Please try again later.", "usage_limit");
      if (reserved.reason === "live_rate") return fail(429, "Too many Co-work runs. Please wait a few minutes and try again.", "rate_limit");
      return fail(429, "The site has reached today's usage cap. Please try again tomorrow.", "global_limit");
    }

    let sessionId = typeof body.sessionId === "string" && (await sessionOwned(env, user.id, body.sessionId)) ? body.sessionId : null;
    let created = false;
    try {
      if (!sessionId) {
        sessionId = await createSession(env, user.id, body.context?.title || "Drishya Co-work");
        created = true;
      }
    } catch (error) {
      await usageStub.refund({ cost: 2 });
      return fail(502, error.message);
    }

    const parts = [];
    const uploadIds = Array.isArray(body.uploadIds) ? body.uploadIds.slice(0, 6) : [];
    for (const uploadId of uploadIds) {
      if (typeof uploadId !== "string") continue;
      const file = await getUploadFile(env, authStub, user.id, uploadId);
      if (!file) {
        if (created) await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
        await usageStub.refund({ cost: 2 });
        return fail(404, "One of the attached files is no longer available.");
      }
      try {
        parts.push(await attachFile(env, sessionId, file));
      } catch (error) {
        if (created) await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
        await usageStub.refund({ cost: 2 });
        return fail(422, `Could not attach ${file.name}: ${clean(error.message, 180)}`, "attachment");
      }
    }
    const prompt = [SOURCE_SCOPE_NOTE, message, contextText].filter(Boolean).join("\n\n");
    parts.unshift({ type: "text", text: prompt });

    const runId = crypto.randomUUID();
    const abortController = new AbortController();
    let upstream;
    try {
      upstream = await managed(env, "/v1/responses", {
        method: "POST",
        signal: abortController.signal,
        body: {
          id: sessionId,
          agentId: aid,
          message: { id: crypto.randomUUID(), role: "user", parts },
        },
      });
    } catch (error) {
      if (created) await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
      await usageStub.refund({ cost: 2 });
      return fail(502, clean(error.message, 240), failCodeForStatus(502, "network"));
    }
    if (!upstream.ok) {
      if (created) await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
      await usageStub.refund({ cost: 2 });
      return fail(502, await errorText(upstream), failCodeForStatus(upstream.status));
    }
    return streamFrom(upstream, {
      sessionId,
      runId,
      created,
      abortController,
      userId: user.id,
      onEvent: authEventTracker(authStub, user.id),
      onState: (patch) => setRunState(authStub, user.id, sessionId, patch),
    });
  }

  const cancelMatch = /^\/api\/cowork\/sessions\/([^/]+)\/cancel$/.exec(path);
  if (cancelMatch && method === "POST") {
    const sessionId = decodeURIComponent(cancelMatch[1]);
    if (!(await sessionOwned(env, user.id, sessionId))) return fail(403, "That Co-work session does not belong to this account.", "auth");
    let body = {};
    try {
      body = await request.json();
    } catch {}
    const requestedRunId = body.runId ? String(body.runId) : "";
    let cancelled = false;
    const flight = activeRunFlights.get(sessionId);
    if (flight && (!requestedRunId || flight.runId === requestedRunId)) {
      flight.cancelled = true;
      try {
        flight.controller?.abort();
        cancelled = true;
      } catch {}
    }
    await setRunState(authStub, user.id, sessionId, {
      runId: requestedRunId || flight?.runId || "",
      status: "cancelled",
      cancelled: true,
    });
    return json({ ok: true, cancelled });
  }

  const stateMatch = /^\/api\/cowork\/sessions\/([^/]+)\/state$/.exec(path);
  if (stateMatch && method === "GET") {
    const sessionId = decodeURIComponent(stateMatch[1]);
    if (!(await sessionOwned(env, user.id, sessionId))) return fail(403, "That Co-work session does not belong to this account.", "auth");
    const coworkState = await readCoworkState(authStub, user.id);
    const savedRun = coworkState.runs?.[sessionId] || null;
    let convPayload = {};
    let messages = [];
    let activeResponseId = savedRun?.activeResponseId || null;
    try {
      const convRes = await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`);
      if (convRes.ok) {
        convPayload = await convRes.json().catch(() => ({}));
        activeResponseId = activeResponseId || convPayload.activeResponseId || convPayload.active_response_id || null;
        messages = normalizeHistoryMessages(convPayload);
      }
      if (!messages.length) {
        const msgRes = await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}/messages`);
        if (msgRes.ok) {
          const msgPayload = await msgRes.json().catch(() => ({}));
          messages = normalizeHistoryMessages(msgPayload);
        }
      }
    } catch {}
    let pendingApproval = null;
    try {
      const appRes = await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}/approvals`);
      if (appRes.ok) {
        const appPayload = await appRes.json().catch(() => ({}));
        pendingApproval = normalizePendingApproval(appPayload.data || appPayload.approvals || [], sessionId);
      }
    } catch {}
    const activeStatuses = new Set(["submitting", "thinking", "streaming", "tool_running", "awaiting_approval", "awaiting_clarify", "awaiting_connection"]);
    const activeRun =
      savedRun && (activeStatuses.has(savedRun.status) || activeRunFlights.has(sessionId))
        ? {
            runId: savedRun.runId || activeRunFlights.get(sessionId)?.runId || "",
            status: savedRun.status,
            activeResponseId,
            lastSeq: savedRun.lastSeq || 0,
          }
        : null;
    return json({ sessionId, activeRun, messages, pendingApproval });
  }

  const streamMatch = /^\/api\/cowork\/sessions\/([^/]+)\/stream$/.exec(path);
  if (streamMatch && method === "GET") {
    const sessionId = decodeURIComponent(streamMatch[1]);
    if (!(await sessionOwned(env, user.id, sessionId))) return fail(403, "That Co-work session does not belong to this account.", "auth");
    const coworkState = await readCoworkState(authStub, user.id);
    const savedRun = coworkState.runs?.[sessionId] || null;
    const requestedRunId = url.searchParams.get("runId") || savedRun?.runId || crypto.randomUUID();
    const afterParam = Number(url.searchParams.get("after") || request.headers.get("Last-Event-ID") || 0) || 0;
    const activeResponseId = savedRun?.activeResponseId || activeRunFlights.get(sessionId)?.activeResponseId || null;

    if (savedRun && savedRun.status === "cancelled") {
      return syntheticSse([{ type: "run.queued", sessionId, created: false }, { type: "run.cancelled" }], requestedRunId);
    }
    if (savedRun && savedRun.status === "completed") {
      return syntheticSse([{ type: "run.queued", sessionId, created: false }, { type: "run.completed", finishReason: "stop" }], requestedRunId);
    }
    if (!activeResponseId) {
      return fail(404, "No active run is available to reconnect.", "conflict");
    }
    const headers = {};
    if (afterParam > 0) headers["Last-Event-ID"] = String(afterParam);
    const abortController = new AbortController();
    let upstream;
    try {
      upstream = await managed(
        env,
        `/v1/conversations/${encodeURIComponent(sessionId)}/stream?activeResponseId=${encodeURIComponent(activeResponseId)}`,
        { headers, signal: abortController.signal },
      );
    } catch (error) {
      return fail(502, clean(error.message, 240), "network");
    }
    if (!upstream.ok) return fail(upstream.status === 404 ? 404 : 502, await errorText(upstream), upstream.status === 404 ? "conflict" : "provider");
    return streamFrom(upstream, {
      sessionId,
      runId: requestedRunId,
      created: false,
      afterSeq: afterParam,
      initialResponseId: activeResponseId,
      abortController,
      userId: user.id,
      onEvent: authEventTracker(authStub, user.id),
      onState: (patch) => setRunState(authStub, user.id, sessionId, patch),
    });
  }

  if (path === "/api/cowork/approvals" && method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, "Send a JSON body.");
    }
    if (!(await sessionOwned(env, user.id, body.sessionId))) return fail(403, "That Co-work session does not belong to this account.");
    const decisions = Array.isArray(body.decisions) ? body.decisions : [];
    if (!decisions.length) return fail(422, "No approval decisions were sent.");
    let continuationResponseId = null;
    const results = [];
    let pending = null;
    const pendingApprovals = async () => {
      if (pending) return pending;
      pending = [];
      const listed = await managed(env, `/v1/conversations/${encodeURIComponent(body.sessionId)}/approvals`);
      if (listed.ok) {
        const data = await listed.json().catch(() => ({}));
        pending = Array.isArray(data.data) ? data.data : [];
      }
      return pending;
    };
    for (const item of decisions.slice(0, 10)) {
      const payload = { decision: item.decision === "approve" ? "approve" : item.decision === "edit" ? "edit" : "deny" };
      if (payload.decision === "edit" && item.arguments) payload.arguments = item.arguments;
      const candidates = [item.approvalId, item.id, item.requestId].filter(Boolean).map(String);
      if (!candidates.length) continue;
      let approvalId = candidates[0];
      let response = await managed(env, `/v1/approvals/${encodeURIComponent(approvalId)}`, { method: "POST", body: payload });
      if (response.status === 404 || response.status === 400) {
        // Some stream events carry the grouped request id; resolve it to a held call.
        const list = await pendingApprovals();
        const requestKeys = new Set(candidates);
        const match =
          list.find((approval) => requestKeys.has(String(approval.id || "")) && approval.status !== "pending") ||
          list.find((approval) => requestKeys.has(String(approval.id || "")) || requestKeys.has(String(approval.requestId || approval.request_id || "")) || requestKeys.has(String(approval.approvalId || approval.approval_id || "")));
        if (match?.id && !candidates.includes(String(match.id))) {
          approvalId = String(match.id);
          response = await managed(env, `/v1/approvals/${encodeURIComponent(approvalId)}`, { method: "POST", body: payload });
        }
      }
      if (!response.ok) {
        results.push({ approvalId, ok: false, detail: await errorText(response) });
        continue;
      }
      const data = await response.json().catch(() => ({}));
      continuationResponseId =
        data.continuationResponseId || data.continuation_response_id || data.continuationTurnId || data.continuation_turn_id || continuationResponseId;
      results.push({ approvalId, ok: true });
    }
    return json({ results, continuationResponseId });
  }

  if (path === "/api/cowork/continue" && method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, "Send a JSON body.");
    }
    if (!(await sessionOwned(env, user.id, body.sessionId))) return fail(403, "That Co-work session does not belong to this account.");
    if (!body.responseId) return fail(422, "No continuation was requested.");
    const headers = {};
    if (body.lastEventId) headers["Last-Event-ID"] = body.lastEventId;
    const abortController = new AbortController();
    const upstream = await managed(
      env,
      `/v1/conversations/${encodeURIComponent(body.sessionId)}/stream?activeResponseId=${encodeURIComponent(body.responseId)}`,
      { headers, signal: abortController.signal },
    );
    if (!upstream.ok) return fail(502, await errorText(upstream), failCodeForStatus(upstream.status));
    return streamFrom(upstream, {
      sessionId: body.sessionId,
      runId: crypto.randomUUID(),
      created: false,
      initialResponseId: String(body.responseId),
      abortController,
      userId: user.id,
      onEvent: authEventTracker(authStub, user.id),
      onState: (patch) => setRunState(authStub, user.id, body.sessionId, patch),
    });
  }

  if (path === "/api/cowork/clarify" && method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, "Send a JSON body.");
    }
    if (!(await sessionOwned(env, user.id, body.sessionId))) return fail(403, "That Co-work session does not belong to this account.");
    if (!body.requestId || !body.answers) return fail(422, "Answer the Co-work question first.");
    const abortController = new AbortController();
    const upstream = await managed(env, `/v1/conversations/${encodeURIComponent(body.sessionId)}/clarify`, {
      method: "POST",
      signal: abortController.signal,
      body: { requestId: body.requestId, answers: body.answers },
    });
    if (!upstream.ok) return fail(502, await errorText(upstream), failCodeForStatus(upstream.status));
    return streamFrom(upstream, {
      sessionId: body.sessionId,
      runId: crypto.randomUUID(),
      created: false,
      abortController,
      userId: user.id,
      onEvent: authEventTracker(authStub, user.id),
      onState: (patch) => setRunState(authStub, user.id, body.sessionId, patch),
    });
  }

  const downloadMatch = /^\/api\/cowork\/sessions\/([^/]+)\/artifacts\/([^/]+)\/download$/.exec(path);
  if (downloadMatch) {
    const sessionId = decodeURIComponent(downloadMatch[1]);
    const artifactId = decodeURIComponent(downloadMatch[2]);
    if (!(await sessionOwned(env, user.id, sessionId))) return fail(403, "That Co-work session does not belong to this account.");
    const link = await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/download-url`);
    if (!link.ok) return fail(502, await errorText(link));
    const data = await link.json();
    const signedUrl = data.downloadUrl || data.url;
    if (!signedUrl || typeof signedUrl !== "string") return fail(502, "No download link was returned.");
    let filename = url.searchParams.get("filename") || data.filename || data.originalName || data.original_name || "drishya-artifact";
    try {
      filename = new URL(signedUrl).searchParams.get("filename") || filename;
    } catch {}
    const file = await fetch(signedUrl);
    if (!file.ok) return fail(502, `The artifact download failed (${file.status}).`);
    const headers = new Headers();
    headers.set("Content-Type", file.headers.get("content-type") || "application/octet-stream");
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    const name = clean(filename, 120);
    headers.set("Content-Disposition", `attachment; filename="${name.replace(/["\\]/g, "")}"`);
    return new Response(file.body, { status: 200, headers });
  }

  return fail(404, "Not found.");
}
