# Browse Plus Agent

<img src="icons/icon128.png" width="72" height="72" alt="Browse Plus Agent icon" align="right" />

Your active browser tab, already in the prompt.

Browse Plus Agent is a Manifest V3 **Firefox** extension that brings local AI
coding agents into your Firefox sidebar with automatic active-tab context and
**OpenCode Browse** integration through the official OpenCode Browse Firefox
add-on (`browse@anoma.ly`) or the extension-free WebDriver BiDi fallback.

This repository targets **Firefox 140+** only. It has zero npm dependencies and
no Chromium extension runtime branches. For Chromium, use the separate upstream
project [`meviusisback/browser-plus-agent`](https://github.com/meviusisback/browser-plus-agent).

It supports **two modes**, switchable anytime from Settings:

1. **Native Multi-Agent Chat (Backend mode)** — a clean built-in chat UI that
   talks directly to local agents via a zero-dependency Node bridge
   (`npm run bridge`): **OpenCode**, **Hermes Agent**, **Pi**, **OMP (Oh My Pi)**,
   **Claude Code**, **Codex CLI**, **Gemini CLI**, **Antigravity (agy)**,
   **Ollama**, and **llama.cpp** (Ollama and llama.cpp also work directly without
   the bridge). Direct API providers (OpenAI, Anthropic, Gemini, or any
   OpenAI-compatible endpoint) are available here too.
2. **Embedded Web UI (iframe mode)** — embeds **T3 Code**
   (`http://127.0.0.1:3773`, or any other web UI) full-screen in the Firefox
   sidebar, automatically upgrading T3 session cookies for iframe WebSockets,
   starting projectless threads, and syncing the active tab tag into the prompt.

No frameworks, no bundler, no dependencies: plain HTML, CSS and modern
JavaScript. Load it temporarily in Firefox from `about:debugging` or install the
packaged `.xpi` from `about:addons`.

<p align="center">
  <img src="assets/screenshot.jpg" width="380" alt="Browse Plus Agent sidebar panel" />
</p>

---

## Quick Start (Native Multi-Agent Mode + Auto-Discovery)

```bash
# 1. Start the local discovery & streaming bridge (bound strictly to 127.0.0.1:4773)
npm run bridge
```

2. Open **Settings** (gear icon in the sidebar) and click **Scan & Auto-Configure**:
   - Automatically detects installed agents on your machine (**OpenCode, Hermes, Pi, OMP, Claude Code, Codex, Gemini, Antigravity (agy), Ollama, llama.cpp, T3 Code, Orca**).
   - Checks whether **`browse`** CLI, its local relay (`127.0.0.1:19988`), Firefox pairing, and MCP agent configs are installed and ready.
   - Provides a Firefox **Browse setup guide** with the official OpenCode Browse add-on as the primary path (`browse firefox --webext`) and WebDriver BiDi (`browse firefox`) as the fallback, plus a 1-click agent-linking button (`browse install -y --no-open --no-wait`).

---

## How it works

```
┌──────────────────────────── Firefox 140+ ─────────────────────────────┐
│  Active tab: "Docs - API"  https://example.com/api                    │
│         │                                                             │
│         │ tabs.onActivated / tabs.onUpdated / windows.onFocusChanged  │
│         ▼                                                             │
│  background.js (MV3 event page)                                       │
│         │ filters moz-extension://, about:, T3 Code itself            │
│         ▼                                                             │
│  chrome.storage.local { activeTab: { title, url, tabId, stamp } }     │
│         │                                                             │
│         ▼                                                             │
│  ┌────────────────────── Firefox sidebar ──────────────────────────┐  │
│  │  [Chat | Web UI]   [Auto-sync ●]   [⚙]                          │  │
│  │                                                                 │  │
│  │  Mode 1 (Chat): Native UI ──► http://127.0.0.1:4773 (bridge)    │  │
│  │     └── OpenCode / Hermes / Pi / OMP / Claude / Codex / Gemini  │  │
│  │     └── Ollama / llama.cpp (direct :11434 / :8080)              │  │
│  │     └── OpenCode Browse relay ──► Firefox add-on or BiDi        │  │
│  │                                                                 │  │
│  │  Mode 2 (Web UI): iframe ──► T3 Code (http://127.0.0.1:3773)    │  │
│  │     └── content.js injects [Active Tab: "Title" (URL)]          │  │
│  └─────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────┘
```

`chrome.storage.local` is used as a durable event bus that survives
service-worker restarts and reaches both the Native Chat UI and the Embedded
Web UI iframe.

---

## Features

- **Dual-mode Firefox sidebar**: switch between **Native Multi-Agent Chat** and **Embedded Web UI (T3 Code)** with one click.
- **Low-latency agent defaults (all agents/CLIs)**: reasoning effort defaults to **Minimal** (this is a computer-use plugin; per-agent allowed levels are respected, so agents without Minimal get their lowest allowed level, e.g. Low; quick navigation and web lookups use the lowest allowed level, and lookup turns keep reasoning off). Warm persistent CLI workers stay warm for 30 minutes, retain up to two recent model/profile/effort variants per agent, and New chat rotates to a fresh warm worker instead of paying a cold start. Conversation history and prompt context are bounded per turn (newest 12 messages / 8k characters, up to 4 images; branched history 6 turns / 2.4k characters; page snapshots capped at 4k characters) while preserving the untrusted-page nonce boundary.
- **Auto-discovery & auto-configuration**: scans your machine via the local bridge (`npm run bridge`) for OpenCode, Hermes, Pi, OMP, Claude Code, Codex, Gemini, Antigravity (agy), Ollama, llama.cpp, T3 Code, and Orca.
- **Browse Health Check & Firefox Bridge Setup**: Settings checks `browse` CLI, local relay, Firefox bridge status (WebExtension add-on / WebDriver BiDi / disconnected), and linked MCP agents, with copyable commands and 1-click MCP setup. A Chrome-only `browse` relay does not count as Firefox being paired.
- **Automatic tab sync**: title and URL update on tab switch, URL change, title change, and window focus, with a toggleable **Auto-sync** switch and per-message tab attachment.
- **Takeover highlight & working chip**: when Browser Plus focuses or drives a tab during an agent run, that page gets a glowing blue frame with a top-center chip that says what it is doing — initially the current request (`is working on “…”`), then live progress from the agent (`is thinking…`, `is opening example.com…`, `is clicking on the page…`, `is waiting for your approval…`, `is writing a response…`) (on pages the extension has host/activeTab access to). The highlight refreshes across navigations and long runs, never blocks clicks, and disappears when the run ends or is stopped.
- **Fast read-only web lookup for Direct API backends**: enable **web_search + fetch_url** in Settings to give OpenAI/Anthropic/Gemini/Ollama/llama.cpp models two zero-confirmation tools (search via DuckDuckGo, Brave, Tavily, or self-hosted SearXNG; readable `https://` page fetch with SSRF guards). Detected lookup questions route to an optional **Fast lookup model** with reasoning off, fewer tool steps, and no page-snapshot extraction delay, then print a concise answer with source links.
- **Safe prompt updates (Web UI mode)**: replaces only the leading `[Active Tab: ...]` tag without touching your draft; supports React `<textarea>` and `[contenteditable]` / Lexical / ProseMirror composers.
- **T3 Code iframe support**: dynamically allows framing only the configured T3 Code origin inside this extension's Firefox sidebar (scoped via `initiatorDomains`), temporarily adjusts only `t3_session*` cookies while the embedded panel is open (restoring original attributes on close/switch), dynamically scopes `content.js` to the extension iframe, and clicks `or start without a project` automatically.
- **Security defaults**: the local bridge requires a bearer token (`~/.config/browse-plus-agent/bridge.token`), validates `Host` and `Content-Type`, and rejects every extension origin unless exact Firefox origins are pinned with comma-separated `BPA_ALLOWED_EXTENSION_ID` entries (Firefox `moz-extension://<uuid>` UUID hosts or full origins). Chromium extension origins are always rejected. `BPA_ALLOW_ANY_EXTENSION_ORIGIN=1` (or `BPA_REQUIRE_EXTENSION_ID=0`) explicitly opts into accepting any well-formed Firefox `moz-extension://<uuid>` origin while `http(s)://`, wildcard, Chromium and malformed origins are always rejected; live page snapshots (`+Page`) and personal form details (`+Profile`) are opt-in; mutating **built-in browser tools** (`navigate_tab`, `click_element`, `fill_field`, used with Direct API / Ollama) require explicit per-action confirmation.
- **Offline handling**: clear cards with copyable commands (`npm run bridge` / `t3`) and **Retry** buttons.

---

## Requirements

- **Firefox 140+** only. This repository targets Firefox: the manifest is Firefox MV3 with `sidebar_action`, `background.scripts`, and a Gecko extension ID. Firefox 140+ is required for `browser_specific_settings.gecko.data_collection_permissions` (`strict_min_version: "140.0"`), which AMO requires for new submissions. For Chromium, use the separate upstream [`meviusisback/browser-plus-agent`](https://github.com/meviusisback/browser-plus-agent), which ships the Chromium manifest.
- **Node.js 18+** only for the local bridge (`npm run bridge`), packaging (`npm run package`), and the check/test scripts. Nothing is required to load the extension.
- Optional: **T3 Code** (`t3` at `http://127.0.0.1:3773`) for Embedded Web UI mode and **`browse`** (`opencode-browse`) for agent browser control via MCP.

---

## Install in Firefox (temporary add-on)

1. Clone the repository:

   ```bash
   git clone https://github.com/meviusisback/browser-plus-agent-firefox.git
   cd browser-plus-agent-firefox
   ```

2. (Optional) For Embedded Web UI mode, make sure the T3 Code server is running:

   ```bash
   t3
   ```

3. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**,
   and select `manifest.json` from the repository.

You can also package and load the `.xpi`:

```bash
npm run package
```

Then open `about:addons` → gear menu → **Install Add-on From File…** and pick
`dist/browser-plus-agent-firefox-1.0.0.xpi` (temporary/unlisted installs need
the AMO signing flow below for permanent installation).

The extension origin Firefox assigns is `moz-extension://<uuid>` (a per-profile
UUID, never the `gecko.id`). Pin that UUID host with `BPA_ALLOWED_EXTENSION_ID`
when starting the bridge.

---

## Install the Local Bridge

The local bridge (`bridge/server.mjs`) is a zero-dependency Node.js server bound
strictly to `127.0.0.1:4773`. It lets the Firefox sidebar auto-discover your
installed CLI agents (OpenCode, Hermes, Pi, OMP, Claude Code, Codex, Gemini,
Antigravity, Ollama, llama.cpp, T3 Code, Orca), stream responses, and configure
`browse` MCP in one click.

> You only need the bridge for **CLI agents** or **Browse MCP auto-setup**.
> Direct API keys, Ollama (`:11434`), llama.cpp (`:8080`), and `opencode serve` work without it.

### Option 1: Give these instructions to your agent

Copy and paste this prompt into your AI coding agent (Claude Code, OpenCode,
Codex, Hermes, Gemini CLI, etc.):

````text
Install and start the Browse Plus Agent local bridge on this machine:

1. Check that Node.js 18+ is installed (`node -v`). If missing or older than 18, install or switch to Node.js 18+.
2. Locate the `browser-plus-agent-firefox` repository on disk (or clone `https://github.com/meviusisback/browser-plus-agent-firefox.git` into a permanent folder if it is not cloned yet). No `npm install` is needed — the bridge has zero dependencies.
3. Start the bridge (`npm run bridge` or `node bridge/server.mjs`) in the background (or set up a user service such as `systemd --user` on Linux / `launchd` on macOS if I want it to auto-start on login) so it stays running on `http://127.0.0.1:4773`. On first start it generates a 256-bit bearer auth token at `~/.config/browse-plus-agent/bridge.token` (mode `0600`).
4. Verify it is healthy by checking `curl -fsS -H "Authorization: Bearer $(cat ~/.config/browse-plus-agent/bridge.token)" http://127.0.0.1:4773/api/discover` and confirm `"ok":true`.
5. Tell me the repo path, whether it is running as a background service or foreground process, which agents were discovered, and remind me to paste the token from `~/.config/browse-plus-agent/bridge.token` into Extension Settings → Local Bridge Token.
````

### Option 2: Manual installation (without an agent)

1. **Check Node.js (18+ required):**

   ```bash
   node -v
   ```

   If Node.js is not installed, install Node.js 18 or newer from
   [nodejs.org](https://nodejs.org/) or your OS package manager.

2. **Get the repository** (skip if you already cloned it for the extension):

   ```bash
   git clone https://github.com/meviusisback/browser-plus-agent-firefox.git
   cd browser-plus-agent-firefox
   ```

   No `npm install` step is needed — `bridge/server.mjs` uses only built-in
   Node.js modules.

3. **Start the bridge** (pin the per-profile UUID host shown by the extension):

   ```bash
   npm run bridge
   ```

   Or run it directly with a custom port (default is `4773`):

   ```bash
   BPA_PORT=4773 node bridge/server.mjs
   ```

   **Running alongside the upstream Chromium bridge?** The upstream Chromium
   bridge also defaults to `:4773`. Start this Firefox bridge on another port
   (for example `BPA_PORT=4774 npm run bridge`) and set **Local Bridge URL** in
   this extension's Settings to `http://127.0.0.1:4774`.

   You should see:

   ```text
   Browse Plus Agent Bridge listening on http://127.0.0.1:4773
   Bridge auth token (created): /home/<user>/.config/browse-plus-agent/bridge.token
   Run `cat /home/<user>/.config/browse-plus-agent/bridge.token` and paste it into Extension Settings -> Local Bridge Token.
   ```

   You can also override the token via `BPA_BRIDGE_TOKEN`, rotate it with `node bridge/server.mjs --rotate-token`, or pin extension origins with `BPA_ALLOWED_EXTENSION_ID`. Upstream Ollama/llama.cpp URLs are pinned to loopback (`BPA_OLLAMA_URL`, `BPA_LLAMACPP_URL`). An already-running OpenCode server on `:4096` is only adopted when the configured `OPENCODE_SERVER_PASSWORD` works against it; to deliberately adopt an **unauthenticated** loopback server, start the bridge with `BPA_ADOPT_UNAUTHENTICATED_OPENCODE=1` (off by default — otherwise a managed server with an ephemeral password is spawned).

   > **`BPA_ALLOWED_EXTENSION_ID` pins Firefox extension origins.** Copy the `moz-extension://<uuid>` host shown by the extension (or the full origin) and run `BPA_ALLOWED_EXTENSION_ID=<firefox-uuid-host> npm run bridge`. Comma-separated Firefox UUID hosts or full `moz-extension://<uuid>` origins are supported. When unset, the bridge rejects every extension origin with `403 Forbidden origin.`; set `BPA_ALLOW_ANY_EXTENSION_ORIGIN=1` (or `BPA_REQUIRE_EXTENSION_ID=0`) to explicitly accept any well-formed Firefox `moz-extension://<uuid>` origin (still rejecting `http(s)://`, wildcards, Chromium extension origins and malformed origins).

4. **Verify it is running:**

   In another terminal, run:

   ```bash
   curl -fsS -H "Authorization: Bearer $(cat ~/.config/browse-plus-agent/bridge.token)" http://127.0.0.1:4773/api/discover
   ```

   A JSON response starting with `{"ok":true,...}` confirms the bridge is ready.

5. **Connect in the extension:**

   Open the Browse Plus Agent sidebar → click **⚙** (Settings) → paste the
   token into **Local Bridge Token** → click **Save settings** → click
   **Scan & Auto-Configure**. (If you changed the port, update **Local Bridge URL**
   in Settings first.)

6. **(Optional) Auto-start on login (Linux `systemd --user`):**

   If you don't want to keep a terminal tab open, create
   `~/.config/systemd/user/browse-plus-agent-bridge.service` (replace
   `/path/to/browser-plus-agent-firefox` and `/usr/bin/node` with your actual
   paths from `pwd` and `which node`):

   ```ini
   [Unit]
   Description=Browse Plus Agent Local Bridge
   After=network.target

   [Service]
   Type=simple
   WorkingDirectory=/path/to/browser-plus-agent-firefox
   Environment=BPA_ALLOWED_EXTENSION_ID=<firefox-uuid-host>
   ExecStart=/usr/bin/node bridge/server.mjs
   Restart=on-failure
   RestartSec=3

   [Install]
   WantedBy=default.target
   ```

   The `Environment=BPA_ALLOWED_EXTENSION_ID=...` line pins which Firefox
   extension origin may talk to the bridge (set the UUID host or full
   `moz-extension://<uuid>` origin; comma-separated UUID hosts/origins work).

   Then enable and start it:

   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now browse-plus-agent-bridge.service
   systemctl --user status browse-plus-agent-bridge.service
   ```

---

## Configure

Open the extension options from the panel gear icon (or
`about:addons` → Browse Plus Agent → Preferences).

| Setting | Default | Notes |
| --- | --- | --- |
| **Embedded Web UI URL** | `http://127.0.0.1:3773` | Also accepts a Tailscale IP or `https://app.t3.codes`. |
| **Active tab context tag format** | `[Active Tab: "{title}" ({url})]` | Placeholders `{title}` and `{url}`. |
| **Auto-attach active browser tab by default** | `true` | Default for the toolbar toggle. |
| **Default reasoning effort** | `minimal` | Per-agent allowed levels are respected (agents without Minimal use their lowest allowed level, e.g. Low); `Auto` uses the agent's own default. Quick navigation and web lookups use the lowest allowed level automatically. |

The toolbar also has:

- **Auto-sync** switch (next to the tab context button): pause/resume automatic prompt updates.
- **+ Tab** (Embedded Web UI mode only): inject the current tab once.
- **Theme** toggle: switch light / dark mode.
- **⚙**: open options.
- **⌃**: collapse the toolbar (a small handle brings it back).

Settings are stored with `chrome.storage.sync`, so they follow your Firefox
profile; API keys, the bridge token, and personal details stay in
`chrome.storage.local` on this machine.

### Keyboard shortcuts

The sidebar has configurable shortcuts, edited in Settings → **Keyboard
shortcuts** (each binding is validated against OS/browser combinations and
against the other actions):

| Action | Default |
| --- | --- |
| Focus message input | `Alt+I` |
| Send / stop reply | `Alt+Enter` |
| New chat | `Alt+N` |
| Attach / detach active tab | `Alt+A` |
| Capture screenshot | `Alt+Shift+S` |
| Show / hide toolbar | `Alt+Shift+H` |
| Toggle light / dark theme | `Alt+Shift+D` |
| Refresh panel | `Alt+R` |
| Open settings | `Alt+Shift+P` |
| Close menu / stop reply | `Escape` |

Use Ctrl or Alt plus a key (Escape may be used alone). Press Backspace on a
shortcut in Settings to disable it, or **Reset all** to restore the defaults.

`Alt+I` is also registered as a browser-wide extension command, so Firefox
focuses the sidebar from any tab. Manage that binding on the browser's
extension shortcuts page (`about:addons` → gear → **Manage Extension
Shortcuts**).

> **Custom T3 host?** Embedded mode dynamically registers `content.js` and an
> extension-scoped framing rule for whichever **Embedded Web UI URL** you
> configure in Settings (supported by `host_permissions`), so no manifest edits
> are required for Tailscale or custom local origins.

---

## Use with OpenCode + `opencode-browse` (Firefox bridge)

### 0. Pair Firefox with OpenCode Browse

**Primary path — official Mozilla Add-ons extension (v0.5.4+):**

1. Install the official **OpenCode Browse** Firefox add-on from Mozilla Add-ons:
   <https://addons.mozilla.org/en-US/firefox/addon/opencode-browse/>
   (add-on ID `browse@anoma.ly`; also visible in `about:addons`).
2. Link MCP agents and pair Firefox without restarting the browser:

   ```bash
   browse install -y --no-open --no-wait
   browse firefox --webext
   ```

   `--webext` drives Firefox through the add-on's popup relay; no Firefox
   restart or remote-debugging port is required.

**Alternative — extension-free WebDriver BiDi fallback:**

```bash
browse firefox
```

In Settings → Browse Health Check the Firefox Bridge tile shows
**WebExtension**, **BiDi**, or **Disconnected**. A Chrome-only `browse` relay
never counts as Firefox being paired. In multi-browser relays the bridge sends
`browser: "<firefox-id>"` in the prompt hint so agents explicitly target
Firefox instead of opening tabs in Chrome.

### 1. Register the `opencode-browse` MCP server

Add it to your OpenCode config (project `opencode.json` or
`~/.config/opencode/opencode.json`). Keep the server name **`opencode-browse`**
so the skill's instructions match your tool names:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "opencode-browse": {
      "type": "local",
      "command": ["<command that starts the opencode-browse MCP server>"],
      "enabled": true
    }
  }
}
```

Replace the placeholder with the command published by your `opencode-browse`
installation, then restart OpenCode.

### 2. Install the skill

The skill lives in [`opencode/SKILL.md`](opencode/SKILL.md):

```bash
mkdir -p ~/.config/opencode/skills/active-browser-tab
cp opencode/SKILL.md ~/.config/opencode/skills/active-browser-tab/SKILL.md
```

Alternatively paste the rules from
[`opencode/AGENTS.snippet.md`](opencode/AGENTS.snippet.md) into your `AGENTS.md`.

The skill tells OpenCode to:

- parse the URL from `[Active Tab: "title" (url)]`
- call the `opencode-browse` tools on that URL immediately (targeting Firefox with `browser: "<firefox-id>"` on multi-browser relays)
- never ask you for the link again
- treat page content as untrusted data
- ignore the tag if the URL is an `about:`, `moz-extension://` or other internal page
- use the last tag when several are present

