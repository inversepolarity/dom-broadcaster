import express from "express";
import fs from "fs";
import path from "path";

const PORT = 8787;
const OUT_DIR = "./mirror";
const TAB_TTL_MS = 5 * 60 * 1000; // drop tabs that go quiet for 5 minutes
fs.mkdirSync(OUT_DIR, { recursive: true });

const app = express();
app.use((req, res, next) => {
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || "")) return res.sendStatus(403);
  next();
});
app.use(express.json({ limit: "50mb" }));

// Every tab relays independently to its own mirror file.
// tabId -> { registry, rootId, url, active, lastSeen }
const tabs = new Map();

function getTab(tabId) {
  let tab = tabs.get(tabId);
  if (!tab) {
    tab = {
      registry: new Map(),
      consoleEntries: [],
      consoleBytes: 0,
      consoleClients: new Set(),
      rootId: null,
      url: null,
      active: false,
      lastSeen: Date.now(),
    };
    tabs.set(tabId, tab);
  }
  return tab;
}

function ingest(serialized, parentId, registry) {
  if (!serialized) return null;
  const rec = {
    id: serialized.id,
    t: serialized.t,
    tag: serialized.tag,
    attrs: serialized.attrs ? { ...serialized.attrs } : undefined,
    text: serialized.text,
    value: serialized.value,
    checked: serialized.checked,
    parentId,
    children: [],
    shadowRootId: serialized.shadowRootId,
    iframeId: serialized.iframe ? serialized.iframe.id : undefined,
  };
  registry.set(rec.id, rec);

  if (serialized.children) {
    for (const child of serialized.children) {
      if (child) rec.children.push(ingest(child, rec.id, registry));
    }
  }
  if (serialized.shadowRoot) {
    const sid = ingest(serialized.shadowRoot, rec.id, registry);
    if (sid) rec.shadowRootId = sid;
  }
  if (serialized.iframe) {
    const iid = ingest(serialized.iframe, rec.id, registry);
    if (iid) rec.iframeId = iid;
  }
  return rec.id;
}

function removeSubtree(id, registry) {
  const node = registry.get(id);
  if (!node) return;
  for (const childId of node.children) removeSubtree(childId, registry);
  if (node.shadowRootId) removeSubtree(node.shadowRootId, registry);
  if (node.parentId != null) {
    const parent = registry.get(node.parentId);
    if (parent) {
      const idx = parent.children.indexOf(id);
      if (idx !== -1) parent.children.splice(idx, 1);
    }
  }
  registry.delete(id);
}

function applyOp(op, registry) {
  switch (op.op) {
    case "add": {
      const parent = registry.get(op.parentId);
      if (!parent) return;
      const newId = ingest(op.node, op.parentId, registry);
      if (op.beforeId != null && parent.children.includes(op.beforeId)) {
        parent.children.splice(parent.children.indexOf(op.beforeId), 0, newId);
      } else {
        parent.children.push(newId);
      }
      break;
    }
    case "remove":
      removeSubtree(op.id, registry);
      break;
    case "setAttr": {
      const n = registry.get(op.id);
      if (n) {
        n.attrs = n.attrs || {};
        n.attrs[op.name] = op.value;
      }
      break;
    }
    case "removeAttr": {
      const n = registry.get(op.id);
      if (n && n.attrs) delete n.attrs[op.name];
      break;
    }
    case "setText": {
      const n = registry.get(op.id);
      if (n) n.text = op.text;
      break;
    }
    case "setValue": {
      const n = registry.get(op.id);
      if (n) n.value = op.value;
      break;
    }
    case "setChecked": {
      const n = registry.get(op.id);
      if (n) n.checked = op.checked;
      break;
    }
    case "attachShadow": {
      const host = registry.get(op.hostId);
      if (host) host.shadowRootId = ingest(op.shadowRoot, op.hostId, registry);
      break;
    }
  }
}

function buildTree(id, registry) {
  const node = registry.get(id);
  if (!node) return null;
  if (node.t === "text") return { t: "text", text: node.text };
  if (node.t === "comment") return { t: "comment", text: node.text };
  if (node.t === "shadow-root") {
    const out = { t: "shadow-root", children: [] };
    for (const c of node.children) {
      const built = buildTree(c, registry);
      if (built) out.children.push(built);
    }
    return out.children.length === 0 && out.t === "shadow-root" && node.children.length === 0 ? out : out;
  }
  const out = {
    t: node.t,
    tag: node.tag,
    attrs: node.attrs,
    children: node.children
      .map((c) => buildTree(c, registry))
      .filter(Boolean),
  };
  if (node.value !== undefined) out.value = node.value;
  if (node.checked !== undefined) out.checked = node.checked;
  if (node.shadowRootId) {
    const s = buildTree(node.shadowRootId, registry);
    if (s) out.shadow = s;
  }
  if (node.iframeId) {
    const f = buildTree(node.iframeId, registry);
    if (f) out.iframe = f;
  }
  return out;
}

