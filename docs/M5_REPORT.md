# M5 report: Overlay & Creator Tools

> **Status:** **approved and closed by the owner on 2026-12-02.** Approved code `65bd256`, report `b4a86e1`, architecture `f0b820c`. The ten closure checks, CI on amd64/arm64, the six-way comparison and the umbrelOS upgrade/rollback are approved. The owner's decisions on the open questions are D-56 (contest) and D-57 (supporter rankings); D-57 is a scoped code change made after the approval (§ 11). **M6 is not authorised.**
>
> *What follows is the report as submitted for approval; only § 8, § 9, § 10 and § 11 were updated after it.*
> - Architecture and scope were approved with conditions C1–C8 and seven extra conditions (§ 3). After the progress report, the owner asked for ten closure checks; § 1 lists them with their results.
> - **Final commit: `65bd256`.** These all ran on this commit:
>   - CI in snapshot-compare mode, amd64 and arm64;
>   - the six-way performance comparison, with bundle sizes;
>   - the umbrelOS upgrade and rollback from 0.2.0, amd64 and arm64.
>
>   The commit after it changes documentation only.
> - **Nothing was published:** no image, no tag, no intermediate release, no change to the Umbrel Community App Store.
> - 0.2.0 stays the rollback point. R1–R5 and the unverified M3/M4 integrations stay open.
> - **Every C7 target is met on the final commit,** on both architectures (§ 4.4). The +0.7 MB arm64 reading in the previous report (run on `cc8f3d7`) is **+0.4 MB** on the final commit; that earlier question is withdrawn.
> - **Found and fixed during verification:**
>   - a 0.2.0 bug: custom widgets got no state updates after they loaded (D-54);
>   - a missing audit entry when Now Playing was set by an M2 automation (D-55).
> - **Contest deferred** (C5, D-51). **M6 has not started.**

Every result says what kind of evidence it is:

| Label | Meaning |
|---|---|
| **automatic** | test (vitest or Playwright) or script, run in CI or locally against the real server |
| **simulated** | with simulated platform events or a fake client (no real Twitch, YouTube, OBS or music tool) |
| **real** | on the real system it names: umbrelOS in a container, real processes, a real Chromium |
| **manual** | done by me in the browser on the local development instance |
| **not done** | not run; who runs it and how |

**No real platform API was called in M5,** and M5 itself calls none. Twitch and YouTube events in the tests are published on the Event Bus the way the adapters publish them. **Nothing was rendered in a real OBS:** the browser tests use Chromium, not OBS's CEF.

## 1. Closure checks requested by the owner

