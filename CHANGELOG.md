# Changelog

All notable changes to Mission Control will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added

- **Tailnet access through Tailscale Serve (2026-12-16)** - MCK stays on
  `127.0.0.1:3021` (start it with `npm run dev:n8n`; plain `npm run dev`
  listens on every interface);
  `tailscale serve --bg --https=3021 http://127.0.0.1:3021` publishes it to
  the tailnet. `MCK_TAILNET_HOSTS` (exact `*.ts.net` names) adds those names
  to Next's `allowedDevOrigins`, and the new `src/proxy.ts` lets a request
  that came through Serve in only on a listed name and with a
  `Tailscale-User-Login` listed in `MCK_TAILNET_LOGINS` (a spoofed
  `Host: localhost` through Serve is refused), refuses cross-site requests,
  framing and Funnel traffic there, and sends `frame-ancestors 'none'` /
  `X-Frame-Options: DENY` on listed names. Unset, nothing changes, so never
  turn on Serve without both settings; a malformed entry turns tailnet access
  off; plain local requests are unaffected. See [docs/TAILNET_ACCESS.md](docs/TAILNET_ACCESS.md).
  A non-blank `MCK_TAILNET_HOSTS` or `MCK_TAILNET_LOGINS` with no entries
  (only commas) counts as malformed and also turns tailnet access off, and the
  README quick start now starts MCK on loopback with `npm run dev:n8n`.

- **Design-token drift check (2026-10-18)** - `npm run design:drift` runs
  Dembrandt 0.39.2 (pinned, through `npx`) against `/`, `/workspace/default`
  and `/settings`. It compares the rendered design tokens with the baseline in
  `docs/design-drift/baseline/` and fails when a route's drift score is above
  10. Use `--update-baseline` after an intended visual change. Chromium comes
  from the repo's Playwright install over CDP, so the check downloads no extra
  browser. A non-blocking `Design drift` job in Runtime Regression runs it on
  every pull request. See `docs/design-drift.md`.

