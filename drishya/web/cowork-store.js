/**
 * Pure finite state machine for Drishya Co-work.
 * No DOM and no network access so every transition and guard is unit-testable.
 */

export const STATES = Object.freeze({
  BOOT: "boot",
  SIGNED_OUT: "signed_out",
  IDLE: "idle",
  SUBMITTING: "submitting",
  THINKING: "thinking",
  STREAMING: "streaming",
  TOOL_RUNNING: "tool_running",
  AWAITING_APPROVAL: "awaiting_approval",
  AWAITING_CLARIFY: "awaiting_clarify",
  AWAITING_CONNECTION: "awaiting_connection",
  PAUSED_LIMIT: "paused_limit",
  CANCELLING: "cancelling",
  INTERRUPTED: "interrupted",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
});

export const RESTING_STATES = new Set([STATES.IDLE, STATES.COMPLETED, STATES.FAILED, STATES.CANCELLED]);

export const BLOCKING_STATES = new Set([
  STATES.AWAITING_APPROVAL,
  STATES.AWAITING_CLARIFY,
  STATES.AWAITING_CONNECTION,
  STATES.PAUSED_LIMIT,
]);

export const ACTIVE_STATES = new Set([
  STATES.SUBMITTING,
  STATES.THINKING,
  STATES.STREAMING,
  STATES.TOOL_RUNNING,
  STATES.CANCELLING,
  STATES.AWAITING_APPROVAL,
  STATES.AWAITING_CLARIFY,
  STATES.AWAITING_CONNECTION,
  STATES.PAUSED_LIMIT,
]);

export const MAX_AUTO_CONTINUES = 2;

export const DEFAULT_SUGGESTIONS = Object.freeze([
  {
    label: "Study notes",
    prompt: "Turn the attached files and Drishya page or lecture context into clear, accessible study notes in the same language as the source, with picture, table and formula descriptions preserved. Use only the course material.",
  },
  {
    label: "Practice quiz",
    prompt: "Make a short practice quiz with answers from the attached files and Drishya page or lecture context, in the same language as the source. Use only the course material.",
  },
  {
    label: "Revision plan",
    prompt: "Make a 7-day revision plan from the attached files and Drishya page or lecture context, in the same language as the source. Use only the course material.",
  },
  {
    label: "Full study pack",
    prompt: "Make an accessible study pack from the attached files and Drishya page or lecture context: study notes, a practice quiz with answers, a short revision plan, and an accessible pack checklist. Keep the same language as the source and use only the course material.",
  },
]);

export function isResting(status) {
  return RESTING_STATES.has(status);
}

export function isBlocking(status) {
  return BLOCKING_STATES.has(status);
}

export function isActive(status) {
  return ACTIVE_STATES.has(status);
}

export function canSubmit(state) {
  return isResting(state.status) && !state.loadingState;
}

export function canCancel(state) {
  return isActive(state.status) && state.status !== STATES.CANCELLING && !state.pendingCancel;
}

export function canNewChat(state) {
  return (isResting(state.status) || state.status === STATES.INTERRUPTED) && !state.loadingState;
}

export function contextCount(state) {
  const ctx = state.context ? 1 : 0;
  return ctx + (state.selectedUploads?.length || 0);
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec ? `${min}m ${sec}s` : `${min}m`;
}

export function summarizeRunActivity(turn) {
  const steps = (turn?.activity || []).filter((item) => item.kind === "tool").length;
  const approvals = (turn?.activity || []).filter((item) => item.kind === "approval").length;
  const parts = [];
  if (steps) parts.push(`${steps} ${steps === 1 ? "step" : "steps"}`);
  if (approvals) parts.push(`${approvals} ${approvals === 1 ? "approval" : "approvals"}`);
  const elapsed = turn?.durationMs ? formatDuration(turn.durationMs) : "";
  if (elapsed) parts.push(elapsed);
  return parts.length ? `Done · ${parts.join(" · ")}` : "Done";
}

export function statusCopy(state) {
  switch (state.status) {
    case STATES.SUBMITTING:
      return "Starting…";
    case STATES.THINKING:
      return "Thinking…";
    case STATES.TOOL_RUNNING:
      return state.activeToolLabel || `Using ${state.activeToolName || "a tool"}…`;
    case STATES.STREAMING:
      return "Working…";
    case STATES.AWAITING_APPROVAL:
      return "Waiting for your approval";
    case STATES.AWAITING_CLARIFY:
      return "Waiting for your answer";
    case STATES.AWAITING_CONNECTION: {
      const appName = state.pendingConnection?.displayName || "the app";
      return state.pendingConnection?.connected ? `${appName} connected` : `Connect ${appName} to continue`;
    }
    case STATES.PAUSED_LIMIT:
      return "Response reached the length limit";
    case STATES.CANCELLING:
      return "Stopping…";
    case STATES.INTERRUPTED:
      return "Connection lost";
    case STATES.COMPLETED: {
      const last = lastAssistantTurn(state);
      return summarizeRunActivity(last);
    }
    case STATES.FAILED:
      return "Couldn't finish";
    case STATES.CANCELLED:
      return "Stopped";
    default:
      return "";
  }
}

export function lastAssistantTurn(state) {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    if (state.messages[i].role === "assistant") return state.messages[i];
  }
  return null;
}

