/**
 * Network and SSE client for Drishya Co-work.
 * Owns AbortControllers, parses normalized SSE frames, and maps errors cleanly.
 */

const enc = (value) => encodeURIComponent(String(value));

const NORMALIZED_TYPES = new Set([
  "run.queued",
  "run.thinking",
  "text-delta",
  "tool_start",
  "tool_result",
  "awaiting_user_approval",
  "approval_closed",
  "awaiting_user_input",
  "awaiting_connection",
  "artifact_ready",
  "run.limit_reached",
  "run.completed",
  "run.failed",
  "run.cancelled",
]);

const DEFAULT_PING_TIMEOUT_MS = 45_000;

export function mapHttpError(status, detail, code) {
  const cleanDetail = String(detail || "").trim();
  if (status === 401) {
    return {
      status,
      code: "auth",
      message: "Sign in to use Drishya Co-work.",
      retryable: false,
    };
  }
  if (status === 402 || code === "usage_limit") {
    return {
      status,
      code: "usage_limit",
      message: "Drishya Co-work has reached today's AI limit. Try again later.",
      retryable: false,
    };
  }
  if (status === 429 && code === "global_limit") {
    return {
      status,
      code: "global_limit",
      message: "Drishya has reached today's usage cap. Try again tomorrow.",
      retryable: false,
    };
  }
  if (status === 429 || code === "rate_limit") {
    return {
      status,
      code: "rate_limit",
      message: "Too many runs. Wait a minute and try again.",
      retryable: true,
    };
  }
  if (status === 422 || status === 404 || status === 400) {
    return {
      status,
      code: code || "attachment",
      message: cleanDetail || `Request failed (${status}).`,
      retryable: false,
    };
  }
  return {
    status,
    code: code || "provider",
    message: cleanDetail || "Connection lost. Your message wasn't sent.",
    retryable: true,
  };
}

export async function readJson(response) {
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { detail: text };
  }
  if (!response.ok) {
    const mapped = mapHttpError(response.status, data.detail || data.message, data.code);
    const error = new Error(mapped.message);
    error.status = mapped.status;
    error.code = mapped.code;
    error.retryable = mapped.retryable;
    throw error;
  }
  return data;
}

export function artifactUrl(sessionId, artifactId, filename) {
  const params = filename ? `?filename=${enc(filename)}` : "";
  return `/api/cowork/sessions/${enc(sessionId)}/artifacts/${enc(artifactId)}/download${params}`;
}

