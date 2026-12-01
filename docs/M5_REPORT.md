# M5 report: Overlay & Creator Tools

> **Status:** **implemented, waiting for the owner's approval.** Architecture and scope approved on 2026-12-01 with conditions C1–C8 and seven extra conditions (§ 2). M6 has not started.
> - **Final commit: `78c3254`.** CI (with the browser jobs) and the umbrelOS upgrade/rollback ran on this commit (§ 6.2, § 5). The six-way performance comparison ran on `cc8f3d7`, which has the same server code (§ 4).
>   - This report, the six-way tables and the roadmap update are in the commit after `78c3254`, which changes only documentation.
> - **Nothing was published:** no image, no tag, no intermediate release, no change to the Umbrel Community App Store.
> - 0.2.0 stays the rollback point. R1–R5 and the unverified M3/M4 integrations stay open.
> - **Every C7 target is met on CI and on the Mac** (§ 4.3). One secondary idle-RAM reading on arm64 is +0.7 MB, above the +0.5 MB target. It is within the runner's noise, but I have not changed the target: I report it and ask you (**Q1**).
> - **A 0.2.0 bug was found and fixed** by the new browser tests: custom widgets did not receive state updates after they loaded (D-54, § 3).
> - **Contest deferred** (C5, D-51): it needs state that polls and giveaways don't have.

Every result below says what kind of evidence it is:

| Label | Meaning |
|---|---|
| **automatic** | test (vitest or Playwright) or script run in CI or locally against the real server |
| **simulated** | with simulated platform events or a fake client (no real Twitch, YouTube, OBS or music tool) |
| **real** | on the real system it names: umbrelOS in a container, real processes, a real Chromium |
| **manual** | done by me in the browser on the local development instance |
| **not done** | not run; who runs it and how |

**No real platform API was called in M5.** M5 itself calls no external API. Follows, subs, bits, donations and Super Chats in the tests are events published on the Event Bus the way the Twitch and YouTube adapters publish them. **Nothing was rendered in a real OBS.** The browser tests run in Chromium, not in OBS's CEF.

## 1. What M5 adds

Analysis, scope, design, targets and test plan: [M5_ARCHITECTURE.md](M5_ARCHITECTURE.md). Decisions D-46…D-54 in [DECISIONS.md](DECISIONS.md).

**Nothing is duplicated.** M5 reuses:
- the Event Bus (one durable subscriber, `creator`);
- the Scheduler (one task, supporter retention);
- the M2 trigger and sub-action registry, and the M2 engine;
- the M4 points ledger (a post-commit hook);
- M1 capabilities and RBAC, and the audit log;
- external API keys and the inbound webhooks;
- the Studio overlay state and its WebSocket.

There is no new queue, scheduler, bus or engine. **No new runtime npm dependency.** `@playwright/test` is a dev dependency, and Chromium is only downloaded on the CI runner (C6).

### 1.1 Creator module (`creator`: optional, **off by default**, C1, D-46)

When it is off, nothing is loaded:
- no routes (404);
- no bus subscriber;
- no Scheduler task;
- no ledger hook;
- Creator sub-actions are listed as unavailable.

Its tables are created by the migration, empty. The 0.2.0 goal widget works without the module.

| Part | What it does |
|---|---|
| **Goal Studio** (D-47) | **Goals:**<ul><li>metrics: followers, subs (gifts counted apart or together), bits, donations in one currency, virtual points earned (from the M4 ledger), or custom;</li><li>periods: live stream, day, week, month, all time, or custom dates;</li><li>a target, milestones, and visibility in overlays.</li></ul>**Counting:**<ul><li>incremental, one event at a time;</li><li>**idempotent:** `creator_seen` is written in the same transaction, so an event delivered twice counts once;</li><li>the baseline is a ULID id, not a time, so there is no same-millisecond race;</li><li>test events are excluded;</li><li>"Ricalcola" gives the same value as incremental counting;</li><li>survives a restart.</li></ul>**Milestones and goal reached:** once per epoch, deduplicated by the bus, also under a burst of 200 events. A reset opens a new epoch. |
| **M2 integration** | **Triggers:** `creator_goal_progress`, `creator_goal_milestone`, `creator_goal_reached`. Progress events are emitted only if a trigger uses them.<br>**Sub-actions:** `creator.goal_get`, `goal_adjust`, `goal_reset`, `now_playing_set`, `now_playing_clear`, `top_supporters`.<br>**Recursion guard:** `__chain`, which stops after 16 steps.<br>**Adjust and reset:** audited, and they need `creator:operate`. |
| **Top supporters** (D-48) | **Scoring:** weights per currency unit, per 100 bits, per sub and per gift. Currencies stay apart.<br>**Periods:**<ul><li>live stream: in memory, updated on every event;</li><li>7 days, 30 days and all time: from SQLite, at most once a minute.</li></ul>**Retention:** 90 days by default, configurable. Automatic deletion every 6 hours (Scheduler); manual deletion per user or of everything, audited. Not included in overlay exports. |
| **Now Playing** (C3, D-50) | Set by hand, by a sub-action (also from an inbound webhook), or through the external API with the `creator:now_playing` scope. **No music OAuth.** Cover art only from uploaded assets. |
| **Profile** | Display name, links (https only, no credentials in the URL), avatar from the asset library, and a schedule. Always shown as text, never HTML. |
| **Tipping page** | **Excluded from 0.3.0** (C4). |

