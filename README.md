<img src="docs/assets/icon.svg" width="64" height="64" alt="">

# yubisashi 指差し

Point at elements of your running app from a review panel and hand the coding agent the exact
source `file:line`, the component chain, the selector and your comment.

The review panel lives in [cctui](https://github.com/DorskFR/cctui) as the opt-in **yubisashi**
plugin. This package is the app side: a framework-free picker that runs inside the framed app,
a `yubi dev` proxy that injects it without touching the app's config, and a Vite plugin as the
in-config alternative.

## Use without changing the app: `yubi dev`

```sh
npx -y @dorsk/yubisashi dev -- npm run dev
```

Under cctui (`cctui-daemon` on `PATH` and `CCTUI_SESSION_ID` set, as in every agent session)
that is all: the proxy listens on loopback over plain HTTP, registers itself with
`cctui-daemon preview open --port <port>` and prints the cctui preview URL, `yubisashi:
https://cctui-pv-<id>.example.com/`, which the yubisashi pane frames through cctui's tunnel
(cctui terminates TLS and authenticates the owner). The parent origin defaults to
`CCTUI_WEB_ORIGIN`; `--no-cctui` opts out. On exit it runs `preview close`.

Sessions whose adapter does not export `CCTUI_SESSION_ID` can name the session instead:
`yubi dev --session <id> -- npm run dev`. The flag wins over the environment variable.

Outside cctui, pass `--parent-origin https://cctui.example.com`. It then serves the app on
`https://127.0.0.1:4780` for the pane to frame. In both modes it:

- finds the dev server from the first `http://localhost:PORT` the command prints (Vite's
  `Local:` line), or takes `--target URL` (default `http://localhost:5173`); leave out
  `-- <command>` when the server is already running;
- proxies HTTP and WebSocket upgrades (HMR keeps working), rewriting `Host`/`Origin`/`Referer`
  toward the dev server and `Location` redirects to the app origin into relative ones; an
  upstream that breaks mid-response ends the request with a 502 instead of leaving it open;
- loads a small watcher, `/__yubi/hmr.js`, ahead of the dev server's client in every framed
  page. When Vite's hot-reload socket drops and does not come back, the pane shows "Hot reload
  lost" with a "Reload page" button instead of silently keeping stale styles;
- injects `<script type="module" src="/__yubi/picker.js">` into every HTML response (asking the
  dev server for identity encoding, decompressing when it insists), drops `X-Frame-Options` and
  rewrites CSP `frame-ancestors` to the `--parent-origin` list (repeatable, or
  `YUBI_PARENT_ORIGIN` comma-separated);
- over HTTPS, rewrites the app's cookies to `SameSite=None; Secure; Partitioned`: the review
  panel is another site, and browsers drop `Lax`/`Strict` and unpartitioned cookies in a
  cross-site frame, which would log the app out inside the pane;
- listens on `127.0.0.1` only unless told otherwise. To reach it from another device, bind the
  interface you choose with `--host ADDRESS` (or `YUBI_HOST`); nothing scans the machine's
  interfaces, and only the address you configure is printed or put in a certificate;
- serves HTTPS with your certificate when given `--cert FILE --key FILE` (or `YUBI_TLS_CERT` /
  `YUBI_TLS_KEY`), e.g. one from your own CA for a DNS name, printed with `--advertise NAME`
  (or `YUBI_ADVERTISE`). Otherwise it generates one per local address, naming only the address
  the browser connected to, with `mkcert` when it is on `PATH` (trusted by browsers that trust
  its CA) or a self-signed one from `openssl`, cached in `${XDG_CACHE_HOME:-~/.cache}/yubisashi/`.
  A self-signed certificate must be accepted once by opening the URL in a tab. `--http`
  disables TLS (with a warning when not on loopback).

Keep machine-specific settings (`YUBI_HOST`, `YUBI_ADVERTISE`, `YUBI_TLS_*`, `YUBI_PARENT_ORIGIN`)
in your own environment, not in the project.

When ready it prints the URL, `yubisashi: https://<host>:4780/`, which cctui
picks up to open the yubisashi pane. The proxy serves only the app and the picker; there is no API
and no token. `Ctrl-C` (or stopping the background task) kills the dev command with it.

The package also ships `skill/SKILL.md`, a Claude Code skill describing the review loop for an
agent.

## Looking: `yubi look`

The agent can read what the user's browser shows, through the same pane. `yubi dev` opens a
request channel between the CLI and the framed picker; `yubi look` uses it from the directory
where `yubi dev` was started.

```sh
yubi look page                        # route, title, viewport, scroll, device pixel ratio, focus
yubi look dom [selector]              # the live DOM, compact; default root is body
yubi look styles <selector>           # computed style, box model, rect, visibility, source
yubi look measure <selA> <selB>       # distances and alignment between two elements
yubi look shot [selector]             # PNG of the app: the shared tab's pixels, else a DOM render
yubi look shot [selector] --live      # only the shared tab's pixels, or an error
```

Every command takes `--json` (raw JSON) and `--timeout S` (default 15 s, 60 s for `shot`).

- `look dom` serializes the DOM as the user has it: current form values (`:value="…"`,
  `:checked`), runtime classes, open/closed state. `<script>`/`<style>` bodies are dropped, SVG
  path data collapsed, long text and attributes cut, subtrees past `--depth N` (default 12)
  replaced by `<!-- N children -->`, and the whole thing capped at `--max-bytes N` (default
  40960) with a `<!-- truncated -->` marker. Elements rendered by Svelte in dev carry
  `data-yubi-src="file:line"`. A selector matching nothing or several elements is an error that
  lists the count and the first matches.
- `look styles` prints what differs from a bare element of the same tag (a probe appended to
  `body` and removed at once), or `--props a,b` / `--all`; `--pseudo ::before` targets a
  pseudo-element. It adds the content/padding/border/margin boxes, `getBoundingClientRect`, a
  visibility verdict (display, visibility, opacity, zero size, off-screen, covered by which
  element), the `var(--x)` values the element uses, the source `file:line` and the component
  chain. With several matches it takes the first.
- `look measure` takes the first match of each selector and prints both rects, the distance
  between their nearest edges on each axis (or, when they overlap on an axis, the overlap and
  how far B's start and end sit from A's), and the edges and centres that line up within
  0.5 px or miss by up to 3 px, with the source `file:line` of both. The numbers come from the
  same code as the pane's ruler mode, so they match what the user saw.
- `look shot` has two sources. While the user shares the tab from the pane (see
  [Sharing the tab](#sharing-the-tab)) it is a frame of what the browser shows, cropped to the
  framed app, or to the element when it lies entirely inside the viewport. Otherwise, or when a
  live frame cannot be had (a warning line says why), it is a DOM raster. `--live` fails instead
  of falling back; `--raster` always renders the DOM. `--json` tells which one it was in
  `source`: `tab` or `raster`.
- The DOM raster draws the viewport or one element with a DOM-to-canvas renderer
  ([modern-screenshot](https://github.com/qq15725/modern-screenshot)) inside the user's tab, no
  permission prompt. The renderer is a separate chunk, `/__yubi/raster.js`, fetched on the first
  shot; the picker itself stays dependency-free. The PNG lands in `.yubisashi/shots/<timestamp>.png`
  (or `--out FILE`), `--scale N` sets the pixel ratio (and always renders the DOM: a live frame
  comes at the screen's own ratio), and a warning line lists what a raster
  cannot show: cross-origin images without CORS, `<video>`, some filters and
  `backdrop-filter`, canvases tainted by cross-origin content. A viewport shot keeps the boxes of elements wholly below or
  right of the viewport but skips what is inside them, so long pages stay cheap. It has a time
  budget (the request timeout minus 3 s) and a size budget (9 MB of PNG data); going over
  either fails with that reason.

Errors are explicit: "no `yubi dev` running here", "no browser has the app open" (nothing is
subscribed: a plain tab on the preview URL never serves looks), "the user has turned looking
off", "the browser did not answer", "the tab answering this request went away". Each exits
non-zero with its own code.

The event stream to the tab survives being cut: tunnels in between end long requests (the cctui
preview does every minute), so a dropped stream keeps its tab and pending requests for 5 s; on
reconnect the pending requests are sent again (the picker ignores ids it has seen). A tab that
unloads says so and stops receiving requests at once.

## Sharing the tab

The pane's screen button shares the tab cctui runs in, so `yubi look shot` returns the app
as the browser shows it: videos, cross-origin images, filters and canvases included. The browser asks
first and offers only this tab. While sharing, the button stays lit, the status bar shows
"Sharing tab" and the browser shows its own notice.

- Only the framed app leaves the pane. Chrome and Edge crop the capture themselves: with
  element capture where it exists, which also leaves out cctui's own popovers over the app,
  else with region capture. A browser with neither gets the frame cut out of the tab's image.
- It never starts without a click. It ends with the same button, the browser's own notice, the
  "Let the agent look" switch, a change of preview, or closing the pane. A reload keeps it.
- A screen, a window or another tab is refused.
- Frames come from a video stream: an odd width or height loses its last pixel, and colours can
  be slightly off. Read exact colours with `look styles`.
- The button is absent where the browser cannot share a tab (phones, plain-HTTP pages).

## Ruler mode

The pane's ruler button (or `R`, in the pane or the app) turns on ruler mode, like Figma's
Dev Mode or the browser's inspect overlay:

- hovering an element outlines it with its `W × H`, and its padding and margin as tinted
  bands with their values;
- a click selects element A; hovering another element B draws red distance lines with px
  labels between their nearest edges, horizontally and vertically (or the insets when one
  overlaps the other);
- when edges or centres of A and B line up within 0.5 px a magenta guide shows it; when they
  are 1–3 px off, the near miss is flagged in amber with its offset;
- the pane's grid select draws a 4, 8 or 16 px grid over the app; rulers along the top and left
  edges show the cursor position;
- clicking B completes the measurement: the comment that lands in the composer carries a
  `measure (ruler):` block with both elements, their source `file:line`, the distances and the
  alignment deltas. `Esc` drops A, then leaves ruler mode.

Ruler and pick mode exclude each other. The overlays live in the picker's own layer, so
`look dom` and `look shot` never see them.

## Navigating and pointing: `yubi go`, `yubi show`

```sh
yubi go /settings?tab=2              # same-origin path; prints the look page summary
yubi go /sessions --scroll '#row-20' # then scroll an element into view
yubi go back | forward | reload
yubi show '.badge' --label 'too dark' [--all] [--ttl S]
yubi show --clear
```

- `go` drives the app's client router when there is one: it clicks a hidden link to the path,
  which SvelteKit (and other link-intercepting routers) take without reloading; routers that
  keep their own `history.state` get a `pushState` + `popstate`; anything else gets
  `location.assign`, and the CLI waits for the new document to connect. It then waits for the
  DOM to be quiet for 300 ms (5 s cap). Cross-origin URLs are refused, and so is any navigation
  while the user has unsaved text in a focused field ("user is busy"). `back`/`forward` use the
  Navigation API, so they never move the page that frames the app. The pane lists "Agent
  navigated: /from → /to" and its address field follows.
- `show` outlines the first match (every match with `--all`, up to 50) in the picker's style
  with a numbered tag and the label, scrolls it into view, follows it on scroll and resize,
  and removes it after `--ttl` (default 10 s, `0` keeps it), on `--clear`, or when the user
  clicks it. Calls stack, numbered 1, 2, 3… until all are gone. It prints each number with its
  selector and source `file:line`; 0 matches is an error. The overlay takes no pointer events
  except its tag (click to dismiss). The pane lists "Agent showed: <label>"; clicking the entry
  scrolls back to it.
- Both go through the look channel and the same "Let the agent look" switch.

### Security model

- `yubi dev` generates a random token per run and writes `{ scheme, host, port, token, pid }` to
  `.yubisashi/dev.json` in its working directory (mode 0600, next to a `.gitignore` that
  excludes the directory), removed on exit. `POST /__yubi/look` requires
  `Authorization: Bearer <token>`: the cctui tunnel also arrives on loopback, so loopback alone
  is not proof of who is asking.
- The proxy answers only to `localhost`, IP addresses, the target's name and the `--advertise`
  name; any other `Host` gets a 403, so a DNS-rebinding page cannot reach the dev server.
- Only the page itself and `--parent-origin` may frame the app, and the picker starts looking for
  requests only once the pane has told it the user's choice.
- The picker side (`GET /__yubi/look/events`, `POST /__yubi/look/result/:id`,
  `POST /__yubi/look/state/:sub`) is reached through the pane's frame, so it is protected by the
  tunnel's owner authentication, like the app itself. Request ids are unguessable nonces, a
  result is accepted once per id and only while that request is pending, and results are capped
  at 10 MB. With several framed tabs, a request goes to the most recently active one only.
- Consent: the pane has a "Let the agent look" switch, on by default and remembered per user
  (browser storage). While it is off the proxy answers 403 and the CLI says so. Every served
  request is announced to the pane as `look:served` and shown as "Agent looked: styles
  `.card > h2`", with a counter in the status bar.
- The picker subscribes only when it is framed by an allowed origin and was injected by
  `yubi dev` (the Vite plugin has no look channel). `yubi dev --no-look` turns the channel off
  altogether; `--look-timeout S` changes the default wait.

- Tab capture: the pane holds the stream and gives out single PNG frames, only while the user
  shares and allows looking, only to the framed document at the preview's origin, and only of
  that frame.

## Use as a Vite plugin

```sh
npm install --save-dev @dorsk/yubisashi
```

```ts
// vite.config.ts
import { yubisashi } from '@dorsk/yubisashi/vite';

export default defineConfig({
	plugins: [sveltekit(), yubisashi()],
});
```

```sh
YUBI_PARENT_ORIGIN=https://cctui.example.com npm run dev
```

The yubisashi pane frames only cctui previews, so publish the dev server with
`cctui-daemon preview open --port <port>` (or use `yubi dev`, which does it for you). Press `C` or the ⌖ button, click an element (shift-click adds more, `Esc` backs
out) and write the comment.

The plugin only runs under `vite dev` (`apply: 'serve'`) and does nothing at all unless
`YUBI_PARENT_ORIGIN` (comma-separated origins) or the `parentOrigin` option is set. When active,
it:

- injects `<script type="module" src="/@id/__x00__virtual:yubisashi">` into every HTML
  response, which calls `createPicker({ parentOrigin })` only when the page is inside an iframe;
- drops `X-Frame-Options` and rewrites CSP `frame-ancestors` to the configured origins so the
  panel may frame the app.

An `https` parent cannot frame a plain `http` page unless it is on `localhost`, so run the dev
server over https (`server.https`) when it lives anywhere else.

Source locations come from Svelte 5's dev-mode `__svelte_meta`. Other frameworks still get
selector, text, attributes and HTML.

## Picker on its own

```ts
import { createPicker } from '@dorsk/yubisashi/picker';

if (window.parent !== window)
	createPicker({ parentOrigin: ['https://cctui.example.com', 'http://localhost:5555'] });
```

The picker talks to the parent window through `postMessage` only. It accepts messages solely
from `window.parent` at an allowed origin; with several origins it pins itself to the one that
frames the document (`ancestorOrigins` / `referrer`), otherwise to the first allowed origin
that sends a valid message.

## Protocol

Every message, both ways, carries `yubi: 1`; anything without it is ignored.

Parent → app:

| type         | fields                     |
| ------------ | -------------------------- |
| `pick:start` |                            |
| `pick:stop`  |                            |
| `pick:clear` | `id?: number` (pin the selection to comment #id) |
| `pins:set`   | `pins: { id, selector }[]` |
| `look:allow` | `allowed: boolean` (the consent switch) |
| `show:focus` | `id: number` (scroll back to highlight #id) |
| `ruler:set`  | `on: boolean`, `grid?: number` (grid size in px, 0 for none) |
| `capture:state` | `sharing: boolean` (the pane shares its tab) |
| `capture:frame` | `requestId: string`, `png?: ArrayBuffer` (transferred) or `error?: string` |

App → parent:

| type            | fields                                          |
| --------------- | ----------------------------------------------- |
| `route`         | `route: string`                                 |
| `pick:state`    | `picking: boolean`                              |
| `pick:hover`    | `target: Target \| null`                        |
| `pick:selected` | `targets: Target[]`, `route`, `viewport`, `measure?: { a: Rect, b: Rect }` (ruler mode: targets are A and B) |
| `ruler:state`   | `on: boolean`                                   |
| `pick:cancel`   |                                                 |
| `pin:open`      | `id: number`                                    |
| `look:served`   | `kind: string`, `selector?: string`             |
| `agent:navigated` | `from: string`, `to: string`                  |
| `agent:showed`  | `id: number`, `label: string`                   |
| `hmr`           | `status: 'connected' \| 'lost'`                 |
| `capture:request` | `requestId: string` (answered by `capture:frame`) |

`Target`: `tag`, `selector`, `text`, `html`, `attrs`, `rect`, `source?: { file, line, column }`,
`stack: Frame[]` (the components that rendered it). Types and the `isParentMessage` /
`isChildMessage` guards are exported from `@dorsk/yubisashi/picker`.

Proxy ⇄ picker (HTTP, only under `yubi dev`):

| endpoint                        | who    | what                                                                                             |
| ------------------------------- | ------ | ------------------------------------------------------------------------------------------------ |
| `POST /__yubi/look`             | CLI    | `{ kind, args, timeout? }` with the bearer token; held until a result; 503 no browser, 504 timeout, 403 looking off |
| `GET /__yubi/look/events?sub=…` | picker | SSE stream of `{ id, kind, args }`                                                               |
| `POST /__yubi/look/result/:id`  | picker | `{ ok: true, data }` or `{ ok: false, error }`, accepted once                                    |
| `POST /__yubi/look/state/:sub`  | picker | `{ allowed }`; also marks that tab as the active one. `{ leaving: true }` on page hide           |
| `GET /__yubi/raster.js`         | picker | the DOM-to-canvas renderer, fetched on the first `shot`                                          |

## cctui plugin

The same picker as a [cctui](https://github.com/DorskFR/cctui) runtime plugin: a **yubisashi**
pane next to the conversation that lists the session's cctui previews
(`GET /api/v1/sessions/{id}/previews`), frames the newest through a single-use ticket
(`/__cctui/auth?ticket=…`) and offers a selector when there are several, and an "Open in
yubisashi" action on every assistant line of the form `yubisashi: <url>` that selects the matching
preview. Picked elements land in the composer as `[yubisashi #N]` blocks. The plugin ships the
`yubisashi` skill so the agent knows how to start the proxy.

Install it on the cctui server:

1. Download `yubisashi-<version>.tgz` from the
   [release](https://github.com/DorskFR/yubisashi/releases) and extract it into the server's
   `CCTUI_PLUGINS_DIR`: `tar -xzf yubisashi-<version>.tgz -C "$CCTUI_PLUGINS_DIR"` (it creates
   `yubisashi/plugin.json`, `yubisashi/web/index.js` and `yubisashi/skills/yubisashi/SKILL.md`).
2. Rescan (`POST /api/v1/plugins/rescan` as an admin, or restart the server).
3. In cctui, open Settings → Plugins and enable **yubisashi**. Nothing else to configure:
   `yubi dev` finds `cctui-daemon` and the session on its own.

The plugin is built from `cctui-plugin/` with `npm run build:cctui` into `dist-cctui/` (the
folder plus the tarball). It imports Svelte and Tsumikit from the host's `/plugin-runtime/*`, so
it is compiled against the Svelte version the cctui webui ships.

## Develop

```sh
npm install
npx playwright install chromium
npm run lint    # biome
npm run check   # tsc
npm test        # builds dist, then Playwright tests for the picker and the Vite plugin (plain Vite + SvelteKit)
```