function makeInitialState() {
  return {
    status: STATES.BOOT,
    user: null,
    sessionId: null,
    loadingState: false,
    stateLoadError: null,
    activeRunId: null,
    activeResponseId: null,
    runToken: 0,
    lastSeq: 0,
    streamOpen: false,
    runStartedAt: null,
    runEndedAt: null,
    activeToolName: null,
    activeToolLabel: null,
    context: null,
    messages: [],
    draft: "",
    lastMessage: null,
    lastError: null,
    cancelConfirmed: true,
    pendingCancel: false,
    pendingApproval: null,
    pendingDecision: false,
    decidedRequestIds: [],
    pendingClarify: null,
    pendingClarifySubmit: false,
    pendingConnection: null,
    pendingContinue: false,
    autoContinues: 0,
    limitState: null,
    railOpen: false,
    drawerOpen: false,
    apps: [],
    appsLoaded: false,
    appsChecking: false,
    appsError: null,
    pendingAppId: null,
    appMessages: {},
    authLinkCard: null,
    uploads: [],
    uploadsLoaded: false,
    uploadsError: null,
    selectedUploads: [],
    pendingUpload: null,
    inFlightUploadIds: [],
    railAnnouncement: "",
  };
}

function updateLastAssistant(messages, mutate) {
  const next = messages.slice();
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].role === "assistant") {
      const updated = mutate({
        ...next[i],
        activity: Array.isArray(next[i].activity) ? next[i].activity.slice() : [],
        artifacts: Array.isArray(next[i].artifacts) ? next[i].artifacts.slice() : [],
      });
      next[i] = updated;
      return next;
    }
  }
  return next;
}

function ensureAssistantTurn(messages, runId, startedAt = Date.now()) {
  const last = messages[messages.length - 1];
  if (last && last.role === "assistant" && (!runId || last.runId === runId || last.pending)) {
    return messages;
  }
  return [
    ...messages,
    {
      id: `a-${runId || startedAt}-${messages.length}`,
      role: "assistant",
      runId: runId || null,
      text: "",
      activity: [],
      artifacts: [],
      status: "active",
      error: null,
      note: "",
      startedAt,
      durationMs: 0,
      pending: true,
      retrying: false,
      activityExpanded: false,
    },
  ];
}

function stampDuration(turn, now) {
  const durationMs = turn.startedAt ? Math.max(0, now - turn.startedAt) : turn.durationMs || 0;
  return { ...turn, durationMs, pending: false };
}