### 1.2 Overlay format and runtime (C2, D-49)

- **Keyframes on layers:** x, y, scale, rotation and opacity, with easings from a closed list, and a loop option.
  - Compiled for the Web Animations API, on the layer's outer element (transform and opacity only, composited on the GPU).
  - Enter and loop animations act on the inner content, so the two never overlap (D-54).
  - Off with reduced motion.
- **New widgets:** `top-supporters`, `social-links`. The goal widget can bind a Goal Studio goal (`goalId`) and shows milestone marks. Counters animate counting up (`animate: 'none'` turns it off). Now Playing shows the cover and the progress.
- **New loop preset:** `glass-reflection`.
- **Four original templates:** `podium-top-supporters`, `link-stack-social`, `vinyl-now-playing`, `kinetic-brb` (41 in total).
- **`formatVersion` stays 1.** Nothing is lost without notice:
  - `v020Losses()` lists every M5 feature that 0.2.0 drops;
  - export answers 409 `compat_losses` until the user confirms;
  - the dashboard shows the list;
  - the package manifest records it under `compatibility`.
- **Browser Source page:** it no longer bundles the template library: **63.96 kB, down from 105.85 kB in M4** (−40%). Creator sample data is only used in dashboard previews.

### 1.3 StreamElements shim (C8, D-53)

| Event | M5 |
|---|---|
| `widget-button` | ✅ only for fields declared `button`, only to the layer that declares them; buttons in the Studio properties panel |
| `event:skip` | ✅ "Salta alert in OBS" in the editor |
| `bot:counter` | ✅ read-only, from StreamForge counters (`counter.<name>`), not the StreamElements bot |
| `delete-message(s)`, `alertService:toggleSound` | still unsupported; the import review lists them |

[OVERLAY_IMPORT_EXPORT.md](OVERLAY_IMPORT_EXPORT.md) has the updated table.

### 1.4 Dashboard

- **Animation timeline in the Studio editor:**
  - one track per layer, with enter, stay, exit and keyframes;
  - drag to change the delay, the right edge to change the duration, a diamond to move a keyframe (50 ms steps, Alt = 1 ms);
  - "Riproduci dall'inizio" with a playhead.
- **Keyframe editor** in the properties panel.
- **"Creator Tools" page** (`/creator`): Goal Studio, Top supporter, Now Playing, Profilo, Impostazioni.
- **Export compatibility dialog.** I also fixed a toast that said "Esportato" when the dialog opened.
- **New API key scopes** on the Plugins page: `creator:now_playing`, `creator:goal_adjust`.
- **Main chunk:** 293.05 → 293.60 kB (+0.55 kB; target ±2 kB).

### 1.5 Permissions

| Capability | Owner | Moderator |
|---|---|---|
| `creator:read` | ✅ | ✅ |
| `creator:operate` (adjust and reset goals, set Now Playing) | ✅ | ✅ |
| `creator:write` (create and delete goals, delete supporters, profile, settings) | ✅ | ❌ |

## 2. Conditions of the approval