export function createCoworkApi({ fetchImpl = (...args) => fetch(...args), pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS } = {}) {
  let activeStreamController = null;
  let activeUploadController = null;

  function abortStream() {
    if (activeStreamController) {
      try {
        activeStreamController.abort();
      } catch {}
      activeStreamController = null;
    }
  }

  function abortUpload() {
    if (activeUploadController) {
      try {
        activeUploadController.abort();
      } catch {}
      activeUploadController = null;
    }
  }

  async function consumeSse(response, { onEvent, onEof, signal }) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawTerminal = false;
    let idleTimer = null;
    let timedOut = false;

    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (pingTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          timedOut = true;
          reader.cancel().catch(() => {});
        }, pingTimeoutMs);
      }
    };

    try {
      resetIdleTimer();
      while (true) {
        if (signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith(":")) continue; // keepalive comment
            if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (!dataLines.length) continue;
          const raw = dataLines.join("\n").trim();
          if (!raw || raw === "[DONE]") continue;
          let event;
          try {
            event = JSON.parse(raw);
          } catch {
            continue;
          }
          if (!event || !NORMALIZED_TYPES.has(event.type)) continue;
          if (!event.runId || !(Number(event.seq) > 0)) continue;
          if (event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled" || event.type === "run.limit_reached") {
            sawTerminal = true;
          }
          if (onEvent) onEvent(event);
        }
      }
      if (!signal?.aborted && !sawTerminal) {
        if (onEof) onEof({ timedOut });
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") return;
      if (onEof) onEof({ error, timedOut });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      reader.cancel().catch(() => {});
    }
  }

  async function openSse(url, init, { onEvent, onEof }) {
    abortStream();
    const controller = new AbortController();
    activeStreamController = controller;
    let response;
    try {
      response = await fetchImpl(url, { ...init, credentials: "same-origin", signal: controller.signal });
    } catch (error) {
      if (activeStreamController === controller) activeStreamController = null;
      if (error?.name === "AbortError") return { aborted: true };
      const err = new Error("Connection lost. Your message wasn't sent.");
      err.code = "network";
      err.retryable = true;
      throw err;
    }
    if (!response.ok) {
      if (activeStreamController === controller) activeStreamController = null;
      await readJson(response);
    }
    const headerRunId = response.headers?.get?.("X-Cowork-Run-Id") || null;
    const promise = consumeSse(response, { onEvent, onEof, signal: controller.signal }).finally(() => {
      if (activeStreamController === controller) activeStreamController = null;
    });
    return { runId: headerRunId, done: promise, abort: () => controller.abort() };
  }

  return {
    abortStream,
    abortUpload,
    artifactUrl,

    run({ sessionId, message, context, uploadIds }, handlers) {
      return openSse(
        "/api/cowork/run",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, message, context, uploadIds }),
        },
        handlers,
      );
    },

    continueRun({ sessionId, responseId, lastEventId }, handlers) {
      return openSse(
        "/api/cowork/continue",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, responseId, lastEventId }),
        },
        handlers,
      );
    },

    clarify({ sessionId, requestId, answers }, handlers) {
      return openSse(
        "/api/cowork/clarify",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, requestId, answers }),
        },
        handlers,
      );
    },

    resumeRun({ sessionId, runId, after = 0 }, handlers) {
      const qs = new URLSearchParams();
      if (runId) qs.set("runId", runId);
      if (after > 0) qs.set("after", String(after));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return openSse(`/api/cowork/sessions/${enc(sessionId)}/stream${suffix}`, { method: "GET" }, handlers);
    },

    async cancelRun(sessionId, runId) {
      abortStream();
      if (!sessionId) return { ok: true, cancelled: false };
      const response = await fetchImpl(`/api/cowork/sessions/${enc(sessionId)}/cancel`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      return readJson(response);
    },

    async loadState(sessionId) {
      const response = await fetchImpl(`/api/cowork/sessions/${enc(sessionId)}/state`, {
        credentials: "same-origin",
      });
      return readJson(response);
    },

    async approve(sessionId, decisions) {
      const response = await fetchImpl("/api/cowork/approvals", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, decisions }),
      });
      return readJson(response);
    },

    async apps(refresh = false) {
      const response = await fetchImpl(`/api/cowork/apps${refresh ? "?refresh=1" : ""}`, {
        credentials: "same-origin",
      });
      return readJson(response);
    },

    async connectApp(appId) {
      const response = await fetchImpl(`/api/cowork/apps/${enc(appId)}/connect`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return readJson(response);
    },

    async disconnectApp(appId) {
      const response = await fetchImpl(`/api/cowork/apps/${enc(appId)}/disconnect`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      return readJson(response);
    },

    async uploads() {
      const response = await fetchImpl("/api/uploads", { credentials: "same-origin" });
      return readJson(response);
    },

    async uploadFile(file) {
      abortUpload();
      const controller = new AbortController();
      activeUploadController = controller;
      const form = new FormData();
      form.append("file", file, file.name);
      try {
        const response = await fetchImpl("/api/uploads", {
          method: "POST",
          credentials: "same-origin",
          body: form,
          signal: controller.signal,
        });
        return await readJson(response);
      } finally {
        if (activeUploadController === controller) activeUploadController = null;
      }
    },

    async deleteUpload(id) {
      const response = await fetchImpl(`/api/uploads/${enc(id)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      return readJson(response);
    },
  };
}
