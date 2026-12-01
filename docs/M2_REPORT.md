# M2 report: Automation Center

> **Status:** M2 is complete on the branch `milestone/platform-expansion` (commit `2ac8ce9`). **Approved by the owner on 2026-12-01.** Report and measurements: commit `be1fa75`. Follow-up work for the 0.3.0 release is tracked in the [release backlog](PLATFORM_EXPANSION_ROADMAP.md#9-backlog-di-rilascio-030) (R1–R5).
> - Nothing has been published: no image, no tag, no intermediate release, no change to the Umbrel Community App Store.
> - 0.2.0 stays the rollback point.
> - **M3 has not started** and needs the owner's explicit go-ahead.

Every result below says what kind of evidence it is:

| Label | Meaning |
|---|---|
| **automatic** | test (vitest) or script run in CI or locally against the real server |
| **simulated** | against a fake server or with simulated platform events (no real Twitch, OBS…) |
| **real** | on the real system it names: umbrelOS in a container, real processes, a real browser |
| **manual** | done by me in the browser on the local development instance |
| **not done** | not run; who runs it and how |

## 1. What M2 adds

Analysis, gaps and design: [M2_ARCHITECTURE.md](M2_ARCHITECTURE.md). Decisions D-24…D-31 in [DECISIONS.md](DECISIONS.md).

| Gap | Implementation | Evidence |
|---|---|---|
| G1 Priority | 0–100 on the action and on a single run. The queue orders by priority, then by arrival. Survives restarts | automatic |
| G2 Cooldown | Global and per user, only on runs started by a trigger. A skip is counted (`skipped`), not lost | automatic |
| G3 Error handling | "Prova / In caso di errore" block with `%lastError%` and `%lastErrorType%`. A timeout is never caught | automatic |
| G4 Macros | Inputs and outputs, **arguments isolated** from the caller. Recursion and depth limits | automatic |
| G5 Debugger | Breakpoints, step, continue, stop, arguments at each pause. Outside the live queues, **simulated by default** (§ 5). Trace for every run | automatic + manual |
| G6 Versions | One per save (last 50), diff and restore. Deleted actions can be restored for 30 days | automatic + manual |
| G7 Autosave | Draft separate from the active action; resume offered on reopening | automatic + manual |
| G8 Templates | 9 original templates plus user templates (with the macros and commands they need) | automatic |
| G9 Integrations expose their actions | `engine.register` / `registerTrigger`, with the effect (`none` / `state` / `external`) declared | automatic |
| G10 Node editor | Single engine, two views; lazy chunk with `@xyflow/react` 13.0.3 (MIT) | automatic (graph) + manual (UI) |
| G11 Timers | Automation timers moved to the single Scheduler | automatic |

Node types from the specification:
- **Covered by existing sub-actions:** Trigger, Condition, Action, Delay, Variable, Branch, Loop, Random, Queue, Webhook, HTTP Request, OBS, Audio, Overlay.
- **Smart Device:** absent until M6 (D-29).

**Bugs found and fixed during M2:**
- **0.2.0:** a paused queue with waiting runs re-armed a 50 ms timer for as long as it stayed paused.
- **Import in "copy" mode:** links between the copied actions were not updated.
- **Editor:** when the window regained focus it could reload and lose unsaved changes.
- **Actions saved with 0.2.0:** the API returned them without `priority`. Now it returns 50, the value the engine already used.
- **Found by the A/B comparison:** the engine regression described in § 3.

## 2. Checks requested before approval

| # | Request | Result | Type | Where |
|---|---|---|---|---|
| 1 | CI complete on AMD64 and ARM64 | ✅ CI [46624245138](https://github.com/MichaelPiu/StreamForge/actions/runs/46624245138) green: lint, typecheck, 216 tests, Node 26.0.0, Docker image run and measurements on native amd64 and arm64 | automatic, native amd64 and arm64 runners | § 6 |
| 2 | A/B comparison of 0.2.0, M1 and M2 on the same machine, several runs, medians | ✅ 5 rounds per build, rotated order, median and min–max, on amd64 and arm64 | real (processes on the CI runner) | § 3 |
| 3 | Throughput, latency, idle RAM, RAM under load | ✅ Event Bus, overlay and automation engine | real | § 3 |
| 4 | Upgrade from 0.2.0 and rollback on umbrelOS, both architectures | ✅ 0.2.0 from the public store → candidate built from `2ac8ce9` → rollback | real (umbrelOS 2.0.2 in a container) | § 4 |
| 5 | Database migrations; automations, versions and drafts preserved through upgrade and rollback | ✅ with one expected limit: the rollback copy predates M2 data (§ 4.3) | real (umbrelOS and local processes) | § 4 |
| 6 | The debugger cannot interfere with the live queues or run external actions by accident | ✅ after a change: Prova and Debug are simulated by default | automatic + manual | § 5 |
| 7 | Complete report with results, limits and tests not run | this document | — | § 8 |

## 3. Performance: 0.2.0, M1 and M2 on the same machine

Run [46624245253](https://github.com/MichaelPiu/StreamForge/actions/runs/46624245253) (`perf-compare.yml`). How it was measured:
- **Three builds on the same runner:** `v0.2.0`, M1 (`e25fdc1`) and M2 (`2ac8ce9`).
- **5 rounds per build,** with the order rotated in each round, so no build is always measured first.
- **Every value is the median of the 5 runs,** with min–max in the full tables.
- **Scripts:**
  - `measure.mjs`: Event Bus, overlay, RAM idle and under load, 100–5,000-event bursts, recovery;
  - `measure-automation.mjs`: 1,000 follow events on an action of about 106 steps.

Full tables: [m2-three-way-linux-amd64.md](measurements/m2-three-way-linux-amd64.md), [m2-three-way-linux-arm64.md](measurements/m2-three-way-linux-arm64.md).

| Measurement (median of 5) | amd64 0.2.0 | amd64 M1 | amd64 **M2** | arm64 0.2.0 | arm64 M1 | arm64 **M2** |
|---|---:|---:|---:|---:|---:|---:|
| **Idle RAM**, RSS (MB) | 148 | 153 | **153** | 145 | 151 | **151** |
| Idle CPU (%) | 0.3 | 0.2 | 0.2 | 0.1 | 0.1 | 0.2 |
| Latency at 20 events/s, p50 / p95 (ms) | 2.4 / 3.4 | 2.5 / 3.6 | 2.6 / 3.8 | 2.5 / 3.6 | 2.5 / 3.7 | 2.4 / 3.4 |
| 1,000 burst: events/s | 1,029 | 1,009 | 988 | 709 | 700 | 700 |
| 5,000 burst: events/s | 1,080 | 1,074 | 1,069 | 707 | 744 | 745 |
| 5,000 burst: latency p95 (ms) | 2,252 | 2,293 | 2,233 | 3,522 | 3,412 | 3,392 |
| **RAM under load**, peak at 1,000 / 5,000 (MB) | 176 / 199 | 187 / 203 | 190 / 203 | 172 / 195 | 186 / 201 | 189 / 201 |
| RAM after the bursts (MB) | 195 | 203 | 203 | 194 | 200 | 200 |
| Recovery of 1,000 missed events (ms) | 34 | 32 | 33 | 31 | 30 | 30 |
| **Automation engine: runs/s** | 500 | 474 | **471** | 379 | 398 | **381** |
| Automation: run duration p95 / queue wait p95 (ms) | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 |
| Automation: idle RAM with the action loaded / peak (MB) | 147 / 186 | 153 / 191 | 152 / 192 | 145 / 185 | 151 / 189 | 151 / 189 |
| Events or runs lost, failed or duplicated | 0 | 0 | 0 | 0 | 0 | 0 |

**Reading:**
- **Idle RAM:**
  - M2 vs M1: +0 MB on both architectures (153 → 153, 151 → 151), within the ≤ +2 MB budget set in M2_ARCHITECTURE.
  - Versus 0.2.0 it is still the +5–6 MB of M1, the deviation already accepted.
  - Absolute budget (≤ 160 MB idle) respected.
- **RAM under load:**
  - Peak at 5,000 events and RAM after the bursts: equal to M1.
  - Peak at 1,000 events: +3 MB vs M1.
    - amd64: 190, inside M1's min–max range of 178–190.
    - arm64: 189, 2 MB above M1's maximum of 187.
    - It is a transient peak and goes away by the 5,000 burst.
- **Throughput and latency of the Event Bus and overlay:** M2 equals M1 within the noise.
  - Differences of a few percent, in both directions.
  - Ranges overlap.
- **Automation engine:**
  - **Gap to M1:** −0.7% on amd64, −4.1% on arm64. In both cases M2's range overlaps M1's (amd64 458–496 vs 470–496; arm64 346–390 vs 372–410).
  - **On amd64 M1 is also −5% vs 0.2.0.** In the earlier run on a different CPU (Intel Xeon) M1 was 840 and 0.2.0 was 848: between 0.2.0 and M1 the difference depends on the machine and stays within a few percent.
- **The regression found and fixed in this check:**
  - With the per-execution trace, the engine on amd64 (Xeon) was **−9.2% vs M1**: 762 vs 840 runs/s, ranges not overlapping.
  - **Cause:** the trace. With the trace off, M2 equalled M1 on the Mac's measurements.
  - **Fix:** aggregate the trace per node (D-31). The trace went from 106 to 7 entries per run, and the gap closed.
- **Dashboard:** described in § 7. The editor costs nothing until it is opened.

## 4. Upgrade and rollback

### 4.1 In umbrelOS (real, amd64 and arm64)

Run [46624250771](https://github.com/MichaelPiu/StreamForge/actions/runs/46624250771), workflow `umbrel-update.yml`. The setup:
- `from_version=0.2.0`, installed from the public store (image `0.2.0@sha256:9822d740…`);
- the candidate image is built from `2ac8ce9` and served by a registry local to the runner. **Nothing is published.**

| Phase | What is checked | amd64 | arm64 |
|---|---|:-:|:-:|
| 0.2.0 | Install from the store. Writes events and overlays (`persistence-check`) and automations (`upgrade-check seed`): 2 actions with nested branches and a trigger, a paused queue with 3 waiting runs, a persisted global, a counter | ✅ | ✅ |
| Upgrade with umbreld | Candidate image and architecture; container uid 1000; no published ports. Automatic pre-migration copy present. Duration about 10 s | ✅ | ✅ |
| After the upgrade | 0.2.0 events and overlay recovery. **Migrations** `automation/0003`, `automation/0004` and `core/0010` applied, none lost. `PRAGMA integrity_check` = ok. Actions, sub-actions and triggers **identical** to 0.2.0; priority 50; global, counter and paused queue unchanged; the **3 waiting runs restart** and complete with priority and trace. Then M2 data is created: 3 versions (the first is the 0.2.0 action), a draft, a macro and an action that calls it, a user template, a duplicate. Also smoke, Umbrel gateway, overlay through the gateway, external APIs | ✅ | ✅ |
| Restart on the candidate | Modified action, 3 versions, draft, macro, template and duplicate all present. The macro runs | ✅ | ✅ |
| Rollback, step 1 | umbreld puts 0.2.0 back. 0.2.0 **refuses to start** on the migrated database (ADR-033), and the database **data are unchanged**: schema and rows compared before and after with `db-digest.mjs` | ✅ | ✅ |
| Rollback, step 2 | Restore from the pre-migration copy (ROLLBACK.md, point B). 0.2.0 starts with the same migrations as before. Actions, global, counter, paused queue and 3 waiting runs are **as before the upgrade**. Smoke and gateway pass | ✅ | ✅ |

### 4.2 With local processes (real, native runners amd64 and arm64, and the Mac)

`scripts/upgrade-local.mjs` runs the same phases on the `v0.2.0` build and the current commit, on the same data folder. It runs in `perf-compare.yml` on both architectures and locally on macOS.
- **Extra check on rollback step 1:** the main database file must be byte-identical (sha256), and the WAL must be empty.

### 4.3 What a rollback does to M2 data (expected limit)

The rollback (ROLLBACK.md, point B) restores the **copy made before the migration**. So everything created after the upgrade is not in it: versions, drafts, macros, templates and edits. This is by design: 0.2.0 does not know those tables.
- **Recovery, tested:** export the work from the candidate before going back, then import it into 0.2.0.
  - It works for actions that use only 0.2.0 types.
  - A bundle that contains macros (`core.call_macro`) is **rejected as a whole** by 0.2.0, without writing anything.
- **Also lost on rollback:** a version history cannot be carried back.

## 5. Debugger and Prova: isolation from the live

**What changed in this check (D-30):**
- Before, the editor's "Prova" ran the action **for real in its own queue** (as "Esegui" in 0.2.0). The debugger already ran outside the queues, but with real effects.
- Now both are sessions **outside the queues** (`__debug`) and **simulated by default**:
  - nodes with effects are not run and appear in the trace as "simulato";
  - real effects need a checkbox that is not remembered, and they are recorded in the audit log.
- "Esegui" in the action list is unchanged.

| Guarantee | Test | Type |
|---|---|---|
| In simulation, nothing changes, including inside macros and "Esegui azione" inline: globals, counters, queue state, queued runs, events on the bus, files. No chat, OBS or HTTP call goes out, and plugin types declared `external` or `state` (or undeclared) do not run. Logic, arguments and local reads do run | `isolamento di prova e debug › simulata` (17-node action) | automatic |
| Real effects only on request (`simulate: false`), with a separate audit entry | `› effetti reali solo su richiesta esplicita` | automatic |
| Live queue: a blocking queue processes 20 trigger events while a debug session is paused on an action **of the same queue** | `› nessuna interferenza con le code live` | automatic |
| The session takes no lane slot and is not among the waiting runs. Pausing or clearing the live queue doesn't touch it. Stopping the session doesn't cancel live runs | `› nessuna interferenza con le code live` | automatic |
| Restart during a pause: the run is marked interrupted and is never retried | `debugger › riavvio durante una pausa` | automatic |
| At most 3 open sessions; a pause without commands for 10 minutes stops the session | `debugger › pausa troppo lunga` | automatic |
| Every catalog type is classified correctly: chat, Twitch, OBS, overlay, effects, network and Bridge are `external`; only logic, arguments and reads are `none` | `automation-effects.test.ts` | automatic |
| In the editor, Prova on the "Chiamata a un servizio" template: the HTTP request is marked "simulato", **no call to example.com**, the run is in `__debug`. A 50-step loop shows "50× · 0 ms" and the global is "simulato" and not created | browser on the dev instance | manual |

## 6. Tests and CI

- **Automatic tests:** 216 (vitest), all green on macOS and in CI. That is 173 before M2 + 1 from the M1 checks + 42 new in M2:
  - `m2-automation.test.ts`: 31;
  - `automation-graph.test.ts`: 7;
  - `automation-effects.test.ts`: 4.
- **CI** [46624245138](https://github.com/MichaelPiu/StreamForge/actions/runs/46624245138) on `2ac8ce9`:
  - lint, typecheck, tests and build;
  - tests on Node 26.0.0 (minimum version);
  - server without `--expose-gc`;
  - Docker images run on native amd64 and arm64 runners (container test);
  - performance measurements on amd64 and arm64.
- **New scripts:**
  - `measure-automation.mjs` (engine);
  - `perf-table.mjs` (three-way table);
  - `upgrade-check.mjs` and `upgrade-local.mjs` (automations through upgrade and rollback);
  - `db-digest.mjs` (logical fingerprint of the database).
- **Not added:** no browser E2E test. That would need a new dependency, which was not requested. The editor UI was checked by hand (§ 7).

## 7. Checks in the browser (manual, on the local development instance)

| Check | Result |
|---|---|
| Applying a template opens the editor; palette insertion (click and drag) | ✅ |
| Invalid connection refused; branch connection; save | ✅ |
| Prova with outcome badges on the nodes; now "simulato" and "N×" for loops | ✅ |
| Debug with a breakpoint and arguments; pause and continue; durations net of the pause | ✅ |
| Version diff ("~ Attendi: ms") and restore | ✅ |
| Draft resumed after reload; unsaved changes kept when the window regains focus | ✅ |
| Console with no errors after a restart | ✅ |

**Dashboard bundle:**
- **First JS load:** 290 KB (90 KB gzip). M1 was 293 KB; it does not grow.
- **Editor chunk:** 320 KB (104 KB gzip) plus 16 KB of CSS, downloaded only when the editor opens.

## 8. Limits and tests not run

| Item | Status | Who runs it / how |
|---|---|---|
| **OBS and Twitch actions in the editor and debugger, for real** | **not done.** They use the same handlers as 0.2.0, tested only against fake servers. In the debugger they are simulated by default | Owner, in their own environment: with OBS Studio 30+ and a Twitch account, run "Prova" with the "Esegui anche gli effetti reali" checkbox on an action with "Cambia scena" and "Invia messaggio in chat" |
| Real Umbrel (Mac Pro) | **not done** in M2; the 0.2.0 hardware test is a separate activity, still waiting for the step 1 output | Owner, docs/MACPRO_REAL_HARDWARE_TEST.md |
| Browser E2E for the editor | not done (no new dependency); manual check § 7 | — |
| "Smart Device" node | absent until M6 | M6 |
| Twitch/OBS/Bridge lazy-loading | deferred as agreed; no measurements showing a benefit yet | after M2, only with measurements |
| Rollback with M2 data | the copy predates M2 data (§ 4.3). Export/import recovers actions without macros | documented |
| Engine performance | engine equal to M1 within the noise after the D-31 fix (§ 3). The comparison runs on CI runners, not on the owner's hardware | Mac Pro test, when the owner decides |
| Idle RAM | M1 deviation (+6 MB vs 0.2.0, 1 MB above the internal +5 MB target) accepted. M2 adds +0 MB on top of M1 (§ 3) | § 3 |

## 9. Commits

The commits on `milestone/platform-expansion` since M1's approval:

| Commit | Content |
|---|---|
| `d9ec453` | M1 checks after approval |
| `2197895` | M2 analysis and architecture |
| `7d5a90b`, `f26a151`, `a936271`, `34b880d`, `f655d00` | M2 increments 1–5 |
| `c9b8950` | Automation engine measurement in CI and A/B |
| `18d8ac0` | Simulated Prova and Debug, isolation tests, upgrade/rollback scripts, three-way comparison |
| `611637b` | Compact trace, live notifications without trace |
| `00819c1`, `71d08e0`, `ddc4a58` | Fixes to `umbrel-update.yml` |
| `2ac8ce9` | Trace aggregated per node, M2 documentation |

**I'm stopping here** and waiting for the owner's review and approval of this report. M3 does not start on its own.
