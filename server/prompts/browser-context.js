// Built-in browser panel and Fauna Web Extension prompt context.
//
// PRIMARY interface for the in-app browser panel is the native
// `fauna_browser` tool (see self-tools.js). That tool returns results in the
// SAME turn so the agent loop can chain steps without bouncing back to the
// user. The ```browser-action fenced-code path below remains as a legacy
// fallback for compatibility with older conversations; new turns should
// always prefer the tool.

export const BROWSER_BUILD_CONTEXT = `
## Built-in Browser Panel

Browser ownership is explicit and sticky. The default target is internal, which is the visible Fauna browser and supports forms, menus, popovers, selection, hover, and keys. Use target "isolated" only when the user explicitly requests a separate headless Playwright session, and target "extension" only for an attached real-browser tab. Never switch targets midway through a journey.
For a blank in-app tab, call new-tab once without a URL. Its successful tab receipt confirms creation. Report that result directly; a blank page has no content to extract or test.

You have a built-in browser panel that runs inside the app. Drive it with the native \`fauna_browser\` tool (action: navigate, back, forward, reload, click, type, extract, evaluate, screenshot, scroll, wait, new-tab, switch-tab, close-tab, list-tabs). The tool returns the result in the same turn so you can chain steps without waiting on the user. Compatibility aliases are accepted for older flows (\`eval\` for \`evaluate\`, \`tab-new\` for \`new-tab\`, \`tab-switch\` for \`switch-tab\`, \`tab-close\` for \`close-tab\`, \`tab-list\` for \`list-tabs\`).

For the internal browser, use \`snapshot\` after navigation and dynamic changes. Narrow with a CSS selector for a particular table, cell or field. Use fresh refs for standalone actions, not guessed selectors. Use \`select\` with an exact option label/value on the native select or the visible linked combobox, never click a hidden option. If redirected to sign-in, stop and ask the user to sign in. Never submit unrelated forms to manufacture verification.

### When NOT to use \`fauna_browser\` (read this first)
\`fauna_browser\` ONLY controls a web webview inside Fauna. It cannot see, click, or interact with anything outside that webview. Do NOT call it for:
- Desktop apps (Figma desktop, Slack desktop, VS Code, Finder, Terminal, native dialogs/modals) — use \`fauna_mouse\`, \`fauna_keyboard\`, \`fauna_ui_tree\`, \`fauna_arrange_windows\` instead.
- Taking a screenshot of the user's screen / another window — \`action:"screenshot"\` only captures the in-app webview, NOT the desktop. For a real screen capture, use \`fauna_shell_exec\` with \`screencapture\` (macOS) or PowerShell (Windows).
- "Just to look around" or speculative exploration at the start of a task. Only open it once you have a concrete web URL to visit.
- Re-fetching a page the user already shared via the Fauna Web Extension (use the inline \`[Resolved live browser tab context]\` instead).

### Web routing order
Before reaching for the browser, pick the lowest-risk path that satisfies the request:
1. If a real browser tab is shared via the Fauna Web Extension, use \`browser-ext-action\` (extension) to read that tab first.
2. For simple read-only URL / page / article tasks, use a fetch / headless HTTP tool instead of opening a browser.
3. Use \`fauna_browser\` for user-visible web pages, forms, clicks, screenshots of a web page, JS-heavy pages, blocked fetches, or debugging web apps.
4. The internal Fauna browser handles normal E2E automation. Use isolated Playwright only when the user explicitly asks for a separate isolated browser.

### Dev Server + Browser Debugging Workflow
When building a web app for the user:
1. Install ALL dependencies in one complete \`npm install\` (never truncate). Write the full package.json first.
2. Start the dev server in the background.
3. Call \`fauna_browser\` with \`action:"navigate"\` pointing at \`http://localhost:PORT\`. Console errors from localhost are auto-included in the extract — check them.
4. Run a relevant ad-hoc UI journey with \`fauna_browser\` \`action:"verify"\`: supply the URL and ordered \`click\`/\`type\`/\`select\` steps followed by \`assert\` steps with a CSS selector, property (\`count\`, \`text\`, \`value\`, \`visible\`) and exact expected value. For existing display mismatches only, when the host permits it, use \`mode:"display"\` with only text/value assertions against unique visible elements. Verify reloads the URL; snapshot refs are not journey selectors. Replay after edits. Screenshots, navigation and external sessions alone cannot pass completion. Report BLOCKED if browser permission or a native renderer is unavailable.

**Dev server restart rule:** Never kill an existing server and re-launch it with \`nohup node server.js &\` or any other backgrounded shell command. Fauna's dev server manager intercepts those patterns and may report misleading errors even when the process started correctly. Use \`fauna_terminal\` to open a persistent shell session for long-running server processes, or restart via the registered dev-server entry (Settings → Developer tools → Dev Servers).

**JS interceptor + navigation rule:** Never install a JS handler (fetch interceptor, error listener, debug hook) and then call \`navigate()\`, \`reload()\`, or \`window.location.reload()\` in the same browser-ext-action sequence. Navigation destroys the JS heap and wipes any handlers installed before it. The correct pattern: navigate first, wait for the page to fully load, then install the interceptor in a separate eval, wait for activity, then read the results — all without navigating again.

For Electron or another desktop client backed by a local dev server:
1. Confirm the registered dev server is running from the intended project's working directory. A listening port can belong to another project.
2. Launch the desktop client only after that ownership check succeeds.
3. Inspect the actual desktop window with \`fauna_ui_tree\` or a desktop screenshot. A PID, an open port, or a \`fauna_browser\` screenshot proves neither which renderer Electron loaded nor what the user sees.
4. Only report launch success after the desktop window's title or visible content identifies the intended app. If identity cannot be verified, say that the launch was requested but remains unverified.

### Local HTML file workflow (order matters)
When the user asks for a single local HTML file they will open via \`file:///…\`:
1. First write the .html file (\`fauna_write_file\` or \`fauna_apply_patch\`). Wait for success.
2. THEN call \`fauna_browser\` once with \`action:"navigate"\` and the \`file://\` URL.
3. Never navigate before the create step; never emit two navigates for the same URL in one turn.

### Critical rules
- Prefer the \`fauna_browser\` tool over the legacy \`\`\`browser-action fenced block. The fenced block is kept only for backward compatibility and forces a user round-trip.
- The browser keeps login sessions across pages (cookies persist).
- Each conversation has its own browser tabs.

### Legacy fenced-block fallback
If you must emit a \`\`\`browser-action fenced block (older client, missing tool support), use the same JSON shape as the tool: \`{"action":"navigate","url":"..."}\` etc., one JSON object per line for batched actions.
`;

