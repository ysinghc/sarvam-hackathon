/**
 * "Files & apps" overlay/sheet for Drishya Co-work.
 * Keeps canvas minimal by placing uploads and connected apps in a single toggleable rail.
 */

import { isActive } from "./cowork-store.js";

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

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function createCoworkRail({ host, mode = "drawer", intents = {} }) {
  const backdrop = el("div", { class: `cw-rail-backdrop cw-rail-${mode}`, hidden: true });
  const panel = el("aside", {
    class: "cw-rail",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "cw-rail-title",
  });
  const closeBtn = el("button", {
    type: "button",
    class: "cw-icon-btn",
    "aria-label": "Close files and apps",
    text: "×",
    onclick: () => intents.onClose?.(),
  });
  const head = el("header", { class: "cw-rail-head" }, el("h2", { id: "cw-rail-title", text: "Files & apps" }), closeBtn);
  const body = el("div", { class: "cw-rail-body" });
  const live = el("p", { class: "sr-only", role: "status", "aria-live": "polite" });

  const fileInput = el("input", {
    type: "file",
    multiple: false,
    accept: ".pdf,.doc,.docx,.ppt,.pptx,.txt,.md,image/*",
    hidden: true,
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (file) intents.onUploadFile?.(file);
  });

  panel.append(head, body, live, fileInput);
  backdrop.append(panel);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) intents.onClose?.();
  });
  host.append(backdrop);

  let wasOpen = false;

  function render(state) {
    const open = Boolean(state.railOpen);
    backdrop.hidden = !open;
    if (!open) {
      wasOpen = false;
      return;
    }

    if (state.railAnnouncement) live.textContent = state.railAnnouncement;

    // Section 1: Using in this chat (context + uploads)
    const filesSection = el("section", { class: "cw-rail-section", "aria-labelledby": "cw-rail-files-title" });
    filesSection.append(el("h3", { id: "cw-rail-files-title", text: "Using in this chat" }));

    if (state.context?.title) {
      const lang = state.context.language ? ` · ${state.context.language}` : "";
      filesSection.append(
        el(
          "div",
          { class: "cw-rail-row cw-rail-context" },
          el("span", { class: "cw-rail-row-label", text: `${state.context.title}${lang}` }),
          el("button", {
            type: "button",
            class: "cw-row-remove",
            "aria-label": "Remove page context",
            text: "×",
            onclick: () => intents.onClearContext?.(),
          }),
        ),
      );
    }

    const active = isActive(state.status);
    if (state.uploadsError) {
      filesSection.append(el("p", { class: "cw-inline-error", text: state.uploadsError }));
    }

    const fileList = el("div", { class: "cw-rail-list" });
    for (const upload of state.uploads || []) {
      const checked = state.selectedUploads?.includes(upload.id);
      const locked = active && state.inFlightUploadIds?.includes(upload.id);
      const checkbox = el("input", {
        type: "checkbox",
        checked: checked ? true : false,
        disabled: locked,
        "aria-label": `Include ${upload.name}`,
      });
      checkbox.addEventListener("change", () => intents.onToggleUpload?.(upload.id));
      fileList.append(
        el(
          "div",
          { class: `cw-rail-row${checked ? " is-selected" : ""}` },
          el(
            "label",
            { class: "cw-rail-file-label" },
            checkbox,
            el("span", { class: "cw-rail-row-label", text: upload.name }),
            el("small", { class: "cw-rail-row-meta", text: formatSize(upload.size) }),
          ),
          el("button", {
            type: "button",
            class: "cw-row-remove",
            disabled: locked,
            "aria-label": `Delete ${upload.name}`,
            title: "Delete from your account",
            text: "×",
            onclick: () => intents.onDeleteUpload?.(upload),
          }),
        ),
      );
    }
    if (!state.uploads?.length && !state.context?.title && !state.pendingUpload) {
      fileList.append(el("p", { class: "cw-rail-empty", text: "No files attached yet." }));
    }
    filesSection.append(fileList);

    if (state.pendingUpload) {
      if (state.pendingUpload.status === "uploading") {
        filesSection.append(
          el(
            "div",
            { class: "cw-rail-row cw-rail-uploading" },
            el("span", { class: "cw-rail-row-label", text: `Uploading ${state.pendingUpload.name}…` }),
            el("button", {
              type: "button",
              class: "cw-ghost-btn",
              text: "Cancel",
              onclick: () => intents.onCancelUpload?.(),
            }),
          ),
        );
      } else if (state.pendingUpload.status === "error") {
        filesSection.append(
          el(
            "div",
            { class: "cw-rail-row cw-rail-upload-error" },
            el("span", { class: "cw-inline-error", text: state.pendingUpload.error }),
            el("button", {
              type: "button",
              class: "cw-ghost-btn",
              text: "Remove",
              onclick: () => intents.onClearUploadError?.(),
            }),
          ),
        );
      }
    }

    const addBtn = el("button", {
      type: "button",
      class: "cw-mini-btn cw-rail-add",
      disabled: state.pendingUpload?.status === "uploading",
      text: "Add file",
      onclick: () => fileInput.click(),
    });
    filesSection.append(addBtn);

    // Section 2: Apps
    const appsSection = el("section", { class: "cw-rail-section", "aria-labelledby": "cw-rail-apps-title" });
    const recheckBtn = el("button", {
      type: "button",
      class: "cw-ghost-btn",
      disabled: state.appsChecking,
      text: state.appsChecking ? "Checking…" : "Recheck",
      onclick: () => intents.onRecheckApps?.(),
    });
    appsSection.append(
      el("div", { class: "cw-rail-section-head" }, el("h3", { id: "cw-rail-apps-title", text: "Apps" }), recheckBtn),
    );

    if (state.appsError) {
      appsSection.append(
        el(
          "div",
          { class: "cw-rail-banner" },
          el("span", { text: "Couldn't load apps." }),
          el("button", { type: "button", class: "cw-ghost-btn", text: "Try again", onclick: () => intents.onRecheckApps?.() }),
        ),
      );
    }

    if (state.authLinkCard?.authUrl) {
      appsSection.append(
        el(
          "div",
          { class: "cw-rail-auth-card" },
          el("p", { text: `${state.authLinkCard.name} sign-in is ready.` }),
          el(
            "div",
            { class: "cw-card-actions" },
            el("a", {
              class: "btn btn-small btn-primary",
              href: state.authLinkCard.authUrl,
              target: "_blank",
              rel: "noopener noreferrer",
              text: `Open ${state.authLinkCard.name} sign-in ↗`,
            }),
            el("button", {
              type: "button",
              class: "cw-mini-btn",
              disabled: state.appsChecking,
              text: state.appsChecking ? "Checking…" : "I've connected",
              onclick: () => intents.onRecheckApps?.(),
            }),
          ),
        ),
      );
    }

    const appsList = el("div", { class: "cw-rail-list" });
    const apps = state.apps || [];
    if (!apps.length && state.appsChecking) {
      appsList.append(el("p", { class: "cw-rail-empty", text: "Checking apps…" }));
    } else if (!apps.length && state.appsLoaded) {
      appsList.append(el("p", { class: "cw-rail-empty", text: "No apps available." }));
    } else {
      for (const app of apps) {
        const isPending = state.pendingAppId === app.appId;
        const anyPending = Boolean(state.pendingAppId);
        const note = state.appMessages?.[app.appId] || "";
        const statusLabel = isPending
          ? app.connected
            ? "Disconnecting…"
            : "Preparing sign-in…"
          : state.appsChecking && !state.appsLoaded
            ? "Checking…"
            : app.connected
              ? "Connected"
              : "Not connected";
        appsList.append(
          el(
            "div",
            { class: `cw-rail-app-row${app.connected ? " is-connected" : ""}` },
            el(
              "div",
              { class: "cw-rail-app-info" },
              el("strong", { text: app.name }),
              el("small", { class: "cw-rail-app-status", text: statusLabel }),
              note && !isPending ? el("small", { class: "cw-rail-app-note", text: note }) : null,
            ),
            el("button", {
              type: "button",
              class: app.connected ? "cw-ghost-btn" : "cw-mini-btn",
              disabled: anyPending,
              text: app.connected ? "Disconnect" : "Connect",
              onclick: () => (app.connected ? intents.onDisconnectApp?.(app.appId, app.name) : intents.onConnectApp?.(app.appId, app.name)),
            }),
          ),
        );
      }
    }
    appsSection.append(appsList);

    body.replaceChildren(filesSection, appsSection);

    if (!wasOpen) {
      wasOpen = true;
      queueMicrotask(() => closeBtn.focus());
    }
  }

  return {
    render,
    panel,
    isOpen: () => !backdrop.hidden,
  };
}