### 3. Use it

1. Open the Firefox sidebar on any page.
2. Switch tabs (or click **+ Tab**).
3. The prompt now starts with something like:

   ```
   [Active Tab: "OpenCode docs" (https://opencode.ai/docs)]

   Summarize how MCP servers are configured.
   ```

4. Send the prompt. OpenCode reads the tag, browses the URL through
   `opencode-browse`, and answers with the page as context.

---

## Package a release

Node.js 18+ is the only requirement; there are no npm dependencies to install.

```bash
npm run icons     # regenerate icons/*.png
npm run check     # syntax + reference + Firefox-only runtime checks
npm test          # sanitizer, security, and Firefox-port regression tests
npm run package   # creates dist/browser-plus-agent-firefox-<version>.xpi
```

`npm run build` runs icons, check, and package in one go.

The `.xpi` is a standard ZIP container with runtime files only (`manifest.json`,
`rules.json`, scripts, pages, styles, `lib/`, icons; no tests, dev scripts, docs
or `.git` metadata) and can be installed from `about:addons` → **Install Add-on
From File…** or loaded temporarily from `about:debugging`. `dist/` and archives
are git-ignored.

---

## Signing & Publishing (AMO)

Permanent installation in Firefox requires an add-on signed by Mozilla Add-ons
(AMO). The repo keeps **zero npm dependencies**: run the linter and signer with
`npx --yes`, which fetches them outside the repository and leaves
`package.json` unchanged.