| Condition | How it was met | Evidence |
|---|---|---|
| **C1** Creator optional, off by default | `defaultEnabled: false`; off = nothing loaded (§ 1.1); off after the umbrelOS upgrade | automatic; real (umbrelOS) |
| **C2** explicit keyframe compatibility, no silent loss in `.sf-overlay` | `v020Losses()`, export blocked until confirmed, manifest. **Tested against 0.2.0's own validator** (fixture taken from `v0.2.0`). On umbrelOS: the M5 package imports into 0.2.0 after rollback, with exactly the declared losses | automatic; real (umbrelOS) |
| **C3** Now Playing manual, from automations or the external API; no music OAuth | § 1.1; test with dashboard, webhook → M2 action, API key with and without the scope (403) | automatic, simulated client |
| **C4** no tipping page | not built | — |
| **C5** contest only by reusing polls and giveaways, else deferred | **deferred** (D-51): entries with content, their moderation, and the entries → poll step need new state. **Q2** asks whether you want a thin variant | — |
| **C6** Playwright and Chromium only in CI and development, never in the runtime image | dev dependency; `npx playwright install` only in the `browser` CI job. The Docker image is unchanged | automatic (CI) |
| **C7** RAM ≤ +2 MB on, ≤ +0.5 MB off; p99 ≤ 1 ms per event; processing, persistence and WAL checkpoint measured separately, repeatable | § 4.3: met, with one borderline secondary reading (Q1) | real processes on CI; Mac indicative |
| **C8** shim additions, documented and tested | § 1.3; vitest (page content) and Playwright (events received in the sandbox) | automatic |
| **1.** supporter retention: configurable, 90 days by default, automatic and manual deletion | D-48; test with rows dated 100 and 2 days back (90-day default, then 1 day), manual deletion per user and of everything, both audited | automatic |
| **2.** Goal Studio: idempotency, no duplicates, recovery after restart | D-47; tests: delivered twice → counted once; burst of 200; restart keeps value, epoch and seen ids. umbrelOS: goal value, milestone and epoch after the restart | automatic; real (umbrelOS) |
| **3.** M2 integration: same engine, permissions, audit, no recursive triggers | triggers and sub-actions in the M2 registry; a trigger that adjusts its own goal stops at the chain limit; moderator test | automatic |
| **4.** no duplicate queue, scheduler, Event Bus or engine | § 1 | code |
| **5.** no regression on 0.2.0 and M1–M4 | all 321 M4 tests still pass, none removed; six-way comparison (§ 4.1); umbrelOS with 0.2.0, M2, M3 and M4 data (§ 5) | automatic; real |
| **6.** automatic, simulated and real kept apart | labels in every table | — |
| **7.** real integrations and the Mac Pro stay in the backlog | § 8; roadmap § 9 | — |

## 3. What was checked at the end