| # | Request | Result | Evidence |
|---|---|---|---|
| 1 | **K2 keyframes** combined with enter and loop animations, base rotation, loop, compatibility warning; an interrupted export shows no success message | ✅ Browser test: one layer with keyframes, `slide-up` enter, `float` loop, base rotation 15° and keyframe loop.<ul><li>Keyframes animate the **outer layer element**: infinite, and the first frame contains `rotate(15deg)`.</li><li>Enter and loop animate the **inner content**. The loop starts after the enter (delay 800 ms = 100 + 700) while the keyframes keep running.</li><li>The two never animate the same element, and the layer really moves.</li><li>With reduced motion only the short opacity fade remains.</li></ul>vitest: the same layer through **0.2.0's own validator** loses only the keyframes (declared); enter, loop and rotation stay identical.<br>**Dashboard, end-to-end:**<ul><li>"Annulla" in the compatibility dialog: **no export request, no download, no "Esportato"**;</li><li>"Esporta comunque": one download and one "Esportato";</li><li>if the server refuses with 409, the error is shown, with no file and no "Esportato".</li></ul>Also checked by hand in the browser | automatic (Chromium, amd64 and arm64; dashboard against the real compiled server); manual |
| 2 | **Custom widgets:** keep the test that found the renderer bug; prove that updates reach an **already loaded** iframe | ✅ The `bot:counter` test that failed on `cc8f3d7` is unchanged and passes. New browser test:<ul><li>a native widget (`StreamForge.on('state')`) and a StreamElements widget (`onSessionUpdate`) are loaded;</li><li>the iframe is marked; three state updates are sent 80 ms apart;</li><li>the native widget receives `1, 2, 3, 4` in order (load plus three updates), the StreamElements one gets 3 `onSessionUpdate`;</li><li>the script started once, and the mark is still on the same iframe (no reload).</li></ul> | automatic (Chromium) |
| 3 | **`.sf-overlay` compatibility:** import, export, controlled loss in 0.2.0, always explicit and confirmed | ✅ **Every M5 field on its own** (10 cases) goes through 0.2.0's validator: each change is declared with the layer's name, and nothing undeclared changes. `animate: 'count-up'` is treated as equal to the absent field, its documented default.<br>**Server:** each of the 6 features on its own gets the check, then **409 with no file and no audit entry**, also with `acknowledgeLosses: false`. Then confirmation, a manifest that lists exactly that feature, and an identical reimport into 0.3.0.<br>Nested layers are declared with the inner layer's name. A document with no M5 feature needs no confirmation and has no compatibility section.<br>**umbrelOS:** the M5 package imports into the real 0.2.0 after rollback, with exactly the declared losses (§ 5). `/api/v1/studio/export` is the only route that produces a `.sf-overlay` | automatic; real (umbrelOS) |
| 4 | **Six-way comparison on the final commit:** idle RAM, p99, throughput, bundle sizes split into server, dashboard and Browser Source; machines and repetitions | ✅ Run [46754072031](https://github.com/MichaelPiu/StreamForge/actions/runs/46754072031) on `65bd256`, 5 rounds per build, on an Intel Xeon 6975P-C runner (amd64) and a Neoverse-N2 runner (arm64) (§ 4) | real (processes on CI runners) |
| 5 | **Final CI** on amd64/arm64 in **snapshot-compare** mode, with no automatic baseline update | ✅ Run [46754095458](https://github.com/MichaelPiu/StreamForge/actions/runs/46754095458), dispatched **without** `update_snapshots`: all 8 jobs green.<ul><li>The config sets `updateSnapshots: 'none'`, so a missing or different image fails and is never written.</li><li>A new CI step checks that `tests/browser/__screenshots__` is unchanged after the tests: **"41 immagini di riferimento, nessuna modificata"** on each architecture.</li><li>The baselines were generated once, in a separate run with the explicit input (46728655619), and checked by eye.</li></ul> | automatic |
| 6 | **umbrelOS:** upgrade from 0.2.0 and rollback on both architectures; migrations, Creator data, start, behaviour after rollback | ✅ Run [46759489996](https://github.com/MichaelPiu/StreamForge/actions/runs/46759489996) on `65bd256` (§ 5) | real (umbrelOS 2.0.2 in a container) |
| 7 | **Privacy:** 90-day default, configuration, automatic and manual deletion of supporters | ✅ <ul><li>Default 90 on a fresh install. The setting is clamped to 1–3,650 days: 0 and −5 → 1, 99,999 → 3,650, an invalid value is ignored, 365.7 → 365. Each change is audited.</li><li>**Automatic:** the **real scheduled task** (every 6 h, first run within 30 s of start), run with `Scheduler.runNow`, deletes rows 91 days old, keeps those 89 days old, and is audited as `system`.</li><li>**Manual:** per user and of everything, owner only (moderator 403), audited with the user. The deleted person disappears from every period, **including the in-memory live ranking and the overlay state**</li></ul> | automatic |
| 8 | **Module off:** no listener, timer or background activity; sub-actions unavailable | ✅ Test with the module **on, then off** (in-process restart, as in production):<ul><li>no bus subscriber, no Scheduler task, no ledger hook, no Creator state in overlays;</li><li>every route answers 404;</li><li>the catalog lists `creator.` as unavailable;</li><li>20 events published while off write **nothing** to the Creator tables, and the data already there is kept;</li><li>the other modules' scheduled tasks are unchanged.</li></ul>A test checks that the Creator source contains no `setTimeout`, `setInterval` or `setImmediate`: its only timer is the Scheduler task. The module-off test from the default install stays | automatic |
| 9 | **Now Playing:** manual, M2 automation and external API, with permissions and audit | ✅ <ul><li>**Dashboard:** owner and moderator can set and clear; no session → 401; audited with the user.</li><li>**M2 automation:** set and clear sub-actions, audited with the action id. **This audit was missing and has been added** (D-55); the test fails without the fix (checked).</li><li>**External API:** no key or an invalid key → 401; a key with another scope → 403, with no change and no audit; a key with `creator:now_playing` can set, clear, and is refused on invalid text (400). Audited with the key name and id.</li><li>The webhook → M2 path stays tested</li></ul> | automatic, simulated client |
| 10 | **Documentation:** this report, D-46 and later, roadmap and backlog, the real checks still missing | ✅ D-46…D-55 in [DECISIONS.md](DECISIONS.md); [roadmap § 9](PLATFORM_EXPANSION_ROADMAP.md#9-backlog-di-rilascio-030); § 8 of this report | — |

## 2. What M5 adds

Architecture: [M5_ARCHITECTURE.md](M5_ARCHITECTURE.md). Decisions D-46…D-55.

**Nothing is duplicated.** M5 reuses:
- the Event Bus (one durable subscriber, `creator`);
- the Scheduler (one task);
- the M2 trigger and sub-action registry, and the M2 engine;
- the M4 points ledger (a post-commit hook);
- M1 capabilities and the audit log;
- external API keys and webhooks;
- the Studio overlay state.

**No new runtime dependency.** `@playwright/test` is a development dependency; Chromium is downloaded only on the CI runner (C6).

| Part | Summary |
|---|---|
| **Creator module** (C1, D-46) | Optional, **off by default**. When off, nothing is loaded (§ 1, item 8) |
| **Goal Studio** (D-47) | **Metrics:** followers, subs and gifts, bits, donations in one currency, virtual points from the M4 ledger, custom.<br>**Periods:** live stream, day, week, month, all time, dates.<br>**Counting:** incremental and idempotent (`creator_seen` in the same transaction; ULID baseline); test events excluded; "Ricalcola" equals the incremental value; survives a restart.<br>**Milestones and goal reached:** once per epoch |
| **M2 integration** | 3 triggers, 6 sub-actions. Recursion guard `__chain` (16 steps). Adjust, reset and Now Playing are audited; changes need `creator:operate` |
| **Top supporters** (D-48) | Weights; currencies kept apart. The live ranking is in memory; the 7-day, 30-day and all-time rankings are recomputed at most once a minute. 90-day retention; automatic and manual deletion |
| **Now Playing** (C3, D-50) | Dashboard, M2 sub-action (also from a webhook), external API with `creator:now_playing`. No music OAuth |
| **Profile** | Display name, https links, avatar from the library, schedule. Always shown as text |
| **Tipping page** | excluded (C4) |
| **Overlay format** (C2, D-49) | `Layer.keyframes` and `keyframesLoop`; `goalId`, `animate`, `period`; new widgets `top-supporters` and `social-links`; `glass-reflection`. `formatVersion` stays 1, and `v020Losses()` declares every loss |
| **Runtime** | Keyframes on the layer element, enter and loop on the content (D-54). Custom widgets receive every state update (D-54). The Browser Source no longer bundles the template library |
| **Templates** | 4 new, original (41 in total) |
| **StreamElements shim** (C8, D-53) | `widget-button`, `event:skip`, `bot:counter` (read-only). `delete-message(s)` and `toggleSound` are still unsupported and are flagged in the review |
| **Dashboard** | Studio timeline, keyframe editor, "Creator Tools" page, export compatibility dialog, new API key scopes |

## 3. Conditions of the approval

| Condition | Met by | Evidence |
|---|---|---|
| **C1** optional, off | § 1, item 8 | automatic; real |
| **C2** explicit compatibility, no silent loss | § 1, items 1 and 3 | automatic; real |
| **C3** Now Playing manual, automation, API; no OAuth | § 1, item 9 | automatic |
| **C4** no tipping page | not built | — |
| **C5** contest only by reuse, else deferred | **deferred** (D-51); Q1 | — |
| **C6** Playwright/Chromium only in CI and development | development dependency; `playwright install` only in the CI `browser` job. The runtime image installs only production dependencies (`npm ci --omit=dev` in `deploy/docker/Dockerfile`), so neither Playwright nor Chromium is in it | automatic |
| **C7** RAM +2 / +0.5 MB, p99 ≤ 1 ms, separate and repeatable measures | § 4.4 | real processes on CI |
| **C8** shim additions documented and tested | § 1, item 2; [OVERLAY_IMPORT_EXPORT.md](OVERLAY_IMPORT_EXPORT.md) | automatic |
| 1. supporter retention | § 1, item 7 | automatic |
| 2. idempotency, duplicates, restart | vitest (delivered twice → counted once; burst of 200; restart); umbrelOS (goal value, milestone and epoch after restart) | automatic; real |
| 3. M2 integration: same engine, permissions, audit, no recursion | vitest | automatic |
| 4. no duplicate queue, scheduler, bus or engine | § 2 | code |
| 5. no regression on 0.2.0 and M1–M4 | all earlier tests still pass, none removed; § 4; § 5 | automatic; real |
| 6. evidence classes kept apart | labels in every table | — |
| 7. real integrations and Mac Pro in the backlog | § 8; roadmap § 9 | — |

## 4. Performance (final commit `65bd256`)

### 4.1 Machines and method

| | amd64 | arm64 |
|---|---|---|
| Runner | GitHub `ubuntu-24.04` | GitHub `ubuntu-24.04-arm` |
| CPU / RAM | Intel Xeon 6975P-C, 4 CPU, 15 GB | Arm Neoverse-N2, 4 CPU, 15 GB |
| System / Node | Ubuntu 24.04.5, Node 26.13.1 | Ubuntu 24.04.5, Node 26.13.1 |

- **Six builds on the same runner, same scripts:** 0.2.0 (`v0.2.0`), M1 (`e25fdc1`), M2 (`2ac8ce9`), M3 (`b500740`), M4 (`7b23725`), M5 (`65bd256`).
- **Method:** **5 rounds per build**, in an order rotated each round; median shown, min–max in the tables. Creator, Community and Soundboard are off in the six-way comparison (as after an upgrade); the Creator cost is in § 4.3, also 5 rounds.
- **Development Mac** (Apple M2 Pro, 3 rounds, indicative only, not the Mac Pro): [m5-creator-macos-arm64.md](measurements/m5-creator-macos-arm64.md).
- **Full tables:** [amd64](measurements/m5-six-way-linux-amd64.md), [arm64](measurements/m5-six-way-linux-arm64.md). The previous run on `cc8f3d7` is kept to show how much runners vary: [amd64](measurements/m5-six-way-cc8f3d7-linux-amd64.md), [arm64](measurements/m5-six-way-cc8f3d7-linux-arm64.md).

### 4.2 Server: six-way comparison

| Measure (median of 5) | amd64: 0.2.0 / M4 / **M5** | arm64: 0.2.0 / M4 / **M5** | M5 vs M4 |
|---|---|---|---|
| Idle RAM, RSS (MB) | 148 / 156.0 / **156.3** | 145 / 153.1 / **153.3** | **+0.3 / +0.2 MB** |
| Idle RAM with the action loaded (MB) | 142 / 155.1 / **155.3** | 145 / 152.5 / **152.9** | **+0.2 / +0.4 MB** |
| Idle CPU (%) | 0.3 / 0.2 / 0.2 | 0.1 / 0.2 / 0.1 | same |
| Latency at 20 events/s, p50 · p95 (ms) | 2.4 / 2.5 / 2.4 · 3.1 / 3.2 / 3.1 | 2.3 / 2.7 / 2.6 · 3.7 / 3.5 / 3.5 | same |
| Burst of 1,000: events/s | 1,812 / 1,771 / 1,684 | 694 / 670 / 675 | −4.9%¹ / +0.7% |
| Burst of 5,000: events/s | 2,091 / 1,993 / 1,992 | 734 / 705 / 721 | −0.1% / +2.3% |
| Recovery of 1,000 missed events (ms) | 18 / 18 / 17 | 31 / 29 / 29 | same |
| Automation: runs/s | 845 / 760 / 772 | 389 / 358 / 367 | +1.6% / +2.6% |
| Automation: peak RAM under load (MB) | 167 / 199 / 195 | 185 / 191 / 193 | −1.9% / +1.3% |
| Events or runs lost, failed or duplicated | none | none | — |

¹ The ranges overlap (M4 1,640–1,814, M5 1,606–1,813). In the run on `cc8f3d7`, with the same server code for bursts, the same measure was +2.4%. Read as runner noise; no M5 code is in that path while Creator is off.

The automation gap against 0.2.0 (−8.6% / −5.5%) comes from M2–M4 and was already reported. M5 does not add to it.

### 4.3 Creator benchmark (C7: processing, persistence and WAL checkpoint separate)

`measure-creator.mjs`: 10,000 events from 2,000 users, 20 goals, real engine and SQLite in WAL mode, 5 rounds. Each round runs twice: with SQLite's default auto-checkpoint, and with auto-checkpoint off (benchmark only; the app is unchanged, Q4 → M8).

| Per event, ms: p50 / p99 / max | amd64 | arm64 | Mac (indicative) |
|---|---|---|---|
| **Total** | 0.027 / **0.182** / 2.31 | 0.060 / **0.406** / 13.7 | 0.052 / **0.137** / 1.65 |
| Processing (JS) | 0.005 / 0.025 / 0.59 | 0.011 / 0.063 / 0.66 | 0.006 / 0.020 / 0.37 |
| Persistence (SQL + BEGIN/COMMIT) | 0.022 / 0.147 / 2.30 | 0.049 / 0.341 / 13.7 | 0.046 / 0.105 / 1.64 |
| of which BEGIN/COMMIT | 0.012 / 0.120 / 2.29 | 0.031 / 0.278 / 13.7 | 0.034 / 0.086 / 1.63 |
| Events over 1 ms (of 10,000) | 58 | 58 | 33 |
| Total, auto-checkpoint off | 0.032 / 0.068 / 0.65 (0 over 1 ms) | 0.070 / 0.144 / 1.07 (1 over 1 ms) | 0.073 / 0.213 / 1.03 (2) |
| Explicit checkpoint at the end: default / off (ms) | 1.2 / 45 | 6.6 / 734 | 1.2 / 3.3 |
| Overlay state p50 (ms): from the database / after a support event / no change | 9.6 / 0.16 / 0.07 | 12.3 / 0.17 / 0.11 | 11.1 / 0.12 / 0.09 |
| **Idle RSS, Creator off → on (MB)** | 142.0 → 142.3 (**+0.2**) | 137.5 → 137.3 (**−0.1**) | 171.6 → 172.3 (+0.9) |
| Module Scheduler tasks: off / on | none / `supporters-retention` | same | same |

### 4.4 C7 targets (unchanged)

| Target | Final commit | Status |
|---|---|---|
| RAM, Creator **off**: ≤ +0.5 MB vs M4 | +0.3 / +0.2 MB; second reading +0.2 / +0.4 MB | ✅ |
| RAM, Creator **on**: ≤ +2 MB | +0.2 / −0.1 MB (Mac +0.9) | ✅ |
| **p99 ≤ 1 ms per event** | 0.18 / 0.41 ms (Mac 0.14) | ✅ |
| Processing, persistence and checkpoint measured separately, repeatably | § 4.3, 5 rounds per architecture, two checkpoint settings, same script in two runs | ✅ |
| Dashboard main chunk ± 2 kB | +0.55 kB | ✅ |
| Browser Source ≤ +6 kB | −41.90 kB | ✅ |
| 20 animated layers at 1080p in Chromium, no dropped frames | 300 frames, p99 16.8 ms, 0 over 33 ms, amd64 and arm64 | ✅ in Chromium, **not in OBS** |

**Tail above 1 ms:** 0.6% of events, with a max of 2.3 ms (amd64) and 13.7 ms (arm64), caused by the WAL checkpoint. It disappears with auto-checkpoint off, but then the explicit checkpoint takes 45–734 ms. Nothing was changed; this is for M8 (Q4).

### 4.5 Bundle sizes (the same builds; kB raw · gzip -9; `.map` files excluded)

| Bundle | 0.2.0 | M1 | M2 | M3 | M4 | **M5** | M5 vs M4 (raw) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Server**: `main.js` | 528.76 · 136.48 | 418.67 · 109.45 | 456.61 · 118.37 | 451.05 · 116.50 | 444.19 · 114.95 | **457.80 · 118.54** | +13.61 |
| Server: `main.js` + modules loaded on demand | 528.76 · 136.48 | 570.40 · 151.04 | 617.88 · 162.67 | 694.19 · 186.16 | 853.15 · 229.81 | **921.76 · 248.88** | +68.61 |
| **Dashboard**: entry JS (first load) | 600.72 · 175.65 | 293.01 · 91.13 | 290.41 · 90.14 | 291.37 · 90.37 | 293.05 · 90.91 | **293.60 · 91.05** | +0.55 |
| Dashboard: all JS (pages on demand included) | 600.72 · 175.65 | 626.44 · 205.28 | 949.72 · 311.07 | 983.75 · 321.58 | 1,037.05 · 336.50 | **1,079.08 · 348.63** | +42.03 |
| Dashboard: CSS | 76.92 · 22.15 | 77.01 · 22.16 | 97.50 · 25.45 | 97.89 · 25.51 | 99.18 · 25.70 | **102.89 · 26.41** | +3.71 |
| **Browser Source**: entry JS | 108.90 · 35.09 | 109.38 · 35.23 | 105.85 · 34.02 | 105.85 · 34.02 | 105.85 · 34.02 | **63.96 · 21.44** | **−41.90** |
| Browser Source: all JS and CSS | 123.92 · 38.28 | 124.39 · 38.42 | 120.86 · 37.21 | 120.86 · 37.21 | 120.86 · 37.21 | **79.96 · 24.88** | −40.90 |

The sizes are identical on amd64 and arm64.

**Server `main.js` +13.6 kB:**
- The Creator service and its routes are in chunks loaded only when the module is on (verified in the build: no Creator table or task string in `main.js`).
- What grows in `main.js` is the always-active overlay core: doc validation for keyframes and the new widgets, `v020Losses`, and the shim in the custom-widget page.
- Its idle cost is inside the +0.2–0.3 MB above. I set no target for the server bundle, so this is reported, not judged.

## 5. Upgrade and rollback on umbrelOS (real: umbrelOS 2.0.2 in a container, native runners)

Run [46759489996](https://github.com/MichaelPiu/StreamForge/actions/runs/46759489996) on `65bd256`, `from_version` 0.2.0: **✅ amd64, ✅ arm64.**
- **The candidate is built in the job from `65bd256`** and served by a local registry; nothing was pushed to GHCR. It is labelled `0.2.0` only because `package.json` stays at 0.2.0.
  - amd64 `sha256:5462a151bfaa880c8d311a59144a2a57d9561aa680aef37998129c0864af43a8`;
  - arm64 `sha256:1b8cfbf366c012329347fe020213bd8e2475ca3ca485f828009cffaf21782f52`.
- **Rollback target:** the real 0.2.0, index `sha256:9822d740…5006`. The starting 0.2.0 is installed from the public store, which was only read.

| Phase | amd64 | arm64 | Checked |
|---|---|---|---|
| 0.2.0 data | ✅ | ✅ | actions, paused queue with 3 runs, global variable, counter, overlay, points |
| Upgrade through umbreld | ✅ 10 s | ✅ 10 s | running image = candidate |
| **Migrations** | ✅ | ✅ | **8 new, none lost**, including `creator/0001_init`; integrity ok |
| 0.2.0, M2, M3, M4 data | ✅ | ✅ | identical; pending runs complete; points `SUM = balance` |
| **Creator after the upgrade** | ✅ | ✅ | **off, tables present**; then turned on |
| **Creator data** | ✅ | ✅ | a goal with a milestone already passed, profile, Now Playing; an overlay with keyframes and a Top supporter widget, exported with the losses declared and confirmed |
| **Start after a restart** | ✅ | ✅ | **Creator still on; goal value, milestone and epoch, profile, Now Playing and the M5 overlay present.** Smoke test through the Umbrel gateway |
| Rollback 1: 0.2.0 on the migrated database | ✅ | ✅ | refuses to start (ADR-033); the database is unchanged (logical fingerprint, 103 objects, 268 rows) |
| Rollback 2: the copy made before the migration | ✅ | ✅ | 0.2.0 starts with the data from before the upgrade; **M5 data is absent, as expected** |
| **M5 package in 0.2.0** | ✅ | ✅ | **it imports and installs: 6 layers; keyframes and M5 widgets missing exactly as declared** |

The same checks with local processes (`upgrade-local.mjs`) passed in the perf-compare job on both architectures.

**On rollback, M5 data is lost:** goals, history, supporters, profile, Now Playing, settings. An M5 overlay can be carried over only through `.sf-overlay`, with the declared losses. R1/R2 are open.

**Not covered:** the real Mac Pro (R4), the real store (only with 0.3.0), umbrelOS versions other than 2.0.2.

## 6. Tests and CI

**vitest: 363 tests** (321 at M4 → 350 at the progress report → 363), green on macOS and in CI on Node 26.13.1 and 26.0.0. No test or check removed.
- `m5-creator.test.ts`: 26 tests (+8 closure tests: module on → off, no own timers, privacy ×3, Now Playing ×3);
- `m5-overlay.test.ts`: 15 tests (+5: each field alone, K2, nested layers, each feature through the server, no confirmation without M5 features).

**Playwright: 13 tests per architecture.**

| Project | Tests |
|---|---|
| `render` (overlay runtime, Vite harness) | 41 templates against the baselines; every widget; text never HTML; every animation; keyframes; count-up; StreamElements shim; **K2 combined**; **already-loaded widget**; skip alert; frame times |
| `dashboard` (compiled server and dashboard, temporary database) | **export cancelled / confirmed**; **export refused by the server (409)** |

| CI job (run 46754095458, `65bd256`, compare mode) | Result |
|---|---|
| Lint, typecheck, test, build (Node 26.13.1) | ✅ 363 |
| Node 26.0.0 | ✅ 363 |
| Docker amd64 / arm64 (**not published**) | ✅ / ✅ |
| Browser amd64 / arm64 | ✅ 13 / ✅ 13; **41 baselines unchanged** on each |
| Performance amd64 / arm64 (informative) | ✅ / ✅ |

Earlier runs: `cc8f3d7` browser ❌ (the D-54 bug), `b92cfda` baselines generated, `78c3254` ✅.

## 7. Manual checks (browser, local development instance)

| Check | Result |
|---|---|
| Creator Tools: goal, milestones, adjust, reset, supporters, Now Playing, profile, settings | ✅ |
| Timeline: drag of delay, duration and keyframes; playback | ✅ |
| Keyframe editor and preview | ✅ |
| **Export of an overlay with keyframes:** the dialog lists "Fotogrammi chiave" with the layer names; **"Annulla" → 1 check request, 0 export requests, no message, the page unchanged** (repeated during the closure checks) | ✅ |
| Real Browser Source page: looping keyframes, `glass-reflection`, empty supporters widget | ✅ |
| **Real OBS** | **not done** |

Screenshots of the manual checks are not in the repository. The visual record is the 82 baselines (41 × 2 architectures) checked in CI.

## 8. Real checks still missing, and limits

**Real integrations not verified** (they stay in the backlog until the owner runs them; [roadmap § 9](PLATFORM_EXPANSION_ROADMAP.md#9-backlog-di-rilascio-030)):
1. Goals moved by **real Twitch events** (follows, subs, gifts, bits) and **real YouTube events** (Super Chats, memberships): R3.
2. Templates, keyframes, count-up and `glass-reflection` in **real OBS** (CEF, frame pacing): R3.
3. **Now Playing from a real music tool** on the PC, through the external API or a webhook: R3.
4. The owner's own **StreamElements widgets** with the new shim events: R5 / manual.
5. **umbrelOS on the real Mac Pro**, after the pending 0.2.0 hardware test: upgrade, restart and rollback with M5 data, then `measure-creator.mjs`. R4.
6. **Update through the Community App Store:** only with 0.3.0. R4.

| Limit | Status |
|---|---|
| Contest | deferred (D-51); the thin variant too (D-56) |
| R5 (browser tests of the visual automation editor) | still open. M5 adds Playwright, the dashboard e2e project and the overlay tests, not the editor tests R5 asks for |
| The live-stream ranking starts at the hour the live began | documented (D-48) |
| Long rankings | **resolved after the approval (D-57, § 11):** computed only for periods a connected overlay shows (or the dashboard, API or sub-action asks for), in one shared cache; at most one recomputation per period every 10 s in overlays while data keeps changing |
| WAL checkpoint tail | 0.6% of events over 1 ms (§ 4.4); M8 |
| Chromium ≠ OBS | D-52 |
| The overlay toggles on the dashboard's Import/Export page have no accessible name of their own (found while writing the e2e test) | not changed (outside M5); in the backlog |
| M5_ARCHITECTURE § 1.1 | it said the 0.2.0 goal widget had no count-up; it did. M5 extends count-up to counters and adds `animate: 'none'` |
| K2 | keyframes and enter/loop animations act on different elements, so the editor warning is not needed (D-54); proven in § 1, item 1 |

## 9. Questions for the owner, and the owner's decisions

| Question | Decision (2026-12-02) |
|---|---|
| **Q1: contest.** A thin variant (a poll whose options are a giveaway's entrants), or keep it in the backlog? | **Backlog** (D-56). M5 is not extended |
| **Q2: long rankings.** Compute them only when an overlay uses them? | **Yes, on demand only,** shared and cached across overlays, invalidated consistently when data changes, protected against repeated queries (D-57, done in § 11) |
| **Q3: approve and close M5.** | **Approved and closed** |

## 10. Commits

| Commit | Content |
|---|---|
| `f0b820c` | M5 architecture |
| `d7f9661` | Increment 1: Creator module |
| `50ea63a` | Increment 2: keyframes, widgets, 0.2.0 compatibility, shim |
| `998149d` | Increment 3: dashboard, four templates |
| `cc8f3d7` | Increment 4: browser tests, Creator benchmark, six-way comparison, upgrade with M5 data |
| `efa480d` | Browser Source without the template library |
| `b92cfda` | Custom widgets receive state updates (0.2.0 bug) |
| `78c3254` | Browser baselines; D-54 |
| `c48570b` | Progress report |
| `65bd256` | **Approved code:** closure checks (K2, widget state, compatibility per feature, privacy, module off, Now Playing audit, dashboard e2e, compare-mode guard, bundle sizes) |
| `b4a86e1` | **Approved report** |
| `b4fd8bf` | After the approval: D-57, supporter rankings on demand (§ 11) |
| the commit that adds this line | Documentation: approval, D-56, D-57, roadmap |

## 11. After the approval: D-57 (supporter rankings on demand)

The owner decided (Q2) that long supporter rankings are computed on demand only. This was a scoped code change (commit `b4fd8bf`); M5's scope was not reopened.

**What changed** (details in [DECISIONS.md, D-57](DECISIONS.md)):
- The Studio tells the Creator module which periods the `top-supporters` widgets of the **connected** overlays show, including widgets inside groups. It reads them once per document revision. With no such widget there is **no query** for the 7-day, 30-day or all-time ranking. The live-stream ranking stays in memory, as before.
- **One cache per period** (top 10 rows), shared by overlays, the dashboard, the external API and the `creator.top_supporters` sub-action. An entry is valid until supporter data changes or the period's start hour moves. More than 10 rows (dashboard with a higher `limit`) is a direct query.
- **Invalidation:** the dashboard, API and sub-action always see current data. In overlays, a changed ranking is recomputed at most once every 10 s per period. In between, the last list stays, and one deferred task in the module's Scheduler (`supporters-refresh`, no own timer, removed when the module stops) delivers the final value. Deletions (manual and automatic) and settings changes clear the cache, so they apply at once, even within the 10 s.
- The Studio no longer computes overlay state when it saves the document of an overlay with no Browser Source connected. Before, it computed the state and sent it to no one.
- **The 10 s interval is my implementation choice, not part of the approval;** it can be changed.

**Load, before → after:** with Creator on, all three long rankings were computed at most once a minute whether shown or not (about 10–12 ms of SQL each time with many rows). Now nothing runs unless a connected overlay shows a long ranking. With such a widget and a continuous stream of events, at most one query runs every 10 s for each period shown.

**Evidence:**

| Check | Class | Result |
|---|---|---|
| `m5-supporter-rankings.test.ts`, 7 tests: no overlay → no query; shared cache; burst of 200 events → 0 queries and one deferred task, then the final value; deletion and settings apply at once; period start moves; real server with overlays connected over WebSocket (widget inside a group; connect and disconnect); the deferred task in the module's Scheduler | automatic | ✅ |
| Mutation: always compute the long rankings → 5 tests fail; remove the protection against repeated queries → 2 tests fail | manual | ✅ (code restored) |
| Full suite on macOS: lint, typecheck, **370 vitest** (363 + 7) | automatic | ✅ |
| CI run 46932463294 on `b4fd8bf` (compare mode, no baseline update) | automatic | ✅ all 8 jobs: 370 vitest on Node 26.13.1 and 26.0.0; Docker amd64/arm64 built, **not published**; Playwright 13/13 on amd64 and arm64, **41 baselines unchanged** on each; performance jobs amd64/arm64 green (informative) |
| `measure-creator.mjs` on the Mac (1 round, indicative; the script now asks for all four periods): per event p99 0.19 / 0.15 ms (auto-checkpoint default / off); overlay state from the database 9.3 ms p50, after a support event 0.14 ms, no change 0.001 ms | automatic | no regression against § 4.3 |
| Six-way comparison and umbrelOS upgrade/rollback | — | **not re-run:** D-57 adds no migration and does not change the data stored. The CI performance jobs ran (informative) |

**M5 is closed.** I'm stopping here; M6 is not authorised and does not start without a new explicit approval from the owner.
