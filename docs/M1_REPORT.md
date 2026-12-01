# M1 report: modular core and performance

> **Status:** M1 is complete on the branch `milestone/platform-expansion` and waiting for the owner's approval.
> - Nothing has been published: no image, no tag, no change to the Community App Store.
> - 0.2.0 stays the rollback point.
> - M2 has not started.

## 1. Architecture changes

| Requirement | Implementation | File |
|---|---|---|
| Modular loading of services | Module registry, with core modules and optional modules (Interactive effects, External API, Twitch, OBS Studio, Desktop Bridge). An active optional module is loaded with `import()` and becomes a separate esbuild chunk | `core/module-registry.ts`, `packages/shared/src/modules.ts`, `app.ts`, `build.mjs` |
| Disabled modules start no timers, connections or processes | A disabled module is not imported, registers no routes, starts no timers, connections or queues, and its integrations are not registered. Its sub-actions fail with "The module … is disabled". Its data stays in the database (D-19) | as above, `core/integrations.ts`, `automation/engine.ts` |
| Uniform module registration and management | **Moduli** page (owner only, capability `system:modules`); `STREAMFORGE_DISABLED_MODULES` for the operator. A state change rebuilds the server in the same process (~0.1 s, D-18) | `modules/system/module.ts`, `ModulesPage.tsx` |
| Single Queue Manager | Action queues (persisted in SQLite) and the effects queue (priority, overflow) are lanes of the same manager. Statistics appear on the Moduli page. Action backpressure: past 10,000 waiting runs, new runs are recorded as failed with a reason, never lost silently | `core/queue.ts`, `effects/queue.ts`, `automation/engine.ts` |
| Single scheduler; unneeded timers off | One system timer for every periodic task. Ping, CPU sampling, live statistics and cron exist only while there is something to serve: dashboard, overlay, API client, active schedules. At rest the only one left is the hourly overlay cleanup. The Bridge timer is now a single timeout re-armed by the heartbeat | `core/scheduler.ts`, `admin-hub.ts`, `overlays/gateway.ts`, `automation/scheduler.ts`, `extapi/module.ts` |
| Dashboard code splitting and lazy loading | Every page is loaded on demand. First JS load: **600 KB → 293 KB (92 KB gzip)**. The navigation shows only the pages of active modules that the user's role may see | `App.tsx` |
| Outbound HTTP with SSRF protection | `OutboundHttp` is used by `net.fetch`, Discord and Twitch. The address check runs in the socket's lookup, which also blocks DNS rebinding. Redirects are re-checked; response size is limited (streaming), plus a timeout and per-host rate limit. Cloud metadata endpoints are always blocked (D-21) | `core/net/outbound.ts` |
| Granular permissions | 22 capabilities, chosen by route prefix and method, fail-closed (D-20). Roles `owner`, `admin`, `moderator`. **Utenti e ruoli** page to create and manage additional users | `core/permissions.ts`, `api/http.ts`, `auth/*`, `UsersPage.tsx` |
| AMD64 + ARM64, Node 26, SQLite WAL | Unchanged. No new dependencies, no native dependencies | — |

**Security finding fixed:** in 0.2.0 the user role was stored but not enforced. It could not be exploited, because only the owner existed and there was no way to create other users. Now every `/api/v1` route checks the role, and a test fails if a route has no explicit capability.

## 2. Mandatory checks

