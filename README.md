# DOM Broadcaster

Relays a live, structured view of a page's DOM from the browser to a local
server, so other tools can read and render the page as it changes. Each browser
tab relays independently to its own mirror.

```
browser tab ──userscript──▶ localhost:8787 ──▶ ./mirror/live.<tabId>.json
   (toggle on)   GM_xmlhttpRequest   relay.js      ./mirror/live.<tabId>.html
                                                        ./mirror/tabs.json
```

## How it works

- **`userscript.js`** runs on every page (`@match *://*/*`). It injects a small
  toggle in the bottom-right corner. When switched on, it snapshots the DOM,
  forces every shadow root open, and streams mutations to the relay in batches.
- **`relay.js`** is a small Express server. It keeps one DOM tree per tab id,
  applies the incoming ops, and writes a JSON and HTML mirror per tab. It also
  serves an index at `/` for navigating between tabs.

## Requirements

- Node.js 18+
- A userscript manager (Tampermonkey, Violentmonkey, etc.)
- The relay must be reachable at `http://localhost:8787`

## Setup

```sh
npm install
npm start          # or: node relay.js
```

Install `userscript.js` in your userscript manager. It targets all sites by
default (`@match *://*/*`) and is allowed to talk to `localhost`
(`@grant GM_xmlhttpRequest`, `@connect localhost`).

> Some managers are strict about ports. If requests are blocked, change
> `@connect localhost` to `@connect http://localhost:8787` (or `@connect *`).

## Using the toggle

Click the pill in the bottom-right corner of any page:

- **relay on** — the tab snapshots its DOM and streams mutations to the relay,
  plus a heartbeat every 10s.
- **relay off** — the tab stops sending; its mirror is kept until the 5-minute
  idle timeout.

The toggle is purely local: it only controls whether *this* tab sends. It does
not affect, and is not affected by, any other tab.

## HTTP API

| Method | Path | Body / query | Purpose |
| --- | --- | --- | --- |
| `POST` | `/init` | `{ tabId, url, timestamp, root }` | Replace a tab's tree with a fresh snapshot |
| `POST` | `/patch` | `{ tabId, ops }` | Apply mutation ops (`404` if the tab is unknown) |
| `POST` | `/touch` | `{ tabId }` | Heartbeat; keeps an idle tab alive |
| `POST` | `/deactivate` | `{ tabId }` | Mark a tab inactive |
| `GET` | `/tabs` | — | JSON list of tabs |
| `GET` | `/current` | `?tab=<id>` | JSON tree for one tab |
| `GET` | `/current.html` | `?tab=<id>` | HTML rendering for one tab |
| `GET` | `/` | — | HTML index linking to every tab |

## Output

Written under `./mirror/` (git-ignored, recreated on startup):

| File | Contents |
| --- | --- |
| `live.<tabId>.json` | Full tree for that tab |
| `live.<tabId>.html` | Human-readable HTML rendering |
| `tabs.json` | Index of `{ tabId, url, active, nodes, lastSeen }` |

The `/` page lists every tab with its URL, status, node count, and last-seen
time, with links to each tab's HTML and JSON mirror. It auto-refreshes every
5 seconds.

## Notes and limitations

- **Tab ids are per page load.** Reloading a page creates a new tab id, so the
  toggle resets to off and the old mirror is eventually cleaned up.
- **Idle cleanup.** Tabs that send nothing for 5 minutes are dropped and their
  files deleted. The 10s heartbeat keeps an open, broadcasting tab alive.
- **Shadow roots.** `Element.prototype.attachShadow` is overridden to force
  `mode: "open"` so closed components are still captured.
- **The injected toggle is excluded** from the mirror (tagged
  `data-dom-relay-ui`), so the UI never appears in the output.

## Project structure

```
.
├── relay.js        Express server: per-tab trees, mirrors, index
├── userscript.js   Injected toggle + DOM serialization/mutation streaming
├── package.json
└── .gitignore
```

## Live console

Update the installed userscript, restart the relay, and turn **relay on** in
the page you want to watch. Open `http://localhost:8787` and click **console**
next to that tab. The same switch enables both DOM and console broadcasting.

The feed captures common top-level page console calls (including failed
assertions and traces), uncaught errors, rejected promises, and observable
resource-load failures after you turn it on. Warnings have a yellow background,
errors red, info blue, and debug and trace gray. Error stacks and source
locations are included when the browser exposes them. Arguments are rendered
as unredacted text snapshots, including nested own properties and Error stacks,
causes, and custom fields. Getters are not invoked, cycles are marked, and
browser-internal state is not inspected. This is not interactive DevTools
object inspection.

This is not a complete DevTools mirror: earlier messages, iframe and worker
logs, and browser diagnostics that aren't exposed to the page are not
captured. Bursts can drop messages when the send queue fills.

`POST /console` accepts batches of `{ tabId, entries }`, where each entry is
`{ level, timestamp, text }`. `GET /console/stream?tab=<id>` sends a `snapshot`
followed by live batches over Server-Sent Events. The relay keeps the latest
200 entries per active tab in memory only (an 8 MiB text budget evicts older
entries, but a single larger entry is kept whole) and clears them when the tab is
removed. The server binds to IPv4 loopback; other local processes can access
it. There is no content redaction; credentials and other sensitive values in
logs will be visible to local clients. Requests still have a 50 MB body limit.
Only enable broadcasting on pages whose console output you want to share.