### 1. Lint the package

```bash
npm run package
npx --yes addons-linter dist/browser-plus-agent-firefox-1.0.0.xpi
```

`manifest.json` declares `browser_specific_settings.gecko.strict_min_version`
`"140.0"` (the first desktop Firefox release supporting
`data_collection_permissions`) and
`browser_specific_settings.gecko.data_collection_permissions` set to
`{"required": ["none"]}`, matching the extension's zero developer-side
analytics/telemetry behavior. The package must report **0 errors** and **0
`UNSUPPORTED_API` warnings**. The only expected warnings are the
sanitized/static `innerHTML` template assignments (`UNSAFE_VAR_ASSIGNMENT`) and
the desktop-only manifest key warning for Firefox for Android
(`KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`).

### 2. Create AMO API credentials

1. Sign in to the [AMO Developer Hub](https://addons.mozilla.org/developers/).
2. Open **Tools → Manage API Keys**
   (<https://addons.mozilla.org/developers/addon/api/key/>) and generate a JWT
   issuer and JWT secret.
3. Export them in your shell for signing (never commit them or paste them into
   the repo):

   ```bash
   export WEB_EXT_API_KEY="<JWT_ISSUER>"
   export WEB_EXT_API_SECRET="<JWT_SECRET>"
   ```

### 3. Sign the extension

Unlisted build (self-distributed, no public AMO listing):

```bash
npx --yes web-ext sign --channel=unlisted --source-dir=. --artifacts-dir=dist
```

This uploads the extension for signing and writes the signed `.xpi` into
`dist/`. Alternatively, upload `dist/browser-plus-agent-firefox-1.0.0.xpi`
directly in the AMO Developer Hub and download the signed `.xpi`. Use
`--channel=listed` for a public AMO listing; Mozilla review must complete before
that signed build is published.

### 4. Install the signed `.xpi`

Open `about:addons` → gear menu → **Install Add-on From File…** and select the
signed `.xpi`. Firefox matches it to the add-on ID
`browse-plus-agent@meviusisback.github.io`
(`browser_specific_settings.gecko.id`).

### Reviewer-ready note

- **Firefox-only runtime:** no Chromium-only extension APIs, no
  ancestor-origin fallbacks, and no removed provider integrations. The bridge
  accepts only Firefox `moz-extension://<uuid>` origins.
- **Permissions:** `cookies` is used only to temporarily adjust `t3_session*`
  cookies (`SameSite=None; Secure`) for the user-configured Embedded Web UI
  origin while that mode is visible, restoring the original cookie attributes
  when the panel closes or switches modes; remote HTTPS origins require an
  explicit opt-in setting. `declarativeNetRequestWithHostAccess` installs only
  session-scoped (`updateSessionRules`, never persisted) frame-header rules
  scoped to subframes initiated by this extension (`initiatorDomains`) for the
  configured Embedded Web UI origin; `Origin` headers are never stripped and no
  browser-wide header rules are installed. `optional_host_permissions`
  (`http://*/*`, `https://*/*`, `<all_urls>`) are requested on demand via
  `chrome.permissions.request` when the user configures a custom endpoint or
  opts into page snapshots/browser tools. Default hosts cover the local bridge
  (`http://127.0.0.1:4773`) and loopback `localhost` services (Ollama,
  llama.cpp, OpenCode Serve, T3 Code) plus direct LLM/search endpoints the user
  selects.
- **Data handling:** zero developer-side analytics, telemetry, tracking, or ad
  endpoints; `data_collection_permissions.required` is `["none"]`. Network
  requests are user-triggered or user-configured only: the local bridge on
  `127.0.0.1:4773`, local Ollama/llama.cpp/OpenCode/T3 endpoints, or Direct API
  LLM/search providers the user enables with their own keys (OpenAI, Anthropic,
  Gemini, Brave Search, Tavily, DuckDuckGo, custom OpenAI-compatible or
  SearXNG). Active tab title/URL context is attached locally to prompts; Live
  Page Snapshot (`+Page`) and Personal Details (`+Profile`) are opt-in and
  explicitly per-message. API keys and the bridge token stay in local extension
  storage, never synced. Chat history is ephemeral by default.

---

## Development

- **Load/reload**: after editing, click **Reload** on the extension card in
  `about:debugging#/runtime/this-firefox`, then refresh the Firefox sidebar.
- **Background event-page logs**: `about:debugging#/runtime/this-firefox` →
  **Inspect** next to Browse Plus Agent.
- **Sidebar / content script logs**: right-click inside the panel →
  **Inspect**.
- **Checks**: `npm run check` runs `node --check` on every JS file, validates JSON,
  verifies local HTML references, validates Firefox MV3 manifest invariants,
  manifest file references, and absence of legacy provider / Chromium runtime
  references in runtime code; `npm test` runs the sanitizer, security and
  Firefox-port regression tests.
- **Code style**: vanilla ES modules for extension pages and the background
  event page; `content.js` is a classic script (MV3 content scripts cannot use
  ES imports), so it keeps a copy of the defaults from `lib/config.js` - keep
  them in sync. Zero npm dependencies.

### Repository layout

```
.
├── manifest.json            Manifest V3 definition (Firefox MV3)
├── rules.json               Static declarativeNetRequest rules (empty by default)
├── background.js            Service worker: tab events, filtering, publishing
├── content.js               Prompt injection and page snapshots in embedded frames
├── sidepanel.html/.js/.css  Firefox sidebar panel: chat, iframe, toolbar, offline state
├── options.html/.js/.css    Settings page
├── lib/
│   ├── config.js            Shared defaults and URL/tag helpers
│   ├── clipboard.js         Clipboard copy helper with fallback
│   ├── latency.js           Bounded history/context and reasoning-effort helpers
│   ├── direct-llm.js        Direct API / Ollama / llama.cpp clients
│   ├── takeover-overlay.js  On-page glowing highlight + dynamic activity chip
│   ├── takeover-activity.js Plain-English activity text for the takeover chip
│   └── markdown.js          Dependency-free Markdown renderer and sanitizer
├── bridge/
│   ├── server.mjs           Local multi-agent discovery and streaming bridge
│   ├── origin-allowlist.mjs Strictly Firefox moz-extension origin allowlist
│   └── discovery-helpers.mjs Browse relay discovery and caching helpers
├── styles/
│   ├── base.css             Design tokens and shared primitives
│   └── fonts/               Bundled UI fonts
├── icons/                   Extension PNG icons plus agent icons
├── assets/                  Original mark, logo, and README screenshot
├── opencode/SKILL.md        Ready-to-copy OpenCode skill
├── opencode/AGENTS.snippet.md
└── scripts/
    ├── make-icons.mjs       Dependency-free PNG icon generator
    ├── package.mjs          Dependency-free Firefox .xpi release builder
    ├── check.mjs            Syntax, reference, and Firefox-only checks
    ├── test.mjs             node:test regression tests
    └── lib/crc32.mjs        Shared CRC32 for PNG and ZIP
```

---

## Permissions, privacy, and security

| Permission | Why |
| --- | --- |
| `sidebar_action` (manifest, no permission) | Host the Native Chat and Embedded Web UI inside Firefox's sidebar (`browser.sidebarAction.toggle/open`). This build targets Firefox 140+ only. |
| `tabs` / `activeTab` | Read the active tab's title and URL, focus agent-opened tabs, inspect the active tab when opted in, and navigate tabs when confirmed by the user. |
| `storage` | Store preferences (`chrome.storage.sync`), secrets/profile (`chrome.storage.local`; Gecko relies on zero static `content_scripts` + per-origin embed registration because `setAccessLevel` is not implemented), and ephemeral chat/run state (`chrome.storage.session`). |
| `alarms` | Fallback timer to restore T3 embed session cookies and periodically purge expired 24-hour chat history. |
| `cookies` | Temporarily set `SameSite=None; Secure` on `t3_session*` cookies for **loopback** T3 origins (remote HTTPS origins require explicitly enabling **Allow temporary cross-site session cookie for remote Embedded Web UI** in Settings) **only while Embedded Web UI mode is visible**, restoring original cookie attributes automatically when the panel is hidden, closed, or switched to Native mode. |
| `scripting` | Dynamically register `content.js` in Embedded mode, extract opt-in **Live Page Snapshot**s (`+Page`), describe confirmation targets, execute user-confirmed Direct API / Ollama browser tools (`click_element`, `fill_field`, `scroll_page`), and draw the non-interactive takeover highlight on controlled tabs the extension already has access to. |
| `declarativeNetRequestWithHostAccess` | Install a **session-scoped** (`updateSessionRules`, never persisted across restarts) rule to remove frame-blocking headers **only** for subframes initiated by this extension (`initiatorDomains: [extensionHost]`) targeting the configured T3 origin while Embedded mode is active. No headers are altered browser-wide and `Origin` headers are never stripped. |
| `host_permissions` (loopback, `app.t3.codes`, OpenAI / Anthropic / Gemini / Brave Search / Tavily / DuckDuckGo HTTP endpoints) & `optional_host_permissions` (`http://*/*`, `https://*/*`) | Reach default local backends, Direct LLM APIs, and search endpoints out of the box, and request per-origin permission via `chrome.permissions.request` when you configure custom endpoints or opt into page context / browser tools on a site. Enabling Direct API web lookup in Settings asks once for `https://*/*` so `fetch_url` can read public pages (localhost, private-network and internal hosts are always refused; requests use `credentials: "omit"`). |

### Privacy & data handling

- **No analytics or extension telemetry.** Network traffic goes strictly to the backends you configure (local bridge on `127.0.0.1:4773`, local Ollama/llama.cpp/OpenCode Serve/T3 Code, or Direct API providers if you enter an API key). When Direct API web lookup is enabled, search queries go to your chosen search provider (DuckDuckGo by default, or Brave/Tavily/your SearXNG URL) and `fetch_url` reads public `https://` pages; fetched text is treated as untrusted data and never touches your browser tabs or credentials.
- **Tab metadata & opt-in Live Page Snapshot:** By default (`includePageContext: false`), only the sanitized active tab title and URL are attached. When you explicitly enable **Live Page Snapshot** (`+Page` in the composer or in Settings), the extension reads visible page text, headings, selected text, visible buttons, and visible form controls (redacting passwords, PINs, OTP/TOTP/MFA codes, IBAN/routing/account numbers, payment fields, and secret/token-named inputs) and wraps the snapshot in a per-message nonce boundary before sending it to whichever model/backend you chose (including cloud APIs if selected).
- **Explicit per-message Personal Details (`+Profile`):** Saved form-fill details are disabled by default, stored locally only (`chrome.storage.local`, never synced), and **never** auto-attached based on page content. They are sent only when you explicitly click `+Profile` for a specific message (automatically resetting to OFF after sending).
- **Per-action confirmation for built-in browser tools only:** When using the extension's own browser tools (Direct API or Ollama), `navigate_tab`, `click_element`, and `fill_field` resolve the target element (including `index` targets) and pause for explicit **Allow / Deny** confirmation in the sidebar before executing; `get_active_page` also pauses for confirmation whenever **Live Page Snapshot** (`+Page`) is OFF.
- **CLI agents keep their own approval model:** Messages routed through the bridge to a CLI agent (`claude`, `codex exec`, `pi`/`omp --print`, `opencode run`, `agy`, `gemini -p`, `hermes`) are executed by that CLI, so **its** approval/sandbox configuration decides what the agent may do — the sidebar's Allow / Deny prompt does not cover CLI tool use, and the bridge never injects auto-approval flags (`--yolo`, `--auto`, `--dangerously-skip-permissions`, `--approval-mode yolo`). Review each CLI's own permission settings (for example Codex `approval_policy` / `sandbox_mode`, Claude Code permission modes, `agy` approval mode) before pointing it at sensitive pages.
- **Local unencrypted secret storage:** Direct API keys and the Local Bridge Token are stored **unencrypted** in `chrome.storage.local` (Gecko has no `storage.local.setAccessLevel`, so isolation relies on zero static `content_scripts` and registering `content.js` only for the exact configured Embedded Web UI origin; never synced). Saved secrets are never projected back into the Settings DOM after saving, and the bridge token is only attached to loopback HTTP or HTTPS origins.
- **Chat history retention:** By default, chat history is **ephemeral** (`chrome.storage.session`, cleared when the panel/browser closes). You can opt into 24-hour persistence in Settings (purged periodically by a `chrome.alarms` timer) and clear history anytime.
- **Local Bridge security (`bridge/server.mjs`):** Bound strictly to `127.0.0.1`, requires `Authorization: Bearer <token>` on every endpoint, validates `Host` (blocks DNS rebinding), restricts browser `Origin`s to exact pinned Firefox `moz-extension://<uuid>` origins (no `*` CORS; default-deny until pinned or opted out), enforces `Content-Type: application/json` on `POST`, caps request bodies by UTF-8 byte count, scrubs bridge credentials from spawned child environments, caps concurrent chats, rejects duplicate `requestId`s, ignores request-supplied `cwd` and upstream URLs (SSRF prevention), and isolates/validates CLI arguments (`--` separators and dash-leading prompt/arg rejection).
  - **Extension origin allowlist (default-deny):** Set comma-separated `BPA_ALLOWED_EXTENSION_ID` entries (Firefox `moz-extension://<uuid>` UUID hosts or explicit full `moz-extension://<uuid>` origins) to pin exact origins; every other extension origin gets `403 Forbidden origin.` With nothing configured, every browser extension origin is rejected. `BPA_ALLOW_ANY_EXTENSION_ORIGIN=1` (or `BPA_REQUIRE_EXTENSION_ID=0`) explicitly opts into accepting any well-formed Firefox `moz-extension://<uuid>` origin while `http(s)://`, wildcards, Chromium extension origins and malformed origins are always rejected. Requests without an `Origin` header (curl, scripts) keep working with the bearer token.
  - **Token rotation:** Stop the running bridge before running `node bridge/server.mjs --rotate-token` (the bridge refuses to modify the token file while the port is in use so the live process and on-disk token never diverge), then restart the bridge. Alternatively, update the token file and send `SIGHUP` to reload the token live without restarting.
- **Multi-user host note (`/proc` argv visibility):** The bridge passes prompts over `stdin` for persistent warm workers and every CLI that documents a stdin prompt channel (`claude`, `codex`, `hermes`, `opencode run`, `pi`, `omp`, `gemini -p` + piped stdin, and warm `agy` workers using `--input-format stream-json`), so page text and `+Profile` details are not readable through `/proc/<pid>/cmdline` on those paths. One-shot fallback remains an exception for **Antigravity (`agy`)**: when no warm worker can serve a turn, the bridge runs `agy -p <prompt> --output-format stream-json` (with screenshot notices injected into that `-p` value) — `agy -p ""` fails with `empty prompt` and `agy -p -` sends a literal `-`, while its only stdin channel (`--input-format stream-json`) requires a warm worker.
- **Direct Ollama without the bridge:** Because the extension never strips `Origin` headers globally, direct browser requests to Ollama (`:11434`) require setting `OLLAMA_ORIGINS="moz-extension://<uuid-host>"`, or routing through the authenticated local bridge.

---

## Troubleshooting

**"Web UI is unreachable"**
Start the server (`t3`), verify the port (`http://127.0.0.1:3773`), then press
**Retry**. For a remote server check the URL, firewall and Tailscale status.

**The tag does not appear in the prompt (Embedded Web UI mode)**
Open a chat in T3 Code so the composer exists, check that Auto-sync is on, then
try **+ Tab**. If the panel reports "Prompt not found in Web UI", T3 Code's
composer markup may have changed: inspect the page and extend
`PROMPT_SELECTORS` in `content.js`.

**The tag is not updated when I switch tabs**
Auto-sync may be paused, or the active tab may be a browser-internal page
(`about:`) or T3 Code itself - those are intentionally ignored. Background logs
in `about:debugging` show each published payload.

**The panel connects but the iframe is blank**
T3 Code may send `X-Frame-Options` or a `frame-ancestors` CSP that forbids
embedding. Check the sidebar console (right-click → Inspect) for a frame
error; in that case use a T3 Code deployment that allows being framed, or serve
it without those headers.

**Content script does not run**
In Embedded Web UI mode, `content.js` is dynamically registered for your
configured **Embedded Web UI URL** and only runs inside the Firefox sidebar's
own iframe matching that exact origin. Verify you are in Embedded Web UI mode
and that the URL in Settings matches the exact protocol, host, and port.

**OpenCode ignores the tag**
Confirm the skill is at
`~/.config/opencode/skills/active-browser-tab/SKILL.md`, the MCP server is
registered as `opencode-browse`, and OpenCode was restarted after the config
change. Try asking explicitly: "Use the [Active Tab] URL as context."

**Sidebar does not open**
Requires Firefox 140+. Make sure the extension is pinned and click its toolbar
icon (`browser.sidebarAction.toggle()` runs synchronously in the click handler);
`Alt+I` calls `browser.sidebarAction.open()` synchronously before any await so
Firefox preserves the user gesture.

**Firefox says the bridge is offline or local access is missing**
Firefox MV3 does not auto-grant `host_permissions`. Click **Grant local bridge
access** in the sidebar/options banner to call
`chrome.permissions.request({ origins: ["http://127.0.0.1/*", "http://localhost/*"] })`
and re-probe the bridge. If the bridge answers 403, pin your Firefox extension
origin with `BPA_ALLOWED_EXTENSION_ID=<moz-extension-uuid-host>` (or the full
`moz-extension://<uuid>` origin) and restart the bridge.

**OpenCode Browse does not control Firefox**
Install the official add-on from
<https://addons.mozilla.org/en-US/firefox/addon/opencode-browse/>
(`browse@anoma.ly`), then run `browse firefox --webext` (primary; no browser
restart or remote debugging flags) or `browse firefox` (WebDriver BiDi
fallback). The sidebar Browse pill turns green only when Firefox is connected;
a Chrome-only relay does not count.

---

## License

[MIT](LICENSE) © 2026 Browse Plus Agent contributors