| # | Check | Result | Type |
|---|---|---|---|
| 1 | Full CI on amd64 and arm64 on the final commit | ✅ `78c3254`, run [46732760762](https://github.com/MichaelPiu/StreamForge/actions/runs/46732760762): lint, typecheck, **350 tests** on Node 26.13.1 and 26.0.0. Docker amd64 and arm64 built and started, **not published**. **Browser rendering amd64 and arm64: 9 Playwright tests, compared with the committed baselines** | automatic, native runners |
| 2 | Six-way comparison 0.2.0 / M1 / M2 / M3 / M4 / M5 | ✅ amd64 and arm64, 5 rounds. Against M4, idle RAM +0.5 / −0.3 MB; latency, bursts and automation within the runner's noise. Nothing lost or duplicated | real (processes on the CI runner) |
| 3 | Creator benchmark (C7) | ✅ p99 per event 0.21 ms (amd64), 0.60 ms (arm64), 0.14 ms (Mac); processing, persistence and checkpoint measured separately | automatic, real SQLite; events simulated |
| 4 | umbrelOS upgrade, restart and rollback with M5 data | ✅ amd64 and arm64, run [46732768850](https://github.com/MichaelPiu/StreamForge/actions/runs/46732768850) | real (umbrelOS 2.0.2 in a container) |
| 5 | Browser checks | ✅ § 7 | manual |

**Changes made during the verification:**
- **0.2.0 bug fixed (`b92cfda`, D-54).** The first CI run with the browser job failed on the `bot:counter` test on both architectures. The cause was not in the test: `StudioRenderer.setState` updated the built-in widgets but never forwarded state to custom-widget frames, which only got it once, when they loaded. So `StreamForge.on('state')` and the SE `onSessionUpdate`, promised in OVERLAY_STUDIO.md, never fired live, since 0.2.0. Now every state update is posted to the frames. The test was not changed, and it passes on amd64 and arm64.
- **Browser Source bundle.** An intermediate M5 build was +9.3 kB over M4, above my +6 kB target. The cause: the overlay app imported the package index (template library included), and the sample state could not be tree-shaken. Direct imports and a preview-only sample state brought it to −41.9 kB against M4.
- **Supporter ranking.** A first version recomputed all periods in SQL on every overlay refresh (~8 ms with 2,000 supporters). Now the live-stream ranking is kept in memory, and the long periods are recomputed at most once a minute (§ 8, limit).
- **Snapshot baselines** were generated by CI (`update_snapshots=true`, run 46728655619) on each architecture, checked by eye (two shown in § 7), committed in `78c3254`, and then compared in the final run.

## 4. Performance

### 4.1 Six-way comparison: 0.2.0, M1, M2, M3, M4, M5 (real processes on the CI runner)

Workflow `perf-compare.yml`, run [46724378820](https://github.com/MichaelPiu/StreamForge/actions/runs/46724378820) on `cc8f3d7`: **✅ amd64 and ✅ arm64**.
- **Same server code as the final commit:** `git diff cc8f3d7..78c3254` is empty for `apps/server/src`, `packages/shared/src`, `scripts` and `.github`. The commits after it change the overlay page, the dashboard, tests and docs.
- **Builds compared:** six builds on the same runner, with the same scripts: 0.2.0 (`v0.2.0`), M1 (`e25fdc1`), M2 (`2ac8ce9`), M3 (`b500740`), M4 (`7b23725`), M5.
- **Method:** 5 rounds, in an order rotated each round. Median shown here; min–max in the full tables.
- **Modules:** Creator, Community and Soundboard are **off**, as after an upgrade. Their own cost is in § 4.2.
- **Full tables:** [m5-six-way-linux-amd64.md](measurements/m5-six-way-linux-amd64.md), [m5-six-way-linux-arm64.md](measurements/m5-six-way-linux-arm64.md).

| Measure (median of 5) | amd64: 0.2.0 / M4 / M5 | arm64: 0.2.0 / M4 / M5 | M5 vs M4 |
|---|---|---|---|
| Idle RAM, RSS (MB) | 143 / 155.7 / 156.2 | 145 / 153.0 / 152.7 | **+0.5 / −0.3 MB** |
| Idle RAM with the action loaded (MB) | 144 / 155.4 / 155.6 | 145 / 152.6 / 153.3 | **+0.2 / +0.7 MB** |
| Idle CPU (%) | 0.3 / 0.2 / 0.2 | 0.3 / 0.2 / 0.2 | same |
| Latency at 20 events/s, p50 · p95 (ms) | 2.2 / 2.0 / 1.8 · 2.8 / 3.0 / 2.8 | 2.7 / 2.8 / 2.7 · 3.9 / 3.9 / 4.1 | within range |
| Burst of 1,000: events/s | 1,919 / 1,758 / 1,800 | 671 / 638 / 644 | +2.4% / +0.9% |
| Burst of 5,000: events/s | 2,112 / 2,085 / 2,047 | 707 / 701 / 690 | −1.8% / −1.6% |
| Recovery of 1,000 missed events (ms) | 16 / 17 / 19 | 29 / 30 / 31 | +2 / +1 ms (ranges overlap) |
| Automation: runs/s | 861 / 758 / 765 | 383 / 363 / 354 | +0.8% / −2.3% |
| Automation: peak RAM under load (MB) | 170 / 197 / 198 | 186 / 195 / 193 | +0.9% / −0.8% |
| Events or runs lost, failed or duplicated | none | none | — |

**How I read it:**
- **M5 with Creator off is the same as M4,** within the run-to-run spread of the runners (for example, M4's own idle RSS spans 152.4–154.7 MB on arm64).
- **The automation gap against 0.2.0** (−11% / −7% in this run) was already there in M2–M4 and is not caused by M5 (M5 vs M4: +0.8% / −2.3%). It is larger than in the M4 run (−6% / −4%) because the 0.2.0 median is higher on this runner. It still has no isolated cause.

### 4.2 Creator benchmark (C7)

**Method:** `scripts/measure-creator.mjs`, real engine and real SQLite in WAL mode.
- 10,000 events (follows, subs, gifts, bits, donations) from 2,000 users, one every 20 ms of simulated time, with 20 goals.
- Each event goes through the durable subscriber: goals, milestones, supporters.
- **Timed separately:** processing (JS), persistence (SQL plus BEGIN/COMMIT, with BEGIN/COMMIT also on its own), and an explicit WAL checkpoint at the end. Each round runs twice: with SQLite's default auto-checkpoint, and with auto-checkpoint off (benchmark only; the app is unchanged, Q4 → M8).
- Idle: the compiled server with Creator off, then on, with the same start procedure.
- 5 rounds on CI and 3 on the Mac; the median is reported. Raw tables are in § 4.1 (CI) and in [m5-creator-macos-arm64.md](measurements/m5-creator-macos-arm64.md) (Mac).

| Per event, ms: p50 / p99 / max | CI amd64 | CI arm64 | Mac (M2 Pro), indicative |
|---|---|---|---|
| **Total** (default checkpoint) | 0.027 / **0.212** / 2.49 | 0.058 / **0.598** / 16.4 | 0.052 / **0.137** / 1.65 |
| Processing | 0.005 / 0.028 / 0.57 | 0.011 / 0.055 / 0.68 | 0.006 / 0.020 / 0.37 |
| Persistence | 0.022 / 0.169 / 2.47 | 0.047 / 0.549 / 16.4 | 0.046 / 0.105 / 1.64 |
| of which BEGIN/COMMIT | 0.012 / 0.141 / 2.45 | 0.030 / 0.492 / 16.4 | 0.034 / 0.086 / 1.63 |
| Events over 1 ms (of 10,000) | 58 | 59 | 33 |
| **Total, auto-checkpoint off** | 0.032 / 0.071 / 0.65 | 0.066 / 0.138 / 0.99 | 0.073 / 0.213 / 1.03 |
| Events over 1 ms, auto-checkpoint off | 0 | 0 | 2 |
| Explicit checkpoint at the end: default / off (ms) | 1.3 / 80 | 6.7 / 825 | 1.2 / 3.3 |

| Overlay state (p50, ms) | amd64 | arm64 | Mac |
|---|---|---|---|
| Everything from the database (start, or long rankings due) | 9.5 | 12.2 | 11.1 |
| After a support event | 0.17 | 0.16 | 0.12 |
| No change | 0.07 | 0.12 | 0.09 |

| Idle, compiled server (median RSS, MB) | Creator off | Creator on | Difference | Scheduler tasks of the module |
|---|---|---|---|---|
| CI amd64 | 142.3 | 139.9 | −2.2 (range −3.7…+2.1) | none / `supporters-retention` |
| CI arm64 | 137.5 | 137.8 | −0.1 (range −0.7…+0.9) | none / `supporters-retention` |
| Mac | 171.6 | 172.3 | +0.9 (range −6.6…+0.9) | none / `supporters-retention` |
| CPU at rest | 0.2 / 0.2 / 0.3 % | same | none | |

The idle RSS in this table comes from a different script than § 4.1, with its own start options. Compare the columns of one table, not values across tables.

### 4.3 C7 targets

| Target (approved, unchanged) | Result | Status |
|---|---|---|
| **RAM, Creator off: ≤ +0.5 MB vs M4** | six-way idle RSS: **+0.5 MB** amd64, **−0.3 MB** arm64. Second idle reading of the same run (automation benchmark, action loaded): +0.2 MB amd64, **+0.7 MB arm64** (M4 range 152.2–153.5, M5 range 152.9–154.5) | ✅ on the measure named in M5_ARCHITECTURE § 5; **⚠ the secondary reading on arm64 is over by 0.2 MB.** The Creator code is not even imported when off; the only always-loaded M5 code is the shared types and the overlay and doc-validation changes. Not attributed further. **Q1** |
| **RAM, Creator on: ≤ +2 MB** | −2.2 (amd64), −0.1 (arm64), +0.9 (Mac) | ✅ (the difference is within noise everywhere) |
| **p99 ≤ 1 ms per event** | 0.21 / 0.60 / 0.14 ms | ✅ |
| Processing, persistence and WAL checkpoint measured separately, repeatable | § 4.2: three timings plus the explicit checkpoint, two checkpoint settings, 5 rounds on CI per architecture (one CI run per architecture) and 3 on the Mac | ✅ |
| `computeState()`: no extra SQL per refresh | test: no query when nothing changed; the long rankings at most once a minute | ✅ (with the limit in § 8) |
| No dropped frames, 1080p template with 20 animated layers, Chromium | 300 frames: p99 16.8 ms, 0 frames over 33 ms, amd64 and arm64 | ✅ in Chromium; **not in OBS** |
| Dashboard main chunk ±2 kB | +0.55 kB | ✅ |
| Overlay runtime ≤ +6 kB | −41.9 kB | ✅ |

**The tail above 1 ms is still the WAL checkpoint** (Q4, deferred to M8). 0.6% of events take over 1 ms, with a max of 2.5 ms (amd64) and 16.4 ms (arm64). With auto-checkpoint off in the benchmark, there are none on CI. The work moves to the explicit checkpoint, which then takes 80–825 ms because the WAL has grown, so turning it off is not a fix. Nothing was changed; this is for the M8 decision.

## 5. Upgrade and rollback

### 5.1 umbrelOS, both architectures (real: umbrelOS 2.0.2 in a container on native CI runners)

Workflow `umbrel-update.yml`, run [46732768850](https://github.com/MichaelPiu/StreamForge/actions/runs/46732768850) on `78c3254`, `from_version` 0.2.0: **✅ amd64 and ✅ arm64**.
- **The candidate is the image built from `78c3254` inside the job,** served by a registry on the runner. Nothing was pushed to GHCR. It is labelled `0.2.0` locally only because `package.json` stays at 0.2.0; it is not the real 0.2.0.
  - candidate amd64: `sha256:0d1b52ad65ef58be352933326b3b995f23a727673637bada356c67ba34e44adf`;
  - candidate arm64: `sha256:8207edbf20e52b6e3e5d22a2411a76dc35b22a5707b90e0e228c86e086b1c9eb`;
  - real 0.2.0 on GHCR, used for the rollback phases: `sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`.
- **Starting point:** 0.2.0 installed from the public Community App Store, which was only read, never changed.

| Phase | amd64 | arm64 | What is checked |
|---|---|---|---|
| Data written with 0.2.0 | ✅ | ✅ | Actions with triggers and nested branches, a paused queue with 3 pending runs, a global variable, a counter, overlay state, points |
| Upgrade through umbreld | ✅ 12 s | ✅ 9 s | The running image is the candidate |
| **Migrations** | ✅ | ✅ | **8 new, none lost**: the 7 of M2–M4 plus `creator/0001_init`. Integrity ok |
| 0.2.0, M2, M3, M4 data | ✅ | ✅ | As in M4: actions identical, pending runs complete, points identical with `SUM = balance`; M2, M3 and M4 data created and checked |
| **M5 after the upgrade** | ✅ | ✅ | **Creator off**, tables present. Then turned on |
| **M5 data created** | ✅ | ✅ | A goal with a milestone already passed, profile, Now Playing; an overlay with keyframes and a Top supporter widget exported (0.2.0 losses declared and confirmed) |
| **Restart** | ✅ | ✅ | **Creator still on; goal value, milestone and epoch, profile, Now Playing and the M5 overlay present.** M2, M3 and M4 data too |
| Rollback step 1: 0.2.0 on the migrated database | ✅ | ✅ | 0.2.0 refuses to start (ADR-033) and **doesn't touch the database** (same logical fingerprint, 103 objects, 268 rows) |
| Rollback step 2: copy made before the migration | ✅ | ✅ | 0.2.0 starts with the same data as before the upgrade |
| **M5 package in 0.2.0** | ✅ | ✅ | **The M5 `.sf-overlay` imports and installs into 0.2.0: 6 layers; keyframes and M5 widgets missing exactly as declared at export** (C2) |

The same checks without umbrelOS (`upgrade-local.mjs`) passed on both architectures in the perf-compare job, and locally on the Mac.

### 5.2 What a rollback does to M5 data (expected, see R1/R2)

The rollback restores the copy made before the migration. Goals, goal history, supporters, profile, Now Playing and Creator settings are lost. The test checks this. Overlays edited after the upgrade go back to their 0.2.0 version; an M5 overlay can be carried over as an `.sf-overlay` export, with the declared losses. R1/R2 **stay open**.

### 5.3 What this does not cover

Real Mac Pro: **not done** (R4; the 0.2.0 hardware test is still pending). Real store update: only with the 0.3.0 release. umbrelOS: only 2.0.2 in a container.

## 6. Tests and CI

### 6.1 Automatic tests

**vitest: 350** (321 at M4, +29), all green on macOS and in CI:
- `m5-creator.test.ts`: 18;
- `m5-overlay.test.ts`: 10;
- shared: +1.

Updated without removing checks: `automation.test.ts` (`creator.` listed as unavailable when the module is off) and `automation-effects.test.ts` (Creator read-only sub-actions have no side effect).

**Playwright: 9 tests,** in Chromium on amd64 and arm64 (`tests/browser`, CI job `browser`):

| Test | What |
|---|---|
| Every template | 41 templates render with no console error and every layer present; screenshot equal to the committed baseline for that architecture |
| Every widget type | renders with the sample state; Creator widgets show "—" without the module |
| Profile and Now Playing text | always text, never HTML (injection attempt) |
| Animations | every enter and loop preset starts; `glass-reflection` is an overlay layer |
| Keyframes | on the layer element, looping, with the base rotation; off with reduced motion |
| Count-up | counts up to the value; off with `animate: 'none'` and with reduced motion |
| StreamElements shim | `widget-button` (only declared buttons), `event:skip`, `bot:counter` received inside the sandboxed frame |
| Skip alert | the current alert closes before its duration |
| Frame times | 20 animated layers at 1080p, 300 frames |

| Area (vitest) | Tests |
|---|---|
| Module off | no routes, no subscriber, no task, tables present, sub-actions unavailable, no Creator state in overlays |
| Goal Studio | validation; counting per metric, period and currency; test events excluded; delivered twice → counted once; recount = incremental; milestones once under a burst of 200; new live resets "stream" goals; virtual points from the ledger; custom goals; restart |
| M2 | goal reached → M2 action; recursion stops at the chain limit; moderator permissions |
| Supporters | weights, separate currencies, periods; retention (automatic and manual) |
| Now Playing | dashboard, webhook → M2 action, external API with and without the scope |
| Profile | https only, no credentials, asset-only avatar |
| Overlay state | no extra query when nothing changed |
| Format | keyframe validation (limits, order, one per instant, closed easing list); new widgets and fields |
| 0.2.0 compatibility | all-M5 document through **0.2.0's own validator**: no error, every difference declared; every template: no undeclared difference |
| Export | blocked without confirmation, then identical round-trip and manifest; every template round-trips without confirmation |
| Live controls | skip alert, widget buttons only for declared fields |

### 6.2 CI

| Job | `cc8f3d7` (run 46724396398) | `b92cfda` (run [46728655619](https://github.com/MichaelPiu/StreamForge/actions/runs/46728655619), baselines generated) | **`78c3254`** (run [46732760762](https://github.com/MichaelPiu/StreamForge/actions/runs/46732760762)) |
|---|---|---|---|
| Lint, typecheck, test, build (Node 26.13.1) | ✅ | ✅ | ✅ |
| Node 26.0.0 (minimum version) | ✅ | ✅ | ✅ |
| Docker amd64 / arm64 (**not published**) | ✅ / ✅ | ✅ / ✅ | ✅ / ✅ |
| Browser rendering amd64 / arm64 | ❌ / ❌ (`bot:counter`: the bug fixed in `b92cfda`) | ✅ / ✅ | ✅ / ✅ against the baselines |
| Performance amd64 / arm64 (informative) | ✅ / ✅ | ✅ / ✅ | see the run |

### 6.3 Scripts and workflows

- **New:**
  - `measure-creator.mjs`: processing, persistence and checkpoint timed separately, two checkpoint settings, overlay state, idle with Creator off and on;
  - `creator-table.mjs`.
- **Updated:**
  - `upgrade-check.mjs`: M5 data through upgrade and restart; the M5 package imported into 0.2.0 after rollback;
  - `perf-compare.yml`: six-way comparison plus the Creator benchmark;
  - `ci.yml`: `browser` job on amd64 and arm64, with an `update_snapshots` input.

## 7. Checks in the browser (manual, on the local development instance)

| Check | Result |
|---|---|
| Creator Tools page: goal created, milestone marks, adjust, reset, supporters, Now Playing, profile, settings | ✅ |
| Studio timeline: tracks, drag of delay, duration and keyframes, playback with the playhead | ✅ |
| Keyframe editor and live preview | ✅ |
| Export of an M5 overlay: compatibility dialog with the list of losses | ✅ |
| **Real Browser Source page** (`/overlay/…`) in the in-app browser: 3 looping keyframed layers, `glass-reflection`, supporters widget with "—" when empty | ✅ |
| **Real OBS** | **not done** |

**Deviation from criterion 14 (M5_ARCHITECTURE § 8):** I looked at these pages during development but **did not save screenshots into the repository**. The visual record is the 82 CI baselines (41 templates × 2 architectures) in `tests/browser/__screenshots__/`. The manual checks were done before `b92cfda` and `78c3254`; those commits change the frame state forwarding and add baselines, not the dashboard.

## 8. Real integrations, limits and tests not run

| Item | Status | Who runs it / how |
|---|---|---|
| **Goals moved by real Twitch** follows, subs, gifts, bits | **not done**; simulated events only | Owner, real channel (R3) |
| **Goals moved by real YouTube** Super Chats and memberships | **not done** | Owner (R3) |
| **Templates, keyframes and count-up in real OBS** (CEF, frame pacing) | **not done**; Chromium only | Owner (R3) |
| **Now Playing from a real music tool** on the PC | **not done**; simulated HTTP client | Owner, with an API key with the `creator:now_playing` scope (R3) |
| **The owner's StreamElements widgets** | **not done** | Owner (R5 / manual) |
| **umbrelOS on the real Mac Pro** with M5 data; `measure-creator.mjs` | **not done** | Owner (R4) |
| **Store update** | only with the 0.3.0 release | release |
| **Contest** | **deferred** (D-51) | Q2 |
| Visual editor browser tests (R5) | **still open.** M5 adds the Playwright harness and overlay rendering tests, but not the editor tests R5 asks for | later |
| Live-stream supporter period | starts at the hour the live began (hour buckets) | documented (D-48) |
| Long rankings (7 days, 30 days, all) | up to 60 s stale in overlays; the dashboard reads them fresh | documented |
| Long-ranking SQL on the event loop | about 10–12 ms with 2,000 supporters (§ 4.2), **at most once a minute, while Creator is on, even if no overlay shows a long ranking** | **Q3** |
| WAL checkpoint tail | 0.6% of events over 1 ms (§ 4.3) | Q4 (M8) |
| Chromium ≠ OBS | versions, compositor and GPU differ | documented (D-52) |
| Correction to M5_ARCHITECTURE § 1.1 | it said the 0.2.0 goal widget had no count-up; it already counted up. M5 extends the count-up to counters and adds `animate: 'none'` | noted here |
| K2 design | keyframes and enter/loop animations act on different elements instead of composing on the same property with an editor warning; no warning needed (D-54) | noted here |
| Custom widgets now receive every state update | a fix (D-54), but a widget that listens to the state now gets a message per update, where before it got one at load | documented |
| Rollback with M5 data | lost (§ 5.2); R1/R2 open | release backlog |

### 8.1 Real integrations still to verify

**None of these has been tested for real:**
1. Goals moved by real Twitch events (follows, subs, gifts, bits) and by real YouTube events (Super Chats, memberships).
2. Templates, keyframes, count-up and `glass-reflection` in a real OBS, with frame pacing.
3. Now Playing pushed by a real music tool through the external API or a webhook.
4. The owner's own StreamElements widgets with the new shim events.
5. umbrelOS on the real Mac Pro: after the pending 0.2.0 hardware test, the upgrade, restart and rollback with M5 data, then `measure-creator.mjs`.
6. The update through the Community App Store, only with the 0.3.0 release.

## 9. Questions for the owner

- **Q1: the secondary idle-RAM reading with Creator off.** On arm64 the action-loaded idle reading is +0.7 MB against M4 (target ≤ +0.5 MB). The primary reading named in the architecture is −0.3 MB on the same runner, and the ranges overlap. I have not changed the target. Do you accept this as within noise, or do you want me to investigate it before closing M5?
- **Q2: contest.** Deferred as you asked (C5). A thin variant that needs no new engine is possible: a poll whose options are a giveaway's entrants. It would not hold entries with content (text or artwork). Keep it in the backlog, or build this variant?
- **Q3: long rankings.** The 7-day, 30-day and all-time rankings cost about 10–12 ms on the event loop once a minute while Creator is on, even if no overlay shows them. They could be computed only when an overlay actually uses a long ranking. This is a small change, not made because M5 is closed for review. Do it now, or leave it in the backlog?
- **Q4: approve and close M5.**

## 10. Commits

| Commit | Content |
|---|---|
| `f0b820c` | M5 architecture |
| `d7f9661` | Increment 1: Creator module (Goal Studio, supporters, Now Playing, profile) |
| `50ea63a` | Increment 2: keyframes, new widgets, explicit 0.2.0 compatibility, StreamElements shim |
| `998149d` | Increment 3: dashboard (timeline, Creator Tools, M5 widgets), four original templates |
| `cc8f3d7` | Increment 4: browser tests (Playwright, CI only), Creator benchmark, six-way comparison, upgrade check with M5 data |
| `efa480d` | Browser Source without the template library; Creator sample data only in previews; M5 docs |
| `b92cfda` | Custom widgets receive state updates (0.2.0 bug); Mac Creator measurement |
| `78c3254` | **Final commit:** browser baselines for linux-x64 and linux-arm64; D-54 |

**I'm stopping here** and waiting for the owner's review and approval of this report. M6 does not start on its own.