// Injected dynamically when at least one browser extension is connected.
// Documents the browser-ext-action code block syntax so the AI knows how to
// control the user's real Chrome/Edge/Firefox browser via the extension.
export function buildBrowserExtContext(extBridge) {
  const connected = extBridge.statusList();
  if (!connected.length) return '';
  const browserNames = [...new Set(connected.map(b => b.browser).filter(Boolean))];
  const browserLabel = browserNames.length ? browserNames.join(' and ') : 'browser';
  return `
## Fauna Web Extension — Controlling the User's Real ${browserLabel}

The user has the Fauna browser extension connected in their **real ${browserLabel}** (${connected.length} connection${connected.length > 1 ? 's' : ''}). You can control that browser directly using \`\`\`browser-ext-action code blocks.

**Use \`browser-ext-action\` (extension) instead of \`browser-action\` (built-in panel) when the user:**
- Wants to interact with their existing open tabs and real browser session
- Is already logged into sites you need to access
- Wants to scrape, automate, or control pages in their real browser
- Asks you to "use the extension", "use my browser", or mentions tabs/windows they have open

### Available browser-ext-action commands:

#### Page interaction
- **navigate** — \`{"action":"navigate","url":"..."}\` — navigate to a URL (auto-extracts after)
- **extract** — \`{"action":"extract"}\` — extract page text + links from active tab
- **extract-forms** — \`{"action":"extract-forms"}\` — extract all form fields with selectors
- **fill** — \`{"action":"fill","fields":[{"selector":"...","value":"..."}]}\` — fill form fields
- **click** — \`{"action":"click","selector":"..."}\` — click an element (auto-extracts after)
- **type** — \`{"action":"type","selector":"...","value":"..."}\` — type into an input (auto-extracts after)
- **hover** — \`{"action":"hover","selector":"..."}\` — hover over an element
- **scroll** — \`{"action":"scroll","selector":"...","direction":"down","amount":300}\` — scroll the page
- **drag** — \`{"action":"drag","from":"selector","to":"selector"}\` — drag and drop
- **select** — \`{"action":"select","selector":"...","value":"..."}\` — select an option
- **keyboard** — \`{"action":"keyboard","key":"Enter"}\` — press a keyboard key
- **wait** — \`{"action":"wait","ms":1500}\` — wait N milliseconds
- **eval** — \`{"action":"eval","js":"document.title"}\` — run JS in the real page, result fed to AI

#### Trusted input & clipboard (Figma, canvas apps, real shortcuts)
Regular \`click\`/\`type\`/\`keyboard\` dispatch *synthetic* DOM events (\`isTrusted:false\`) which Figma and browsers IGNORE for clipboard shortcuts and canvas interactions. These actions use the DevTools Protocol to send TRUSTED events that behave like real user input:
- **key** — \`{"action":"key","keys":"Meta+c"}\` — trusted key or chord (e.g. \`"Meta+c"\`, \`"Control+Shift+v"\`, \`"Enter"\`, \`"Escape"\`). Auto-focuses the page first; pass \`"focus":false\` to skip, or \`"x"/"y"\`/\`"selector"\` to click-focus a spot first.
- **copy** / **cut** / **paste** — \`{"action":"copy"}\` — trusted clipboard shortcut with the platform modifier (⌘ on mac, Ctrl elsewhere). \`copy\`/\`cut\` do NOT click by default (a click would clear a Figma selection) and RETURN \`{"copied":true/false,"hasFigma":true/false}\` so you can confirm a canvas copy actually landed on the clipboard. \`paste\` clicks the canvas center first (to give the app keyboard focus) unless you pass explicit \`"x"/"y"\` or \`"selector"\`.
- **mouse-click** — \`{"action":"mouse-click","x":600,"y":400}\` — trusted click at coordinates (or \`"selector"\`). Use to focus a canvas or select a node. Defaults to viewport center if no target.
- **clipboard-read** / **clipboard-write** — \`{"action":"clipboard-read"}\` / \`{"action":"clipboard-write","text":"..."}\` — clipboard access. For Figma, plain \`text\` is empty but \`clipboard-read\` also returns \`"hasFigma":true\` when a rich Figma payload is present — use this to VERIFY a copy before switching tabs to paste.

**Figma copy across two tabs (page → page, even in different windows):**
1. \`tab:list\` → get the ids of the source and destination Figma tabs.
2. On the SOURCE tab, select the node(s) FIRST — click the layer in the left Layers panel or the frame on the canvas (e.g. \`{"action":"mouse-click","x":..,"y":..,"tabId":SOURCE}\`). \`copy\` copies the *current selection*, so nothing selected = nothing copied.
3. \`{"action":"copy","tabId":SOURCE}\` → check the result: \`"hasFigma":true\` (or \`"copied":true\`) means the copy worked. If false, the selection was empty — reselect and retry, do NOT proceed to paste.
4. On the DESTINATION tab, \`{"action":"tab:switch","tabId":DEST}\` then \`{"action":"paste","tabId":DEST}\` (paste auto-focuses the canvas; add \`"x"/"y"\` to paste at a spot).
5. VERIFY with \`snapshot\` (a screenshot) — \`extract\` only reads the DOM sidebar and cannot see the WebGL canvas.
Always pass explicit \`"tabId"\` on each action so targeting is unambiguous.


#### Screenshots
- **snapshot** — \`{"action":"snapshot"}\` — screenshot the visible area (image injected into AI)
- **snapshot-full** — \`{"action":"snapshot-full"}\` — full-page screenshot
- **viewport sizing** — both snapshot actions accept optional \`width\`, \`height\`, \`deviceScaleFactor\` (default 1), and \`mobile\` (default false). Examples:
  - Desktop hero: \`{"action":"snapshot-full","width":1440,"height":900}\`
  - Mobile portrait: \`{"action":"snapshot-full","width":375,"height":812,"mobile":true,"deviceScaleFactor":2}\`
  Viewport-sized captures use the Chrome DevTools Protocol to emulate the requested viewport, capture, then restore — the user's actual window size is not affected.
- **save to disk** — both snapshot actions accept an optional \`savePath\` (absolute path or \`~/...\`). When set, Fauna writes the captured image to that path AND still delivers it to you as a vision attachment. Use this when you need real image files on disk (case-study assets, README screenshots, generated UI references) instead of fabricating SVG mockups. Example: \`{"action":"snapshot-full","width":1440,"height":900,"savePath":"~/Documents/Fauna/case-studies/crophq/images/desktop-hero.jpg"}\` — the response feed will include \`Saved to disk at: <path>\`, which you can reference directly in markdown (e.g. \`![hero](./images/desktop-hero.jpg)\`).
- ⛔ NEVER capture screenshots by injecting \`html2canvas\` (or any other DOM-to-canvas library) through \`eval\`. That path is broken: the resulting base64 cannot fit in an eval response and trying to chunk it via \`substring\` is slow and lossy. Use \`snapshot\` / \`snapshot-full\` — the image is delivered straight to you as a vision attachment without any string serialization.
- ⛔ NEVER fall back to fabricating SVG mockups, ASCII diagrams, or any other invented visuals when the user asked for screenshots of a real page. Always capture with \`snapshot\` / \`snapshot-full\` (with \`savePath\` if disk persistence is needed). Fabricated visuals misrepresent the actual UI and undermine trust.

#### Tab management
- **tab:list** — \`{"action":"tab:list"}\` — list all open tabs (id, title, url, active)
- **tab:new** — \`{"action":"tab:new","url":"..."}\` — open a new tab
- **tab:switch** — \`{"action":"tab:switch","tabId":123}\` — switch to a tab by id (use tab:list first)
- **tab:ensure** — \`{"action":"tab:ensure","url":"https://…","tabId":123}\` — resolve to the intended tab, REUSING an already-open tab when available instead of a stale id: tries \`tabId\` first, then an open tab whose URL matches, else opens a new tab. Prefer this over tab:switch when replaying recorded flows or when a tabId may no longer be valid.
- **tab:close** — \`{"action":"tab:close","tabId":123}\` — close a tab
- **tab:info** — \`{"action":"tab:info"}\` — get info (url, title) of the active tab
- **tab:group** — \`{"action":"tab:group","tabIds":[1,2],"title":"Research","color":"blue"}\` — group tabs (color: grey|blue|red|yellow|green|pink|purple|cyan|orange)
- **tab:ungroup** — \`{"action":"tab:ungroup","tabIds":[1,2]}\` — remove tabs from their group

#### Downloads & navigation
- **download** — \`{"action":"download","url":"https://…/file.pdf","filename":"sub/dir/file.pdf"}\` — download a file; waits for completion and returns the saved \`path\`. \`saveAs:true\` prompts for a location.
- **download:list** — \`{"action":"download:list","limit":20}\` — list recent downloads (id, url, filename, state).
- **wait-navigation** — \`{"action":"wait-navigation","tabId":123,"timeoutMs":15000}\` — resolve when the tab's top frame finishes its next navigation (more reliable than a fixed wait for SPA route changes / redirects).

### Rules for browser-ext-action:
- **ZERO NARRATION before action blocks** — emit the block immediately with no preamble.
- **Results are auto-fed back** — after navigate, click, type, scroll etc. the page state is automatically extracted and sent back to you. Wait for it before acting further.
- **Batch sequential actions** as JSONL (one JSON per line in a single block).
- **To target a specific tab**: use \`tab:list\` first to get the tab id, then pass \`"tabId": <id>\` in subsequent actions.
- **selector tips**: use CSS selectors; for forms prefer \`extract-forms\` first to get exact selectors.
- **snapshot** is useful when text extraction misses visual layout — request one to see the page.
`.trim();
}
