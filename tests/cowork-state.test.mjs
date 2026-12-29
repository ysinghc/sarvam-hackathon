import test from "node:test";
import assert from "node:assert/strict";
import {
  STATES,
  MAX_AUTO_CONTINUES,
  createStore,
  canSubmit,
  canCancel,
  canNewChat,
  statusCopy,
  contextCount,
} from "../drishya/web/cowork-store.js";
import { mapHttpError, createCoworkApi } from "../drishya/web/cowork-api.js";
import { normalizeHistoryMessages, normalizeUpstreamEvent, classifyCoworkError } from "../cloudflare/cowork.js";

function bootedStore(user = { id: "u1", name: "Asha", role: "teacher" }) {
  const store = createStore();
  store.dispatch({ type: "BOOTED", user });
  return store;
}

test("boot signed out vs signed in", () => {
  const s = createStore();
  s.dispatch({ type: "BOOTED", user: null });
  assert.equal(s.getState().status, STATES.SIGNED_OUT);
  assert.equal(canSubmit(s.getState()), false);

  s.dispatch({ type: "BOOTED", user: { id: "u1", name: "Asha" } });
  assert.equal(s.getState().status, STATES.IDLE);
  assert.equal(canSubmit(s.getState()), true);
});

test("submit transitions synchronously, clears draft, stores lastMessage, blocks double-submit", () => {
  const store = bootedStore();
  store.dispatch({ type: "SET_DRAFT", draft: "Make notes" });
  store.dispatch({ type: "SUBMIT", message: "Make notes", now: 1000 });
  const s1 = store.getState();
  assert.equal(s1.status, STATES.SUBMITTING);
  assert.equal(s1.draft, "");
  assert.equal(s1.lastMessage.text, "Make notes");
  assert.equal(s1.messages.length, 2);
  assert.equal(canSubmit(s1), false);
  assert.equal(canNewChat(s1), false);
  assert.equal(statusCopy(s1), "Starting…");

  // Double-submit ignored
  const token = s1.runToken;
  store.dispatch({ type: "SUBMIT", message: "Second click", now: 1010 });
  assert.equal(store.getState().runToken, token);
  assert.equal(store.getState().messages.length, 2);
});

test("stale runId, duplicate seq, and old runToken frames are dropped", () => {
  const store = bootedStore();
  store.dispatch({ type: "SUBMIT", message: "Hello", now: 1000 });
  const token = store.getState().runToken;

  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1", created: true },
  });
  assert.equal(store.getState().activeRunId, "r1");
  assert.equal(store.getState().sessionId, "s1");
  assert.equal(store.getState().status, STATES.THINKING);

  // Valid text delta
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "text-delta", runId: "r1", seq: 2, delta: "Hi" },
  });
  assert.equal(store.getState().messages[1].text, "Hi");
  assert.equal(store.getState().status, STATES.STREAMING);

  // Duplicate seq dropped
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "text-delta", runId: "r1", seq: 2, delta: "DUP" },
  });
  // Lower seq dropped
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "text-delta", runId: "r1", seq: 1, delta: "OLD" },
  });
  // Wrong runId dropped
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "text-delta", runId: "r-other", seq: 99, delta: "WRONG" },
  });
  // Wrong runToken dropped
  store.dispatch({
    type: "EVENT",
    runToken: token - 1,
    event: { type: "text-delta", runId: "r1", seq: 3, delta: "STALE_TOKEN" },
  });
  assert.equal(store.getState().messages[1].text, "Hi");
  assert.equal(store.getState().lastSeq, 2);
});

test("cancel race: cancel before ack and cancel vs completed", () => {
  const store = bootedStore();
  store.dispatch({ type: "SUBMIT", message: "Draft a pack", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1" },
  });
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "text-delta", runId: "r1", seq: 2, delta: "Partial " },
  });
  store.dispatch({ type: "CANCEL" });
  assert.equal(store.getState().status, STATES.CANCELLING);
  assert.equal(canCancel(store.getState()), false);

  // Unconfirmed cancel still transitions cleanly to cancelled with safety note
  store.dispatch({ type: "CANCEL_ACK", confirmed: false, now: 2500 });
  const s = store.getState();
  assert.equal(s.status, STATES.CANCELLED);
  assert.equal(s.cancelConfirmed, false);
  assert.equal(s.messages[1].text, "Partial ");
  assert.match(s.messages[1].note, /Stopped on your screen/i);
  assert.equal(s.draft, "Draft a pack");

  // Race: completed arriving while cancelling wins cleanly
  const store2 = bootedStore();
  store2.dispatch({ type: "SUBMIT", message: "Quick", now: 1000 });
  const t2 = store2.getState().runToken;
  store2.dispatch({
    type: "EVENT",
    runToken: t2,
    event: { type: "run.queued", runId: "r2", seq: 1, sessionId: "s2" },
  });
  store2.dispatch({ type: "CANCEL" });
  store2.dispatch({
    type: "EVENT",
    runToken: t2,
    event: { type: "run.completed", runId: "r2", seq: 2, finishReason: "stop" },
    now: 2000,
  });
  assert.equal(store2.getState().status, STATES.COMPLETED);
});

