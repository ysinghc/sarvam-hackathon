/**
 * Shared workspace view for Drishya Co-work (page mode and drawer mode).
 * Renders from cowork-store state and emits user intents only; no direct fetch.
 */

import {
  STATES,
  DEFAULT_SUGGESTIONS,
  isActive,
  isResting,
  canSubmit,
  canCancel,
  canNewChat,
  contextCount,
  statusCopy,
  formatDuration,
} from "./cowork-store.js";

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value !== null && value !== undefined && value !== false) node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function cleanCitations(text) {
  return String(text || "")
    .replace(/\s*\[cite:[^\]\s:]+:p(\d+(?:-\d+)?)\]/gi, " (p. $1)")
    .replace(/\s*\[cite:[^\]]*\]/gi, "");
}

function appendInline(parent, text) {
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parent.append(el("strong", { text: token.slice(2, -2) }));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parent.append(el("code", { class: "cw-inline-code", text: token.slice(1, -1) }));
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parent.append(el("em", { text: token.slice(1, -1) }));
    }
    last = re.lastIndex;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function renderRichText(rawText) {
  const container = el("div", { class: "cw-assistant-text" });
  const cleaned = cleanCitations(rawText).replace(/\r\n/g, "\n");
  const lines = cleaned.split("\n");
  let list = null;
  let paraLines = [];

  const flushPara = () => {
    if (!paraLines.length) return;
    const p = el("p", { class: "cw-md-p" });
    paraLines.forEach((line, idx) => {
      if (idx > 0) p.append(document.createElement("br"));
      appendInline(p, line);
    });
    container.append(p);
    paraLines = [];
  };
  const flushList = () => {
    if (list) {
      container.append(list);
      list = null;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      flushList();
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushPara();
      flushList();
      const tag = heading[1].length === 1 ? "h3" : "h4";
      const h = el(tag, { class: "cw-md-h" });
      appendInline(h, heading[2]);
      container.append(h);
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      flushPara();
      if (!list || list.tagName !== "UL") {
        flushList();
        list = el("ul", { class: "cw-md-list" });
      }
      const li = el("li");
      appendInline(li, bullet[1]);
      list.append(li);
      continue;
    }
    flushList();
    paraLines.push(trimmed);
  }
  flushPara();
  flushList();
  return container;
}

function summarizeActivityButton(turn) {
  const items = turn.activity || [];
  const steps = items.filter((i) => i.kind === "tool").length;
  const approvals = items.filter((i) => i.kind === "approval").length;
  const parts = [];
  if (steps) parts.push(`${steps} ${steps === 1 ? "step" : "steps"}`);
  if (approvals) parts.push(`${approvals} ${approvals === 1 ? "approval" : "approvals"}`);
  if (turn.durationMs) parts.push(formatDuration(turn.durationMs));
  if (!parts.length && !items.length) return "";
  const chevron = turn.activityExpanded ? "▾" : "▸";
  return `${chevron} ${parts.length ? parts.join(" · ") : `${items.length} events`}`;
}