| Check | Result | Evidence |
|---|---|---|
| Performance comparison with 0.2.0 | Done on the **same runner**, with 0.2.0 and M1 measured alternately A/B/A/B (median) | § 3, `perf-compare.yml` run [46309224508](https://github.com/MichaelPiu/StreamForge/actions/runs/46309224508) |
| Tests with modules enabled and disabled | Server with all optional modules disabled: routes 404, integrations not registered, clear error from sub-actions. Hot disable and re-enable with data intact. Core modules and unknown modules rejected | `m1-core.test.ts` |
| Unneeded timers really off | At rest the only periodic task is `overlays/prune`, in every scenario (core only, each module, all). Dashboard, overlay and cron tasks appear and disappear with their users | `m1-core.test.ts`, `measure-modules.mjs` (`periodicTasks` field) |
| Event Bus and Queue Manager load | 2,000 events → 2,000 runs in a parallel queue, none lost or duplicated (lane: started = completed = 2,000). Bursts of 100–5,000 events with no loss on amd64 and arm64. Backpressure verified | `m1-core.test.ts`, `measure.mjs` |
| Persistence and restart | Module state survives a rebuild; module data stays intact while it is disabled. Docker container restart and persistence pass on amd64/arm64. **Upgrade 0.2.0 → M1 in umbrelOS** (migration `core/0010_module_settings` with a pre-migration copy, 0.2.0 data present) **and rollback** (0.2.0 refuses the migrated DB, then restore from the copy) on amd64 and arm64 | CI, `umbrel-update.yml` run [46306671552](https://github.com/MichaelPiu/StreamForge/actions/runs/46306671552) (from_version 0.2.0, local candidate image, nothing published) |
| Outbound HTTP security | Private IPv4/IPv6 and IPv4-mapped (also hex) addresses, names resolving to private addresses, simulated DNS rebinding, a redirect to cloud metadata, `file:`/`gopher:` schemes, credentials in the URL, size limit, timeout, per-host limit | `m1-core.test.ts` (SSRF section) |
| CI green on AMD64 and ARM64 | Lint, typecheck, 173 tests, builds, Docker images run on native runners, measurements | CI run [46306629334](https://github.com/MichaelPiu/StreamForge/actions/runs/46306629334) and later runs (§ 5) |

**Tests:** 152 before M1, all still green, plus 21 new M1 tests, for 173 in total.

## 3. Comparison with 0.2.0 (same runner, median of 2 A/B rounds)

| Measurement | amd64 0.2.0 | amd64 M1 | arm64 0.2.0 | arm64 M1 |
|---|---:|---:|---:|---:|
| Idle RSS (MB) | 147.8 | 154.1 | 144.9 | 150.8 |
| Idle CPU (%) | 0.2 | 0.1 | 0.1 | 0.1 |
| Latency p50 / p95 at 20 events/s (ms) | 1.7 / 2.8 | 2.0 / 3.1 | 2.5 / 3.5 | 2.5 / 3.6 |
| 100 burst: events/s | 685 | 709 | 548 | 574 |
| 5,000 burst: events/s | 1,122 | 1,105 | 723 | 719 |
| 5,000 burst: p95 (ms) | 2,142 | 2,166 | 3,486 | 3,505 |
| 1,000 burst: peak RSS (MB) | 176.3 | 189.4 | 171.9 | 187.1 |
| RSS after bursts (MB) | 197.3 | 203.1 | 194.6 | 198.6 |
| Events lost or duplicated | 0 | 0 | 0 | 0 |

Full tables: [m1-vs-0.2.0-linux-amd64.md](measurements/m1-vs-0.2.0-linux-amd64.md), [m1-vs-0.2.0-linux-arm64.md](measurements/m1-vs-0.2.0-linux-arm64.md).

**Reading:**
- **Throughput and latency:** unchanged, within the noise.
  - A first measurement had shown −40% throughput on amd64, but the runner had different hardware from the baseline (Intel Xeon vs AMD EPYC).
  - Measuring both builds on the same machine settled it. Comparisons are now made this way only.
- **Idle RAM: +6 MB** on both architectures. This **exceeds by ~1 MB** the "+5 MB" exit criterion I had set for M1. It stays **within the overall budget** (≤ 160 MB idle).
- **Cause, analysed:**
  - Heap actually retained after a forced GC: +1.5–2 MB, from the new services (registry, scheduler, queue, outbound, permissions, routes).
  - "External" memory: +1 MB, the source code of the extra files.
  - The rest is code (+2,500 lines) and V8 memory not yet returned to the system.
- **Fix already applied:**
  - With no periodic timers, V8 never ran a full collection at rest, and startup's temporary memory stayed resident (+12–16 MB of heap).
  - Now the server runs **one** collection 5 s after startup and after every module rebuild (`--expose-gc` in the image).
  - Without this fix the gap was +9 MB on amd64.
- **Load peaks:** +4–15 MB. Under 220 MB, still to monitor.
- **Possible further optimisation** (not done, it would be a structural choice):
  - lazily load the code for Twitch, OBS and Bridge as well;
  - today they are in the main bundle and switched off only at runtime.

## 4. RAM per module and soak

Each scenario is started 3 times on a fresh process, with the median taken. Incremental cost = RSS(core + module) − RSS(core).

CI run [46309236322](https://github.com/MichaelPiu/StreamForge/actions/runs/46309236322); files [m1-modules-linux-amd64.json](measurements/m1-modules-linux-amd64.json) and [m1-modules-linux-arm64.json](measurements/m1-modules-linux-arm64.json).

| Scenario (idle RSS, median of 3) | amd64 (MB) | arm64 (MB) | Periodic tasks at rest |
|---|---:|---:|---|
| core only (all optional modules disabled) | 145.6 | 139.3 | `overlays/prune` |
| core + Interactive effects | 153.7 (**+8.1**) | 153.3 (**+14.0**) | `overlays/prune` |
| core + External API | 150.1 (**+4.5**) | 149.6 (**+10.3**) | `overlays/prune` |
| core + Twitch | 147.9 (+2.3) | 139.1 (−0.2) | `overlays/prune` |
| core + OBS Studio | 145.7 (+0.1) | 145.5 (+6.2)¹ | `overlays/prune` |
| core + Desktop Bridge | 143.9 (−1.7) | 139.2 (−0.1) | `overlays/prune` |
| all (default, as in 0.2.0) | 154.2 (+8.6) | 152.6 (+13.3) | `overlays/prune` |

¹ One run of the three at 139.2 and two at 145.5: a runner bimodality, not a stable cost of OBS (the same connector costs +0.1 on amd64).

**Reading:**
- **Real costs:** Interactive effects and External API are the only modules with a measurable cost. They are lazy-loaded chunks: they share the code of the GIF providers and the WebSocket API server.
- **The rest:** Twitch, OBS and Bridge are within the noise when the integration is not configured (no connection opened).
- **Practical effect:** a streamer who doesn't use effects and the external API saves 8–13 MB, and **with the core only the server sits below the 0.2.0 baseline** (145.6 vs 147.8 amd64; 139.3 vs 144.9 arm64).
- **Noise:** RSS of a single start varies by ±5 MB, so a difference below that threshold is not a module's cost.

**10-minute soak** at 20 events/s with an overlay connected:

| | amd64 | arm64 |
|---|---:|---:|
| Events sent / in DB / received by overlay | 12,000 / 12,000 / 12,000 | 12,000 / 12,000 / 12,000 |
| Duplicates, undelivered | 0, 0 | 0, 0 |
| Heap slope, second half (MB/min) | −0.50 | −1.32 |
| RSS start → end (MB) | 158.6 → 194.6 | 154.4 → 191.4 |

- No growing heap: **no leak detected** in 10 minutes.
- The RSS rise reflects the space V8 reserves under load. It is not a leak: the heap stays stable.

## 5. Final CI run

Run [46309236322](https://github.com/MichaelPiu/StreamForge/actions/runs/46309236322), commit `e25fdc1`. All green:
- lint, typecheck, 173 tests;
- test on Node 26.0.0 (minimum version);
- Docker images built and run on **native amd64 and arm64** runners (smoke, persistence, restart, clean shutdown);
- performance measurements and soak on both architectures.

The earlier runs (46306629334, and the same-runner comparison 46308162304/46309224508) are green too.

## 6. Not verified / limitations

- **Real hardware:** no measurement on the Mac Pro or a real Umbrel. The numbers come from shared GitHub runners and from umbrelOS in a container.
- **Memory after disabling a module:** disabling a module frees its timers and connections at once. Its already-loaded code leaves memory only after the container restarts (ESM imports cannot be unloaded).
- **Twitch and OBS:** the connectors are not lazy chunks (see above).
- **Bundle target:** the dashboard's first load is 293 KB, above the ≤ 250 KB I had set in the roadmap. Most of it is the React runtime (~190 KB).
- **Docs to update:** the user guide pages (`UMBREL_INSTALL.md`, `INSTALL_MACPRO.md`) do not describe the Moduli and Utenti pages yet. They will be updated with the 0.3.0 release.

## 7. Approval and checks after approval

**M1 approved by the owner.**

**RAM deviation formally accepted:**

| | Value |
|---|---|
| Reference | 0.2.0 baseline |
| M1 increase | +6 MB |
| Internal target | +5 MB |
| Absolute budget | 160 MB idle |

The 1 MB deviation is accepted and stays documented here. It is not pursued further in M2.

**Deferred optimisation:** lazy loading of Twitch, OBS and Desktop Bridge when they are disabled.
- Not on M2's critical path.
- It will be evaluated only with measurements showing a concrete benefit and with tests that rule out regressions.

The owner asked to verify and document three points before M2:

| Point | How it was verified | Result |
|---|---|---|
| **1. Post-startup GC is optional** | `settleMemory()` runs only if `globalThis.gc` exists, and any error from `gc()` is ignored. New script `scripts/smoke-nogc.mjs`, in CI in the "Lint, typecheck, test, build" job, starts `dist/main.js` **without** `--expose-gc` and checks: health after the 5 s window when the GC would run; two app rebuilds (module off and on again); data intact; clean shutdown with exit code 0; no errors in the logs. All 173 vitest tests already run without `--expose-gc`. | ✅ No operational dependency: the flag changes only idle RSS |
| **2. Observable 10,000-run queue limit** | Every rejected run is written to the history as `failed` with the reason `Coda piena (N esecuzioni in attesa): esecuzione non accodata`. The history can be filtered by `status=failed` (7 days). The lane's `rejected` counter appears in diagnostics and on the Moduli page. Fixes: the counter is always incremented, creating the lane if it did not exist yet (before, it could be lost); the log is limited to one line per queue per minute, with the number of rejections in the meantime, so a flood cannot fill the log. Effects queue: every drop already had its reason (cooldown, duplicate, queue full, replaced, removed). | ✅ Test `backpressure` extended: diagnostic counter, filtered history and reason checked |
| **3. Disabled modules stay inert, without data loss** | Existing tests (routes 404, integrations not registered, no periodic task besides `overlays/prune`, effects data intact after off/on). **New test:** OBS configured with a password against a fake OBS WebSocket server that counts connections. Disabling the module and rebuilding opens **no** connection (1.5 s observation) and creates no scheduler tasks; the configuration (`integration_config`) and the encrypted secret (`integration_secrets`) stay intact. When re-enabled, the same configuration connects again, which proves the test is not empty. | ✅ |

Tests: 174 (the new OBS test). CI: see the first M2 run.