test("approval lifecycle blocks duplicate decisions and rejects outside awaiting_approval", () => {
  const store = bootedStore();
  // Outside awaiting_approval: ignored
  store.dispatch({ type: "APPROVAL_START", decision: "approve" });
  assert.equal(store.getState().status, STATES.IDLE);

  store.dispatch({ type: "SUBMIT", message: "Send email", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1" },
  });
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: {
      type: "awaiting_user_approval",
      runId: "r1",
      seq: 2,
      requestId: "req-1",
      calls: [{ callId: "c1", approvalId: "a1", toolName: "gmail_send", title: "Send email", irreversible: true }],
    },
  });
  assert.equal(store.getState().status, STATES.AWAITING_APPROVAL);
  assert.equal(canNewChat(store.getState()), false);

  store.dispatch({ type: "APPROVAL_START", requestId: "req-1", decision: "approve" });
  assert.equal(store.getState().pendingDecision, true);
  // Duplicate click ignored
  store.dispatch({ type: "APPROVAL_START", requestId: "req-1", decision: "deny" });
  assert.equal(store.getState().pendingApproval.submittingDecision, "approve");

  store.dispatch({ type: "APPROVAL_OK", decision: "approve", continuationResponseId: "resp-2", now: 3000 });
  assert.equal(store.getState().status, STATES.THINKING);
  assert.equal(store.getState().activeResponseId, "resp-2");
  assert.equal(store.getState().pendingApproval, null);

  // Replayed approval request for same requestId ignored
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "awaiting_user_approval", runId: "r1", seq: 3, requestId: "req-1", calls: [] },
  });
  assert.equal(store.getState().status, STATES.THINKING);
});

test("continue requires responseId and never silently restarts a run", () => {
  const store = bootedStore();
  store.dispatch({ type: "SUBMIT", message: "Long doc", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1" },
  });
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "run.limit_reached", runId: "r1", seq: 2, responseId: null, finishReason: "length" },
  });
  assert.equal(store.getState().status, STATES.PAUSED_LIMIT);

  store.dispatch({ type: "CONTINUE" });
  assert.equal(store.getState().status, STATES.PAUSED_LIMIT);
  assert.match(store.getState().limitState.error, /can't be continued/i);

  // With responseId, continue succeeds
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "run.limit_reached", runId: "r1", seq: 3, responseId: "resp-9", finishReason: "length" },
  });
  store.dispatch({ type: "CONTINUE" });
  assert.equal(store.getState().status, STATES.THINKING);
});

test("stream EOF without terminal event becomes interrupted, reconnect only allowed there", () => {
  const store = bootedStore();
  store.dispatch({ type: "RECONNECT" });
  assert.equal(store.getState().status, STATES.IDLE);

  store.dispatch({ type: "SUBMIT", message: "Hi", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1" },
  });
  store.dispatch({ type: "STREAM_EOF", runToken: token });
  assert.equal(store.getState().status, STATES.INTERRUPTED);
  assert.equal(statusCopy(store.getState()), "Connection lost");
  assert.equal(canNewChat(store.getState()), true);

  store.dispatch({ type: "RECONNECT" });
  assert.equal(store.getState().status, STATES.THINKING);
});