- **Static, backend-free demo build and the Direction B "Evolve" look (2026-10-22, #196, stacked on #194)** -
  `npm run build:demo` (sets `NEXT_PUBLIC_DEMO_MODE=1`) exports a static site
  to `out-demo/` that runs in the browser on fictional fixtures (6 agents, 22
  tasks) behind a "Demo with sample data" banner. API routes are left out of
  that build, `/api` calls are answered from fixtures, and operator-only
  panels show "Not available in the demo". A normal `npm run build` contains
  none of the demo code or fixtures. Caveat: `build:demo` also writes its
  build into `.next/`, so run `npm run build` again before `next start` in a
  checkout where the demo was built. The Evolve pass adds warm graphite
  tokens with one yellow accent, extracts `BoardLane` and `TaskCard` from
  `MissionQueue` (closes #48) with a "Needs you" filter chip, and sweeps raw
  palette literals to `mc-*` tokens. Merged with dev's #197 status bar: the
  runtime filter and board count live in the board header, GitHub status and
  the Inbox gate live in the status bar. All nine captured surfaces were
  re-probed at the merge commit.

### Fixed

- **Same-origin check on every mutating API route (2026-12-18)** -
  `src/proxy.ts` now runs `rejectCrossSiteRequest` from
  `src/lib/same-origin-guard.ts` on every `POST`, `PUT`, `PATCH` and `DELETE`
  under `/api`, so a browser request sent from another site gets 403 before
  it reaches any route, local or tailnet. The rules are the ones the
  retention route already used: `Sec-Fetch-Site` decides alone when present,
  otherwise `Origin` must match the request's scheme and host, and requests
  with neither header (curl, scripts, agents, incoming webhooks such as
  `/api/webhooks/agent-completion` and `/api/n8n/mck-sync-status`) pass
  unchanged. `GET`, `HEAD`, `OPTIONS` and paths outside `/api` are not
  checked. Content-Type rules stay per route, so file uploads and webhook
  bodies are unaffected. `npm run test:same-origin-guard` now also runs
  `tests/api-same-origin-proxy.test.ts`, which also fails if a mutating route
  handler is added outside `src/app/api`.

- **Dispatch retention accepts only same-origin JSON (2026-12-17)** -
  `POST /api/dispatch-attempts/retention` now refuses a browser request from
  another site with 403. When `Sec-Fetch-Site` is sent it decides alone
  (`same-origin` and `none` pass; `cross-site`, `same-site` and anything
  else are refused), so a reverse proxy that rewrites `Host` does not break
  same-origin use. Without it, an `Origin` header must parse (`null` is
  refused) and match the request's scheme and host, taken from the first
  `X-Forwarded-Proto` / `X-Forwarded-Host` value when present, else from the
  request URL and `Host`, ignoring case and default ports. A browser request
  (one that sends `Origin` or `Sec-Fetch-Site`) with a non-empty body must
  use `Content-Type: application/json` or gets 415; an empty body with no
  Content-Type is still a dry run. Callers that send neither `Origin` nor
  `Sec-Fetch-Site` (curl, scripts, agents) are unaffected: no Content-Type
  is required, and `dry_run` still defaults to true. The checks live in
  `src/lib/same-origin-guard.ts` for reuse by other mutating routes;
  `npm run test:same-origin-guard` covers them and runs in CI.

- **44px touch targets on Import GitHub and New Task (2026-12-17)** - the two
  board header buttons now carry `min-h-11 min-w-11`, matching the Needs you
  chip, runtime filter chips and drag handle from #194, so their hit area is
  at least 44px at 375px. Their focus-visible rings are unchanged
  ([#231](https://github.com/iMelki/mission-control-kanban/issues/231)).

- **Closed GitHub issues can move to Done without a dispatch contract (2026-12-05)** -
  `PATCH /api/tasks/{id}` with `{"status":"done"}` no longer returns 409 when
  the linked issue is already closed. The task records
  `done_exemption: "closed_on_github"` and `done_exemption_at`. The PATCH does
  not change `dispatch_metadata` or `github_source`, and it does not call
  GitHub: the open/closed state is the value sync already stored
  (`source_issue_state`, exposed as `github_source.state`), or `issue_closed`
  on the latest needs-evidence sync event when that column is empty. Open
  issues still need the full contract, and so does every column other than
  Done. A GitHub sync dry run classifies "issue closed, card not Done" as
  `auto_resolve` (the card can be moved to Done) instead of contract-blocked
  drift. Project Status Blocked is unchanged
  ([#214](https://github.com/iMelki/mission-control-kanban/issues/214)).

- **`dev:n8n` binds MCK to 127.0.0.1 only (2026-11-12)** - `npm run dev:n8n`
  used `--hostname 0.0.0.0`, which published the Next dev server on every
  interface. It now binds `127.0.0.1:3021`.
  `tests/env-example-port.test.mjs` rejects any `0.0.0.0` in that script.
  [docs/N8N_SCHEDULED_SYNC.md](docs/N8N_SCHEDULED_SYNC.md) records why the
  twice-daily n8n schedule can stop reporting (n8n/Docker down, workflow
  inactive, or Docker `mck.host` pointing at a Tailscale/LAN IP that cannot
  reach a localhost-only MCK) and the operator steps to bring it back
  without opening n8n beyond loopback.

- **Commit the Next.js agent-rules block in `AGENTS.md` (2026-10-05, #187)** -
  Next.js 16.3 `next dev` writes a managed `<!-- BEGIN:nextjs-agent-rules -->`
  block into `AGENTS.md` whenever it detects an AI coding agent and the block
  is missing or stale. That left the live checkout's tracked `AGENTS.md`
  modified after every start, so the next governed start was refused with
  `tracked-source-changes`. The block is now committed exactly as Next.js
  16.3.6 writes it (the same bytes as the live checkout's diff), as
  content-factory and command-center already do, so a start leaves
  `git status --porcelain` empty. `tests/agents-md-next-rules.test.mjs` asks the
  installed Next.js (`hasCurrentAgentRules`) whether `next dev` would rewrite
  the file, so a Next.js upgrade that changes the block text fails `npm test`
  in its own pull request instead of at the next live start.

- **Route-level regression tests for every receipt identity field (2026-09-27)** -
  The completion webhook route binds a completed receipt to its persisted
  dispatch attempt, but only the base SHA and changed-path scope had route
  tests. `tests/factory-webhooks.test.ts` now also rejects a wrong envelope id,
  repository slug, correlation id, and task revision with 409. Each case was
  shown to fail when its check in `lifecycleRejection` is removed. This closes
  the #136 route question without a two-phase restructure, because the route
  already enforces all five fields.

- **Hide the SQLite GC regression child on Windows (2026-09-27, #179)** -
  The `spawnSync` test child now sets `windowsHide: true`, matching the repo's
  existing unattended child-process pattern. This changes only test process
  presentation, not the native-addon fix or runtime cleanup semantics.

- **`.env.example` now uses the canonical MCK port 3021 (2026-09-26)** -
  `PORT` and the sample `MISSION_CONTROL_URL` still said legacy `3002`, which
  the agent-settings port registry keeps as manual-fallback evidence only.
  `tests/env-example-port.test.mjs` pins the example to 3021 and to the
  `dev:n8n` port and factory base URL, so the three cannot drift apart again.

- **Stop the Runtime Regression server aborting in SQLite GC (2026-09-26)** -
  Upgrade `better-sqlite3` from 11.x to 13.0.3 (Node-API). The 11.x
  `node::ObjectWrap` destructor aborts Node 24 with
  `RemoveEnvironmentCleanupHook ... (env) != nullptr` when a dropped prepared
  statement is finalized by a GC that V8 runs from a task, with no JS context
  entered. That killed the standalone server mid-smoke and failed
  runtime-regression intermittently after the Next.js 16.3.6 upgrade.
  `tests/sqlite-gc-finalizer.test.mjs` reproduces the abort on 11.x and passes
  on 13.x. `scripts/prepare-factory-workspace.mjs` now accepts the bundled
  prebuild as a ready binding.

- **Upgrade the pinned Next.js security baseline (2026-09-24, #171)** - Pin
  `next` and `eslint-config-next` to 16.3.6 with a refreshed lockfile. The
  local production audit drops from six findings (one critical, three high,
  two moderate) to two moderate findings. Local Webpack build, typecheck, and
  18 production clipping measurements pass. An independent advisory code review
  and hosted PR checks passed before PR #176 merged at
  `67d045bafe02a9dded874307f65f4237d4050c20`; post-merge checks then
  passed. The merge lacked separately consulted operator land approval; see
  [agent-settings #1249](https://github.com/iMelki/agent-settings/issues/1249).
  The remaining moderate findings are tracked in #177; the optional
  direct Turbopack build remains tracked in #175 and is not claimed green.


- **Reject HTTP error pages during production capture (2026-09-24, #173,
  PR #170)** - The preflight now rejects failed or invalid HTTP responses before
  BUILD_ID classification. The clipping probe refuses a failed required route
  before recording a clean result, even when its error page has zero clipped
  elements. Focused fixtures cover HTTP 500, 404, missing responses, and an
  HTTP 200 control. Independent review and hosted CI passed before PR #170
  merged at `a79ce5fc1fd09f777f893af8427a165080c243db`.

- **Avoid the Paperclip migration CI startup race (2026-09-24, #172, PR #170)** -
  The migration harness now waits for PostgreSQL's TCP listener inside the
  pinned container, so the temporary Unix-socket-only initialization server
  cannot be mistaken for final readiness. Hosted migration checks passed twice
  before PR #170 merged; no local Docker operation was run.

- **Restore the React Doctor CI artifact contract and failed-board retry state
  (2026-09-18, #131, PR #170)** - CI now installs the exact lockfile-pinned
  React Doctor CLI and supplies its absolute workspace artifact to the
  fail-closed pre-commit wrapper. On Windows, the same qualified JavaScript CLI
  entry runs through Node rather than an unspawnable `.cmd` shim. A rejected
  board retry now returns the cockpit to its visible error state instead of
  leaving it indefinitely pending, including when JSON body delivery stalls
  after response headers: the fetch budget now remains active through JSON
  consumption. The same helper also cancels unread error-response bodies when
  callers release them, so retries cannot accumulate stalled 4xx/5xx streams.
  The five affected workspace captures were
  re-measured against production build `oKnH3V6PBCE48rvB25JHc`: all 18 required
  route/viewport checks returned HTTP 200 with zero clipping, and the overflow
  probe's injected negative control moved from 0 to 1 clipped element. The
  review repair then re-ran the five changed cockpit records from detached
  production build `nUsHVMOg36oyCuHqsHQ5n` at `57b335e`, again with 18/18 HTTP
  200 and zero clipping.

- **Keep generated fixtures and CommonJS helpers out of the TypeScript lint
  boundary (2026-09-17, #131)** - ESLint now ignores the repository's `.tmp/`
  private-index fixture worktrees and the existing `scripts/**/*.cjs` helper
  surface. The pre-push lint was otherwise traversing generated CommonJS files
  and reporting 19 `@typescript-eslint/no-require-imports` errors even though
  the source and test contracts were green.

- **Re-captured stale surfaces and excluded ignored temporary worktrees from
  production typechecking (2026-09-17, #131, #147)** - Root `tsconfig.json`
  now excludes the ignored `tmp/` workspace so a nested Paperclip fixture cannot
  poison the MCK production build. A fresh production build (`BUILD_ID
  ObV3-lrSx_aEb83vcxjs1`) and `next start` capture on `127.0.0.1:3121`
  passed the capture-target preflight; the clipping probe self-proof passed,
  all 18 route/viewport measurements returned HTTP 200, and 0 surfaces were
  clipped. `docs/captured-surfaces.json` records the exact commit, source
  digests, file counts, and method for all seven previously stale surfaces.

- **Re-applied a11y hunks from the unpushed 2026-08-30 clone (2026-09-14, #150, #152)** -
  Six local commits (`c3696ba`..`7599fcc`) were compared hunk-by-hunk against
  `origin/dev`; only the hunks dev never landed are re-applied here, on top of
  dev's versions. `/settings`: the four text fields share a new copy-owned
  `src/components/ui/input.tsx` (shadcn structure on `mc-*` tokens) with a
  `focus-visible` ring instead of `focus:outline-none` (#150's 8 remaining
  observations). Task cards: the `role="button"` wrapper around the dnd-kit
  handle becomes two sibling `<button>`s (`data-task-open`,
  `data-task-drag-handle`), the handle now surfaces on keyboard focus
  (`nested-interactive`, `MissionQueue.tsx:480`). The horizontal board scroller
  and the live-feed list are focusable `role="region"`s
  (`scrollable-region-focusable`). The icon-only cockpit back link gets an
  accessible name (`link-name`). The env-diagnostics `aria-label` sits on a
  `role="group"`. `scripts/smoke-runtime-ui.js` follows the new card selector;
  `tests/accessibility-remediation-contract.test.mjs` pins the shapes. Superseded
  hunks were NOT re-applied: the Radix `TabsContent` panel restructure (dev chose
  navigation in `ac9b5f3`), the `/60` tab ring (`c9598b6`), the OFFLINE and
  timestamp contrast pairs (`5dff835`, `e3de15d`), the hand-rolled n8n table
  region (`25d0b2c`), and the probe shadow parser (`c9598b6`). Source-only: the
  captured surfaces are stale until a production re-probe.

- **Runtime UI smoke red on every `dev` push since `ac9b5f3` (2026-09-14, #169)** -
  `scripts/smoke-runtime-ui.js` waited for `getByRole('tab', ...)` inside the
  workspace nav after #152 turned those controls into plain buttons, so
  `waitForWorkspaceReady` timed out before any task card was reached. The three
  nav lookups use the button role; the contract test ratchets `getByRole('tab'`
  out of the smoke.

- **Modernize n8n MCK sync history with shared `DataTable` primitive (2026-09-06)** -
  Replaced the bespoke ad-hoc `<table>` markup in `src/app/n8n-sync-history/page.tsx`
  with the standard typed `DataTable` component (`DataTableColumn<MckN8nSyncRun>[]`),
  matching `RuntimeAuditPanel.tsx` conventions and preserving alert styling,
  formatted timestamps, counts, and empty states. Updated surface dependency digest.

### Documentation

- **#162 rebase recapture (2026-09-05, #150)** -
  After rebasing the cockpit tab-ring change onto `origin/dev`, the five
  workspace captures were re-probed on production `127.0.0.1:3121`
  (BUILD_ID `zjCB9QIMpCkNMgTzqIZuh`, detached `/tmp/mck-prod`). All five
  measured 0 clipped at both viewports and now share sourceDigest
  `3eaa0d2de234e9e6` over 58 files. `surfaces:check` is green again.

- **First production Frontend SOTA Gauntlet (2026-09-01, #139)** -
  Isolated `next start` on `127.0.0.1:3121` scored **14/21**
  (`2/2/2/2/2/2/2`) at SHA `74f6717` / BUILD_ID `S8HgxCEJWRAGRBloUGmn1`.
  Prototype band; not 19–21. Not Awwwards. `:3021` was not fetched.
  Scorecard: `docs/frontend-sota-gauntlet-2026-09-01/scorecard.md`.

### Fixed

- **Silent stuck cockpit loads no longer present false pre-data as settled
  (2026-09-01, #166, 2026-08-31 gauntlet row)** -
  Workspace metadata arrival no longer clears the loading flag before tasks
  exist, the placeholder cockpit is a skeleton instead of a confident empty
  board, GitHub readiness treats "not fetched yet" as Checking rather than
  "No token detected / 0/3 lanes ready", and the header connection badge
  stays Checking until the OpenClaw probe finishes. Local SSE open/error no
  longer writes that badge (it is not OpenClaw). Task fetch is no longer
  blocked behind agents/events, hangs become a retryable error after 10s,
  and `data-workspace-ready` is true only when the board phase is ready.
  Regression: `npm run test:cockpit-load-state`.

- **Muted timestamp contrast (2026-09-01, #151)** -
  `text-[10px] text-mc-text-secondary/60` composited to rgb(92,100,108) on
  the task-card `#161b22` at ~2.87:1. Replaced at the token/class level with
  solid `text-mc-text-muted` (`#8b949e`) which is >=4.5:1 on `#0d1117`,
  `#161b22`, and `#21262d`.

- **n8n and OFFLINE leftover contrast (2026-09-01, #151)** -
  Default n8n status line dropped `text-mc-text-secondary/70` (3.45:1 on
  `#161b22`) for solid `text-mc-text-secondary` (5.62:1). OFFLINE badge fill
  moved from `bg-mc-accent-red/20` (4.05:1 live on `:3122`) to existing
  `bg-mc-bg` (5.65:1 live on `:3123`). No new tokens. Regression:
  `npm run test:contrast-tokens`.

### Changed

- **Cockpit CTA and a11y lift (2026-08-27, #139)** -
  `Import GitHub` and `New Task` now share `mc-accent` (outline + filled
  primary). Sidebars toggle width instantly (`transition-none`). A skip
  link lands on `#main-content` on every served page. Added
  `mc-success` / `mc-warn` / `mc-danger` and migrated the board, readiness,
  and agent runtime pill maps only. Dashboard loading uses skeleton cards
  instead of a pulsing glyph. Reduced-motion was already the fleet
  contract in `globals.css`. Score remains **UNMEASURED / 5.7 carried** —
  see `docs/uiux-awwwards-lift-2026-08-27.md`. No 8.0 claim.

### Fixed

- **Capture probes refuse the dying next-dev listener (2026-08-27, #164, #139)** -
  `scripts/assert-production-capture-target.mjs` is now the shared preflight for
  `surfaces:probe` and `probe-surface-a11y.mjs`. `MCK_BASE_URL` is required;
  `http://127.0.0.1:3021` is refused without a GET, because that GET is the
  on-demand compile that killed the supervised server. A leftover
  `.next/BUILD_ID` does not make next-dev scoreable. Negative proofs cover the
  missing URL, 3021, next-dev HTML, missing BUILD_ID, and the CLI exit-2 path
  the probes actually invoke. Operator rule: `docs/production-capture.md`.
  Also landed the `capturedViewports` narrowing in
  `scripts/derive-captured-surfaces.ts` so `next build` is no longer blocked by
  `'record.viewports' is of type 'unknown'`.

### Documentation

- **First production-build capture (2026-08-26, #164, #165)** -
  `docs/production-capture-2026-08-26.md`. Every UI/UX round before this one
  measured this app on `next dev`, and `next dev` does not survive being
  measured: it died compiling the 4th consecutive on-demand route, and its
  watchdog then failed recovery twice at a 300-second ceiling while first-hit
  compiles were measured at 15-54 s per route. Built from a detached worktree at
  `c3bfc6f` and served with `next start` on a separate port, the same sequential
  warm answers 200 on 11 of 11 routes in 18-161 ms and the server stays up -
  `/runtime-regression` improves from 53,880 ms to 17.9 ms. `.next/BUILD_ID` is
  `LhwzqpkXyePprPbNMSBmo`, verified present before any number was recorded.
  Measured on that build: WCAG **2.5.8 (AA, 24x24) passes with 0 failures of
  4,394 controls** (positive control caught on 18 of 18 units), 2.5.5 (AAA,
  44x44) fails 53.4%, contrast coverage is **100%** (13,488 of 13,488 elements,
  cross-checked against a 1x1 canvas readback with 0 disagreements) with a worst
  ratio of 2.87:1, and focus coverage is **67.3%** - so 1,438 Tab-reachable
  controls remain unmeasured rather than clean. Composite 5.8 -> 5.9, and the
  report states plainly that this is a measurement gain rather than a product
  improvement, and which way it will move if the unmeasured remainder is
  reached. Nothing in `src/` changed, the manifest was not re-recorded, and
  `livenessContract` stays at `none`: 5 of 18 route x viewport units still
  refuse under `liveness_unstable_across_runs`, which was traced to the settle
  detector accepting a pre-data quiet window - the per-surface content assertion
  agent-settings#691 asks for is still the missing half.

### Fixed

- **Corrected 50 false focus-ring failures and raised cockpit tabs above the
  repository's focus-contrast floor (2026-08-25, #150, #154)** - the accessibility
  probe judged a computed `box-shadow` list as one value and rejected the entire
  list if any component was transparent. Tailwind appends a transparent
  bookkeeping component to every painted ring, so the ten selected `Board`
  controls and all forty arrow-only cockpit tabs were reported as having no
  visible indicator even though `TabsTrigger` has carried a 2px
  `mc-accent/60` ring since `de22f9a` on 2026-08-02. The corrected #150 count is
  **8 of 4194 observed focus checks**, all four `/settings` inputs at both
  viewports; modal and dialog paths remain unmeasured. #154 remains closed
  because its arrow-key pass reaches all 40 controls, while its original
  all-40-fail result is withdrawn. The detector now scores comma-separated
  shadow components independently and requires opaque colour plus conservative
  paintable geometry. Its authored fixtures use Tailwind's real composite
  shadow shape and reject both outer and inset opaque `0 0 0 -2px` shadows.
  Growing the injected focus fixture from two controls to four made the first
  exact-caller run refuse to report: its scoped accounting leg still required
  two even though it measured all four (`before 0 -> present 4/4 -> after 0/0`).
  That contract now requires population 4 and measured 4, so future fixture
  growth cannot silently weaken the accounting proof.
  The UI ring moves from 3.4075:1 (`mc-accent/60` over `mc-bg`) to 7.4918:1
  (full `mc-accent`): the old ring met WCAG 2.4.11's 3:1 non-text minimum, while
  the new ring clears this repository's stricter 4.5:1 floor.

  This narrow change has an independently reviewed maintainability exception,
  not a claim that the probe is within policy. Human-authored source grows
  2,358 to 2,424 lines; `FOCUS_EVIDENCE` grows 144 to 170 lines (decision proxy
  48 to 51, nesting 6), `injectRovingWidget` grows 78 to 89 (proxy 13, nesting
  3), and `selfProof` grows 474 to 496 (proxy 70 to 80, nesting 6). The collector
  must remain self-contained for page serialization and the authored widgets
  must exercise that exact collector, so splitting this correction alone would
  weaken the proof contract. Extraction of the collector and fixtures is
  tracked before any further growth.

  **Recovered proof status (2026-08-26):** the stale port 5391 process tree was
  stopped and a fresh isolated server returned HTTP 200 for all five cockpits.
  Issue #157's two flaky axe legs now count only the authored selectors instead
  of the live page's moving totals. Three deliberate broken inputs each make the
  caller exit 2 for the intended named reason, and the final restored
  self-proof passes 18/18. The no-budget exhaustive caller exits 0 with 18/18
  route/viewport rows complete, no partial surfaces or destroyed samples,
  4,372/4,376 Tab-reachable controls measured (99.9%), and 40/40 roving
  controls visible and unobscured. The five stale cockpit records were
  re-captured at both viewports: 18 caller-required measurements, zero clipping,
  digest `57c47aa411d855f3`. `surfaces:check` passes 9/9,
  `test:captured-surfaces` passes 25/25, and the canonical gate/self-test pass
  9/9 and 38/38. The remaining four `/settings` inputs at two viewports plus
  the axe/contrast findings stay tracked in #150-#152; they are not hidden by
  the green evidence-harness result. Full recovery details and local artifact
  paths are in `docs/a11y-capture-recovery-2026-08-26.md`.

- **Restored the root production build by preserving parsed-viewport narrowing
  (2026-08-26, #148)** - `record.viewports` is intentionally `unknown` until the
  manifest validator checks it. TypeScript discarded the property narrowing
  after an intervening `problems.push(...)`, so the production build compiled
  and then failed type checking before Runtime Regression could start its
  browser smoke. The validator now binds the property once to the stable local
  `capturedViewports` and narrows that value with `Array.isArray`; validation
  codes and runtime behavior are unchanged. Root `tsc --noEmit`, the 25-case
  captured-surface suite, and the full Next 16.2.9 production build now pass.
  The existing hosted Runtime Regression build remains the authority, so no new
  CI job or typecheck gate was added.

- **The captured-surface gate accepted a stale capture (2026-08-16, #147)** -
  `docs/captured-surfaces.json` records a `capturedAt.commit` per surface, and nothing
  ever compared it to the code. `scripts/derive-captured-surfaces.ts` validated that the
  sha was 40 hex characters and stopped, so a surface could be rewritten after its capture
  and the gate stayed green: the capture drifted back to unmeasured while still reading as
  evidence. Confirmed by control first - with a clean tree `npm run surfaces:check` exited
  **0**, and it exited **0** again after appending a comment to
  `src/app/settings/page.tsx`, still citing the pre-change capture. **This was already
  live:** `5b846ce` changed `src/app/globals.css`, which the root layout imports and every
  surface renders through, yet 8 of the 9 surfaces still cited the pre-change `e50e256`.
  A capture now carries `sourceDigest`, a 16-hex content fingerprint over the transitive
  static local-import closure that renders that surface - its page, every `layout`/
  `template` wrapping it, everything they import through `@/` or a relative path, and
  `tailwind.config.ts`/`postcss.config.mjs`. The gate recomputes it and fails, naming the
  surface and the files that moved. It is **content, not ancestry**: a rebase or re-land
  producing identical files keeps a capture valid, and a rewrite keeping the same sha does
  not. Line endings are normalised to LF first, because the repo has `core.autocrlf=true`
  and no `.gitattributes`, so a raw-byte digest would fail on whichever platform did not
  take the capture. Depth is the design decision, so it is asserted rather than described:
  a `page.tsx`-only rule would have missed `RuntimeConfigTemplateGallery.tsx`, where the
  #145 clipping bug actually lived, and a whole-repo hash would invalidate everything on
  every commit and be routed around within a week. Measured on this repo's own history:
  the dependency union is 61 of 133 `src/` files, 35% of the last 60 commits touch it, and
  7% touch a global file that invalidates all nine. Six proofs, both directions: mutating
  `src/app/settings/page.tsx` fails naming `/settings` alone; mutating the shared
  `RuntimeConfigTemplateGallery.tsx` fails naming 6 of 9 while `/`, `/n8n-sync-history`
  and `/runtime-regression` still pass; mutating `globals.css` fails all 9; mutating
  `scripts/check-runtime-regressions.js` passes; an unreachable capture commit still fails
  and names the surface, degrading only the file list; and reverting each mutation returns
  the gate to green. A capture with no `sourceDigest` is rejected outright - it could never
  be shown to be stale - and the freshness lookup is a required argument, so "nobody
  checked" cannot be mistaken for "nothing was stale". `npm run surfaces:fingerprint`
  prints the current digests and deliberately never writes them, so a stale capture cannot
  be re-greened without editing the same block that holds the date and the method. All
  nine surfaces were re-probed at `8f72854` on 2026-08-16: 18 measurements, 0 clipped,
  probe self-proof alive. What this deliberately does **not** cover - npm dependency bumps,
  runtime/env-dependent content, `src/app/api/**` handlers reached by string URL,
  `next.config.mjs`, `public/` assets - is documented at the top of
  `scripts/surface-dependencies.ts`.

- **Closed four fail-open holes in the captured-surface gate (2026-08-13, #144)** -
  `scripts/derive-captured-surfaces.ts` validated that a manifest *entry* existed, not
  that a capture *decision* was valid. `CaptureDecision` is a compile-time union;
  `JSON.parse` returns `any`, so the `as CapturedSurfaceManifest` cast asserted a shape
  nothing checked. Four mutations of `docs/captured-surfaces.json` each exited **0**
  against the real repo with the unit suite green: (a) deleting an entry's `capture`
  field, (b) `capture: "excludedd"` - which also dodged the missing-reason check,
  because that check string-matched the exact literal `'excluded'` - (c) flipping every
  cockpit to `excluded` with `reason: "x"`, and (d) `capture: "required"` on a surface
  nobody had ever captured. A positive control (removing an entry outright) exited 1
  first, so the holes are not a dead probe. Every check now validates the parsed value
  at runtime and reports a stable problem `code`, so tests assert the specific reason
  rather than "something failed". Exclusions need a substantive `reason` (placeholders
  such as `"x"`/`"TBD"` rejected) plus an `excludedBy` tracking reference; `required`
  needs a `capturedAt` record naming a full 40-hex commit, an ISO date, the viewport
  labels covered, and the method used, or an explicit `captureDeferred` carrying a
  reason and an issue. A manifest that requires nothing now fails as `programme_empty`.
  The header comment claimed the gate "fails until someone records a capture DECISION"
  when it failed only until someone recorded an ENTRY; corrected. Re-run against the
  hardened gate, all four mutations exit 1 with their specific code, the unmutated
  manifest exits 0, and the resolved pre-push hook
  (`git rev-parse --git-path hooks/pre-push` -> `.git/hooks/pre-push`, `core.hooksPath`
  unset) blocks the push with `Push blocked (Node tests failed)`. 13 unit tests pass.

- **`/settings` clips 17 elements at 1440px (2026-08-13, #145)** - found by the first
  ever capture of a required-but-never-captured surface. Filed, not yet fixed.

### Added

- **Measured the six required surfaces nobody had ever captured (2026-08-13, #144)** -
  all 9 entries in `docs/captured-surfaces.json` were marked `capture: "required"` but
  only 3 had ever been captured, and the gate scored `required` + never-captured as
  passing. `npm run surfaces:probe` (`scripts/probe-surface-clipping.mjs`) now drives
  its route list from the manifest, so the probe cannot drift from the gate, and all 9
  surfaces carry a `capturedAt` record at both declared viewports. The probe measures
  **element-level** clipping and never document scroll: `globals.css` clamps
  `html, body` with `max-width: 100vw; overflow-x: hidden`, so an overflowing page
  reports zero document scroll and any probe reading `documentElement`/`body`
  `scrollWidth` is defeated by construction. Proven rather than assumed - injecting a
  1200px element into a 390px viewport moved `clippedElements` 0 -> 1 while
  `docOverflow` stayed 0px - and the probe exits 2 instead of reporting zeroes if the
  injection fails to move the count. Result at `e50e256`: 17 of 18 measurements clean;
  `/settings` clean at 390px but **17 clipped elements at 1440px**, rooted in the
  `RuntimeConfigTemplateGallery` env-diagnostic badges (#145). A prior report calling
  `/settings` a *mobile* defect ("body scrollWidth 504 vs 390, 4 clipped at 390px") did
  **not** reproduce: it measures 0 clipped and `body.scrollWidth` 390 == `clientWidth`
  390 at HEAD.

- **Adopted the canonical fleet motion primitive (2026-08-13, #142)** -
  `globals.css` now carries `fleet-motion-primitive` v1.0.0 verbatim from
  `agent-settings shared/assets/motion-primitive/motion.css`: four duration tokens,
  three easing tokens, and the two-layer `prefers-reduced-motion` contract. Nothing
  was re-derived; the app previously had **no motion tokens at all** and exactly one
  `motion-reduce:` utility in all of `src/`, against 50 animated and 481 transitioned
  elements on a single measured route. The tokens live on `:root` rather than in an
  `@theme` block because this app is Tailwind 3.4 - `@theme` is the v4 variant of the
  primitive and would be inert here - and `tailwind.config.ts` maps them to named
  `duration-fast` / `ease-standard` utilities so they are consumable rather than
  declared-and-unreferenced. Layer B of the contract is what makes the adoption a
  paste instead of a rewrite: it reaches the 481 call sites still using Tailwind's
  hardcoded `transition`, so those can migrate to tokens incrementally. Durations
  collapse to `0.01ms`, never `0`, because CSS Transitions Level 1 requires a
  non-zero combined duration before a transition is created at all - at `0s`
  `transitionend` never fires. Proven with the primitive's own recipe
  (`Test-ReducedMotionCollapse.ps1`), which reported `fail`/`tokens-missing` before
  this change and `pass` after.

- **Captured-surface list derived from the app's real routes (2026-08-13, #142)** -
  `docs/captured-surfaces.json` now records a capture decision for every route the
  app serves, and `scripts/derive-captured-surfaces.ts` derives that list from the
  App Router tree (`src/app/**/page.tsx`) plus the existing workspace registry
  (`GITHUB_PROJECT_WORKSPACE_MAPPINGS`) and fails when the two disagree. Wired into
  `npm test` as `test:captured-surfaces`. The surface list used by the UI/UX scoring
  programme had been a hand-maintained claim: `/workspace/frontend-revenue` shipped
  in `690a5fb` and never entered it, so the cockpit was scored without ever being
  looked at. On its first run the new gate found a second never-listed cockpit,
  `/workspace/memsys`. A newly added route now fails the check until someone records
  `capture: "required"`, or `"excluded"` with a reason.

### Fixed

- **Settings header reflows at phone widths (2026-08-13, #142)** -
  Found by measuring every derived route at 390px rather than only the route the
  issue named. The `/settings` header put its title group and its action group in one
  non-wrapping `justify-between` row: 504px of content in a 342px content box, 114px
  clipped with no scroller and no ellipsis. The row now wraps, so the actions drop to
  their own line. Same class of defect as the cockpit reflow below, on a route that
  fix did not touch - and the only route in the app still clipping at 390px.
- **Workspace cockpits reflow at phone widths (2026-08-13, #142)** -
  Below `lg` the board row stacked its two fixed-width rails (`w-64` + `w-80` =
  576px) beside the board inside a 390px viewport, which crushed `MissionQueue` to a
  0px content box: 1636px of board sat inside a 24px flex child, and the board was
  unreachable on a phone. The rails are now full-width bounded-height sections that
  return to side rails from `lg` up, the board carries `min-w-0`, and the header and
  queue toolbar shrink and wrap instead of clipping mid-word. The `agents` and
  `activity` sections got the same treatment. This is a WCAG 1.4.10 (Reflow) fix and
  it applies to every `/workspace/[slug]` cockpit, not only Frontend Revenue.
- **Cockpit headings have a role of their own (2026-08-13, #142)** -
  The cockpit rendered no `h1` at all outside its not-found state, so there was no
  top-level heading to carry hierarchy. The workspace name is now the route's `h1`,
  and `h1`-`h6` pick up an explicit weight and tracking role in `globals.css`. The
  role is expressed on the axes the already-chosen typeface provides - JetBrains Mono
  is loaded by `next/font/google` as a variable font across the 100-800 weight axis -
  rather than by introducing a second family, which would be a new typeface decision
  for the operator to make rather than an engineering fix.

- **Frontend Revenue cockpit workspace bound to GitHub Project #15 (2026-08-12, #140)** -
  Migration `021` seeds a `frontend-revenue` workspace mapped to
  `iMelki` project `#15` (Frontend Revenue Program 2026), the largest active
  project that had no local cockpit. The mapping is declared in
  `GITHUB_PROJECT_WORKSPACE_MAPPINGS` alongside its siblings and starts with
  `github_project_auto_refresh = 0`, matching the Asimtop precedent: a manual
  **Sync now** has to prove the mapping before any scheduled cadence.
  A new persistence test fails if a declared mapping is ever missing from - or
  drifts from - its migration seed, which closes the gap that let the code
  constant and the database disagree; the two partial-database migration tests
  in `tests/factory-webhooks.test.ts` now isolate themselves from every later
  migration rather than only from `020`. Verified against the live project: 266
  items scanned, 231 imported, 35 skipped (4 closed, the rest drafts/PRs), and
  the board at `/workspace/frontend-revenue` renders 231 real tasks across
  `content-factory`, `landing-page`, `mission-control-kanban`, `asimtop-landing`
  and 8 further repositories. No new UI component was written - the existing
  workspace board, banner, and dashboard cards render the workspace unchanged.

### Changed

- **Pinned bridge host compatibility to the reviewed Paperclip dev tip
  (2026-08-12, #47/#135)** - The installable bridge now requires clean owned
  Paperclip commit `aeff5ddaf25e861f2bbff5d5840be417866cae3a` and keeps the
  exact-SHA gate fail-closed when additive file attestations are present.
  Focused migration validation covers that exact host; installed signed
  ping/dispatch/receipt acceptance remains separately gated.

- **Migrated all six modal overlays onto the owned dialog primitives (2026-08-11, #139)** -
  `AgentModal`, `TaskModal`, `GitHubImportModal`, and the create-workspace form
  now render through the vendored shadcn/Radix `Dialog`, and the
  delete-workspace and live-GitHub-mutation confirms now render through
  `ActionReviewDialog`. Every modal gains `role="dialog"`, a title-bound
  accessible name, a focus trap, Escape-to-close, and focus return; the
  hand-rolled `fixed inset-0` overlays are gone. No new component was written -
  both primitives already existed in this repository - so five files left the
  component-sourcing baseline for
  `docs/preflight/records/2026-08-11-dialog-overlay-migration.md`. Deleting a
  workspace that still holds tasks or agents now explains the refusal in the
  dialog instead of greying out the confirm button, and `smoke:runtime-ui`
  proves the dialog semantics in a real browser.

### Fixed

- **Closed the four PR #137 review follow-ups on the factory bridge (2026-08-11, #136)** -
  Dispatch v2 refuses out-of-bounds work text before the canonical envelope is
  built, returning HTTP 400 (or dry-run blockers) that name the offending field
  instead of the envelope's opaque failure; the bounds live in
  `FACTORY_V2_WORK_CONTRACT_LIMITS` and are pinned to the canonical validator by
  test. `validateReceiptForMapping` now rejects `dispatch_version: 1` mappings
  before any Paperclip call, so a v2 receipt can no longer complete a v1
  dispatch by comparing `repositoryBaseSha` with itself.
  `validateWebhookCallbackPayload` accepts a caller-supplied
  `expectedReceiptIdentity` and no longer builds a self-referential expectation
  that always passed. The published v2 dispatch schema resolves the factory
  envelope from a local `$defs` entry with a stable `$id` instead of a mutable
  `agent-settings@dev` raw URL.

### Documentation

- **Refresh Paperclip bridge topology truth (2026-08-08, #47/#119/#127)** -
  Records that bridge PR #119 merged into `dev`, the canonical checkout is
  non-bare and aligned with `origin/dev`, and the remaining gate is installed
  runtime signed-ping/dispatch plus cross-surface receipt reconciliation.

### Added

- **Made factory envelopes canonical and receipt v2 authoritative (2026-08-09, #136)** -
  Dispatch v2 now embeds, validates, hashes, and persists the complete Agent
  Settings `factory-task-envelope.v1` before network I/O, while retaining
  exact-match snake_case aliases for installed-plugin compatibility. Lifecycle
  readback revalidates the stored envelope and digest. Historical receipt v1
  remains readable, but only receipt v2 with exact index, independent reviewer
  session, release-steward identity, remote `refs/heads/dev` SHA/tree readback,
  reconciliation, and privacy evidence can authorize Done. Receipt authority
  and canonical digest are stored on the dispatch attempt and activity/event
  records. The v2 builder now lives in a server-only module, while the webpack
  resolver maps NodeNext `.js` specifiers to their TypeScript sources so the
  shared plugin contract compiles in both the plugin and production app builds.

- **Adopt dnd-kit/shadcn for kanban, Card, and Tabs (2026-08-02, #48)** -
  `MissionQueue.tsx`'s kanban board now uses `@dnd-kit/core`/`@dnd-kit/sortable`
  instead of native HTML5 drag events (accessible keyboard reordering);
  `ui/Panel.tsx` re-exports shadcn `Card`; `WorkspaceSectionTabs.tsx` uses
  shadcn `Tabs`. Added `components.json`, `src/lib/utils.ts`,
  `src/components/ui/{card,tabs}.tsx`. Lint, build, and the full test suite
  (21/21) pass.

### Fixed

- **Moved GitHub Actions to native Node 24 releases (2026-08-09, #138)** -
  Upgrades checkout to v5.1.0, setup-node to v6.5.0, cache to v5.1.0, and
  upload-artifact to v6.0.0 across CI, Runtime Regression, and secret scan.
  Every external action reference is pinned to the reviewed release commit;
  existing Node inputs, permissions, cache keys, artifacts, retention, and
  failure semantics are unchanged. Replaces the maintenance-only
  `pre-commit/action@v3.0.1` composite after live annotation readback exposed
  its nested `actions/cache@v4`; explicit setup-python, cache, install, and run
  steps preserve its behavior using native Node 24 action releases. A focused
  workflow test now rejects mutable action refs, reviewed-pin drift, and
  reintroduction of that hidden Node 20 dependency.

- **Made Doctor schema discovery public and warning-level sync state visible (2026-08-09, PR #137)** -
  Publishes a versioned public distribution mirror of the canonical private
  `doctor-genome.v1` contract, points the repository genome at that reachable
  URI, and covers TypeScript component barrels such as
  `src/components/index.ts`. The workspace and n8n history views now render
  warning or unknown clean runs in amber as `Review needed`, preserve their
  message, and keep failed/error runs distinct in red.

- **Made Runtime Regression cleanup receipt-gated (2026-08-09, #46)** -
  The UI smoke now tracks partially created fixtures, deletes every temporary
  task and agent in unconditional teardown, and requires an exact-path `404`
  readback before reporting success. It emits the structured
  `mck.runtime-smoke-cleanup.v1` receipt into the uploaded artifact directory,
  fails on deletion/readback/receipt-write/browser-close errors, and preserves
  simultaneous UI and cleanup failures with an aggregate error. Added focused
  success, residual-agent, transport-failure, and deterministic-writer tests.
  Current-sha PR run `31296740445` and push run `31296738848` each uploaded a
  four-entity receipt proving DELETE `200` plus GET `404` for three tasks and
  one agent; issue #46 closed after exact artifact, comment, and state readback.

- **Made Paperclip host compatibility exact-SHA fail-closed (2026-08-08, #135)** -
  Host migration validation now requires the declared `testedCommit` to match
  the actual host even when partial file attestations are supplied. Added
  regression coverage for mismatched, missing, and malformed host metadata;
  file attestations remain additive evidence rather than a compatibility
  bypass.

- **Revalidated persisted bridge envelopes before reuse (2026-08-08, #136)** -
  JSONB/string envelopes loaded by correlation and issue mappings now pass
  through the canonical `parseDispatch` validator before orchestration. Malformed
  or owner-conflicting persisted contracts fail closed, with regression coverage.

- **Hardened bridge diagnostics and callback byte boundaries (2026-08-08, #136)** -
  Recursive diagnostic redaction now removes embedded URL queries, Bearer/HMAC
  signatures, and common API-key-shaped values from arbitrary failure strings.
  Callback intake rejects leading UTF-8 BOMs and non-canonical/invalid UTF-8
  before HMAC verification, preserving exact signed-byte semantics. Added
  focused Paperclip bridge and callback regression fixtures.
- Added a deterministic Paperclip workspace provisioner for the factory path:
  clean workspaces install the root and plugin lockfiles with lifecycle scripts
  disabled, rebuild only `better-sqlite3`, and expose the same exact argv as the
  first repository-manifest validation (`#124`). Repeated setup/validation calls
  now reuse a lockfile/runtime-bound marker and serialize Windows installs.
- Kept factory base-SHA resolution on an authoritative `origin/dev`
  `git ls-remote` read while increasing its finite child-process allowance from
  10 to 30 seconds. This matches the existing factory webhook default and
  avoids false dispatch failures on verified 10–14 second SSH reads.
- Hardened the Paperclip factory bridge's final independent-review boundary:
  all host HTTP requests are company-scoped against Paperclip `021ab2f`; apply
  mode and dispatch v2 require exact loopback identities; immutable persisted
  rows drive retry and same-revision replay; MCK and Mission Control retry
  independently; source occurrences no longer collapse; factory paths are
  canonical and scope-bound; lifecycle v2 requires the canonical delivery
  header; and callback bodies are bounded by size, total time, and inactivity.
- Closed two P1 Paperclip bridge boundaries: completion now requires exact
  latest Validator- and Reviewer-authored, schema-valid, body-hash-bound
  evidence tied to the current successful stage runs instead of trusting the
  Integrator receipt alone; and migration 005 plus every SQL/tool/event/UI
  path now scopes mappings, deliveries, retries, keys, counts, and diagnostics
  by authorized `company_id` with fail-closed legacy backfill. The context-free
  health hook validates configuration without querying or aggregating tenant
  runtime state. Exact-host SQL-policy validation and a digest-pinned
  PostgreSQL 17 harness now reproduce the empty install, legacy backfill and
  composite constraints, cross-company rejection, and unresolved-row failure
  with `ON_ERROR_STOP` in the deterministic factory gate.
- Runtime Regression now builds a fresh webpack production output, stages the
  standalone runtime assets, and launches `.next/standalone/server.js` with the
  same host/port contract as Docker. This avoids both the intermittent
  development-manifest race and Next.js's unsupported `next start` warning for
  standalone output.
- Runtime UI smoke now waits for an explicit workspace-ready marker before
  asserting the Settings section, and emits bounded DOM diagnostics when the
  readiness contract is not reached (`#128`).
- The smoke follows the consolidated shadcn/Radix Tabs accessibility contract
  (`role="tab"`) for the workspace Settings and Board controls, preventing a
  stale `role="button"` selector from failing CI after the UI reuse merge.
- Task-card smoke assertions now scope to the direct list-item card root and
  visible card text to distinguish the dnd-kit reorder-handle button
  introduced by the same UI consolidation.
- Successful Runtime Regression artifact receipts now update one marker-based
  PR/issue comment and read it back exactly instead of appending a notification
  on every run.
- Corrected Runtime Regression comment readback to use GitHub's repository-level
  issue-comment endpoint and report the pull request head SHA/ref instead of the
  synthetic merge ref. Run `29887043238` attempt 2 posted and verified the live
  PR #45 artifact comment successfully.
- Tracked the separate intermittent runtime JSON fixture failure as #46 after
  run `29887043238` attempt 1 failed and attempt 2 passed unchanged.

### Added

- Opt-in Paperclip software-factory dispatch v2 for
  [#47](https://github.com/iMelki/mission-control-kanban/issues/47), including
  pending-before-send attempt identity, task-revision hashing, raw-body HMAC
  and payload-hash replay protection, signed lifecycle stages, stale-task
  rejection, a live owned-remote `origin/dev` base-SHA freeze bound into the
  task revision and receipt, receipt-gated completion, and factory linkage in
  the MCK Dispatch timeline.
- Installable `integrations/paperclip-bridge` plugin with a sequential
  plan/build/deterministic-validation/independent-review/release issue graph,
  idempotent plugin storage, event-driven stage wakeups, exact-byte bounded
  lifecycle reconciliation, independently retryable MCK/Mission Control
  publications, live Paperclip run/role/decision-bound completion,
  strict canonical receipt/envelope identity gates, host-compatible
  object-shaped secret-reference configuration, a separately scoped exact-byte
  Mission Control outcome signature, raw markdown envelope readback before
  parent activation, fast MCK acceptance with deferred Mission Control
  reconciliation, explicit 2xx failure detection, redacted
  run/cost/decision dashboard/linkage/diagnostics UI, pinned SDK lockfile,
  focused tests, and a dedicated CI job.
- Repository-owned `.agentic-factory.json` exact-argv validation and
  `origin/dev` release-readback policy, plus the Paperclip bridge runbook and
  v2 dispatch/callback examples.
- Least-privilege Runtime Regression artifact comments for #43: validation jobs
  stay read-only; separate no-checkout jobs receive only `pull-requests: write`
  for same-repository PRs or `issues: write` for explicit dispatches, and each
  posted body is read back.
- Deterministic all-files pre-commit behavior for #44: mixed line endings fail
  without rewriting files and `require_serial` makes React Doctor execute once
  with the selected filenames. The broad-gate regression proof also compares
  tracked-file hashes before and after validation.

- Explicit scanning-only policy for [#41](https://github.com/iMelki/mission-control-kanban/issues/41), with a private hash-bound legacy-store backup, staged positive/negative Gitleaks canary proof, and repository-health readback showing no remaining filter/store conflicts.
- Secret-scanning policy documentation covering local staged enforcement, the independently pinned Gitleaks v3 pull-request job, server-side protection, and rollback boundaries.
- Follow-up tracking for [#43](https://github.com/iMelki/mission-control-kanban/issues/43) and [#44](https://github.com/iMelki/mission-control-kanban/issues/44), separating the Runtime Regression artifact-comment permission defect and all-files pre-commit churn from the completed #41 security-policy migration.

- Signed-webhook lifecycle regression coverage for
  [#38](https://github.com/iMelki/mission-control-kanban/issues/38): validation
  separates `reachable` from `verified`, webhook dispatch requires a resolved
  HMAC secret before network I/O, and runtime audit reports missing secrets
  without mutating agent records.
- React Doctor's staged pre-commit gate now launches npm's JavaScript npx
  entrypoint through Node on Windows, avoiding `spawnSync npx.cmd EINVAL`
  without enabling shell interpolation; #40 fixtures cover the launcher.

- Exact issue-filtered GitHub Project workspace sync for [#39](https://github.com/iMelki/mission-control-kanban/issues/39). Callers can pass `issue_refs` to require one active Project match per ref and limit both dry-run and apply behavior to that reviewed subset.
- Runtime-ops research roadmap for [#38](https://github.com/iMelki/mission-control-kanban/issues/38) in `docs/RUNTIME_OPS_RESEARCH_AND_ROADMAP.md`, plus per-runtime failure-rate trend data/cards and the `/runtime-regression` local artifact drilldown UI.
- Runtime UX workflow for [#38](https://github.com/iMelki/mission-control-kanban/issues/38) in `docs/workflows/RUNTIME_UX_AND_REGRESSION_WORKFLOW.md`, covering validation wizards, dry-run previews, bulk migration plans, dependencies, artifact closeout, and Turbopack inventory policy.
- Webhook endpoint validation wizard and runtime config template gallery for Hermes, Codex, Copilot, Claude Code, n8n, and generic webhook workers, with webhook `dispatch_enabled` gated on a successful signed non-task ping.
- Dry-run dispatch previews for manual/OpenClaw/webhook agents, bulk selected-agent runtime migration diffs, task dependency blocked-by UI/API, ready-for-agent checklist seeding, and GitHub issue draft generation from task dispatch metadata.
- Runtime failure-rate threshold alerts plus screenshot-thumbnail drilldown details under `/runtime-regression`, backed by a safe screenshot-serving API route and PR/requested-issue artifact comments after successful Runtime Regression CI.
- Non-blocking Turbopack inventory in the Runtime Regression workflow: `npm run build:turbo` logs are uploaded as `mck-turbopack-inventory` without blocking the supported webpack production build.
- Persistence-level regression coverage for [#34](https://github.com/iMelki/mission-control-kanban/issues/34), proving GitHub Project sync refreshes stale imported task dispatch metadata after issue grooming without status churn.
- Explicit GitHub issue live create/update from the reusable task-modal issue draft panel, gated behind a plain-English confirmation checkbox and the existing write-back safety layer.
- Reusable Task modal runtime sections for the dispatch contract, runtime actions, and GitHub issue draft/live writeback controls.
- Compact dependency graph and task-card blocked-by/blocking badges, backed by cycle-detection tests and batch dependency summaries in task APIs.
- Runtime migration audit history, runtime config-template env-var diagnostics, and a safe local mock webhook receiver (`npm run mock:webhook`) for webhook template testing.
- Expanded runtime UI smoke coverage for dependency panels, ready-for-agent checklist seeding, and webhook validation wizard disabled states, with latest local screenshot artifact paths emitted by the smoke result.
- Runtime regression CI artifact summaries now include local deep links and cached Playwright browser installation to reduce Chromium install slowness.

- Post-runtime-ops tracking for [#38](https://github.com/iMelki/mission-control-kanban/issues/38), including a home-page Runtime Regression card, `/api/runtime/regression`, CI artifact closeout automation via `npm run comment:runtime-artifacts`, and `docs/RUNTIME_REGRESSION_ARTIFACTS.md`.
- Runtime ops admin console for [#36](https://github.com/iMelki/mission-control-kanban/issues/36): global dispatch failure queue, runtime audit/migration action, workspace section tabs, callback replay protection, callback completion schema export, bridge callback examples, webhook health-test API/UI, runtime health badges, retention settings UI, callback replay ledger, schema/template downloads, retention audit metrics, CI runtime-regression workflow artifacts, and React Doctor full-project 100 policy plus changed-scope 100 wrapper output.
- Runtime dispatch hardening for [#33](https://github.com/iMelki/mission-control-kanban/issues/33): `task_dispatch_attempts` timeline storage, dispatch history API, Task modal dispatch timeline, safe webhook retry controls, webhook JSON Schema validation/docs, mock webhook/OpenClaw adapter tests, runtime filter chips, agent runtime audit summary, per-agent runtime health labels, reusable panel primitives, and responsive desktop/tablet/mobile smoke checks.
- `npm run check:runtime-regressions` to run the changed-scope React Doctor gate plus runtime UI smoke from one local regression command.
- `docs/WEBHOOK_DISPATCH_SCHEMA.md` documenting the canonical webhook payload, secret handling, and attempt timeline semantics.
- Runtime-aware dispatch adapters for [#32](https://github.com/iMelki/mission-control-kanban/issues/32): agents now carry `runtime_type`, `runtime_config`, and `dispatch_enabled`; `/api/tasks/:id/dispatch` routes through `manual`, `openclaw`, and `webhook` adapters; manual dispatch returns copyable handoff prompts; webhook dispatch posts a canonical payload with env-var token indirection.
- Agent modal runtime controls, Task modal handoff copy action, and task-card runtime badges so operators can see whether assignment means manual handoff, OpenClaw auto, webhook auto, or dispatch-off behavior.
- `npm run smoke:runtime-ui` browser coverage for runtime controls, task-card runtime badges, handoff copy visibility, and browser-console cleanliness.
- `npm run test:agent-runtimes` for runtime fallback, manual handoff, webhook payload/header, and auto-dispatch gating coverage.
- Collapsible workspace side panels for [#31](https://github.com/iMelki/mission-control-kanban/issues/31), with persistent Agents and Live Feed rails so the Mission Queue can use more screen width on demand.
- `docs/MULTI_AGENT_RUNTIMES.md` for [#32](https://github.com/iMelki/mission-control-kanban/issues/32), documenting the current OpenClaw-only auto-dispatch boundary and manual handoff/callback pattern for Hermes, Codex, Copilot, Claude Code, and other non-OpenClaw agents.
- Compact home-page Local Control area for `mission-control-kanban#29`, with
  source-controlled operator links and MCK-owned health signals for GitHub
  diagnostics, OpenClaw status, and n8n sync history.
- Main local control panel plan in
  `docs/MAIN_LOCAL_CONTROL_PANEL_PLAN.md`, covering MCK/Command Center/Mission
  Control/MemSys/Hermes/n8n handoff boundaries and a safe static-card build
  slice for `mission-control-kanban#22`
- Beginner-facing GitHub import flow in the Mission Queue UI with an
  **Import GitHub** modal for loading a GitHub issue URL before creating a
  linked local task
- Visible **GitHub Write-Back** panel in the task modal with dry-run and apply
  controls for GitHub-linked tasks
- `POST /api/github/load-issue` for resolving issue data plus linked GitHub
  Project item field values through `gh api`
- `GET /api/github/diagnostics` plus a Mission Queue diagnostics pill so
  operators can verify token source, GitHub auth, and Project-read availability
  before importing work
- Mission Queue GitHub readiness card that maps the same diagnostics into
  import preview, dry-run write-back, and apply write-back availability
- First-run operator documentation for the GitHub-native flow in
  `docs/GITHUB_IMPORT_PREVIEW.md`
- Diagnostics now probe a real GitHub Project field read, so tokens that can
  read issues but lack `read:project` report `limited` instead of a false
  import/write-back-ready state
- GitHub issue loading now degrades gracefully when Project fields are
  unavailable, allowing issue-only imports while warning that Project-backed
  sync is limited
- Project-backed workspace mappings for Assistants, MemSys, and Content
  Factory, including a local GitHub Project refresh API and workspace banner
  control
- Durable n8n MCK sync run-history API at `/api/n8n/mck-sync-status` plus a
  workspace banner status line for the last scheduled sync result and alert
  state
- MCK n8n sync alert notifications through `MCK_N8N_ALERT_WEBHOOK_URL` and a
  local ignored JSONL alert log for failed/error sync runs
- Documented the selected local alert destination:
  `http://127.0.0.1:5678/webhook/projects-ops/mck-sync-alert`
- Bounded MCK n8n sync history retention through
  `MCK_N8N_SYNC_HISTORY_LIMIT`, defaulting to the latest `100` rows
- n8n sync history page at `/n8n-sync-history`, linked from Project-backed
  workspace banners
- Guarded `mck-sync-test-assistants` workspace for non-dry-run n8n sync smoke
  tests without touching canonical operator workspaces
- Baseline `.git-secrets-ignore` for local secret-scan exclusions
- Root `OPEN_TASKS.md` index for current GitHub issue tracking
- `npm run dev:n8n` for running local MCK on `0.0.0.0:3021` so Docker-backed
  n8n workflows can reach the app consistently
- Operator guidance for restarting local `next dev` after `npm run build` so
  stale `.next` chunks do not trigger `_document` runtime failures

### Changed

- Scoped the React Doctor pre-commit gate for [#40](https://github.com/iMelki/mission-control-kanban/issues/40) to staged frontend files, made warning-level local diagnostics fail closed, and removed remote score-service availability from the commit decision.
- Switched the default production build to `next build --webpack` to remove the noisy Turbopack NFT trace warning from the supported build path while preserving `npm run build:turbo` for Turbopack inventory.
- Updated Browserslist/caniuse-lite data; no target browser changes were reported.
- Scoped README, the OpenClaw agent protocol, first-run operator guide, and dispatch-contract docs so `ASSIGNED` auto-dispatch is explicitly OpenClaw-only until [#32](https://github.com/iMelki/mission-control-kanban/issues/32) adds runtime adapters.
- Aligned the repo agent instructions with the current GitHub Issues + root `OPEN_TASKS.md` tracking model.
- Updated the repo-owned React Doctor hook and project config for Next.js 16 / React 19 / ESLint 9 so changed-scope scans and raw full-project scoring report 100/100 while intentional local-operator dashboard exceptions remain documented in `doctor.config.mjs`.
- Aligned the MCK local n8n route on `3021` / `mck.host:3021`; `3002` is no
  longer documented as the repo development default for scheduled sync work.
- GitHub Actions workflows now opt JavaScript actions into the Node 24 runtime
  to clear the Node 20 deprecation warning before GitHub's removal date.
- GitHub import preview now normalizes required dispatch-contract fields from
  GitHub Project fields as well as issue-body sections
- Imported GitHub tasks are blocked from entering active work statuses until
  `Allowed File Scope`, `Acceptance Criteria`, `Test Requirements`, `Review
  Mode`, `Impact`, and `Rollback / Fallback Plan` are present
- Imported task cards and the task modal now explain why a task remains in
  `Inbox` instead of forcing the operator to infer that from a failed drag
- GitHub write-back continues to fall back to `gh api` when direct Node fetches
  are unavailable in the local environment
- The local React Doctor pre-commit wrapper uses deterministic staged-file
  diagnostics and does not call the remote score API
- Project-backed workspaces now auto-refresh from their mapped GitHub Project
  on open while preserving GitHub as the source of truth and avoiding local
  workflow status churn
- The project-backed workspace banner now labels the manual refresh control as
  **Sync now** and reports workspace-level sync results explicitly
- Project-backed workspace sync now reconciles closed GitHub issues and Project
  `Done` items to local `done`, maps Project `Review` to the local review
  column, hydrates readiness/review/risk/impact from issue-body headings, and
  surfaces status reconciliation/drift notes in the workspace banner

---

## [1.0.2] - 2026-02-04

### Fixed

- Removed broken `db:migrate` script from package.json (referenced non-existent file)
- Migrations run automatically on app startup — no manual step needed

---

## [1.0.1] - 2026-02-04

### Changed

- **Clickable Deliverables** - URL deliverables now have clickable titles and paths that open in new tabs
- Improved visual feedback on deliverable links (hover states, external link icons)

---

## [1.0.0] - 2026-02-04

### 🎉 First Official Release

This is the first stable, tested, and working release of Mission Control.

### Added

- **Task Management**
  - Create, edit, and delete tasks
  - Drag-and-drop Kanban board with 7 status columns
  - Task priority levels (low, normal, high, urgent)
  - Due date support

- **AI Planning Mode**
  - Interactive Q&A planning flow with AI
  - Multiple choice questions with "Other" option for custom answers
  - Automatic spec generation from planning answers
  - Planning session persistence (resume interrupted planning)

- **Agent System**
  - Automatic agent creation based on task requirements
  - Agent avatars with emoji support
  - Agent status tracking (standby, working, idle)
  - Custom SOUL.md personality for each agent

- **Task Dispatch**
  - Automatic dispatch after planning completes
  - Task instructions sent to agent with full context
  - Project directory creation for deliverables
  - Activity logging and deliverable tracking

- **OpenClaw Integration**
  - WebSocket connection to OpenClaw Gateway
  - Session management for planning and agent sessions
  - Chat history synchronization
  - Multi-machine support (local and remote gateways)

- **Dashboard UI**
  - Clean, dark-themed interface
  - Real-time task updates
  - Event feed showing system activity
  - Agent status panel
  - Responsive design

- **API Endpoints**
  - Full REST API for tasks, agents, and events
  - File upload endpoint for deliverables
  - OpenClaw proxy endpoints for session management
  - Activity and deliverable tracking endpoints

### Technical Details

- Built with Next.js 15 (App Router)
- SQLite database with automatic migrations
- Tailwind CSS for styling
- TypeScript throughout
- WebSocket client for OpenClaw communication

---

## [0.1.0] - 2026-02-03

### Added

- Initial project setup
- Basic task CRUD
- Kanban board prototype
- OpenClaw connection proof of concept

---

## Future Plans

- [ ] Multiple workspaces
- [ ] Team collaboration
- [ ] Task dependencies
- [ ] Agent performance metrics
- [ ] Webhook integrations
- [ ] Mobile-responsive improvements
- [ ] Dark/light theme toggle

---

[1.0.1]: https://github.com/crshdn/mission-control/releases/tag/v1.0.1
[1.0.0]: https://github.com/crshdn/mission-control/releases/tag/v1.0.0
[0.1.0]: https://github.com/crshdn/mission-control/releases/tag/v0.1.0
