export const MANAGED_BASE = "https://chat.sarvamclaw.sarvam.ai";
export const DEFAULT_AGENT_ID = "01MAXBN6HRPTD5AJ27XKC4MRX0";
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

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

async function appStatuses(env, userId) {
  const list = [];
  try {
    const response = await managed(env, `/v1/end-users/${encodeURIComponent(userId)}/credentials`);
    if (response.ok) {
      const data = await response.json();
      list.push(...(Array.isArray(data.data) ? data.data : []));
    }
  } catch {}
  return COWORK_APPS.map((app) => ({
    appId: app.appId,
    slug: app.slug,
    name: app.name,
    blurb: app.blurb,
    connected: list.some((credential) => credentialMatchesApp(credential, app)),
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

function streamFrom(upstream, prelude = null) {
  const encoder = new TextEncoder();
  const reader = upstream.body.getReader();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        if (prelude) controller.enqueue(encoder.encode(`data: ${JSON.stringify(prelude)}\n\n`));
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
        controller.close();
      } catch (error) {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", errorText: clean(error.message, 200) })}\n\n`));
        } catch {}
        controller.close();
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function waitForAuthUrl(response, timeoutMs = 25_000) {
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
        for (const line of part.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (!raw || raw === "[DONE]") continue;
          let event;
          try {
            event = JSON.parse(raw);
          } catch {
            continue;
          }
          if (event.type === "data-auth-request" && event.data?.authUrl) return event.data.authUrl;
          if (event.type === "tool-output-available" && event.output?.auth_url) return event.output.auth_url;
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return null;
}

async function attachFile(env, sessionId, upload) {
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

function contextPart(context) {
  if (!context || typeof context !== "object") return "";
  const lines = ["Context supplied by Drishya (use it faithfully):"];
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
  if (context.text) lines.push("Full text:", clean(context.text, 7000));
  return lines.join("\n").slice(0, 12_000);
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
    const apps = await appStatuses(env, user.id);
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
      return json({ ok: true, disconnected: true, removed });
    }

    if (!env.SARVAM_API_KEY) return fail(500, "Drishya Co-work is not configured with a Sarvam API key.");
    const statuses = await appStatuses(env, user.id);
    if (statuses.find((item) => item.appId === app.appId)?.connected) {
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
      const authUrl = await waitForAuthUrl(response);
      if (!authUrl) return fail(502, `${app.name} did not return a sign-in link. Please try again.`);
      return json({ ok: true, connected: false, authUrl, appId: app.appId, slug: app.slug, sessionId });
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
    const message = String(body.message ?? "").trim().slice(0, 12_000);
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
        return fail(422, `Could not attach ${file.name}: ${clean(error.message, 180)}`);
      }
    }
    const prompt = [message, contextText].filter(Boolean).join("\n\n");
    parts.unshift({ type: "text", text: prompt });

    let upstream;
    try {
      upstream = await managed(env, "/v1/responses", {
        method: "POST",
        body: {
          id: sessionId,
          agentId: aid,
          message: { id: crypto.randomUUID(), role: "user", parts },
        },
      });
    } catch (error) {
      if (created) await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
      await usageStub.refund({ cost: 2 });
      return fail(502, clean(error.message, 240));
    }
    if (!upstream.ok) {
      if (created) await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
      await usageStub.refund({ cost: 2 });
      return fail(502, await errorText(upstream));
    }
    return streamFrom(upstream, { type: "data-session", data: { sessionId, created } });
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
    const upstream = await managed(
      env,
      `/v1/conversations/${encodeURIComponent(body.sessionId)}/stream?activeResponseId=${encodeURIComponent(body.responseId)}`,
      { headers },
    );
    if (!upstream.ok) return fail(502, await errorText(upstream));
    return streamFrom(upstream);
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
    const upstream = await managed(env, `/v1/conversations/${encodeURIComponent(body.sessionId)}/clarify`, {
      method: "POST",
      body: { requestId: body.requestId, answers: body.answers },
    });
    if (!upstream.ok) return fail(502, await errorText(upstream));
    return streamFrom(upstream);
  }

  const downloadMatch = /^\/api\/cowork\/sessions\/([^/]+)\/artifacts\/([^/]+)\/download$/.exec(path);
  if (downloadMatch) {
    const sessionId = decodeURIComponent(downloadMatch[1]);
    const artifactId = decodeURIComponent(downloadMatch[2]);
    if (!(await sessionOwned(env, user.id, sessionId))) return fail(403, "That Co-work session does not belong to this account.");
    const link = await managed(env, `/v1/conversations/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/download-url`);
    if (!link.ok) return fail(502, await errorText(link));
    const data = await link.json();
    const url = data.downloadUrl || data.url;
    if (!url) return fail(502, "No download link was returned.");
    const file = await fetch(url);
    if (!file.ok) return fail(502, `The artifact download failed (${file.status}).`);
    const headers = new Headers();
    headers.set("Content-Type", file.headers.get("content-type") || "application/octet-stream");
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    const name = clean(url.searchParams.get("filename") || data.filename || data.originalName || "drishya-artifact", 120);
    headers.set("Content-Disposition", `attachment; filename="${name.replace(/["\\]/g, "")}"`);
    return new Response(file.body, { status: 200, headers });
  }

  return fail(404, "Not found.");
}