test("retry marks failed turn without duplicating user bubble", () => {
  const store = bootedStore();
  store.dispatch({ type: "SUBMIT", message: "Make quiz", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({
    type: "SUBMIT_FAILED",
    runToken: token,
    code: "network",
    message: "Connection lost. Your message wasn't sent.",
    now: 1200,
  });
  assert.equal(store.getState().status, STATES.FAILED);
  assert.equal(store.getState().messages.length, 2);

  store.dispatch({ type: "RETRY", now: 1500 });
  const s = store.getState();
  assert.equal(s.status, STATES.SUBMITTING);
  assert.equal(s.messages.length, 3);
  assert.equal(s.messages[0].role, "user");
  assert.equal(s.messages[1].note, "Retrying…");
  assert.equal(s.messages[2].role, "assistant");
});

test("concurrent upload/app guards and context count", () => {
  const store = bootedStore();
  store.dispatch({ type: "SET_CONTEXT", context: { title: "Ch 4", language: "Hindi" } });
  store.dispatch({ type: "SET_SELECTED_UPLOADS", ids: ["u1", "u2"] });
  assert.equal(contextCount(store.getState()), 3);

  store.dispatch({ type: "UPLOAD_START", name: "a.pdf" });
  store.dispatch({ type: "UPLOAD_START", name: "b.pdf" });
  assert.equal(store.getState().pendingUpload.name, "a.pdf");

  store.dispatch({ type: "APP_ACTION_START", appId: "gmail", message: "Opening…" });
  store.dispatch({ type: "APP_ACTION_START", appId: "notion", message: "Opening…" });
  assert.equal(store.getState().pendingAppId, "gmail");
});

test("HTTP error mapping matches spec copy and codes", () => {
  assert.equal(mapHttpError(402, "quota", "usage_limit").retryable, false);
  assert.match(mapHttpError(402, "quota", "usage_limit").message, /today's AI limit/i);
  assert.equal(mapHttpError(429, "limit", "rate_limit").retryable, true);
  assert.equal(mapHttpError(429, "cap", "global_limit").retryable, false);
  assert.equal(mapHttpError(401, "nope").code, "auth");
});

test("cowork-api SSE ignores legacy events and keepalive comments", async () => {
  const sseBody = [
    ": ping\n\n",
    'data: {"type":"data-session","data":{"sessionId":"s1"}}\n\n',
    'data: {"type":"run.queued","runId":"r1","seq":1,"sessionId":"s1","created":true}\n\n',
    'data: {"type":"text-delta","runId":"r1","seq":2,"delta":"ok"}\n\n',
    'data: {"type":"text-delta","delta":"ok"}\n\n',
    'data: {"type":"finish","finishReason":"stop"}\n\n',
    'data: {"type":"run.completed","runId":"r1","seq":3,"finishReason":"stop"}\n\n',
  ].join("");

  const mockFetch = async () =>
    new Response(sseBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "X-Cowork-Run-Id": "r1" },
    });

  const api = createCoworkApi({ fetchImpl: mockFetch, pingTimeoutMs: 0 });
  const received = [];
  let eofCalled = false;
  const handle = await api.run(
    { sessionId: null, message: "hi", context: null, uploadIds: [] },
    { onEvent: (e) => received.push(e), onEof: () => { eofCalled = true; } },
  );
  await handle.done;
  assert.deepEqual(
    received.map((e) => e.type),
    ["run.queued", "text-delta", "run.completed"],
  );
  assert.equal(eofCalled, false);
});

test("backend normalizeUpstreamEvent and classifyCoworkError", () => {
  const ctx = { activeResponseId: null, callNames: new Map() };
  const start = normalizeUpstreamEvent(
    { type: "tool-input-available", toolCallId: "t1", toolName: "gmail_send_email", input: { to: "a@b.com", token: "secret123" } },
    ctx,
  );
  assert.equal(start[0].type, "tool_start");
  assert.equal(start[0].app, "gmail");

  const approval = normalizeUpstreamEvent(
    {
      type: "data-approval-request",
      responseId: "resp-42",
      data: {
        requestId: "req-9",
        calls: [{ id: "ap1", toolName: "gmail_send_email", arguments: { to: "student@example.com", subject: "Notes" } }],
      },
    },
    ctx,
  );
  assert.equal(approval[0].type, "awaiting_user_approval");
  assert.equal(approval[0].calls[0].irreversible, true);

  const limit = normalizeUpstreamEvent({ type: "data-turn-limit", data: { finishReason: "length" } }, ctx);
  assert.equal(limit[0].type, "run.limit_reached");
  assert.equal(limit[0].responseId, "resp-42");

  const out = normalizeUpstreamEvent(
    { type: "tool-output-available", toolCallId: "t1", output: { status: "connected", api_key: "nope" } },
    ctx,
  );
  assert.equal(out[0].type, "tool_result");
  assert.equal(out[0].ok, true);
  assert.equal(out[0].summary, "Connected.");

  assert.deepEqual(classifyCoworkError("Too many Co-work runs"), { code: "rate_limit", retryable: true });
  assert.deepEqual(classifyCoworkError("usage limit reached"), { code: "usage_limit", retryable: false });
});

test("continuation stream with new runId resets lastSeq so frames are not dropped", () => {
  const store = bootedStore();
  store.dispatch({ type: "SUBMIT", message: "Start", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1" } });
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "text-delta", runId: "r1", seq: 5, delta: "A" } });
  assert.equal(store.getState().lastSeq, 5);

  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.queued", runId: "r2", seq: 1, sessionId: "s1" } });
  assert.equal(store.getState().activeRunId, "r2");
  assert.equal(store.getState().lastSeq, 1);

  store.dispatch({ type: "EVENT", runToken: token, event: { type: "text-delta", runId: "r2", seq: 2, delta: "B" } });
  assert.equal(store.getState().messages[1].text, "AB");
});