export function createCoworkView({ root, mode = "drawer", intents = {}, artifactUrl }) {
  const wrapper = el("div", { class: `cw-workspace cw-mode-${mode}` });
  root.replaceChildren(wrapper);

  let lastBlockingKey = "";
  let lastBlockingSig = "";
  let lastMsgSig = null;
  let lastRenderMode = "";
  let elapsedTimer = null;
  let editState = { callId: null, text: "", error: "" };
  let clarifyValues = {};
  let refs = null;

  function clearElapsedTimer() {
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function renderSignedOut() {
    clearElapsedTimer();
    lastRenderMode = "signed_out";
    refs = null;
    wrapper.replaceChildren(
      el(
        "div",
        { class: "cw-signed-out" },
        mode === "drawer"
          ? el(
              "button",
              {
                type: "button",
                class: "cw-icon-btn cw-signed-out-close",
                "aria-label": "Close Drishya Co-work",
                onclick: () => intents.onClose?.(),
              },
              "×",
            )
          : null,
        el(mode === "page" ? "h1" : "h2", { id: "cw-title", text: "Drishya Co-work" }),
        el("p", { text: "Sign in to draft study packs from your pages, lectures and connected apps." }),
        el(
          "div",
          { class: "cw-signed-out-actions" },
          el("button", { type: "button", class: "btn btn-primary", text: "Sign in", onclick: () => intents.onSignIn?.() }),
          el("button", { type: "button", class: "cw-text-btn", text: "Create account", onclick: () => intents.onSignUp?.() }),
        ),
      ),
    );
  }

  function buildShell() {
    lastRenderMode = "workspace";
    const ctxChip = el("button", {
      type: "button",
      class: "cw-chip-btn",
      "aria-expanded": "false",
      onclick: () => intents.onToggleRail?.(),
    });
    const newChatBtn = el("button", {
      type: "button",
      class: "cw-ghost-btn",
      text: "New chat",
      onclick: () => intents.onNewChat?.(),
    });
    const closeBtn =
      mode === "drawer"
        ? el(
            "button",
            {
              type: "button",
              class: "cw-icon-btn",
              "aria-label": "Close Drishya Co-work",
              onclick: () => intents.onClose?.(),
            },
            "×",
          )
        : null;

    const topBar = el(
      "header",
      { class: "cw-topbar" },
      el(mode === "page" ? "h1" : "h2", { id: "cw-title", class: "cw-title", text: "Drishya Co-work" }),
      el("div", { class: "cw-topbar-actions" }, ctxChip, newChatBtn, closeBtn),
    );

    const contextRow = el("div", { class: "cw-context-row", hidden: true });
    const transcript = el("div", { class: "cw-transcript", role: "log", "aria-live": "off" });
    const statusLine = el("div", { class: "cw-status-line", role: "status", "aria-live": "polite", hidden: true });
    const blockingSlot = el("div", { class: "cw-blocking-slot" });

    const textarea = el("textarea", {
      id: mode === "page" ? "cw-page-input" : "cw-input",
      class: "cw-composer-input",
      rows: "1",
      placeholder: "Ask Drishya Co-work…",
      "aria-label": "Message Drishya Co-work",
    });
    textarea.addEventListener("input", () => {
      intents.onDraftChange?.(textarea.value);
      autoGrow(textarea);
    });
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        intents.onSubmit?.(textarea.value);
      }
    });

    const primaryBtn = el("button", {
      type: "button",
      class: "cw-primary-btn",
      text: "Send",
    });
    primaryBtn.addEventListener("click", () => {
      if (primaryBtn.dataset.action === "stop") intents.onCancel?.();
      else intents.onSubmit?.(textarea.value);
    });

    const composer = el("div", { class: "cw-composer" }, textarea, primaryBtn);
    const canvas = el("div", { class: "cw-canvas" }, transcript, statusLine, blockingSlot);

    wrapper.replaceChildren(topBar, contextRow, canvas, composer);
    refs = { ctxChip, newChatBtn, closeBtn, contextRow, canvas, transcript, statusLine, blockingSlot, textarea, primaryBtn };
  }

  function autoGrow(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 148)}px`;
  }

  function renderContextRow(state) {
    const { contextRow } = refs;
    const hasCtx = Boolean(state.context?.title);
    const fileCount = state.selectedUploads?.length || 0;
    if (!hasCtx && !fileCount) {
      contextRow.hidden = true;
      contextRow.replaceChildren();
      return;
    }
    const labelParts = [];
    if (hasCtx) {
      const lang = state.context.language ? ` · ${state.context.language}` : "";
      labelParts.push(`${state.context.title}${lang}`);
    }
    if (fileCount) labelParts.push(`${fileCount} ${fileCount === 1 ? "file" : "files"}`);
    contextRow.hidden = false;
    contextRow.replaceChildren(
      el("span", { class: "cw-context-text", text: `Using: ${labelParts.join(" · ")}` }),
      hasCtx
        ? el("button", {
            type: "button",
            class: "cw-context-clear",
            "aria-label": "Remove page context",
            text: "×",
            onclick: () => intents.onClearContext?.(),
          })
        : el("button", {
            type: "button",
            class: "cw-context-clear-link",
            text: "Manage",
            onclick: () => intents.onToggleRail?.(),
          }),
    );
  }

  function renderArtifact(sessionId, artifact) {
    const name = artifact.filename || "Drishya artifact";
    const href = sessionId && artifact.artifactId ? artifactUrl(sessionId, artifact.artifactId, artifact.filename) : "#";
    const statusText = el("small", { text: artifact.caption || artifact.mimeType || "Shared file" });
    const errText = el("p", { class: "cw-inline-error", hidden: true });
    const dlBtn = el("button", {
      type: "button",
      class: "cw-mini-btn",
      text: "Download",
      onclick: async () => {
        if (!sessionId || !artifact.artifactId) return;
        dlBtn.disabled = true;
        dlBtn.setAttribute("aria-busy", "true");
        dlBtn.textContent = "Preparing download…";
        errText.hidden = true;
        try {
          const response = await fetch(href, { credentials: "same-origin" });
          if (!response.ok) throw new Error("Download failed. Try again.");
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = name;
          document.body.append(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
          dlBtn.textContent = "Download";
        } catch {
          errText.hidden = false;
          errText.textContent = "Download failed. Try again.";
          dlBtn.textContent = "Try again";
        } finally {
          dlBtn.disabled = false;
          dlBtn.removeAttribute("aria-busy");
        }
      },
    });
    return el(
      "div",
      { class: "cw-artifact-card" },
      el("div", { class: "cw-artifact-copy" }, el("strong", { text: name }), statusText),
      dlBtn,
      errText,
    );
  }

  function renderMessages(state) {
    const { transcript } = refs;
    if (state.loadingState) {
      transcript.replaceChildren(
        el("div", { class: "cw-empty-state" }, el("p", { class: "cw-loading-text", text: "Loading chat…" })),
      );
      return;
    }

    if (state.stateLoadError && !state.messages.length) {
      transcript.replaceChildren(
        el(
          "div",
          { class: "cw-empty-state cw-state-error" },
          el("p", { text: state.stateLoadError }),
          el(
            "div",
            { class: "cw-card-actions" },
            el("button", { type: "button", class: "btn btn-small btn-primary", text: "Try again", onclick: () => intents.onReloadState?.() }),
            el("button", { type: "button", class: "cw-ghost-btn", text: "New chat", onclick: () => intents.onNewChat?.() }),
          ),
        ),
      );
      return;
    }

    if (!state.messages.length) {
      transcript.replaceChildren(
        el(
          "div",
          { class: "cw-empty-state" },
          el("h3", { text: "What should we work on?" }),
          el(
            "div",
            { class: "cw-suggestions" },
            ...DEFAULT_SUGGESTIONS.map((item) =>
              el("button", {
                type: "button",
                class: "cw-suggestion-btn",
                text: item.label,
                onclick: () => intents.onSubmit?.(item.prompt),
              }),
            ),
          ),
          el("p", { class: "cw-empty-sub", text: "Uses your current page, lecture or attached files." }),
        ),
      );
      return;
    }

    const nodes = [];
    for (let i = 0; i < state.messages.length; i++) {
      const msg = state.messages[i];
      if (msg.role === "user") {
        nodes.push(el("article", { class: "cw-turn cw-turn-user", "data-msg-id": msg.id }, el("p", { class: "cw-user-bubble", text: msg.text })));
        continue;
      }

      const turn = el("article", { class: "cw-turn cw-turn-assistant", "data-msg-id": msg.id });
      if (msg.text) {
        turn.append(renderRichText(msg.text));
      }
      if (msg.artifacts?.length) {
        for (const artifact of msg.artifacts) {
          turn.append(renderArtifact(state.sessionId, artifact));
        }
      }
      if (msg.note) {
        turn.append(el("p", { class: "cw-turn-note", text: msg.note }));
      }
      const isLast = i === state.messages.length - 1;
      if (msg.status === "failed" && msg.error) {
        const errBox = el(
          "div",
          { class: "cw-turn-error" },
          el("p", { class: "cw-error-title", text: msg.retrying ? "Attempt failed" : "Couldn't finish" }),
          el("p", { class: "cw-error-detail", text: msg.error.message }),
          isLast && state.status === STATES.FAILED && msg.error.retryable !== false
            ? el("button", {
                type: "button",
                class: "cw-mini-btn",
                text: "Try again",
                onclick: () => intents.onRetry?.(),
              })
            : null,
        );
        turn.append(errBox);
      }

      if (!msg.pending && (msg.activity?.length || msg.durationMs)) {
        const label = summarizeActivityButton(msg);
        if (label) {
          const toggle = el("button", {
            type: "button",
            class: "cw-activity-toggle",
            "aria-expanded": msg.activityExpanded ? "true" : "false",
            text: label,
            onclick: () => intents.onToggleActivity?.(msg.id),
          });
          turn.append(toggle);
          if (msg.activityExpanded) {
            turn.append(
              el(
                "ul",
                { class: "cw-activity-list" },
                ...(msg.activity || []).map((item) =>
                  el(
                    "li",
                    { class: `cw-activity-item is-${item.status || item.kind || "info"}` },
                    el("span", { text: item.label || item.toolName || "Step" }),
                    item.summary ? el("small", { text: item.summary }) : null,
                  ),
                ),
              ),
            );
          }
        }
      }
      nodes.push(turn);
    }

    transcript.replaceChildren(...nodes);
  }

  function renderApprovalCard(state) {
    const approval = state.pendingApproval;
    if (!approval) return null;
    const calls = approval.calls?.length ? approval.calls : [{ callId: approval.requestId, approvalId: approval.requestId, title: "Approve app action", summary: "", arguments: {}, irreversible: false }];
    const busy = state.pendingDecision;
    const submitting = approval.submittingDecision;
    const hasIrreversible = calls.some((c) => c.irreversible);
    const card = el("section", { class: "cw-card cw-card-approval", tabindex: "-1" });
    card.append(
      el("h3", { class: "cw-card-heading", tabindex: "-1", text: "Waiting for your approval" }),
    );
    if (hasIrreversible) {
      card.append(el("p", { class: "cw-card-warn", text: "This sends immediately." }));
    }

    const callNodes = calls.map((call) => {
      const isEditing = editState.callId === call.callId;
      const appBadge = call.appName || call.app;
      const head = el(
        "div",
        { class: "cw-call-head" },
        el("strong", { text: call.title || call.toolName || "App action" }),
        appBadge ? el("span", { class: "cw-call-app", text: appBadge }) : null,
      );
      const summary = call.summary ? el("p", { class: "cw-call-summary", text: call.summary }) : null;
      const details = el(
        "details",
        { class: "cw-call-details" },
        el("summary", { text: "Details" }),
        el("pre", { text: JSON.stringify(call.arguments ?? {}, null, 2) }),
      );
      let editor = null;
      if (isEditing) {
        const ta = el("textarea", {
          class: "cw-edit-textarea",
          rows: "5",
          "aria-label": `Edit arguments for ${call.title || call.toolName}`,
        });
        ta.value = editState.text;
        ta.addEventListener("input", () => {
          editState.text = ta.value;
          editState.error = "";
        });
        editor = el(
          "div",
          { class: "cw-edit-wrap" },
          ta,
          editState.error ? el("p", { class: "cw-inline-error", text: editState.error }) : null,
        );
      }
      return el("div", { class: "cw-call-item" }, head, summary, isEditing ? editor : details);
    });
    card.append(...callNodes);

    if (approval.error) {
      card.append(el("p", { class: "cw-inline-error", role: "alert", text: approval.error }));
    }
    if (busy) {
      card.append(el("p", { class: "cw-card-note", text: "Sending approval…" }));
    }

    const actions = el("div", { class: "cw-card-actions" });
    const isEditingAny = Boolean(editState.callId);
    const primaryLabel = busy
      ? submitting === "edit"
        ? "Sending edit…"
        : submitting === "deny"
          ? "Denying…"
          : "Approving…"
      : isEditingAny
        ? "Approve edited"
        : hasIrreversible
          ? "Approve & send"
          : "Approve";

    const approveBtn = el("button", {
      type: "button",
      class: "btn btn-small btn-primary",
      disabled: busy,
      text: primaryLabel,
      "aria-label": isEditingAny ? "Approve edited action" : calls.length === 1 ? `Approve ${calls[0].title || calls[0].toolName}` : primaryLabel,
      onclick: () => {
        if (isEditingAny) {
          let parsed;
          try {
            parsed = JSON.parse(editState.text);
          } catch {
            editState.error = "Check the details — this needs valid JSON.";
            render(state);
            return;
          }
          const targetCallId = editState.callId;
          const decisions = calls.map((c) => ({
            approvalId: c.approvalId || c.id || approval.requestId,
            id: c.id || c.approvalId,
            requestId: approval.requestId,
            decision: c.callId === targetCallId ? "edit" : "approve",
            ...(c.callId === targetCallId ? { arguments: parsed } : {}),
          }));
          intents.onApprove?.(approval.requestId, decisions, "edit");
          return;
        }
        const decisions = calls.map((c) => ({
          approvalId: c.approvalId || c.id || approval.requestId,
          id: c.id || c.approvalId,
          requestId: approval.requestId,
          decision: "approve",
        }));
        intents.onApprove?.(approval.requestId, decisions, "approve");
      },
    });
    const denyBtn = el("button", {
      type: "button",
      class: "cw-mini-btn",
      disabled: busy,
      text: busy && submitting === "deny" ? "Denying…" : "Deny",
      onclick: () => {
        editState = { callId: null, text: "", error: "" };
        const decisions = calls.map((c) => ({
          approvalId: c.approvalId || c.id || approval.requestId,
          id: c.id || c.approvalId,
          requestId: approval.requestId,
          decision: "deny",
        }));
        intents.onApprove?.(approval.requestId, decisions, "deny");
      },
    });
    const editBtn = el("button", {
      type: "button",
      class: "cw-ghost-btn",
      disabled: busy,
      text: isEditingAny ? "Cancel edit" : "Edit",
      onclick: () => {
        if (isEditingAny) {
          editState = { callId: null, text: "", error: "" };
        } else {
          const first = calls[0];
          editState = {
            callId: first.callId,
            text: JSON.stringify(first.arguments ?? {}, null, 2),
            error: "",
          };
        }
        render(state);
      },
    });

    actions.append(approveBtn, denyBtn, editBtn);
    card.append(actions);
    return card;
  }

  function renderClarifyCard(state) {
    const clarify = state.pendingClarify;
    if (!clarify) return null;
    const busy = state.pendingClarifySubmit;
    const form = el("form", { class: "cw-card cw-card-clarify" });
    form.append(el("h3", { class: "cw-card-heading", tabindex: "-1", text: "Waiting for your answer" }));
    const questions = clarify.questions || [];
    for (const q of questions) {
      const wrap = el("label", { class: "cw-clarify-field" }, el("span", { text: q.prompt || q.id }));
      if (q.inputType === "choice" && Array.isArray(q.choices)) {
        const select = el("select", { name: q.id, disabled: busy });
        for (const choice of q.choices) {
          const opt = el("option", { value: choice, text: choice });
          if (clarifyValues[q.id] === choice) opt.selected = true;
          select.append(opt);
        }
        if (clarifyValues[q.id] === undefined && q.choices.length) clarifyValues[q.id] = q.choices[0];
        select.addEventListener("change", () => {
          clarifyValues[q.id] = select.value;
        });
        wrap.append(select);
      } else {
        const input = el("input", { name: q.id, type: "text", disabled: busy });
        input.value = clarifyValues[q.id] || "";
        input.addEventListener("input", () => {
          clarifyValues[q.id] = input.value;
        });
        wrap.append(input);
      }
      form.append(wrap);
    }
    const errNode = el("p", {
      class: "cw-inline-error",
      role: "alert",
      hidden: !clarify.error,
      text: clarify.error || "",
    });
    const submit = el("button", {
      type: "submit",
      class: "btn btn-small btn-primary",
      disabled: busy,
      text: busy ? "Sending…" : "Send answer",
    });
    form.append(errNode, el("div", { class: "cw-card-actions" }, submit));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const answers = {};
      for (const q of questions) {
        const val = String(clarifyValues[q.id] ?? "").trim();
        if (!val) {
          errNode.hidden = false;
          errNode.textContent = "Answer the question first.";
          return;
        }
        answers[q.id] = val;
      }
      intents.onClarify?.(clarify.requestId, answers);
    });
    return form;
  }

  function renderConnectionCard(state) {
    const conn = state.pendingConnection;
    if (!conn) return null;
    const card = el("section", { class: "cw-card cw-card-connection" });
    card.append(
      el("h3", {
        class: "cw-card-heading",
        tabindex: "-1",
        text: conn.connected ? `${conn.displayName} connected` : `Connect ${conn.displayName} to continue`,
      }),
      el("p", {
        class: "cw-card-note",
        text: conn.connected
          ? "Your account is connected."
          : "Sign in in a new tab, then come back and press I've connected.",
      }),
    );
    if (conn.error) card.append(el("p", { class: "cw-inline-error", role: "alert", text: conn.error }));
    const actions = el("div", { class: "cw-card-actions" });
    if (!conn.connected && conn.authUrl) {
      actions.append(
        el("a", {
          href: conn.authUrl,
          target: "_blank",
          rel: "noopener noreferrer",
          class: "btn btn-small btn-primary",
          text: `Open ${conn.displayName} sign-in ↗`,
        }),
      );
    }
    if (conn.connected && !state.streamOpen) {
      actions.append(
        el("button", {
          type: "button",
          class: "btn btn-small btn-primary",
          text: "Retry request",
          onclick: () => intents.onRetry?.(),
        }),
      );
    } else if (!conn.connected) {
      actions.append(
        el("button", {
          type: "button",
          class: conn.authUrl ? "cw-mini-btn" : "btn btn-small btn-primary",
          disabled: conn.checking,
          text: conn.checking ? "Checking…" : "I've connected",
          onclick: () => intents.onCheckConnection?.(conn.app),
        }),
      );
    }
    card.append(actions);
    return card;
  }

  function renderLimitCard(state) {
    const limit = state.limitState || {};
    const hasId = Boolean(limit.responseId || state.activeResponseId);
    const card = el("section", { class: "cw-card cw-card-limit" });
    card.append(
      el("h3", { class: "cw-card-heading", tabindex: "-1", text: "Response reached the length limit" }),
      el("p", {
        class: "cw-card-note",
        text: hasId
          ? "Continue from where it stopped."
          : "This response can't be continued. Send a new message to ask for the rest.",
      }),
    );
    if (limit.error) card.append(el("p", { class: "cw-inline-error", role: "alert", text: limit.error }));
    if (hasId) {
      card.append(
        el(
          "div",
          { class: "cw-card-actions" },
          el("button", {
            type: "button",
            class: "btn btn-small btn-primary",
            disabled: state.pendingContinue,
            text: state.pendingContinue ? "Continuing…" : "Continue",
            onclick: () => intents.onContinue?.(),
          }),
        ),
      );
    }
    return card;
  }

  function renderInterruptedCard(state) {
    const card = el("section", { class: "cw-card cw-card-interrupted" });
    card.append(
      el("h3", { class: "cw-card-heading", tabindex: "-1", text: "Connection lost" }),
      el("p", {
        class: "cw-card-note",
        text: state.lastError?.message || "The stream ended before finishing. Reconnect to check the run.",
      }),
      el(
        "div",
        { class: "cw-card-actions" },
        el("button", { type: "button", class: "btn btn-small btn-primary", text: "Reconnect", onclick: () => intents.onReconnect?.() }),
        el("button", { type: "button", class: "cw-ghost-btn", text: "New chat", onclick: () => intents.onNewChat?.() }),
      ),
    );
    return card;
  }

  function renderBlockingAndStatus(state) {
    const { statusLine, blockingSlot } = refs;
    let blockingCard = null;
    let blockingKey = "";

    if (state.status === STATES.AWAITING_APPROVAL) {
      blockingCard = renderApprovalCard(state);
      blockingKey = `approval:${state.pendingApproval?.requestId || ""}`;
    } else if (state.status === STATES.AWAITING_CLARIFY) {
      blockingCard = renderClarifyCard(state);
      blockingKey = `clarify:${state.pendingClarify?.requestId || ""}`;
    } else if (state.status === STATES.AWAITING_CONNECTION) {
      blockingCard = renderConnectionCard(state);
      blockingKey = `conn:${state.pendingConnection?.app || ""}`;
    } else if (state.status === STATES.PAUSED_LIMIT) {
      blockingCard = renderLimitCard(state);
      blockingKey = `limit:${state.activeResponseId || ""}`;
    } else if (state.status === STATES.INTERRUPTED) {
      blockingCard = renderInterruptedCard(state);
      blockingKey = `interrupted:${state.activeRunId || ""}`;
    }

    if (state.status !== STATES.AWAITING_APPROVAL) editState = { callId: null, text: "", error: "" };
    if (state.status !== STATES.AWAITING_CLARIFY) clarifyValues = {};

    const showStatus =
      state.status === STATES.SUBMITTING ||
      state.status === STATES.THINKING ||
      state.status === STATES.TOOL_RUNNING ||
      state.status === STATES.STREAMING ||
      state.status === STATES.CANCELLING;

    clearElapsedTimer();
    if (showStatus) {
      const updateStatus = () => {
        const text = statusCopy(state);
        const elapsedMs = state.runStartedAt ? Date.now() - state.runStartedAt : 0;
        const showElapsed = elapsedMs >= 1000 && state.status !== STATES.CANCELLING;
        statusLine.hidden = false;
        statusLine.replaceChildren(
          el("span", { class: "cw-status-dot", "aria-hidden": "true" }),
          el("span", { text }),
          showElapsed ? el("span", { class: "cw-status-elapsed", text: formatDuration(elapsedMs) }) : null,
        );
      };
      updateStatus();
      elapsedTimer = setInterval(updateStatus, 1000);
    } else {
      statusLine.hidden = true;
      statusLine.replaceChildren();
    }

    if (blockingCard) {
      blockingSlot.replaceChildren(blockingCard);
      if (blockingKey && blockingKey !== lastBlockingKey) {
        lastBlockingKey = blockingKey;
        queueMicrotask(() => blockingCard.querySelector(".cw-card-heading")?.focus?.());
      }
    } else {
      blockingSlot.replaceChildren();
      lastBlockingKey = "";
    }
  }

  function renderComposer(state) {
    const { textarea, primaryBtn } = refs;
    if (textarea.value !== state.draft) {
      textarea.value = state.draft;
      autoGrow(textarea);
    }
    const active = isActive(state.status);
    const resting = isResting(state.status);
    if (active) {
      primaryBtn.dataset.action = "stop";
      primaryBtn.textContent = state.status === STATES.CANCELLING ? "Stopping…" : "Stop";
      primaryBtn.setAttribute("aria-label", state.status === STATES.CANCELLING ? "Stopping run" : "Stop run");
      primaryBtn.disabled = !canCancel(state);
      primaryBtn.classList.add("is-stop");
    } else {
      primaryBtn.dataset.action = "send";
      primaryBtn.textContent = "Send";
      primaryBtn.setAttribute("aria-label", "Send message");
      primaryBtn.disabled = !canSubmit(state) || state.status === STATES.INTERRUPTED;
      primaryBtn.classList.remove("is-stop");
    }
    textarea.disabled = state.loadingState || (!resting && !active && state.status !== STATES.INTERRUPTED);
  }

  function render(state, forceBlocking = false) {
    if (state.status === STATES.SIGNED_OUT || state.status === STATES.BOOT) {
      lastMsgSig = null;
      lastBlockingSig = "";
      renderSignedOut();
      return;
    }
    if (lastRenderMode !== "workspace" || !refs) {
      lastMsgSig = null;
      lastBlockingSig = "";
      buildShell();
    }

    const count = contextCount(state);
    refs.ctxChip.textContent = count > 0 ? `Files & apps (${count})` : "Files & apps";
    refs.ctxChip.setAttribute("aria-expanded", state.railOpen ? "true" : "false");
    refs.newChatBtn.hidden = !canNewChat(state);

    renderContextRow(state);
    const shouldStickBottom = refs.canvas.scrollHeight - refs.canvas.scrollTop - refs.canvas.clientHeight < 96;

    const msgSig = [
      state.loadingState,
      state.stateLoadError,
      state.status === STATES.FAILED,
      state.messages.length,
      state.messages.map((m) => `${m.id}:${m.text?.length || 0}:${m.artifacts?.length || 0}:${m.activity?.length || 0}:${m.status}:${m.note}:${m.retrying}:${m.activityExpanded}`).join("|"),
    ].join("::");
    if (msgSig !== lastMsgSig) {
      lastMsgSig = msgSig;
      renderMessages(state);
    }

    const blockSig = JSON.stringify([
      state.status,
      state.activeToolLabel,
      state.activeRunId,
      state.activeResponseId,
      state.streamOpen,
      state.pendingDecision,
      state.pendingClarifySubmit,
      state.pendingContinue,
      state.pendingApproval,
      state.pendingClarify,
      state.pendingConnection,
      state.limitState,
      state.lastError?.message,
      editState.callId,
      editState.error,
    ]);
    if (forceBlocking || blockSig !== lastBlockingSig) {
      lastBlockingSig = blockSig;
      renderBlockingAndStatus(state);
    }

    renderComposer(state);
    if (shouldStickBottom && (state.status === STATES.SUBMITTING || state.status === STATES.STREAMING)) {
      refs.canvas.scrollTop = refs.canvas.scrollHeight;
    }
  }

  return {
    render,
    focusComposer() {
      refs?.textarea?.focus?.();
    },
    focusRailTrigger() {
      refs?.ctxChip?.focus?.();
    },
    destroy() {
      clearElapsedTimer();
    },
  };
}
