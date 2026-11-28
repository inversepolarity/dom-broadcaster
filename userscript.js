// ==UserScript==
// @name         DOM Relay (live sync)
// @namespace    local.dom-relay
// @version      6.1
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      localhost
// @run-at       document-start
// ==/UserScript==

(function () {
  "use strict";

  const INIT_URL = "http://localhost:8787/init";
  const PATCH_URL = "http://localhost:8787/patch";
  const HEARTBEAT_URL = "http://localhost:8787/touch";
  const DEACTIVATE_URL = "http://localhost:8787/deactivate";
  const FLUSH_MS = 150;
  const HEARTBEAT_MS = 10_000;

  // A stable id for this tab/page instance. Each tab relays independently,
  // to its own mirror file, keyed by this id.
  const TAB_ID =
    "tab-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const UI_ATTR = "data-dom-relay-ui";

  let broadcasting = false;
  let heartbeatTimer = null;

  let nextId = 1;
  const idMap = new WeakMap(); // Node | ShadowRoot -> id

  function getId(node) {
    let id = idMap.get(node);
    if (id == null) {
      id = nextId++;
      idMap.set(node, id);
    }
    return id;
  }

  // --- force every shadow root open, so closed-mode components can't hide from us ---
  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = origAttachShadow.call(this, { ...init, mode: "open" });
    observeShadowRoot(root);
    enqueueOp({
      op: "attachShadow",
      hostId: getId(this),
      shadowRoot: serializeShadowRoot(root),
    });
    return root;
  };

  // The injected toggle lives in the page DOM but must never be mirrored.
  function isInRelayUI(node) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    return !!(el && el.closest && el.closest("[" + UI_ATTR + "]"));
  }

  // --- serialization ---
  function serializeFull(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent;
      // Keep all text nodes (including whitespace-only) for fidelity
      return { id: getId(node), t: "text", text: text || "" };
    }
    if (node.nodeType === Node.COMMENT_NODE) {
      const text = node.textContent || "";
      return { id: getId(node), t: "comment", text };
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    if (node.hasAttribute(UI_ATTR)) return null;

    const attrs = {};
    for (const a of node.attributes) attrs[a.name] = a.value;

    const out = {
      id: getId(node),
      t: "el",
      tag: node.tagName.toLowerCase(),
      attrs,
      children: [],
    };

    if (/INPUT|TEXTAREA|SELECT/.test(node.tagName)) out.value = node.value;
    if (
      node.tagName === "INPUT" &&
      (node.type === "checkbox" || node.type === "radio")
    ) {
      out.checked = node.checked;
    }

    if (node.shadowRoot) {
      out.shadowRootId = getId(node.shadowRoot);
      out.shadowRoot = serializeShadowRoot(node.shadowRoot);
    }

    // Traverse template content
    if (node.tagName === "TEMPLATE" && node.content) {
      for (const c of node.content.childNodes) {
        const s = serializeFull(c);
        if (s) out.children.push(s);
      }
    }

    // Traverse same-origin iframes
    if (node.tagName === "IFRAME") {
      try {
        if (node.contentDocument && node.contentDocument.documentElement) {
          out.iframe = serializeFull(node.contentDocument.documentElement);
        }
      } catch (e) {
        // cross-origin, skip
      }
    }

    for (const c of node.childNodes) {
      const s = serializeFull(c);
      if (s) out.children.push(s);
    }
    return out;
  }

  function serializeShadowRoot(root) {
    observeShadowRoot(root);
    const out = { id: getId(root), t: "shadow-root", children: [] };
    for (const c of root.childNodes) {
      const s = serializeFull(c);
      if (s) out.children.push(s);
    }
    return out;
  }

  // --- mutation batching ---
  let pendingOps = [];
  let flushTimer = null;

  function enqueueOp(op) {
    pendingOps.push(op);
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
  }

  function flush() {
    flushTimer = null;
    if (!pendingOps.length) return;
    const ops = pendingOps;
    pendingOps = [];
    if (!broadcasting) return; // drop mutations while this tab is off
    GM_xmlhttpRequest({
      method: "POST",
      url: PATCH_URL,
      data: JSON.stringify({
        tabId: TAB_ID,
        url: location.href,
        timestamp: Date.now(),
        ops,
      }),
      headers: { "Content-Type": "application/json" },
      onerror: (e) => console.warn("[dom-relay] patch failed", e),
    });
  }

  function handleMutations(records) {
    for (const m of records) {
      if (isInRelayUI(m.target)) continue;
      if (m.type === "childList") {
        const parentId = getId(m.target);

        for (const removed of m.removedNodes) {
          if (idMap.has(removed))
            enqueueOp({ op: "remove", id: getId(removed) });
        }

        for (const added of m.addedNodes) {
          const serialized = serializeFull(added);
          if (!serialized) continue;
          let beforeId = null;
          const next = added.nextSibling;
          if (next && idMap.has(next)) beforeId = getId(next);
          enqueueOp({ op: "add", parentId, beforeId, node: serialized });
        }
      } else if (m.type === "attributes") {
        const id = getId(m.target);
        const name = m.attributeName;
        const value = m.target.getAttribute(name);
        if (value === null) enqueueOp({ op: "removeAttr", id, name });
        else enqueueOp({ op: "setAttr", id, name, value });
      } else if (m.type === "characterData") {
        enqueueOp({
          op: "setText",
          id: getId(m.target),
          text: m.target.textContent,
        });
      }
    }
  }

  function observeShadowRoot(root) {
    new MutationObserver(handleMutations).observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    });
  }

  // live JS-state fields that don't surface as attribute mutations
  document.addEventListener(
    "input",
    (e) => {
      const el = e.target;
      if (idMap.has(el))
        enqueueOp({ op: "setValue", id: getId(el), value: el.value });
    },
    true,
  );

  document.addEventListener(
    "change",
    (e) => {
      const el = e.target;
      if (idMap.has(el) && (el.type === "checkbox" || el.type === "radio")) {
        enqueueOp({ op: "setChecked", id: getId(el), checked: el.checked });
      }
    },
    true,
  );

  // --- bottom-right broadcast toggle (purely local) ---
  function updateToggleUI() {
    const btn = document.querySelector("[" + UI_ATTR + "]");
    if (!btn) return;
    const dot = btn.querySelector("[" + UI_ATTR + "-dot]");
    const label = btn.querySelector("[" + UI_ATTR + "-label]");
    if (dot) dot.style.background = broadcasting ? "#3aa757" : "#999";
    if (label) label.textContent = broadcasting ? "relay on" : "relay off";
    btn.style.borderColor = broadcasting ? "#3aa757" : "#bbb";
    btn.style.background = broadcasting ? "#eefaf0" : "#fff";
    btn.setAttribute("aria-checked", broadcasting ? "true" : "false");
  }

  let stopConsole = () => {};

  function captureConsole() {
    const page = unsafeWindow;
    const target = page.console;
    const restore = [];
    let entries = [];
    let request = null;
    let active = true;
    const preview = (value) => {
      if (value === null) return "null";
      if (typeof value === "object" || typeof value === "function") return `[${typeof value}]`;
      return String(value).slice(0, 500);
    };
    const record = (level, args) => {
      if (!active || entries.length >= 100) return;
      entries.push({ level, timestamp: Date.now(), text: args.slice(0, 8).map(preview).join(" ").slice(0, 2000) });
    };
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      const original = target[level];
      if (typeof original !== "function") continue;
      const wrapper = function (...args) {
        const result = Reflect.apply(original, target, args);
        try { record(level, args); } catch { /* capture must not break logging */ }
        return result;
      };
      // Firefox's userscript sandbox may need an explicit cross-compartment export.
      try {
        const installed = typeof exportFunction === "function" ? exportFunction(wrapper, page) : wrapper;
        target[level] = installed;
        restore.push(() => { if (target[level] === installed) target[level] = original; });
      } catch { /* console method unavailable for wrapping */ }
    }
    const error = (event) => { if (event.message) record("error", [event.message]); };
    const rejection = (event) => record("error", ["Unhandled rejection:", event.reason]);
    window.addEventListener("error", error);
    window.addEventListener("unhandledrejection", rejection);
    const timer = setInterval(() => {
      if (!entries.length || request) return;
      const batch = entries;
      entries = [];
      request = GM_xmlhttpRequest({
        method: "POST",
        url: "http://localhost:8787/console",
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify({ tabId: TAB_ID, entries: batch }),
        timeout: 5000,
        onloadend: () => { request = null; },
        onload: () => { request = null; },
        onerror: () => { request = null; },
        ontimeout: () => { request = null; },
      });
    }, FLUSH_MS);
    return () => {
      active = false;
      clearInterval(timer);
      request?.abort?.();
      window.removeEventListener("error", error);
      window.removeEventListener("unhandledrejection", rejection);
      for (const undo of restore) { try { undo(); } catch { /* page locked method */ } }
    };
  }

  function setBroadcasting(on) {
    if (on === broadcasting) return;
    broadcasting = on;
    updateToggleUI();
    if (on) {
      sendInit();
      if (window.top === window) stopConsole = captureConsole();
      startHeartbeat();
    } else {
      stopConsole();
      pendingOps = [];
      stopHeartbeat();
      GM_xmlhttpRequest({
        method: "POST",
        url: DEACTIVATE_URL,
        data: JSON.stringify({ tabId: TAB_ID }),
        headers: { "Content-Type": "application/json" },
        onerror: (e) => console.warn("[dom-relay] deactivate failed", e),
      });
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      if (!broadcasting) return;
      GM_xmlhttpRequest({
        method: "POST",
        url: HEARTBEAT_URL,
        data: JSON.stringify({ tabId: TAB_ID }),
        headers: { "Content-Type": "application/json" },
        onerror: (e) => console.warn("[dom-relay] heartbeat failed", e),
      });
    }, HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function buildToggle() {
    const btn = document.createElement("button");
    btn.setAttribute(UI_ATTR, "");
    btn.type = "button";
    btn.title = "Broadcast this tab to the DOM relay";
    btn.setAttribute("role", "switch");
    btn.setAttribute("aria-checked", "false");
    Object.assign(btn.style, {
      position: "fixed",
      bottom: "8px",
      right: "8px",
      zIndex: 2147483647,
      fontFamily: "system-ui, sans-serif",
      fontSize: "12px",
      padding: "5px 12px",
      borderRadius: "14px",
      border: "1px solid #bbb",
      background: "#fff",
      color: "#111",
      cursor: "pointer",
      boxShadow: "0 1px 4px rgba(0,0,0,0.2)",
      display: "flex",
      alignItems: "center",
      gap: "6px",
    });
    const dot = document.createElement("span");
    dot.setAttribute(UI_ATTR + "-dot", "");
    Object.assign(dot.style, {
      width: "8px",
      height: "8px",
      borderRadius: "50%",
      background: "#999",
      display: "inline-block",
    });
    const label = document.createElement("span");
    label.setAttribute(UI_ATTR + "-label", "");
    label.textContent = "relay off";
    btn.append(dot, label);
    btn.addEventListener("click", () => setBroadcasting(!broadcasting));
    return btn;
  }

  function ensureToggle() {
    const root = document.body || document.documentElement;
    if (!root) return;
    if (root.querySelector("[" + UI_ATTR + "]")) return;
    root.appendChild(buildToggle());
    updateToggleUI();
  }

  function sendInit() {
    const root = serializeFull(document.documentElement);
    GM_xmlhttpRequest({
      method: "POST",
      url: INIT_URL,
      data: JSON.stringify({
        tabId: TAB_ID,
        url: location.href,
        timestamp: Date.now(),
        root,
      }),
      headers: { "Content-Type": "application/json" },
      onload: (res) => {
        if (res.status >= 200 && res.status < 300)
          console.log("[dom-relay] init snapshot sent");
        else console.warn("[dom-relay] init rejected", res.status);
      },
      onerror: (e) => console.warn("[dom-relay] init failed", e),
    });
  }

  new MutationObserver(handleMutations).observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    characterData: true,
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", ensureToggle, { once: true });
  } else {
    ensureToggle();
  }

  // Drop tab from server on close/unload
  function notifyClose() {
    if (!broadcasting) return;
    stopConsole();
    try {
      GM_xmlhttpRequest({
        method: "POST",
        url: DEACTIVATE_URL,
        data: JSON.stringify({ tabId: TAB_ID }),
        headers: { "Content-Type": "application/json" },
      });
    } catch (e) {
      // ignore
    }
  }

  window.addEventListener("pagehide", notifyClose, { capture: true });
  window.addEventListener("beforeunload", notifyClose, { capture: true });

  console.log(
    "[dom-relay] live-sync active · toggle bottom-right to broadcast this tab",
  );
})();
