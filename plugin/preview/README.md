# Preview

The plugin's base screens in a plain browser, on invented data or on a copy of a real database. The first reads and
writes no database at all; nothing is installed into Paseo either way. Use it to look at a screen while building it and
to take its pictures.

Run everything from `plugin/`, after `npm ci` at the repository root and in `plugin/`.

## Open it

```sh
npm run preview
```

Vite prints the address. The bar on top switches screen, layout (desktop 1280, panel 420, phone 390) and theme; the
address bar holds the same choices, so a state can be linked:

```
/?screen=base-home&theme=light&layout=phone
/?screen=base-project&p.id=p_1          a screen's params are prefixed with "p."
/?screen=preview-gallery                every shared primitive in each state
/?screen=preview-agent&p.agent=agent-daa66d13   a conversation with its composer pills; Map opens the Session map
/?screen=preview-settings               the settings screen's Projects tab: areas and session maps
```

`preview-agent` without `p.agent` lists the agents. Beside the long session (`agent-daa66d13`) there are an ended one
(`agent-17156075@studio`), one of no project with no map yet (`agent-1a7389f7`), a Chinese one in progress
(`agent-538453d7`), and `agent-new`, which Paseo lists but Task Manager has not collected.

A screen id that nothing registers yet shows a placeholder with its params. What Paseo itself would do (open an agent,
open settings) is written under the frame instead of done.

## Take pictures

```sh
npm run preview:shoot -- base-home
npm run preview:shoot -- base-review --name step1 --click "Start review · 10 Focus projects" --click Undo
npm run preview:shoot -- base-project --param id=p_1 --out /tmp/shots
npm run preview:shoot -- preview-agent --param agent=agent-daa66d13 --click Map
```

Each run writes six PNGs (three layouts, dark and light) of the whole page to the system temp directory, under
`task-manager-preview/`, and prints their paths. `--click` presses whatever carries exactly that text, in order, before
the picture is taken. The page's clock is fixed, so two runs give the same pictures. It drives the installed Google
Chrome through Playwright (a dev dependency of the plugin), so no browser is downloaded.

## How it stands in for Paseo

| Real | Here |
|---|---|
| `react-native` | `react-native-web`, by a Vite alias |
| `@getpaseo/plugin/client` (`useRpc`, `useSubscription`) | the real package, given a fake transport |
| what Paseo's bundle loader adds to it (`useHosts`, `useSettings`, `openExternalUrl`) | `host-client.ts`, which re-exports the package with these added; add what a screen needs |
| the build's Markdown-as-text loader (`CHANGELOG.md`, `OVERVIEW.md`) | a plugin in `vite.config.ts` |
| `@getpaseo/plugin/client/ui` (`Icon`, `Modal`, `SidebarRow`, ...) | `host-ui.tsx`; add what a screen needs |
| theme, `layout`, `navigation`, `openScreen` | `main.tsx`: two token sets, the three widths, an in-page router |
| the plugin's server | `fake-base.ts`, answering every `base.*` call from `fixtures.ts`; on a copy, the real handlers |

The screens come from `registerBaseScreens`, the same function the plugin calls, so a screen added there appears here.

The fake base applies the user's operations to the fixtures in memory and announces them over `base.changes`, so Undo,
Clear and the like can be tried; a reload starts over. At startup every answer is parsed with its contract from
`shared/base.ts`, and the page shows the mismatch instead of the screen if a fixture has drifted;
`tests/base-client.test.ts` checks the same in `npm test`. `tests/preview.test.ts` builds the preview there, so a
client import the stand-ins do not provide, or a file type the config cannot read, fails the tests instead of the page.

## On a copy of a real database

```sh
mkdir -p /tmp/copy && sqlite3 ~/.config/herdr-pm/herdr-pm.db ".backup '/tmp/copy/copy.db'"   # the live file is only read
npm run preview:db -- /tmp/copy/copy.db
npm run preview:shoot -- base-home --url http://localhost:5173/ --out /tmp/copy/shots
```

`preview:db` (`serve-copy.ts`) runs the plugin's own handlers, `registerBase` and the Session maps write of the
settings (`board.session-maps`), on the copy, in a small local server that the preview's Vite server proxies `/rpc`,
`/subscribe` and `/agents` to. No fixture is involved: every `base.*` answer is the real one, and `base.changes`
follows the copy. `/agents` stands in for Paseo's agent list with every agent the copy has collected, so
`preview-agent` and its Map pill work on real sessions. Everything else is as above.

It opens the copy read-write, so the copy's pending migrations apply and what you do in the preview (Undo, Clear,
queueing session maps) changes the copy, and only the copy: it writes no other file, starts no model call, and reads
no Paseo host (an item whose detail the center cleared stays cleared). It refuses the live database
`~/.config/herdr-pm/herdr-pm.db` under any name (a symbolic or hard link included), anything inside
`~/.config/herdr-pm/`, and any database with a center's writer lock beside it. Stop it with Ctrl-C.

The pictures of a copy hold real data. `preview:shoot --url` takes them from a preview already running at that
address, with the real clock rather than the fixed one, and writes them only under `/tmp` (by default
`/tmp/task-manager-preview-copy`); it refuses any other `--out`. Keep them, and the copy, out of the repository: it is
public.

## Add to the fixtures

`fixtures.ts` holds the projects (28 open, over the six templates and three areas, half in Chinese, and 14 closed), their
sessions and the model's changes of the week, with times given as distances from now. Add a project by adding a seed; its position,
health and counts are computed from the items and sessions by the same module definitions the server uses. Every name
in the fixtures is invented: the repository is public.
