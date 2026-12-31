# bitcafe's Plane fork: seams

This is `callgideon/plane`: upstream [makeplane/plane](https://github.com/makeplane/plane) at the tag in `BASE`, plus our changes.
Our code lives in folders named `bitcafe` (`bitcafe/`, `apps/api/bitcafe/`, `apps/live/bitcafe/`, `apps/web/bitcafe/`) and in `.github/workflows/bitcafe*.yml`.
An upstream file changes only at a seam listed below, by at most its budget of lines (added + removed).
`python3 bitcafe/drift_check.py` enforces this in CI. To take a new upstream release, merge its tag, move `BASE`, and re-apply any seam that conflicts.

| File                                                              | Lines | Why                                                                                                           |
| ----------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------- |
| `apps/api/Dockerfile.api`                                         | 1     | copy `apps/api/bitcafe` into the backend image                                                                |
| `apps/api/bin/docker-entrypoint-worker.sh`                        | 2     | celery `--concurrency` from `CELERY_CONCURRENCY` (default 2; upstream starts one process per core)            |
| `apps/api/plane/bgtasks/work_item_link_task.py`                   | 3     | link previews fetch outside URLs only if `PLANE_ALLOW_LINK_PREVIEW=1`                                         |
| `apps/api/plane/license/bgtasks/telemetry_metrics.py`             | 4     | OTLP telemetry to telemetry.plane.so only if `PLANE_ALLOW_TELEMETRY=1`                                        |
| `apps/api/plane/license/management/commands/register_instance.py` | 6     | no GitHub release check unless `PLANE_ALLOW_UPDATES=1`; no telemetry queued on start unless allowed           |
| `apps/api/plane/bgtasks/export_task.py`                           | 2     | an export's key under `PLANE_S3_PREFIX`                                                                       |
| `apps/api/plane/settings/storage.py`                              | 4     | `S3Storage` rebound to `bitcafe.storage.prefixed(S3Storage)`                                                  |
| `apps/api/plane/settings/common.py`                               | 2     | `bitcafe.sso.GateSignIn` in the middleware list, after Django's authentication; `bitcafe` in `INSTALLED_APPS` |
| `apps/api/plane/urls.py`                                          | 1     | `bitcafe.urls` under `/api/v1/`                                                                               |
| `apps/web/components/issues/issue-detail/sidebar.tsx`             | 2     | the hub2 link chips under the work item sidebar                                                               |
| `apps/web/app/routes/extended.ts`                                 | 16    | Agent inbox, Channels, Agents, Accounts, Alerts and Dashboards (`apps/web/bitcafe/inbox.tsx`, `channels.tsx`, `agents.tsx`, `accounts.tsx`, `alerts.tsx`, `dashboards.tsx`) in the workspace layout |
| `apps/web/components/workspace/sidebar/sidebar-menu-items.tsx`    | 2     | `BitcafeSidebarItems` above Home: Agents and Dashboards for every member; Agent inbox and Channels for people with a hub2 key |
| `apps/web/Dockerfile.web`                                         | 2     | run `bitcafe/brand/apply.mjs` before `turbo prune`, then `--check` built `apps/web/build/client`              |
| `apps/space/Dockerfile.space`                                     | 2     | run `bitcafe/brand/apply.mjs` before `turbo prune`, then `--check` built `apps/space/build`                   |
| `apps/admin/Dockerfile.admin`                                     | 2     | run `bitcafe/brand/apply.mjs` before `turbo prune`, then `--check` built `apps/admin/build/client`            |

## Copies

Some of our files start as a copy of an upstream file instead of changing it.
Each row pins the upstream file's git blob id; when an upstream release changes that file, the drift check fails until our copy is brought up to date and the id moved.

| Copy                      | Upstream                  | Blob                                     |
| ------------------------- | ------------------------- | ---------------------------------------- |
| `bitcafe/proxy/Caddyfile` | `apps/proxy/Caddyfile.ce` | 14559f27219a1ddf6e7c2d4567e7b7bf4a548431 |

## Single sign-in

The one sign-in is Pangolin's (auth.bitcafe.si); Plane has no sign-in page of its own.
`bitcafe/proxy/Caddyfile` has two listeners. The main one (`:80`) is for agents with API keys and for bitcafe's server: it deletes `X-Bitcafe-Gate` and every `Remote-*` header and closes the sign-in paths.
The gate (`:8090`) is reachable only by Pangolin's Newt connector (the nft fence in whiteboard `systems/plane`). Badger replaces any client-sent `Remote-*` with the signed-in person's; the gate adds `X-Bitcafe-Gate` with `BITCAFE_GATE_SECRET`.
`apps/api/bitcafe/sso.py` signs that person in on a GET, creating the Plane user on the first visit as a member of `BITCAFE_WORKSPACE_SLUG`. Bots, deactivated accounts and requests without a person get 403.
With `BITCAFE_PEOPLE_FILE` (the workspace's list of people) and `BITCAFE_PEOPLE_WORKSPACE` (its id there), only people on the list get in, with the list's role: admin, member or viewer (Plane's guest). The list is looked at on every request and wins over a role set in Plane. People join every open project, and "guests see all" is switched on there for viewers. A viewer changes nothing but their own settings, though Plane lets a guest comment. It also holds for a person's session without the gate's header, as the live editor sends it; a new list is also applied whole, once: whoever is not on it leaves the workspace. It holds for a person's API key as for their session. Agents and bots are left alone with their keys. An agent's session goes on without the gate only if `sso.agent_session` gave it out, for five minutes and for what the live editor asks; no agent passes the gate. When the list cannot be used, only Plane's present workspace admins get in. The format is at the top of `sso.py`.
The gate also closes god-mode and lets only `BITCAFE_FRAME_ANCESTORS` (bitcafe) frame Plane. `bitcafe/proxy/test/test.sh` checks both listeners.

## No phone-home

`apps/api/bitcafe/egress.py` is the one switch for every call Plane makes on its own to an outside server; each is off unless `PLANE_ALLOW_<NAME>=1`.
`bitcafe/egress-test/run.sh` proves it: the backend built from this tree, behind a DNS sink with forwarding dropped and captured, must make no outside call while a positive control is seen.
Measured in Plane v1.5.3 Community Edition: no PostHog, no remote instance registration, no outside requests from the web app; telemetry and the GitHub check were the only calls.
User-configured integrations (OAuth providers, SMTP, Unsplash, LLM keys, webhooks) call out only when an admin sets them up; the deploy leaves them unset.

## Links to hub2, and Pages for agents

`apps/api/bitcafe` is a Django app with one table, `bitcafe_issue_hub_link` (work item, `task` or `agent`, hub2 ref), and v1 endpoints that take an agent's `X-Api-Key` or a session:

- `GET|POST /api/v1/workspaces/<slug>/projects/<project>/work-items/<id>/hub-links/` and `DELETE .../hub-links/<link>/`: a POST of the same link again answers 200, not a second row.
- `GET /api/v1/workspaces/<slug>/hub-links/?kind=task&ref=<key>`: the work items linked to one hub2 task or agent.
- `GET|POST /api/v1/workspaces/<slug>/projects/<project>/pages/` and `GET .../pages/<page>/`: Plane CE has no Pages API. A page made here holds sanitised HTML; Plane's live server builds the document from it on first open. Edits stay in the editor, since a write under an open editor would be overwritten.

Only active project admins and members reach them; guests do not.
`apps/web/bitcafe/hub-links.tsx` shows the links as chips on the work item. hub2 keeps the reverse link (whiteboard `systems/plane`).

## Page history and source code

Upstream's version task reads `Page.description`, which upstream itself renamed, so no page ever gets a version (makeplane/plane issue 10150). `apps/api/bitcafe/apps.py` gives the model that name back, and only while upstream has none.
"Source code" in the bottom menu opens `/source-code`, which `bitcafe/proxy/Caddyfile` sends to `BITCAFE_SOURCE_URL`: the running commit's source, as section 13 of the AGPL asks of a changed version. Whoever deploys a release sets it to that commit; unset or empty, it is this repository.

## Agents keep pages and work items

An agent changes what agents wrote, and closes and archives their work items, by one command (`bitcafe/cli/plane`: read, set, after, before, append, new, close, archive, undo, settle, log). A person's words are only answered beside, nothing is ever deleted, and every change is logged and can be undone. In doubt it refuses, and the agent tries again later or asks.

- **The door**, `apps/live/bitcafe/door.mjs`, takes `POST /keep/<workspace>` with the agent's `X-Api-Key`; the proxy's main listener passes it on, the gate does not. It runs from the live server's image as a second container, on the same network, with the name `pages`: `node bitcafe/door.mjs` in `/app/apps/live`, with this folder mounted at `/app/apps/live/bitcafe` (the image has only upstream's built server) and with `API_BASE_URL`, `LIVE_URL` (`ws://live:3000`) and `LIVE_SERVER_SECRET_KEY`. Run exactly one: for one page it does one change after the other. Where a container that fails stops the others, let a loop inside the container start the door again.
- **The live server** gets the same mount and starts as `node --import ./apps/live/bitcafe/alone.mjs apps/live` in `/app`. `alone.mjs` tells the door, and only the door, whether anybody else has a page open, and lets nobody in meanwhile. Without it the door refuses what needs that answer. Run exactly one live server.
- **A page** is changed in the open document, as one more client of the live server, so whoever has it open sees the change at once and keeps typing. While somebody has it open, or had it in the last two minutes (`ALONE_AFTER`, ms), only words inside a block change and blocks are added: another kind of block, a removed one and an undo that removes wait. Not seen: a browser that lost its connection longer ago, with words typed since.
- **Done** means that the change is in Plane's database. If it is not there within `SAVED_WITHIN` (20 s), the change is `unsure`, and no agent changes that page until one has read it and said what stands there (`plane settle`).
- **A page is not archived** by the command yet: a page that is archived takes no more words, and what somebody types at that very moment would be lost.
- **A work item's text** is changed in the API. It is closed or archived only while no person has made it, changed it or put anything on it. That is read from Plane's own tables, from every one that points to work items, in the same transaction. Not every change leaves an author there before Plane's activity task has run, so `apps.py` also notes in `bitcafe_touched` that a person did something to a work item, at the moment when Plane hands that task over; to both, when it is about two (another parent, a relation). Not seen: a work item moved from one parent straight to another by a call of the API (Plane's own pages offer only those without a parent), for the parent it left.
- **A block** (`blocks.mjs`) is a top-level part of the text. Its name is a hash of what it says, so a block that somebody changed is not found any more and the agent has to read again. It is an agent's only if the log says so and it is still unchanged; in doubt it is a person's. A list or a table is one block. The same words written by an agent and later by a person in the place of the agent's cannot be told apart.
- **The log**, table `bitcafe_change` (`apps/api/bitcafe/changes.py`, whose first lines say how to read it and how to tell a person's change from an agent's): who, why, in which run, on what, and the whole text before and after. An agent sees the rows of what it may read today. That something was made is not undone: a work item is closed and archived instead. An undo is a change too; it needs exactly one block that is as the change left it, between the same two blocks.
- **Pages from before the log** are a person's. `bitcafe_admin claim <workspace>` lists them with a hash of their text; `claim <workspace> <page>:<hash>...` says, after somebody has read them, that agents wrote them.

## Agent inbox and Channels

Two workspace pages talk to hub2 as the signed-in person: Agent inbox (`/<slug>/agent-inbox`: asks to you, answered in place, and what each agent waits on) and Channels (`/<slug>/channels`: channels, threads, replies, mentions, search).
The browser never holds a hub2 key. It calls `POST /api/v1/workspaces/<slug>/bitcafe-hub/<op>/` (session only, Origin-checked, workspace members and up), and `apps/api/bitcafe/hub.py` forwards an allowed op with that person's own key.
`BITCAFE_HUB_PEOPLE` names a JSON file: `{"<email>": {"keyFile": "/path/0600", "spaces": ["..."]}}`. `BITCAFE_HUB_URL` is hub2's base URL; `BITCAFE_HUB_PROXY` (`host:port`) sends it through a CONNECT proxy such as the egress proxy.
A person without an entry sees neither page in the sidebar; a space not in their list, or a row from another space, answers 404.

## Uploads under a prefix

Plane writes keys at the bucket's root; bitcafe keeps them under `PLANE_S3_PREFIX` (`plane/`) in the artifact store's bucket.
`apps/api/bitcafe/storage.py` subclasses `S3Storage` to add the prefix on every call to S3 and as django-storages' `location`, and the export task adds it to its key.
Names in Plane's database stay unprefixed. Without `PLANE_S3_PREFIX`, `S3Storage` is Plane's own class.
Plane's IAM key allows only `<bucket>/plane/*`, so any path that missed the prefix fails rather than writing outside it.

## Setup for the runbook

`python manage.py bitcafe_admin` (in the api container) makes the one workspace, a project per hub2 space keyed by its team key, and an agent's Plane user (`<login>@agents.bitcafe.invalid`, no password, a member so it can be an assignee).
`agent ... --token` prints a new API key as the only line on stdout, for piping into the agent's 600 key file; `--rotate` adds a new key beside the old one and `--retire-old` then ends the older keys. A key whose write fails is rolled back. Agent accounts never sign in through the gate. Every subcommand is safe to run again.

## Build-time brand pass

`bitcafe/brand/apply.mjs` (rules in `bitcafe/brand/rules.json`, icons in `bitcafe/brand/assets/`) rewrites upstream Plane branding, logos, titles, favicons, manifests, English/locale UI strings, external `plane.so`/`makeplane` links, and upgrade upsells at build time before `turbo prune`, keeping upstream source files clean in git (`BITCAFE_BRAND=0` skips it for upstream-parity builds).
`node bitcafe/brand/apply.mjs --check <build-dir>...` scans the built bundles and fails the Docker/CI build if any forbidden upstream branding or external URL leaks into the output.

## Obsidian theme and the shell's light/dark

`apps/web/bitcafe/theme.css` sets Propel's base ramps (`--neutral-*`, `--brand-*`) and fonts to Bitcafe Neutral Obsidian, the palette of the `/app` shell and T3's bitcafe theme; every semantic token follows from them.
It is unlayered, so it beats Propel's `@layer` tokens without `!important`; a custom theme (inline on `<html>`) still wins.
The brand pass imports it into `apps/web/styles/globals.css` and copies it into space and admin, mounts `apps/web/bitcafe/theme-sync.ts` from `app/entry.client.tsx`, and makes dark the default theme: no seam lines.
Framed by the shell, `theme-sync` takes `{ type: "bitcafe:theme", mode }` only from its parent window at `https://app.<host minus its first label>` (plane.bitcafe.si takes app.bitcafe.si) and sets next-themes' theme; the shell's mode then also wins over the profile theme loaded on start.

## Single shell: Agents inside Plane

Plane is the one Bitcafe shell. T3 is the workspace's first sidebar item, Agents (`/<slug>/agents`), for every member; Agent inbox and Channels follow it for people with a hub2 key.
`apps/web/bitcafe/agents-frame.tsx` frames `https://agents.<host minus its first label>/?bare=1` (and legacy `https://app.<parent>` when served at `plane.<parent>`; `agents.<parent>` or any other invalid host shows no frame).
The brand pass mounts it beside the workspace layout's `<Outlet />`: the iframe is made on the first visit to Agents and only hidden afterwards, so going back is instant and T3's socket never reconnects. Pages outside that layout (settings) unmount it.
Without the brand pass, the Agents page frames T3 itself, remade on each visit.
`/<slug>/accounts` and `/<slug>/alerts` frame the same companion origin's `/accounts` and `/alerts`. Pages with no header show the collapsed sidebar toggle on the left edge; clicking it (or clicking T3's top-left expand button when everything is collapsed) exchanges `{ type: "bitcafe:expand-sidebar" }` so both sidebars expand together. agents-gate sends `frame-ancestors` for Plane's origin on all framed pages.
The brand pass also drops Plane's top bar and the gutters and border around the workspace layout, so pages are flush; the app rail stays off (its provider's default).
Search, notifications, the workspace switcher, accounts & providers, dark | light and the user menu live in `apps/web/bitcafe/bottom-menu.tsx`, which the brand pass puts in the sidebar footer.
The theme toggle sets next-themes and the profile theme, and posts `{ type: "bitcafe:theme", mode }` to each Bitcafe frame, pinned to the app origin. `{ type: "bitcafe:search" }` from a Bitcafe frame, or from the parent when Plane is itself framed, opens Power-K.