test("auto-continue runs up to MAX_AUTO_CONTINUES times, separates text, and reuses the assistant turn", () => {
  const store = bootedStore();
  store.dispatch({ type: "SUBMIT", message: "Full pack", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1" } });
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "text-delta", runId: "r1", seq: 2, delta: "Part 1" } });
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.limit_reached", runId: "r1", seq: 3, responseId: null, finishReason: "length" } });
  assert.equal(store.getState().status, STATES.PAUSED_LIMIT);

  // Auto-continue 1
  store.dispatch({ type: "AUTO_CONTINUE" });
  assert.equal(store.getState().status, STATES.THINKING);
  assert.equal(store.getState().autoContinues, 1);
  assert.equal(store.getState().messages[1].text, "Part 1\n\n");
  assert.equal(store.getState().messages[1].pending, true);
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.queued", runId: "r2", seq: 1, sessionId: "s1" } });
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "text-delta", runId: "r2", seq: 2, delta: "Part 2" } });
  assert.equal(store.getState().messages.length, 2);
  assert.equal(store.getState().messages[1].text, "Part 1\n\nPart 2");

  // Auto-continue 2
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.limit_reached", runId: "r2", seq: 3, responseId: null, finishReason: "length" } });
  store.dispatch({ type: "AUTO_CONTINUE" });
  assert.equal(store.getState().autoContinues, MAX_AUTO_CONTINUES);
  assert.equal(store.getState().status, STATES.THINKING);

  // Hit limit again after MAX_AUTO_CONTINUES -> blocked on PAUSED_LIMIT
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.limit_reached", runId: "r2", seq: 4, responseId: null, finishReason: "length" } });
  store.dispatch({ type: "AUTO_CONTINUE" });
  assert.equal(store.getState().status, STATES.PAUSED_LIMIT);
  assert.equal(store.getState().autoContinues, MAX_AUTO_CONTINUES);

  // Complete, then new submit resets autoContinues
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.completed", runId: "r2", seq: 5, finishReason: "stop" } });
  store.dispatch({ type: "NEW_CHAT" });
  store.dispatch({ type: "SUBMIT", message: "Another", now: 2000 });
  assert.equal(store.getState().autoContinues, 0);
});

test("a reloaded chat shows only what the person typed", async () => {
  // Take the saved message from the Worker's own source, so the test follows any change to the rules.
  const source = await (await import("node:fs/promises")).readFile(new URL("../cloudflare/cowork.js", import.meta.url), "utf8");
  const rules = new Function(`return ${source.match(/const SOURCE_SCOPE_NOTE = (\[[\s\S]*?\]\.join\("\\n"\));/)[1]}`)();
  const saved = (text) => ({ role: "user", parts: [{ type: "text", text }] });
  const shown = normalizeHistoryMessages({
    messages: [
      saved(`${rules}\n\nMake a quiz.\n\nContext supplied by Drishya (use it faithfully):\nTitle: Cells`),
      { role: "assistant", content: "Here is part of it." },
      saved(`${rules}\n\nPlease continue from where you stopped.`),
      { role: "assistant", content: "Here is the rest." },
      saved("An older message without rules."),
    ],
  });
  assert.deepEqual(shown.map((message) => message.text), ["Make a quiz.", "Here is part of it.", "Here is the rest.", "An older message without rules."]);
});

test("run.completed emitted when a turn pauses for approval/clarify/connection preserves the blocking card", () => {
  const store = bootedStore();
  store.dispatch({ type: "SUBMIT", message: "Save notes to Google Docs", now: 1000 });
  const token = store.getState().runToken;
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.queued", runId: "r1", seq: 1, sessionId: "s1" } });
  store.dispatch({
    type: "EVENT",
    runToken: token,
    event: {
      type: "awaiting_user_approval",
      runId: "r1",
      seq: 2,
      requestId: "apq_1",
      calls: [{ callId: "c1", approvalId: "apv_1", toolName: "GOOGLEDOCS_CREATE_DOCUMENT", title: "Create doc", arguments: { title: "Notes" } }],
    },
  });
  // Managed Agents emits `finish` (normalized to run.completed) to close the paused turn
  store.dispatch({ type: "EVENT", runToken: token, event: { type: "run.completed", runId: "r1", seq: 3, finishReason: "stop" } });

  const s = store.getState();
  assert.equal(s.status, STATES.AWAITING_APPROVAL);
  assert.equal(s.streamOpen, false);
  assert.equal(s.pendingApproval.requestId, "apq_1");
  assert.equal(s.pendingApproval.calls.length, 1);
});