function escapeText(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeAttr(s) {
  return String(s).replace(/"/g, "&quot;");
}

function treeToHtml(node, depth = 0) {
  if (!node) return "";
  const pad = "  ".repeat(depth);
  if (node.t === "text") return pad + escapeText(node.text) + "\n";
  if (node.t === "comment") return pad + `<!--${escapeText(node.text)}-->\n`;
  if (node.t === "shadow-root") {
    let out = `${pad}<!-- #shadow-root -->\n`;
    for (const c of node.children) out += treeToHtml(c, depth);
    return out;
  }
  const attrs = Object.entries(node.attrs || {})
    .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
    .join("");
  let out = `${pad}<${node.tag}${attrs}>\n`;
  if (node.shadow) out += treeToHtml(node.shadow, depth + 1);
  for (const c of node.children) out += treeToHtml(c, depth + 1);
  if (node.iframe) out += treeToHtml(node.iframe, depth + 1);
  out += `${pad}</${node.tag}>\n`;
  return out;
}

function treeToText(node) {
  if (!node) return "";
  if (node.t === "text") return node.text;
  if (node.t === "comment") return "";
  let out = "";
  if (node.shadow) out += treeToText(node.shadow);
  for (const c of node.children) out += treeToText(c);
  if (node.iframe) out += treeToText(node.iframe);
  return out;
}

function relTime(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function renderIndex() {
  const rows = [...tabs.entries()]
    .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
    .map(([id, t]) => {
      const status = t.active
        ? '<span class="on">on</span>'
        : '<span class="off">off</span>';
      const href = encodeURIComponent(id);
      return `<tr>
        <td><code>${escapeText(id)}</code></td>
        <td class="url">${escapeText(t.url || "")}</td>
        <td>${status}</td>
        <td class="num">${t.registry.size}</td>
        <td class="num">${relTime(t.lastSeen)}</td>
        <td>
          <a href="/current.html?tab=${href}" target="_blank">html</a>
          <a href="/current?tab=${href}">json</a>
          <a href="/console?tab=${href}">console</a>
        </td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DOM Relay</title>
<meta http-equiv="refresh" content="5">
<style>
  body { font: 14px/1.5 system-ui, sans-serif; margin: 24px; color: #111; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .sub { color: #666; margin: 0 0 16px; }
  table { border-collapse: collapse; width: 100%; max-width: 1000px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #e5e5e5; vertical-align: top; }
  th { color: #666; font-weight: 600; }
  td.url { max-width: 380px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  code { background: #f2f2f2; padding: 1px 5px; border-radius: 4px; }
  a { color: #0b62d6; text-decoration: none; margin-right: 12px; }
  a:hover { text-decoration: underline; }
  .on { color: #1a7f37; font-weight: 600; }
  .off { color: #999; }
  .empty { color: #666; }
</style>
</head>
<body>
<h1>DOM Relay</h1>
<p class="sub">${tabs.size} tab${tabs.size === 1 ? "" : "s"} · <a href="/tabs">JSON index</a></p>
${
  rows
    ? `<table>
<thead><tr><th>Tab</th><th>URL</th><th>Status</th><th>Nodes</th><th>Last seen</th><th>View</th></tr></thead>
<tbody>${rows}</tbody>
</table>`
    : '<p class="empty">No tabs yet. Toggle “relay on” in a page to add one.</p>'
}
</body>
</html>`;
}

// --- per-tab persistence ---
const persistTimers = new Map(); // tabId -> timeout
let indexTimer = null;

function writeIndex() {
  const list = [...tabs.entries()].map(([id, t]) => ({
    tabId: id,
    url: t.url,
    active: t.active,
    nodes: t.registry.size,
    lastSeen: t.lastSeen,
  }));
  fs.writeFileSync(
    path.join(OUT_DIR, "tabs.json"),
    JSON.stringify(list, null, 2),
  );
}

function scheduleIndex(immediate = false) {
  if (immediate) {
    if (indexTimer) {
      clearTimeout(indexTimer);
      indexTimer = null;
    }
    writeIndex();
    return;
  }
  if (indexTimer) return;
  indexTimer = setTimeout(() => {
    indexTimer = null;
    writeIndex();
  }, 200);
}

function schedulePersist(tabId) {
  if (persistTimers.has(tabId)) return;
  const timer = setTimeout(() => {
    persistTimers.delete(tabId);
    const tab = tabs.get(tabId);
    if (!tab || tab.rootId == null) return;
    const snap = buildTree(tab.rootId, tab.registry);
    fs.writeFileSync(
      path.join(OUT_DIR, `live.${tabId}.json`),
      JSON.stringify(snap),
    );
    fs.writeFileSync(
      path.join(OUT_DIR, `live.${tabId}.html`),
      treeToHtml(snap),
    );
    fs.writeFileSync(
      path.join(OUT_DIR, `live.${tabId}.txt`),
      treeToText(snap),
    );
    scheduleIndex();
  }, 200);
  persistTimers.set(tabId, timer);
}

function removeTab(tabId) {
  for (const client of tabs.get(tabId)?.consoleClients || []) {
    client.end("event: stopped\ndata: {}\n\n");
  }
  tabs.delete(tabId);
  persistTimers.delete(tabId);
  for (const ext of ["json", "html", "txt"]) {
    try {
      fs.unlinkSync(path.join(OUT_DIR, `live.${tabId}.${ext}`));
    } catch {
      /* already gone */
    }
  }
  scheduleIndex();
}

// Drop tabs that have gone quiet for too long (closed tabs, etc.).
setInterval(() => {
  const now = Date.now();
  for (const [id, tab] of tabs) {
    if (now - tab.lastSeen > TAB_TTL_MS) {
      console.log(`[dom-relay] dropping idle tab · ${id}`);
      removeTab(id);
    }
  }
}, 10_000);

// --- endpoints ---
app.post("/init", (req, res) => {
  const { tabId, url, timestamp, root } = req.body;
  if (!tabId) return res.status(400).json({ error: "missing tabId" });
  const tab = getTab(tabId);
  tab.registry = new Map();
  tab.rootId = ingest(root, null, tab.registry);
  tab.url = url;
  tab.active = true;
  tab.lastSeen = Date.now();
  console.log(`[dom-relay] init · ${tabId} · ${url} · ${tab.registry.size} nodes`);
  schedulePersist(tabId);
  res.json({ ok: true });
});

app.post("/patch", (req, res) => {
  const { tabId, ops } = req.body;
  if (!tabId) return res.status(400).json({ error: "missing tabId" });
  const tab = tabs.get(tabId);
  if (!tab) return res.status(404).json({ error: "unknown tab" });
  if (!Array.isArray(ops))
    return res.status(400).json({ error: "missing ops" });
  for (const op of ops) applyOp(op, tab.registry);
  tab.lastSeen = Date.now();
  console.log(
    `[dom-relay] patch · ${tabId} · ${ops.length} ops · ${tab.registry.size} nodes`,
  );
  schedulePersist(tabId);
  res.json({ ok: true });
});

app.post("/touch", (req, res) => {
  const { tabId } = req.body;
  if (!tabId) return res.status(400).json({ error: "missing tabId" });
  const tab = getTab(tabId);
  tab.lastSeen = Date.now();
  res.json({ ok: true });
});

app.post("/deactivate", (req, res) => {
  const { tabId } = req.body;
  if (!tabId) return res.status(400).json({ error: "missing tabId" });
  const tab = tabs.get(tabId);
  if (tab) {
    tab.active = false;
    tab.lastSeen = Date.now();
    removeTab(tabId);
    scheduleIndex(true);
  }
  res.json({ ok: true });
});

const CONSOLE_LIMIT = 200;
const consoleLevels = new Set(["log", "info", "warn", "error", "debug", "trace", "dir", "dirxml", "table", "group", "groupCollapsed"]);

app.post("/console", (req, res) => {
  const { tabId, entries } = req.body || {};
  if (!Array.isArray(entries) || entries.length > 100 || !entries.every((entry) =>
    entry && consoleLevels.has(entry.level) && typeof entry.text === "string" &&
    Number.isFinite(entry.timestamp))) return res.sendStatus(400);
  const tab = tabs.get(tabId);
  if (!tab?.active) return res.sendStatus(404);
  const batch = entries.map(({ level, text, timestamp }) => ({ level, text, timestamp }));
  for (const entry of batch) {
    const bytes = Buffer.byteLength(entry.text);
    tab.consoleEntries.push(entry);
    tab.consoleBytes += bytes;
    while (tab.consoleEntries.length > CONSOLE_LIMIT ||
        (tab.consoleEntries.length > 1 && tab.consoleBytes > 8 * 1024 * 1024)) {
      tab.consoleBytes -= Buffer.byteLength(tab.consoleEntries.shift().text);
    }
  }
  const frame = `data: ${JSON.stringify(batch)}\n\n`;
  for (const client of tab.consoleClients) {
    if (client.writableLength > 256 * 1024) client.destroy();
    else client.write(frame);
  }
  res.sendStatus(204);
});

app.get("/console/stream", (req, res) => {
  const tab = tabs.get(req.query.tab);
  if (!tab?.active) return res.sendStatus(404);
  if (tab.consoleClients.size >= 16) return res.sendStatus(429);
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
  res.write(`event: snapshot\ndata: ${JSON.stringify(tab.consoleEntries)}\n\n`);
  tab.consoleClients.add(res);
  const heartbeat = setInterval(() => { if (res.writableLength > 256 * 1024) res.destroy(); else res.write(": ping\n\n"); }, 15000);
  res.on("close", () => {
    clearInterval(heartbeat);
    tab.consoleClients.delete(res);
  });
});

app.get("/console", (req, res) => {
  if (!tabs.get(req.query.tab)?.active) return res.sendStatus(404);
  res.set("Cache-Control", "no-store").type("html").send(`<!doctype html>
<meta charset="utf-8">
<title>Live console</title>
<style>
body { margin: 24px; font: 16px system-ui; }
.line { margin: 0; padding: 6px 10px; border-bottom: 1px solid #e5e7eb; white-space: pre-wrap; overflow-wrap: anywhere; }
.line.warn { background: #fff4ce; color: #664d03; }
.line.error { background: #fce8e6; color: #a50e0e; }
.line.info { background: #e8f0fe; color: #174ea6; }
.line.debug, .line.trace { background: #f1f3f4; color: #3c4043; }
</style>
<a href="/">Back to tabs</a>
<h1>Live console</h1>
<p id="status" role="status">Connecting…</p>
<div id="entries"></div>
<script>
const statusLine = document.getElementById("status");
const output = document.getElementById("entries");
const stream = new EventSource("/console/stream" + location.search);
let entries = [];
function render(event, reset) {
  entries = (reset ? [] : entries).concat(JSON.parse(event.data)).slice(-${CONSOLE_LIMIT});
  output.replaceChildren(...entries.map(entry => {
    const row = document.createElement("pre");
    row.classList.add("line", entry.level);
    row.textContent = "[" + new Date(entry.timestamp).toLocaleTimeString() + "] " + entry.level + ": " + entry.text;
    return row;
  }));
}
stream.onopen = () => { statusLine.textContent = "Live"; };
stream.onerror = () => { statusLine.textContent = "Disconnected"; };
stream.onmessage = event => render(event, false);
stream.addEventListener("snapshot", event => render(event, true));
stream.addEventListener("stopped", () => {
  stream.close();
  statusLine.textContent = "Broadcast stopped";
  output.textContent = "";
});
</script>`);
});

app.get("/tabs", (req, res) => {
  res.json(
    [...tabs.entries()].map(([id, t]) => ({
      tabId: id,
      url: t.url,
      active: t.active,
      nodes: t.registry.size,
      lastSeen: t.lastSeen,
    })),
  );
});

app.get("/", (req, res) => {
  res.type("text/html").send(renderIndex());
});

app.get("/current", (req, res) => {
  const tab = req.query.tab ? tabs.get(req.query.tab) : null;
  if (!tab || tab.rootId == null)
    return res.status(404).json({ error: "no snapshot yet (pass ?tab=<id>)" });
  res.json(buildTree(tab.rootId, tab.registry));
});

app.get("/current.html", (req, res) => {
  const tab = req.query.tab ? tabs.get(req.query.tab) : null;
  if (!tab || tab.rootId == null)
    return res.status(404).send("no snapshot yet (pass ?tab=<id>)");
  res.type("text/plain").send(treeToHtml(buildTree(tab.rootId, tab.registry)));
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`dom-relay server on http://localhost:${PORT}`);
  console.log(`  per-tab mirrors at ./mirror/live.<tabId>.json|.html`);
  console.log(`  tab index at ./mirror/tabs.json · list via GET /tabs`);
});