function makeTurnId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createStore(initialOverrides = {}) {
  let state = { ...makeInitialState(), ...initialOverrides };
  const listeners = new Set();

  const notify = () => {
    for (const listener of listeners) listener(state);
  };

  function reduce(curr, action) {
    if (!action || typeof action.type !== "string") return curr;
    const now = typeof action.now === "number" ? action.now : Date.now();

    switch (action.type) {
      case "BOOTED": {
        if (!action.user) {
          return {
            ...makeInitialState(),
            status: STATES.SIGNED_OUT,
            context: curr.context,
            drawerOpen: curr.drawerOpen,
          };
        }
        const sameUser = curr.user?.id === action.user.id;
        return {
          ...curr,
          user: action.user,
          status: sameUser && curr.status !== STATES.BOOT && curr.status !== STATES.SIGNED_OUT ? curr.status : STATES.IDLE,
          sessionId: action.sessionId !== undefined ? action.sessionId : sameUser ? curr.sessionId : null,
          loadingState: Boolean(action.loadingState),
          stateLoadError: null,
        };
      }

      case "SIGNED_OUT":
        return {
          ...makeInitialState(),
          status: STATES.SIGNED_OUT,
          runToken: curr.runToken + 1,
          context: curr.context,
          drawerOpen: curr.drawerOpen,
        };

      case "SET_DRAWER_OPEN":
        return { ...curr, drawerOpen: Boolean(action.open) };

      case "SET_RAIL_OPEN":
        return { ...curr, railOpen: Boolean(action.open) };

      case "SET_CONTEXT":
        return { ...curr, context: action.context ? { ...action.context } : null };

      case "CLEAR_CONTEXT":
        return { ...curr, context: null };

      case "SET_DRAFT":
        return { ...curr, draft: String(action.draft ?? "") };

      case "SET_SELECTED_UPLOADS": {
        const ids = Array.isArray(action.ids) ? [...new Set(action.ids.filter(Boolean).map(String))] : [];
        return { ...curr, selectedUploads: ids };
      }

      case "TOGGLE_UPLOAD": {
        const id = String(action.id || "");
        if (!id) return curr;
        const exists = curr.selectedUploads.includes(id);
        if (exists && isActive(curr.status) && curr.inFlightUploadIds.includes(id)) return curr;
        const next = exists ? curr.selectedUploads.filter((x) => x !== id) : [...curr.selectedUploads, id];
        return { ...curr, selectedUploads: next };
      }

      case "TOGGLE_ACTIVITY": {
        const id = action.messageId;
        return {
          ...curr,
          messages: curr.messages.map((m) => (m.id === id ? { ...m, activityExpanded: !m.activityExpanded } : m)),
        };
      }

      case "STATE_LOADING":
        return { ...curr, loadingState: true, stateLoadError: null };

      case "STATE_LOAD_FAILED":
        return {
          ...curr,
          loadingState: false,
          stateLoadError: action.message || "Couldn't load this chat.",
          status: isActive(curr.status) ? curr.status : STATES.IDLE,
        };

      case "STATE_LOADED": {
        const loadedMsgs = Array.isArray(action.messages)
          ? action.messages.map((m, idx) => ({
              id: m.id || `h-${idx}`,
              role: m.role === "user" ? "user" : "assistant",
              runId: null,
              text: String(m.text || ""),
              activity: Array.isArray(m.activity) ? m.activity : [],
              artifacts: Array.isArray(m.artifacts) ? m.artifacts : [],
              status: m.status || "done",
              error: null,
              note: "",
              startedAt: 0,
              durationMs: 0,
              pending: false,
              retrying: false,
              activityExpanded: false,
            }))
          : [];
        const activeRun = action.activeRun || null;
        const nextState = {
          ...curr,
          loadingState: false,
          stateLoadError: null,
          sessionId: action.sessionId || curr.sessionId,
          messages: loadedMsgs,
          pendingApproval: action.pendingApproval || null,
          pendingClarify: null,
          pendingConnection: null,
          limitState: null,
          lastError: null,
          pendingDecision: false,
          pendingClarifySubmit: false,
          pendingContinue: false,
          pendingCancel: false,
        };
        if (activeRun && activeRun.runId) {
          return {
            ...nextState,
            status: action.pendingApproval ? STATES.AWAITING_APPROVAL : STATES.INTERRUPTED,
            activeRunId: activeRun.runId,
            activeResponseId: activeRun.activeResponseId || null,
            lastSeq: Number(activeRun.lastSeq) || 0,
            streamOpen: false,
          };
        }
        return {
          ...nextState,
          status: action.pendingApproval ? STATES.AWAITING_APPROVAL : loadedMsgs.length ? STATES.COMPLETED : STATES.IDLE,
          activeRunId: null,
          activeResponseId: null,
          lastSeq: 0,
          streamOpen: false,
        };
      }

      case "NEW_CHAT": {
        if (!canNewChat(curr)) return curr;
        return {
          ...curr,
          status: STATES.IDLE,
          sessionId: null,
          loadingState: false,
          stateLoadError: null,
          activeRunId: null,
          activeResponseId: null,
          runToken: curr.runToken + 1,
          lastSeq: 0,
          streamOpen: false,
          runStartedAt: null,
          runEndedAt: null,
          activeToolName: null,
          activeToolLabel: null,
          messages: [],
          draft: "",
          lastMessage: null,
          lastError: null,
          cancelConfirmed: true,
          pendingCancel: false,
          pendingApproval: null,
          pendingDecision: false,
          decidedRequestIds: [],
          pendingClarify: null,
          pendingClarifySubmit: false,
          pendingConnection: null,
          pendingContinue: false,
          limitState: null,
          selectedUploads: [],
          inFlightUploadIds: [],
        };
      }

      case "SUBMIT": {
        if (!canSubmit(curr)) return curr;
        const rawText = String(action.message ?? "").trim();
        if (!rawText && !curr.context && !curr.selectedUploads.length) return curr;
        const displayUser = rawText || "Use the attached Drishya context and files.";
        const messageText = rawText || "Please use the attached Drishya context and files to help me.";
        const runToken = curr.runToken + 1;
        const userMsg = {
          id: makeTurnId("u"),
          role: "user",
          text: displayUser,
          artifacts: [],
          activity: [],
        };
        const assistantMsg = {
          id: makeTurnId("a"),
          role: "assistant",
          runId: null,
          text: "",
          activity: [],
          artifacts: [],
          status: "active",
          error: null,
          note: "",
          startedAt: now,
          durationMs: 0,
          pending: true,
          retrying: false,
          activityExpanded: false,
        };
        return {
          ...curr,
          status: STATES.SUBMITTING,
          runToken,
          activeRunId: null,
          activeResponseId: null,
          lastSeq: 0,
          streamOpen: false,
          runStartedAt: now,
          runEndedAt: null,
          activeToolName: null,
          activeToolLabel: null,
          draft: "",
          lastMessage: {
            text: messageText,
            displayText: displayUser,
            context: curr.context ? { ...curr.context } : null,
            uploadIds: curr.selectedUploads.slice(),
          },
          inFlightUploadIds: curr.selectedUploads.slice(),
          lastError: null,
          cancelConfirmed: true,
          pendingCancel: false,
          pendingApproval: null,
          pendingDecision: false,
          pendingClarify: null,
          pendingClarifySubmit: false,
          pendingConnection: null,
          pendingContinue: false,
          autoContinues: 0,
          limitState: null,
          messages: [...curr.messages, userMsg, assistantMsg],
        };
      }

      case "RETRY": {
        const canRetryConn =
          curr.status === STATES.AWAITING_CONNECTION &&
          Boolean(curr.pendingConnection?.connected) &&
          !curr.streamOpen;
        if (curr.status !== STATES.FAILED && !canRetryConn) return curr;
        if (!curr.lastMessage) return curr;
        const runToken = curr.runToken + 1;
        const markedMessages = updateLastAssistant(curr.messages, (turn) => ({
          ...turn,
          retrying: curr.status === STATES.FAILED,
          note: curr.status === STATES.FAILED ? "Retrying…" : turn.note,
          status: curr.status === STATES.FAILED ? "failed" : turn.status,
          pending: false,
        }));
        const freshAssistant = {
          id: makeTurnId("a"),
          role: "assistant",
          runId: null,
          text: "",
          activity: [],
          artifacts: [],
          status: "active",
          error: null,
          note: "",
          startedAt: now,
          durationMs: 0,
          pending: true,
          retrying: false,
          activityExpanded: false,
        };
        return {
          ...curr,
          status: STATES.SUBMITTING,
          runToken,
          activeRunId: null,
          activeResponseId: null,
          lastSeq: 0,
          streamOpen: false,
          runStartedAt: now,
          runEndedAt: null,
          activeToolName: null,
          activeToolLabel: null,
          lastError: null,
          cancelConfirmed: true,
          pendingCancel: false,
          pendingApproval: null,
          pendingDecision: false,
          pendingClarify: null,
          pendingClarifySubmit: false,
          pendingConnection: null,
          pendingContinue: false,
          autoContinues: 0,
          limitState: null,
          inFlightUploadIds: curr.lastMessage.uploadIds?.slice() || [],
          messages: [...markedMessages, freshAssistant],
        };
      }

      case "SUBMIT_FAILED": {
        if (action.runToken !== undefined && action.runToken !== curr.runToken) return curr;
        if (curr.status !== STATES.SUBMITTING && curr.status !== STATES.THINKING) return curr;
        const err = {
          code: action.code || "network",
          message: action.message || "Connection lost. Your message wasn't sent.",
          retryable: action.retryable !== false,
        };
        const msgs = updateLastAssistant(curr.messages, (turn) => ({
          ...stampDuration(turn, now),
          status: "failed",
          error: err,
        }));
        return {
          ...curr,
          status: STATES.FAILED,
          streamOpen: false,
          runEndedAt: now,
          lastError: err,
          draft: action.restoreDraft !== false && curr.lastMessage ? curr.lastMessage.displayText : curr.draft,
          inFlightUploadIds: [],
          messages: msgs,
        };
      }

      case "RUN_QUEUED": {
        if (action.runToken !== undefined && action.runToken !== curr.runToken) return curr;
        if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED || curr.status === STATES.SIGNED_OUT) {
          return curr;
        }
        const sessionId = action.sessionId || curr.sessionId;
        const runId = action.runId || curr.activeRunId;
        const isNewRunStream = Boolean(runId && curr.activeRunId && runId !== curr.activeRunId);
        const nextSeq = isNewRunStream ? Number(action.seq) || 0 : Math.max(curr.lastSeq, Number(action.seq) || 0);
        const msgs = updateLastAssistant(ensureAssistantTurn(curr.messages, runId, curr.runStartedAt || now), (turn) => ({
          ...turn,
          runId,
        }));
        return {
          ...curr,
          status: curr.status === STATES.SUBMITTING ? STATES.THINKING : curr.status,
          sessionId,
          activeRunId: runId,
          streamOpen: true,
          lastSeq: nextSeq,
          messages: msgs,
        };
      }

      case "EVENT": {
        const evt = action.event;
        if (!evt || typeof evt !== "object") return curr;
        if (action.runToken !== undefined && action.runToken !== curr.runToken) return curr;

        // Allow run.queued to establish activeRunId when submitting/reconnecting
        if (evt.type === "run.queued") {
          return reduce(curr, {
            type: "RUN_QUEUED",
            runToken: action.runToken,
            sessionId: evt.sessionId,
            runId: evt.runId,
            seq: evt.seq,
            now,
          });
        }

        // Strict runId and monotonic seq guards
        if (curr.activeRunId && evt.runId !== curr.activeRunId) return curr;
        const seq = Number(evt.seq) || 0;
        if (seq > 0 && seq <= curr.lastSeq) return curr;
        const nextSeq = seq > 0 ? seq : curr.lastSeq;

        if (curr.status === STATES.SIGNED_OUT || curr.status === STATES.IDLE) return curr;

        switch (evt.type) {
          case "run.thinking": {
            if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED) return { ...curr, lastSeq: nextSeq };
            if (isBlocking(curr.status)) return { ...curr, lastSeq: nextSeq };
            return { ...curr, status: STATES.THINKING, streamOpen: true, lastSeq: nextSeq };
          }

          case "text-delta": {
            if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED) return { ...curr, lastSeq: nextSeq };
            const delta = typeof evt.delta === "string" ? evt.delta : "";
            if (!delta) return { ...curr, lastSeq: nextSeq };
            const msgs = updateLastAssistant(ensureAssistantTurn(curr.messages, evt.runId, now), (turn) => ({
              ...turn,
              text: turn.text + delta,
            }));
            return {
              ...curr,
              status: STATES.STREAMING,
              streamOpen: true,
              lastSeq: nextSeq,
              activeToolLabel: null,
              messages: msgs,
            };
          }

          case "tool_start": {
            if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED) return { ...curr, lastSeq: nextSeq };
            const label = evt.label || `Using ${evt.toolName || "a tool"}`;
            const msgs = updateLastAssistant(ensureAssistantTurn(curr.messages, evt.runId, now), (turn) => ({
              ...turn,
              activity: [
                ...turn.activity,
                { kind: "tool", callId: evt.callId || "", toolName: evt.toolName || "tool", label, status: "running", summary: "" },
              ],
            }));
            return {
              ...curr,
              status: STATES.TOOL_RUNNING,
              activeToolName: evt.toolName || "tool",
              activeToolLabel: `${label}…`,
              streamOpen: true,
              lastSeq: nextSeq,
              messages: msgs,
            };
          }

          case "tool_result": {
            if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED) return { ...curr, lastSeq: nextSeq };
            const msgs = updateLastAssistant(ensureAssistantTurn(curr.messages, evt.runId, now), (turn) => {
              const activity = turn.activity.slice();
              const idx = evt.callId ? activity.findIndex((a) => a.kind === "tool" && a.callId === evt.callId) : -1;
              if (idx >= 0) {
                activity[idx] = { ...activity[idx], status: evt.ok ? "ok" : "error", summary: evt.summary || "" };
              } else {
                activity.push({
                  kind: "tool",
                  callId: evt.callId || "",
                  toolName: evt.toolName || "tool",
                  label: evt.toolName || "Step",
                  status: evt.ok ? "ok" : "error",
                  summary: evt.summary || "",
                });
              }
              return { ...turn, activity };
            });
            return {
              ...curr,
              status: isBlocking(curr.status) ? curr.status : STATES.THINKING,
              activeToolName: null,
              activeToolLabel: null,
              lastSeq: nextSeq,
              messages: msgs,
            };
          }

          case "awaiting_user_approval": {
            if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED) return { ...curr, lastSeq: nextSeq };
            const requestId = String(evt.requestId || "");
            if (requestId && curr.decidedRequestIds.includes(requestId)) return { ...curr, lastSeq: nextSeq };
            return {
              ...curr,
              status: STATES.AWAITING_APPROVAL,
              lastSeq: nextSeq,
              pendingDecision: false,
              pendingApproval: {
                requestId,
                calls: Array.isArray(evt.calls) ? evt.calls : [],
                error: null,
              },
            };
          }

          case "approval_closed": {
            const requestId = String(evt.requestId || "");
            if (!curr.pendingApproval || (requestId && curr.pendingApproval.requestId !== requestId)) {
              return { ...curr, lastSeq: nextSeq };
            }
            return {
              ...curr,
              lastSeq: nextSeq,
              pendingApproval: null,
              pendingDecision: false,
              status: curr.status === STATES.AWAITING_APPROVAL ? STATES.THINKING : curr.status,
            };
          }

          case "awaiting_user_input": {
            if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED) return { ...curr, lastSeq: nextSeq };
            return {
              ...curr,
              status: STATES.AWAITING_CLARIFY,
              lastSeq: nextSeq,
              pendingClarifySubmit: false,
              pendingClarify: {
                requestId: String(evt.requestId || ""),
                questions: Array.isArray(evt.questions) ? evt.questions : [],
                error: null,
              },
            };
          }

          case "awaiting_connection": {
            if (curr.status === STATES.CANCELLING || curr.status === STATES.CANCELLED) return { ...curr, lastSeq: nextSeq };
            return {
              ...curr,
              status: STATES.AWAITING_CONNECTION,
              lastSeq: nextSeq,
              pendingConnection: {
                app: evt.app || "",
                displayName: evt.displayName || "This app",
                authUrl: evt.authUrl || null,
                expiresIn: Number(evt.expiresIn) || 0,
                connected: evt.status === "connected",
                checking: false,
                error: null,
              },
            };
          }

          case "artifact_ready": {
            const artifact = {
              artifactId: evt.artifactId || "",
              filename: evt.filename || "drishya-artifact",
              mimeType: evt.mimeType || "application/octet-stream",
              caption: evt.caption || "",
            };
            const msgs = updateLastAssistant(ensureAssistantTurn(curr.messages, evt.runId, now), (turn) => ({
              ...turn,
              artifacts: turn.artifacts.some((a) => a.artifactId && a.artifactId === artifact.artifactId)
                ? turn.artifacts
                : [...turn.artifacts, artifact],
            }));
            return { ...curr, lastSeq: nextSeq, messages: msgs };
          }

          case "run.limit_reached": {
            const responseId = evt.responseId || curr.activeResponseId || null;
            return {
              ...curr,
              status: STATES.PAUSED_LIMIT,
              activeResponseId: responseId,
              lastSeq: nextSeq,
              streamOpen: false,
              pendingContinue: false,
              limitState: {
                responseId,
                finishReason: evt.finishReason || "length",
                error: null,
              },
              messages: updateLastAssistant(curr.messages, (turn) => ({
                ...turn,
                note: "",
              })),
            };
          }

          case "run.completed": {
            // Managed Agents closes the paused turn with `finish` right after
            // emitting an approval/clarify/connection request. Keep the card open!
            if (
              curr.status === STATES.AWAITING_APPROVAL ||
              curr.status === STATES.AWAITING_CLARIFY ||
              curr.status === STATES.AWAITING_CONNECTION
            ) {
              return {
                ...curr,
                streamOpen: false,
                lastSeq: nextSeq,
                activeToolName: null,
                activeToolLabel: null,
                pendingCancel: false,
                pendingContinue: false,
              };
            }
            const msgs = updateLastAssistant(ensureAssistantTurn(curr.messages, evt.runId, now), (turn) => ({
              ...stampDuration(turn, now),
              note: "",
              status: "done",
            }));
            return {
              ...curr,
              status: STATES.COMPLETED,
              streamOpen: false,
              lastSeq: nextSeq,
              runEndedAt: now,
              activeToolName: null,
              activeToolLabel: null,
              pendingCancel: false,
              pendingApproval: null,
              pendingClarify: null,
              pendingContinue: false,
              limitState: null,
              inFlightUploadIds: [],
              messages: msgs,
            };
          }

          case "run.failed": {
            if (curr.status === STATES.CANCELLING) {
              const msgs = updateLastAssistant(curr.messages, (turn) => ({
                ...stampDuration(turn, now),
                status: "cancelled",
                note: "Stopped.",
              }));
              return {
                ...curr,
                status: STATES.CANCELLED,
                streamOpen: false,
                lastSeq: nextSeq,
                runEndedAt: now,
                pendingCancel: false,
                inFlightUploadIds: [],
                messages: msgs,
              };
            }
            const err = {
              code: evt.code || "provider",
              message: evt.message || "Couldn't finish that run.",
              retryable: evt.retryable !== false,
            };
            const msgs = updateLastAssistant(ensureAssistantTurn(curr.messages, evt.runId, now), (turn) => ({
              ...stampDuration(turn, now),
              status: "failed",
              error: err,
            }));
            return {
              ...curr,
              status: STATES.FAILED,
              streamOpen: false,
              lastSeq: nextSeq,
              runEndedAt: now,
              lastError: err,
              activeToolName: null,
              activeToolLabel: null,
              pendingApproval: null,
              pendingClarify: null,
              pendingContinue: false,
              inFlightUploadIds: [],
              messages: msgs,
            };
          }

          case "run.cancelled": {
            const msgs = updateLastAssistant(curr.messages, (turn) => ({
              ...stampDuration(turn, now),
              status: "cancelled",
              note: "Stopped.",
              activity: [...turn.activity, { kind: "cancel", label: "Stopped by you" }],
            }));
            return {
              ...curr,
              status: STATES.CANCELLED,
              streamOpen: false,
              lastSeq: nextSeq,
              runEndedAt: now,
              cancelConfirmed: true,
              pendingCancel: false,
              pendingApproval: null,
              pendingClarify: null,
              pendingConnection: null,
              pendingContinue: false,
              draft: curr.lastMessage ? curr.lastMessage.displayText : curr.draft,
              inFlightUploadIds: [],
              messages: msgs,
            };
          }

          default:
            return { ...curr, lastSeq: nextSeq };
        }
      }

      case "CANCEL": {
        if (!canCancel(curr)) return curr;
        return {
          ...curr,
          status: STATES.CANCELLING,
          pendingCancel: true,
          streamOpen: false,
          activeToolLabel: null,
        };
      }

      case "CANCEL_ACK": {
        if (curr.status !== STATES.CANCELLING) return curr;
        const confirmed = Boolean(action.confirmed);
        const note = confirmed
          ? "Stopped."
          : "Stopped on your screen. Drishya may still be drafting, but no app action runs without your approval.";
        const msgs = updateLastAssistant(curr.messages, (turn) => ({
          ...stampDuration(turn, now),
          status: "cancelled",
          note,
          activity: [...turn.activity, { kind: "cancel", label: "Stopped by you" }],
        }));
        return {
          ...curr,
          status: STATES.CANCELLED,
          cancelConfirmed: confirmed,
          pendingCancel: false,
          streamOpen: false,
          runEndedAt: now,
          pendingApproval: null,
          pendingClarify: null,
          pendingConnection: null,
          pendingContinue: false,
          draft: curr.lastMessage ? curr.lastMessage.displayText : curr.draft,
          inFlightUploadIds: [],
          messages: msgs,
        };
      }

      case "APPROVAL_START": {
        if (curr.status !== STATES.AWAITING_APPROVAL || !curr.pendingApproval) return curr;
        if (curr.pendingDecision) return curr;
        if (action.requestId && curr.pendingApproval.requestId && action.requestId !== curr.pendingApproval.requestId) return curr;
        return {
          ...curr,
          pendingDecision: true,
          pendingApproval: { ...curr.pendingApproval, error: null, submittingDecision: action.decision || "approve" },
        };
      }

      case "APPROVAL_OK": {
        if (curr.status !== STATES.AWAITING_APPROVAL || !curr.pendingApproval) return curr;
        const reqId = curr.pendingApproval.requestId;
        const label = action.label || (action.decision === "deny" ? "Denied" : action.decision === "edit" ? "Edited and approved" : "Approved");
        const timeStr = new Date(now).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const msgs = updateLastAssistant(curr.messages, (turn) => ({
          ...turn,
          activity: [...turn.activity, { kind: "approval", label: `${label} · ${timeStr}`, decision: action.decision }],
        }));
        const nextDecided = reqId ? [...curr.decidedRequestIds, reqId] : curr.decidedRequestIds;
        if (action.continuationResponseId) {
          return {
            ...curr,
            status: STATES.THINKING,
            activeResponseId: action.continuationResponseId,
            pendingApproval: null,
            pendingDecision: false,
            decidedRequestIds: nextDecided,
            streamOpen: true,
            messages: msgs,
          };
        }
        return {
          ...curr,
          status: STATES.COMPLETED,
          pendingApproval: null,
          pendingDecision: false,
          decidedRequestIds: nextDecided,
          streamOpen: false,
          runEndedAt: now,
          inFlightUploadIds: [],
          messages: updateLastAssistant(msgs, (turn) => ({ ...stampDuration(turn, now), status: "done" })),
        };
      }

      case "APPROVAL_FAIL": {
        if (curr.status !== STATES.AWAITING_APPROVAL || !curr.pendingApproval) return curr;
        if (action.expired) {
          const err = { code: "conflict", message: action.message || "This approval expired before it was sent.", retryable: true };
          return {
            ...curr,
            status: STATES.FAILED,
            pendingApproval: null,
            pendingDecision: false,
            lastError: err,
            streamOpen: false,
            runEndedAt: now,
            inFlightUploadIds: [],
            messages: updateLastAssistant(curr.messages, (turn) => ({
              ...stampDuration(turn, now),
              status: "failed",
              error: err,
            })),
          };
        }
        return {
          ...curr,
          pendingDecision: false,
          pendingApproval: {
            ...curr.pendingApproval,
            submittingDecision: null,
            error: action.message || "Couldn't send your decision. Try again.",
          },
        };
      }

      case "CLARIFY_START": {
        if (curr.status !== STATES.AWAITING_CLARIFY || !curr.pendingClarify) return curr;
        if (curr.pendingClarifySubmit) return curr;
        return {
          ...curr,
          pendingClarifySubmit: true,
          pendingClarify: { ...curr.pendingClarify, error: null },
        };
      }

      case "CLARIFY_OK": {
        if (curr.status !== STATES.AWAITING_CLARIFY) return curr;
        const msgs = updateLastAssistant(curr.messages, (turn) => ({
          ...turn,
          activity: [...turn.activity, { kind: "clarify", label: action.summary || "Answered question" }],
        }));
        return {
          ...curr,
          status: STATES.THINKING,
          pendingClarify: null,
          pendingClarifySubmit: false,
          streamOpen: true,
          messages: msgs,
        };
      }

      case "CLARIFY_FAIL": {
        if (curr.status !== STATES.AWAITING_CLARIFY || !curr.pendingClarify) return curr;
        return {
          ...curr,
          pendingClarifySubmit: false,
          pendingClarify: { ...curr.pendingClarify, error: action.message || "Couldn't send your answer. Try again." },
        };
      }

      case "CONNECT_CHECK_STARTED": {
        if (curr.status !== STATES.AWAITING_CONNECTION || !curr.pendingConnection) return curr;
        return {
          ...curr,
          pendingConnection: { ...curr.pendingConnection, checking: true, error: null },
        };
      }

      case "CONNECT_CHECK_DONE": {
        if (curr.status !== STATES.AWAITING_CONNECTION || !curr.pendingConnection) return curr;
        return {
          ...curr,
          pendingConnection: {
            ...curr.pendingConnection,
            checking: false,
            connected: Boolean(action.connected),
            error: action.connected ? null : "Not connected yet — finish sign-in and check again.",
          },
        };
      }

      case "AUTO_CONTINUE": {
        if (curr.status !== STATES.PAUSED_LIMIT) return curr;
        if (!curr.sessionId || curr.pendingContinue) return curr;
        if (curr.pendingApproval || curr.pendingClarify || curr.pendingConnection) return curr;
        if ((curr.autoContinues || 0) >= MAX_AUTO_CONTINUES) return curr;
        const count = (curr.autoContinues || 0) + 1;
        const msgs = updateLastAssistant(curr.messages, (turn) => ({
          ...turn,
          text: turn.text.trim() ? `${turn.text.trimEnd()}\n\n` : turn.text,
          pending: true,
          note: "This is a long one. Carrying on…",
          activity: [...turn.activity, { kind: "tool", toolName: "continue", label: `Auto-continued (${count}/${MAX_AUTO_CONTINUES})`, status: "ok", summary: "" }],
        }));
        return {
          ...curr,
          status: STATES.THINKING,
          pendingContinue: true,
          autoContinues: count,
          streamOpen: true,
          limitState: null,
          messages: msgs,
        };
      }

      case "CONTINUE": {
        if (curr.status !== STATES.PAUSED_LIMIT) return curr;
        if (curr.pendingContinue) return curr;
        const responseId = curr.limitState?.responseId || curr.activeResponseId;
        if (!responseId) {
          return {
            ...curr,
            limitState: {
              ...(curr.limitState || {}),
              error: "This response can't be continued. Send a new message to ask for the rest.",
            },
          };
        }
        return {
          ...curr,
          status: STATES.THINKING,
          pendingContinue: true,
          streamOpen: true,
          limitState: null,
        };
      }

      case "CONTINUE_FAIL": {
        return {
          ...curr,
          status: STATES.PAUSED_LIMIT,
          pendingContinue: false,
          streamOpen: false,
          limitState: {
            responseId: curr.activeResponseId,
            finishReason: "length",
            error: action.message || "Couldn't continue. Try again.",
          },
        };
      }

      case "STREAM_EOF": {
        if (action.runToken !== undefined && action.runToken !== curr.runToken) return curr;
        if (curr.status === STATES.COMPLETED || curr.status === STATES.FAILED || curr.status === STATES.CANCELLED || curr.status === STATES.CANCELLING) {
          return curr;
        }
        if (curr.status === STATES.PAUSED_LIMIT || curr.status === STATES.AWAITING_APPROVAL || curr.status === STATES.AWAITING_CLARIFY || curr.status === STATES.AWAITING_CONNECTION) {
          return { ...curr, streamOpen: false };
        }
        if (curr.status === STATES.SUBMITTING || curr.status === STATES.THINKING || curr.status === STATES.STREAMING || curr.status === STATES.TOOL_RUNNING) {
          return {
            ...curr,
            status: STATES.INTERRUPTED,
            streamOpen: false,
            activeToolLabel: null,
          };
        }
        return curr;
      }

      case "RECONNECT": {
        if (curr.status !== STATES.INTERRUPTED) return curr;
        return {
          ...curr,
          status: STATES.THINKING,
          streamOpen: true,
          lastError: null,
        };
      }

      case "RECONNECT_FAIL": {
        if (curr.status !== STATES.INTERRUPTED && curr.status !== STATES.THINKING) return curr;
        if (action.ended) {
          const err = { code: "conflict", message: action.message || "The run ended while you were away.", retryable: true };
          return {
            ...curr,
            status: STATES.FAILED,
            streamOpen: false,
            lastError: err,
            runEndedAt: now,
            inFlightUploadIds: [],
            messages: updateLastAssistant(curr.messages, (turn) => ({
              ...stampDuration(turn, now),
              status: "failed",
              error: err,
            })),
          };
        }
        return {
          ...curr,
          status: STATES.INTERRUPTED,
          streamOpen: false,
          lastError: { code: "network", message: action.message || "Still offline. Check your connection and try again.", retryable: true },
        };
      }

      // Rail: apps
      case "APPS_LOADING":
        return { ...curr, appsChecking: true, appsError: null };

      case "APPS_LOADED":
        return {
          ...curr,
          apps: Array.isArray(action.apps) ? action.apps : [],
          appsLoaded: true,
          appsChecking: false,
          appsError: null,
        };

      case "APPS_FAILED":
        return { ...curr, appsChecking: false, appsError: action.message || "Couldn't load apps." };

      case "APP_ACTION_START": {
        if (curr.pendingAppId) return curr;
        const appId = String(action.appId || "");
        return {
          ...curr,
          pendingAppId: appId,
          appMessages: { ...curr.appMessages, [appId]: action.message || "" },
        };
      }

      case "APP_ACTION_DONE": {
        const appId = String(action.appId || "");
        const nextMsgs = { ...curr.appMessages };
        if (action.message) nextMsgs[appId] = action.message;
        else delete nextMsgs[appId];
        return {
          ...curr,
          pendingAppId: curr.pendingAppId === appId ? null : curr.pendingAppId,
          appMessages: nextMsgs,
          authLinkCard: action.authLinkCard !== undefined ? action.authLinkCard : curr.authLinkCard,
          railAnnouncement: action.announcement || curr.railAnnouncement,
        };
      }

      case "CLEAR_AUTH_LINK":
        return { ...curr, authLinkCard: null };

      // Rail: uploads
      case "UPLOADS_LOADED": {
        const list = Array.isArray(action.uploads) ? action.uploads : [];
        const validIds = new Set(list.map((u) => u.id));
        const selected = curr.selectedUploads.filter((id) => validIds.has(id));
        return { ...curr, uploads: list, uploadsLoaded: true, uploadsError: null, selectedUploads: selected };
      }

      case "UPLOADS_FAILED":
        return { ...curr, uploadsError: action.message || "Couldn't load files." };

      case "UPLOAD_START": {
        if (curr.pendingUpload) return curr;
        return {
          ...curr,
          pendingUpload: { name: action.name || "file", status: "uploading", error: null },
        };
      }

      case "UPLOAD_OK": {
        const upload = action.upload;
        const nextUploads = upload ? [upload, ...curr.uploads.filter((u) => u.id !== upload.id)] : curr.uploads;
        const nextSelected = upload && !curr.selectedUploads.includes(upload.id)
          ? [...curr.selectedUploads, upload.id]
          : curr.selectedUploads;
        return {
          ...curr,
          pendingUpload: null,
          uploads: nextUploads,
          uploadsLoaded: true,
          selectedUploads: nextSelected,
          railAnnouncement: upload ? `Attached ${upload.name}.` : "",
        };
      }

      case "UPLOAD_FAIL":
        return {
          ...curr,
          pendingUpload: action.cancelled
            ? null
            : { name: action.name || curr.pendingUpload?.name || "file", status: "error", error: action.message || "Upload failed. Try again." },
        };

      case "UPLOAD_CLEAR_ERROR":
        return { ...curr, pendingUpload: null };

      case "UPLOAD_REMOVE_OPTIMISTIC": {
        const id = String(action.id || "");
        if (!id || (isActive(curr.status) && curr.inFlightUploadIds.includes(id))) return curr;
        return {
          ...curr,
          uploads: curr.uploads.filter((u) => u.id !== id),
          selectedUploads: curr.selectedUploads.filter((x) => x !== id),
        };
      }

      case "UPLOAD_REMOVE_ROLLBACK": {
        const upload = action.upload;
        if (!upload) return curr;
        return {
          ...curr,
          uploads: [upload, ...curr.uploads.filter((u) => u.id !== upload.id)],
          uploadsError: action.message || "Couldn't delete. Try again.",
        };
      }

      default:
        return curr;
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch(action) {
      const next = reduce(state, action);
      if (next !== state) {
        state = next;
        notify();
      }
      return state;
    },
  };
}
