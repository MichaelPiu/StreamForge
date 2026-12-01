# M3 report: Chat & Moderation

> **Status:** M3 is complete on the branch `milestone/platform-expansion` and **waits for the owner's approval**.
> - **Final commit: `b500740`.** It adds only one test (the API rule limit) to `a28e495` and changes no application code.
>   - Full CI ran on both commits.
>   - The performance measurements and the umbrelOS upgrade/rollback ran on `a28e495`, and they stay valid for `b500740` (§ 6.2).
>   - This report and the measurement files are in the commit after `b500740`, which changes only documentation.
> - Nothing has been published: no image, no tag, no intermediate release, no change to the Umbrel Community App Store.
> - 0.2.0 stays the rollback point. The release backlog R1–R5 stays open: M3 does not resolve it.
> - **M4 has not started** and needs the owner's explicit go-ahead.

Every result below says what kind of evidence it is:

| Label | Meaning |
|---|---|
| **automatic** | test (vitest) or script run in CI or locally against the real server |
| **simulated** | against a fake server or with simulated platform events (no real Twitch, YouTube…) |
| **real** | on the real system it names: umbrelOS in a container, real processes, a real browser |
| **manual** | done by me in the browser on the local development instance |
| **not done** | not run; who runs it and how |

**No real platform API was called in M3.** Every Twitch and YouTube result below comes from simulated servers.

## 1. What M3 adds

Analysis, gaps, design, official API limits and the test plan: [M3_ARCHITECTURE.md](M3_ARCHITECTURE.md). Decisions D-32…D-36 in [DECISIONS.md](DECISIONS.md).

**Nothing is duplicated.** M3 reuses the Event Bus, the Scheduler, the Queue Manager (one new lane), the Module Registry, the outbound HTTP client, the integration registry, the M2 automation engine, the audit log and the encrypted configuration store.

### 1.1 Moderation module (`moderation`: optional, on by default, **global mode "observe"**)

- **Unified chat:** filters run on the normalised `chat_message` event of any adapter. Actions are sent through the adapter of the message's platform, according to the capabilities it declares. Today these adapters are Twitch and YouTube.
- **Ten configurable filters:** words, links (with allowed domains and a temporary permit), caps, symbols, length, emotes, mentions, flood, repeats and a regex.
  - The regex is checked by `safeRegex` against catastrophic backtracking.
  - Text is normalised before matching: NFKC, lower case, no diacritics, leet folded inside words, letter runs collapsed, separators inside words joined. So "TRUFF4", "br.u.t.t.o" and "evil . com" are caught.
- **Rules:**
  - each rule has its own mode (observe or enforce), platforms, exempt roles, a strike window and a **ladder of actions**: log, delete, warn, timeout, ban;
  - the step depends on the user's strikes within the window;
  - when several rules match, the most severe enforced step wins.
- **Users:**
  - trust levels: `blocked`, `normal`, `trusted` (skips the minor filters), `exempt`;
  - this covers the whitelist and blacklist;
  - manual timeout, ban, unban and warn from the Chat page or the API;
  - per-user strike reset and link permit.
- **Commands:** the M2 commands keep their prefixes, aliases, permissions, global and per-user cooldowns and dynamic replies. M3 adds one gate: a `blocked` user runs no command (`ctx.chatPolicy`).
- **Log and audit:**
  - every match goes to `mod_log`, including observed matches and test events (shown as "mai applicato");
  - each entry records the rule, filter, excerpt, step, mode, result and fallback;
  - manual actions and every settings or rule change are also in the audit log, with the user;
  - moderation actions that an automation really performs (timeout, ban, unban, warn, delete, trust level) are in the audit log with the action and the run (D-37). Simulated runs (Prova, Debug) write none;
  - the log is bounded: 90 days or 50,000 rows.
- **Statistics:** messages seen, matches, counts per rule and per action, mode and result, and breaker trips, over a chosen number of hours.

### 1.2 Safety (D-33)

| Guarantee | How |
|---|---|
| Cautious start | Global mode **observe** on install and on upgrade. New rules start in observe. No rule exists until the user creates one |
| No irreversible automatic action without an explicit, verifiable rule | An automatic ban is possible only from a rule whose ladder contains a ban step. Saving such a rule requires an explicit confirmation (`confirmBan` in the API, a checkbox in the editor). The rule stays visible in the list and in the audit log. Rules are written only through that API. The blocked-user action can't be a ban. Timeouts are capped at `maxAutoTimeoutSec` (600 s by default) |
| Escalation from observe mode (D-37) | Strikes are kept per mode: matches seen in observe never push the enforced ladder, so switching to enforce starts from the first step |
| Accidental escalation | Breaker: more than N enforced actions per minute (default 20) switches the global mode to observe, sets `trippedAt`, records an audit entry and notifies the dashboard. The user switches back to enforce by hand |
| False positives | The "Prova" box tests a text against every rule with no effect. The log shows matches in observe mode before anything is enforced. Undo is available (unban, once). Broadcaster and moderators are always exempt; VIPs by setting |
| Manual destructive actions | A ban needs `confirm: true` and a modal in the UI. Rate limit 60/min on `POST /moderation/actions` |
| Stale and test messages | Messages older than 30 s (for example replayed after a reconnect) and test or bot messages never trigger an action |
| Rate limits and retries | Queue Manager lane `moderation` (1 at a time, FIFO). On a 429 it retries after 2 s, then after 5 s. Fallback when a capability is missing: ban → timeout → delete, timeout → delete. Results and fallbacks are in the log |

### 1.3 M2 integration

- **New trigger** `moderation_match`, with filters by rule, action and mode.
- **New sub-actions** `chat.unban`, `chat.warn`, `moderation.set_trust`, `moderation.permit_link` and `moderation.reset_strikes`.
- `chat.timeout`, `chat.ban` and `chat.delete_message` now choose the platform.
- The debugger classifies them: `chat.*` is `external` and `moderation.*` is `state`. So they are simulated by default in Prova and Debug (D-30).

### 1.4 Permissions

| Function | Capability |
|---|---|
| Read the overview, log, statistics and users; the Prova box | `chat:read` |
| Manual actions, undo, trust levels, permits | `chat:moderate` |
| Rules and global settings (including switching to enforce) | `moderation:write` (new) |

Roles get them as in M1:
- `owner` and `admin` have all three;
- `moderator` has `chat:read` and `chat:moderate`;
- `viewer` has `chat:read`.

A test checks the moderator role: manual actions, the log and trust levels are allowed; rules and settings are refused (403).

### 1.5 YouTube module (`youtube`: optional, **off by default**, D-35)

- **Connection:** an OAuth device flow with the user's **own Google Cloud project** (client ID and secret). StreamForge has no Google project and no cloud service of its own.
  - The secret and the tokens are encrypted in the configuration store.
  - They are never returned to the dashboard and never written to the logs.
  - Scope: `youtube` (Q3).
- **Chat reading:** `liveChatMessages.list` within a **daily quota budget** (default 10,000 units). The polling interval is the larger of the interval the server asks for and the interval allowed by the budget over the expected live hours. The default is 24 s.
  - The first page is used only to skip old messages.
  - Quota is counted per Pacific-time day.
  - On `quotaExceeded`, polling stops until the next day.
- **Finding the live chat:** on request (a button), or 60 s after a `stream_online` from another platform. There is no continuous search.
- **Moderation:** delete, timeout (temporary ban), ban and unban (the ban id is kept as `ref` for undo). There is no warn, which YouTube does not offer.
- **When off:** the module is not imported, so it has no route, timer or connection.

### 1.6 Kick (evaluated, not implemented: D-36)

The Kick API delivers chat only through webhooks to a public HTTPS URL, which needs a tunnel or a cloud relay. That conflicts with "no mandatory dependency on external cloud services". So in M3 Kick is documented in [M3_ARCHITECTURE.md § 4.3](M3_ARCHITECTURE.md), and the adapter structure is ready for it (Q2).

### 1.7 Dashboard

- **New page "Moderazione"** (section Live) with five tabs:
  - Panoramica: mode with a confirmation, settings, statistics;
  - Regole: editor with a ladder and the ban confirmation;
  - Registro: undo;
  - Utenti: trust levels;
  - Prova.
- **Chat page:** per-message actions on hover (delete, warn, timeout, ban with a modal) and a moderation badge.
- **Integrations page:** a YouTube card when the module is on.
- **Bundle:** first JS load 291 KB (91 KB gzip), against 290 KB in M2. The page is a separate 23 KB chunk (7.4 KB gzip), downloaded only when the page opens.


## 2. Final checks requested by the owner

| # | Request | Result | Type | Where |
|---|---|---|---|---|
| 1 | Complete CI on AMD64 and ARM64 on the final commit | ✅ `a28e495`: run 46645960215, all 6 jobs. ✅ `b500740`: run 46649545067, all 6 jobs. Docker images built for amd64 and arm64, **not published** | automatic, native amd64 and arm64 runners | § 6 |
| 2 | Three-way performance comparison 0.2.0 / M1 / M3 on the same machine | ✅ amd64 and arm64, 5 rounds. RAM +1 MB vs M1. Latency unchanged. **Automation 5–8% slower than 0.2.0**, cause not isolated (§ 4.1). Nothing lost or duplicated | real (processes on the CI runner) | § 4.1 |
| 3 | Moderation benchmark with 20, 100, 200, 500 and 1,000 rules and different message types, warm-up and steady state apart | ✅ 16 message types, 10,000 messages, simulated clock. **Supported, up to 200 rules:** p99 under 0.6 ms per message on every machine; warm-up at most 64 ms once. **Internal stress, 500 and 1,000 rules (refused by the API):** p99 up to 3.9 ms; warm-up up to 0.5 s. CI covers 20/100/500/1,000 rules; the Mac also covers 200. The real Mac Pro is not measured | automatic, real engine and real SQLite; platform simulated | § 4.2 |
| 4 | Tests of false positives, whitelist, blacklist, cooldown, escalation and observe mode | ✅ 6 new tests plus the existing ones. The false-positive test is **targeted** (a 50-message corpus), not a general proof (§ 6.1, § 8). **One behaviour changed:** observed strikes no longer push the enforced ladder (D-37) | automatic | § 6.1 |
| 5 | Audit and isolation of automatic actions | ✅ 3 new tests. **One gap fixed:** automations' moderation actions were not in the audit log (D-37) | automatic, simulated Twitch | § 6.1 |
| 6 | umbrelOS upgrade and rollback on both architectures, with M3 data | ✅ amd64 and arm64: 4 migrations, integrity ok, 0.2.0 data identical, M3 data kept after a restart. 0.2.0 refuses the migrated database without changing it. Rollback to the pre-migration copy works. M3 data is lost on rollback, as expected. **The candidate is a local build, not the real 0.2.0** (§ 5.1) | real (umbrelOS 2.0.2 in a container) | § 5 |
| 6b | API rule limit (requested afterwards) | ✅ 200 accepted, the 201st refused with HTTP 400, nothing written (commit `b500740`) | automatic | § 6.1 |
| 7 | Disabled modules open no connection and start no timer | ✅ tests with `moderation` and `youtube` off, and with `youtube` on but not configured | automatic | § 6.1 |
| 8 | Complete report, separating automatic tests, simulations and real integrations | this document. **No real integration was tested** | — | § 8 |

**Changes made during the verification** (no new features; D-37):
- **Separate strikes per mode.** Matches observed in the last few minutes made the first enforced action a timeout instead of a delete, which is an accidental escalation. An existing test encoded the old behaviour and was updated.
- **Audit of automations' moderation actions.** Before, the trace of the run was the only record.
- **One transaction per message for the log rows.** With 1,000 rules, p95 drops from 3.3 to 1.2 ms (Mac).
- **Benchmark rewritten.**
  - **Before:** 3 scenarios, 5 message types, a tight loop.
  - **Now:** 9 scenarios, 16 message types, a simulated clock at 50 messages/s, the action queue drained once per simulated second, and the warm-up measured apart.
  - **Bugs found in the earlier benchmark:**
    - the action queue never emptied, so 500 actions was a cap of the measurement;
    - the match count was distorted by the log pruning.

## 3. Requirements of the go-ahead

| Requirement | Result | Type | Where |
|---|---|---|---|
| No mandatory dependency on external cloud services | ✅ Twitch works as before. YouTube uses the user's own Google project and is off by default. Kick is not done because it would need one | design + automatic | § 1.5, § 1.6 |
| Modules can be turned off with no timer or active connection | ✅ § 6.1 (item 7) | automatic | § 6.1 |
| OAuth credentials encrypted, never exposed to the dashboard or the logs | ✅ Tests check the API responses, the captured logs and the encrypted column | automatic, simulated | § 6.1 |
| Rate limits, retries and API limits | ✅ 429 retries, a FIFO lane with a 500-slot backlog, the breaker and the YouTube quota budget | automatic, simulated | § 1.2, § 6.1 |
| No irreversible automatic ban or timeout without an explicit, verifiable rule | ✅ § 1.2 | automatic | § 6.1 |
| Log and audit of moderation actions | ✅ `mod_log` for every match and action. The audit log covers configuration changes, manual actions and automations' actions | automatic + manual | § 1.1, § 6.1 |
| Cautious initial configuration with an observe mode | ✅ Global observe on install and on upgrade; new rules start in observe | automatic, real (upgrade) | § 5 |
| AMD64 and ARM64, Node.js 26, SQLite WAL | ✅ § 4 and § 6 | automatic, real | § 4, § 6 |
| No heavy dependency without justification | ✅ **no new dependency** (server or dashboard) | — | — |

## 4. Performance

All measurements were taken on `a28e495`. `b500740` adds one test and changes no application code, so they also hold for `b500740` (§ 6.2).

### 4.1 Three-way comparison: 0.2.0, M1, M3 (real processes on the CI runner)

Workflow `perf-compare.yml`, run [46645926628](https://github.com/MichaelPiu/StreamForge/actions/runs/46645926628): **✅ amd64 and ✅ arm64**.
- **Builds compared:** three builds on the same native runner with the same scripts: 0.2.0 (tag `v0.2.0`), M1 (`e25fdc1`) and M3 (`a28e495`).
- **Method:** 5 rounds per build, in an order rotated each round. The tables give the median, with min–max in the full tables.
- **Full tables:** [m3-three-way-linux-amd64.md](measurements/m3-three-way-linux-amd64.md), [m3-three-way-linux-arm64.md](measurements/m3-three-way-linux-arm64.md).

| Measure (median of 5) | amd64: 0.2.0 / M1 / M3 | arm64: 0.2.0 / M1 / M3 | M3 vs 0.2.0 |
|---|---|---|---|
| Idle RAM, RSS (MB) | 149 / 154 / 155 | 145 / 151 / 152 | +4.5% / +5.2% (+1.1% vs M1) |
| Idle CPU (%) | 0.3 / 0.1 / 0.2 | 0.1 / 0.1 / 0.1 | at the resolution of the measure |
| Latency at 20 events/s, p50 / p95 (ms) | 1.3 / 1.3 / 1.3 · 1.9 / 2.0 / 2.0 | 2.5 / 2.5 / 2.6 · 3.4 / 3.5 / 3.4 | same |
| Burst of 1,000: events/s | 2,060 / 1,768 / 1,879 | 715 / 697 / 686 | −8.8% / −4.1% (min–max ranges overlap) |
| Burst of 5,000: events/s | 2,211 / 2,123 / 2,156 | 741 / 733 / 732 | −2.5% / −1.2% |
| Burst of 100–300: p95 latency (ms) | 79.5→74.7 · 159→179 | 149→173 · 265→286 | −6% to +16%: see below |
| Peak RAM, bursts of 100–1,000 (MB) | 152–175 → 130–166 | 148–173 → 129–164 | −5% to −15% |
| Peak RAM, burst of 5,000 (MB) | 198 / 203 / 205 | 196 / 198 / 199 | +3.3% / +1.4% |
| Recovery of 1,000 missed events (ms) | 14 / 14 / 15 | 28 / 29 / 28 | same |
| Automation: runs/s (1,000 runs of 106 steps) | 854 / 866 / 789 | 397 / 392 / 378 | **−7.6% / −4.9%** |
| Automation: peak RAM under load (MB) | 186 / 191 / 195 | 185 / 189 / 193 | +4.8% / +4.4% |
| Events or runs lost, failed or duplicated | none | none | — |

**How I read it:**
- **RAM:** M3 costs about 1 MB more than M1 at rest. The rest of the difference against 0.2.0 was already there in M1 and M2.
- **Latency at normal load:** unchanged.
- **Bursts:** throughput is within the run-to-run noise. The p95 latency of bursts of 100 and 300 events is 5–16% higher than 0.2.0, and the M1 build already shows part of that. I did not isolate the cause.
- **Automation throughput:** 5–8% lower than 0.2.0, also in a single median run. On amd64 the ranges overlap only partly (M3 759–853, 0.2.0 848–888). The comparison with M1 also includes M2 (priority, trace and versions), and this benchmark does not separate M2 from M3. **I am reporting it as measured, without an explanation.**
- **The moderation module is on but has no rule in these measurements,** which is the default after an upgrade.

The same job also checks a local upgrade and rollback with real processes (`upgrade-local.mjs`), ✅ on both architectures:
- the migrations;
- the 0.2.0, M2 and M3 data;
- 0.2.0 refusing the migrated database without touching it (identical sha256, nothing in the WAL);
- the rollback to the pre-migration copy.

### 4.2 Moderation benchmark

**Method:** `measure-moderation.mjs`, with the real engine, real SQLite in WAL mode and a simulated platform.
- 10,000 messages from 2,000 users, one every 20 ms of simulated time, in 16 message types.
- The action queue is drained once per simulated second.
- Each scenario has its own fresh database. 5 rounds; the median is reported.
- **Warm-up** is the slowest of the first 50 messages. **Steady state** covers the messages after them: p50, p95, p99 and the maximum.
- **Msg/s** is the capacity of the engine alone: messages divided by the total evaluation time, not a chat rate.

**Where it was measured:**
- **CI** (run 46645926628, native runners): 20, 100, 500 and 1,000 rules. The workflow does not have 200 in its list.
- **The Mac** used for development (Apple M2 Pro, arm64, Node 26.13.1, sources of `a28e495`): 20, 100, **200**, 500 and 1,000 rules.
- Raw tables: [m3-moderation-macos-arm64.md](measurements/m3-moderation-macos-arm64.md) and the CI files from § 4.1.

#### 4.2.1 Supported configurations: up to 200 rules (the API limit)

| Rules, mode | Steady-state p50 / p95 / p99 (ms per message) | Steady-state max (ms) | Warm-up (ms, once) | Msg/s |
|---|---|---|---|---|
| none: CI amd64 · CI arm64 · Mac | 0.002 / 0.007 / 0.013 · 0.003 / 0.010 / 0.022 · 0.003 / 0.008 / 0.012 | 0.1 · 0.1 · 0.1 | 2.2 · 2.7 · 1.8 | 285k · 201k · 290k |
| 20, enforce: CI amd64 | 0.018 / 0.092 / 0.136 | 2.2 | 0.6 (8.8 in observe, which runs first) | 28,608 |
| 20, enforce: CI arm64 | 0.031 / 0.186 / 0.253 | 14.3 | 0.9 (13.0 in observe) | 11,512 |
| 20, enforce: Mac | 0.014 / 0.090 / 0.132 | 2.5 | 0.6 (13.6 in observe) | 30,276 |
| 100, enforce: CI amd64 | 0.044 / 0.167 / 0.343 | 2.4 | 1.9 (31.7 in observe) | 14,036 |
| 100, enforce: CI arm64 | 0.079 / 0.295 / 0.549 | 15.7 | 2.7 (45.2 in observe) | 6,383 |
| 100, enforce: Mac | 0.034 / 0.147 / 0.288 | 3.6 | 1.9 (32.2 in observe) | 15,944 |
| **200, observe: Mac** | 0.061 / 0.212 / 0.482 | 4.5 | 35.7 | 9,926 |
| **200, enforce: Mac** | 0.061 / 0.226 / 0.488 | 4.4 | 63.2 | 9,313 |

- In every scenario: **2,980 messages matched**, the same with any number of rules (the extra rules only add words that don't occur). In enforce, 2,580 actions were sent; **0 were rejected** because of a full queue.
- **200 rules on CI: not measured.** Only the Mac has it. Going by the CI values for 100 and 500, it lies between them.
- **The arm64 runner:** the steady-state maximum is 14–16 ms against 2–4 ms elsewhere, while the p99 stays under 0.6 ms. These are isolated spikes on the shared runner (probably GC or scheduling). I didn't investigate them further.

#### 4.2.2 Internal stress tests: 500 and 1,000 rules (not accepted by the API)

**500 and 1,000 rules are not configurations StreamForge supports.** The API refuses the 201st rule (§ 6.1). The benchmark loads these rules straight into the engine, only to see how the cost grows and whether something breaks.

| Rules, mode | CI amd64: p50 / p95 / p99 (ms) | CI arm64: p50 / p95 / p99 (ms) | Mac: p50 / p95 / p99 (ms) | Warm-up (ms, once): amd64 · arm64 · Mac | Steady-state max (ms): amd64 · arm64 · Mac |
|---|---|---|---|---|---|
| 500, enforce | 0.19 / 0.58 / 1.29 | 0.31 / 0.92 / 1.88 | 0.14 / 0.45 / 1.10 | 173 · 244 · 165 | 3.8 · 18.9 · 6.3 |
| 1,000, enforce | 0.43 / 1.34 / 2.49 | 0.60 / 2.07 / 3.91 | 0.28 / 1.17 / 2.58 | 354 · 498 · 335 | 6.6 · 25.3 · 9.8 |

- The cost grows linearly with the number of rules. Nothing is lost, and there are still 0 rejected actions.
- **The slowest message types with 1,000 rules** on arm64 are caps, obfuscated links, banned links and long messages, at a p95 of about 4 ms.
- **Database writes** with 1,000 rules: about 120,000 per 10,000 messages, one log row per matching rule. They run in one transaction per message.

#### 4.2.3 Warm-up and steady state

- **Warm-up is a one-off cost per rule:** V8 compiles each expression on its first use, and again on the first text outside Latin-1 (emoji, non-Latin scripts).
  - Within the supported configurations: at most **64 ms once on the Mac with 200 rules**, and 45 ms on the arm64 runner with 100 rules.
  - Only with stress configurations does it grow to 165–500 ms.
  - It recurs only when the rules change, or when V8 evicts the compiled code.
- **Steady state:** with up to 200 rules the p99 stays **under 0.6 ms per message on every machine**. A busy chat (a few dozen messages per second) uses a negligible fraction of a core.

#### 4.2.4 Long messages: intended interventions, not false positives

The benchmark's "normale lungo" type has 400 messages of 60–99 words. **300 of them are over 400 characters and match the `length` rule (max 400) on purpose.** That is the filter doing its job on a rule the user configured, so they are counted as matches of that rule, **not as false positives**.

The legitimate types report **0 matches** in every scenario: short normal messages, similar words, emoji and non-Latin text, allowed links. This is a targeted check on the benchmark's own texts (see § 6.1 and § 8), not a general proof.

#### 4.2.5 Mac used for the benchmark and the real Mac Pro

- **Measured:** the development Mac (Apple M2 Pro), and native Linux CI runners for amd64 (Intel Xeon 6975P-C) and arm64.
- **Not measured: the real Mac Pro with umbrelOS.** It has a different CPU, runs inside umbrelOS and Docker, and has a different disk. The numbers above are not a measurement of it.
- **To do on the Mac Pro**, after the 0.2.0 hardware test (which still waits for the step 1 output): `measure-moderation.mjs` with 20, 100 and 200 rules, and the warm-up after a restart.

## 5. Upgrade and rollback

### 5.1 umbrelOS, both architectures (real: umbrelOS 2.0.2 in a container on native CI runners)

Workflow `umbrel-update.yml`, run [46645965724](https://github.com/MichaelPiu/StreamForge/actions/runs/46645965724) on `a28e495`, `from_version` 0.2.0: **✅ amd64 and ✅ arm64**.

- **Candidate: the image built from `a28e495` inside the job**, served by a registry on the runner (`localhost:5555`). Nothing was pushed to GHCR.
- **It is labelled `0.2.0` locally, but it is not the real 0.2.0.** The label only comes from `package.json`, which stays at 0.2.0 because there is no intermediate release.
- **Its digest differs from the published release:**
  - candidate amd64: `sha256:6ff2f037a9b7f8dd320614ecd1a41e2befd3799a3b32be883bb4fd0cb3582d0f`;
  - candidate arm64: `sha256:9f098e0cc7e1e872b0f96c078c7452cb689acd684990332f5097b5aea3050969`;
  - real 0.2.0 on GHCR: index `ghcr.io/michaelpiu/streamforge:0.2.0@sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`, with the amd64 manifest `sha256:010987c9…666d` and the arm64 manifest `sha256:8151b5ea…d8ae`. Neither architecture matches the candidate.
- In the rollback phases the image running is that real 0.2.0 (the GHCR digest above).
- **Starting point:** 0.2.0 installed from the public Community App Store, which was only read, not changed.

| Phase | amd64 | arm64 | What is checked |
|---|---|---|---|
| Data written with 0.2.0 | ✅ | ✅ | 2 actions with triggers and nested branches, a paused queue with 3 pending runs, a global and a counter, overlay state. 0.2.0 has 10 migrations |
| Upgrade through umbreld | ✅ 11 s | ✅ 12 s | The running image is the candidate, for the right architecture, as uid 1000 with no published port |
| **Migrations** | ✅ | ✅ | **4 new ones applied, none lost:** `automation/0003_priority_trace`, `automation/0004_versions_drafts_templates`, `core/0010_module_settings`, `moderation/0001_init`. `PRAGMA integrity_check`: ok |
| 0.2.0 data after the upgrade | ✅ | ✅ | Actions, nested sub-actions and triggers identical. Global and counter unchanged. The 3 pending runs are still there and then complete. The first version keeps the 0.2.0 action |
| **Moderation after the upgrade** | ✅ | ✅ | Global mode **observe**, **no rule**, so no real action after the upgrade |
| **M3 data created on the candidate** | ✅ | ✅ | A rule in observe and a blocked user. The Prova box answers |
| Smoke test, and the same through the Umbrel gateway | ✅ | ✅ | Login, overlay over WebSocket, event delivered, external APIs protected |
| **Restart of the app** | ✅ | ✅ | **The M3 rule, observe mode and the blocked user are still there.** M2 data too (3 versions, draft, macro, template, duplicate; the macro runs). Overlay events: nothing lost and nothing duplicated |
| Rollback step 1: 0.2.0 on the migrated database | ✅ | ✅ | 0.2.0 **refuses to start** ("versione più recente", ADR-033), as designed. **It doesn't touch the database:** same logical fingerprint before and after (68 objects, 177 rows) |
| Rollback step 2: copy made before the migration (ROLLBACK.md, point B) | ✅ | ✅ | 0.2.0 starts with the same migrations and the same data as before the upgrade. An export with a macro is refused by 0.2.0 without writing anything. An export with only 0.2.0 types is imported back |

**M3 data on rollback: lost, as expected** (§ 5.3). The test checks that the rules, trust levels and moderation log are not in the pre-migration copy.

### 5.2 What this does not cover

- **Real hardware: not done.** The Mac Pro test of 0.2.0 still waits for the step 1 output (docs/MACPRO_REAL_HARDWARE_TEST.md). M3 on the Mac Pro comes after it.
- **The real Community App Store: not done.** The package of this commit was copied into umbrelOS by hand, and the store was not changed. An update through the store happens only with a release (R1–R5 open).
- **umbrelOS version:** only 2.0.2 in a container, not on a physical device.

### 5.3 What a rollback does to M3 data (expected limit, see R1/R2)

The rollback (ROLLBACK.md, point B) restores the **copy made before the migration**, which does not contain the moderation tables. Everything created after the upgrade is lost on rollback:
- rules and settings;
- trust levels (whitelist and blacklist);
- the moderation log;
- the YouTube configuration.

The test checks exactly this: after the rollback the tables are absent, and 0.2.0 starts. There is no export for moderation rules yet. This loss adds to R1/R2 in the release backlog, which **stay open**.

## 6. Tests and CI

### 6.1 Automatic tests

**Totals:**
- **271 tests (vitest)**, all green on macOS (CI in § 6.2).
- At M2 there were 216, so M3 adds 55:
  - `m3-moderation.test.ts`: 45 (one of them, the API rule limit, added after `a28e495`: § 6.2);
  - `m3-youtube.test.ts`: 9;
  - `automation-effects.test.ts`: 1.
- **Updated existing tests:**
  - `m1-core`: the list of optional modules;
  - `automation-effects`: `moderation.*` is `state`;
  - one assertion in `m3-moderation` for the D-37 change.

| Area | Tests | Type |
|---|---|---|
| **False positives (targeted test)** | Corpus of 50 legitimate messages, written by me for the cases the normalisation could get wrong, against ten typical rules: **0 matches**. **It is a targeted test, not a general proof that there are no false positives:** real chat, other languages and other rules can produce them, which is why observe mode and the log come first. It contains: words containing a banned word ("spammare", "scampato", "truffaldino", "Scampia", "robot", "assassino", "stupidino"), dots and numbers ("ore 3.30", "1.2.3", "file.txt", "3,50€"), short caps ("GG", "BRAVO"), punctuation ("grazie!!!", "?!"), emoji, Cyrillic, Chinese, Arabic and Japanese, links to allowed domains, mentions under the limit. A person writing every 3 s is neither flood nor repetition | automatic |
| **True positives** | The same rules catch "TRUFF4", "s p a m", "sc@m", "evil . com", caps, symbols, the regex and mentions | automatic |
| **Whitelist / blacklist** | Immediate effect; removal restores "normal" at once. In global observe, the blacklist logs but doesn't act. In enforce, the blacklist acts with the timeout cap (86,400 → 600 s). Exempt users skip every rule. Trusted users skip the minor filters. A blocked user runs no command | automatic, simulated Twitch |
| **Windows and cooldowns** | Strikes expire with each rule's own window (60 s vs 600 s). The link permit expires. **Command cooldowns** (global and per user) are unchanged with moderation active, and a blocked user doesn't use up the cooldown | automatic, simulated Twitch |
| **Escalation** | Independent per user and per rule. It stops at the last step. The most severe step wins. Timeout cap. Ban only from a confirmed rule. The breaker switches to observe and writes the audit log, and manual actions stay possible afterwards. **Observed strikes don't count in enforce** | automatic |
| **Observe mode** | Across all ten filters, the blacklist and the ladder: 0 calls to the adapter, every entry `observe/skipped`. Test events and old messages never act | automatic |
| **Audit** | Every dashboard change has a user. Every automatic action has a cause (rule or blacklist) and no human actor. An automation's real `chat.timeout` and `moderation.set_trust` are audited with action and run id. The **simulated** ones in Debug leave no audit | automatic, simulated Twitch |
| **Isolation** | Actions go only to the adapter of the message's platform, never another. A platform without the capability gives `unsupported`, not a call elsewhere. A platform that never answers doesn't block evaluation: 600 messages are evaluated with the action still pending. The backlog is bounded at 500, and the overflow is logged as an error. Prova of a text writes neither log nor strikes. Moderation sub-actions are simulated in Prova and Debug. By design the moderation actions run in their own `moderation` lane, not in the automation queues (no specific test) | automatic, simulated Twitch |
| **Modules off** | `moderation` and `youtube` off, with 20 chat messages coming in: no route, no lane, no chat policy, **no scheduler task, 0 outbound requests**, no log row, no `moderation_match`. `youtube` on but not configured: **0 requests to Google and no timer**. Authorised with no live chat: no polling and no timer | automatic |
| **API rule limit** | Through the HTTP API: 200 rules accepted. The 201st is refused with **HTTP 400** `invalid_input` "Massimo 200 regole", both by `POST` and by `PUT` with a new id. **Nothing is written on refusal:** same rows in `mod_rules` (content and modification date), no new audit entry, same list served. At the limit an existing rule can still be changed, and after deleting one a new one can be created. With the check removed from the code the test fails (checked by hand) | automatic |
| **Credentials** | The YouTube client secret and tokens are encrypted in the database and absent from API responses and logs | automatic, simulated Google |
| **Platforms** | Twitch through a fake Helix server: delete, timeout, ban, unban, warn, and a scope error for an old token. YouTube through a fake Google server: device flow, live search, budget polling, quota, offline chat, undo with the ban id | **simulated** |

### 6.2 CI

Workflow `ci.yml` (manual dispatch on the branch, native runners):

| Job | `a28e495` (run [46645960215](https://github.com/MichaelPiu/StreamForge/actions/runs/46645960215)) | `b500740` (run [46649545067](https://github.com/MichaelPiu/StreamForge/actions/runs/46649545067)) |
|---|---|---|
| Lint, typecheck, test, build (Node 26.13.1) | ✅ 270 tests | ✅ 271 tests |
| Test on Node 26.0.0 (minimum version) | ✅ 270 tests | ✅ 271 tests |
| Docker amd64 (build and start, **not published**) | ✅ | ✅ |
| Docker arm64 (build and start, **not published**) | ✅ | ✅ |
| Performance amd64 (informative) | ✅ | ✅ |
| Performance arm64 (informative) | ✅ | ✅ |

**Why the measurements on `a28e495` hold for `b500740`:** `git diff a28e495 b500740` touches only `apps/server/test/m3-moderation.test.ts`. That is one new `describe` block (+50 lines, no deletions). No other file changes: no application source under `apps/`, nothing under `packages/`, `deploy/` or `scripts/`. The server bundle, the Docker image content and the umbrelOS package are therefore the same code. The performance and umbrelOS workflows were not run again on `b500740`.

### 6.3 Scripts

- **New:**
  - `measure-moderation.mjs`: real engine, real SQLite WAL, simulated platform;
  - `moderation-table.mjs`: tables with medians.
- **Updated:**
  - `upgrade-check.mjs`: M3 data through upgrade, restart and rollback;
  - `perf-compare.yml`: three-way comparison 0.2.0 / M1 / commit, plus the moderation benchmark.

## 7. Checks in the browser (manual, on the local development instance)

| Check | Result |
|---|---|
| Panoramica: statistics, switching between observe and enforce with confirmation | ✅ |
| Registro: test events shown as "mai applicato"; filters | ✅ |
| Prova: "TRUFF4" normalised to "truffa", "evil . com" recognised as a link | ✅ |
| Rule editor: filter parameters, ladder, ban confirmation | ✅ |
| YouTube card in Integrazioni with the module on; a note with the module off | ✅ (the module was turned off again afterwards) |
| Per-message actions on the Chat page | **not checked:** test events on the dev instance have platform `system`, which has no moderation capability, so the buttons are hidden (correct behaviour). The code path is covered by the automatic tests with simulated Twitch |

The changes made during the verification don't touch the dashboard. The manual checks were done before them and were not repeated.

## 8. Real integrations, limits and tests not run

| Item | Status | Who runs it / how |
|---|---|---|
| **Twitch moderation, for real** | **not done.** Delete, timeout, ban, unban and warn have been tested only against a fake Helix server | Owner: reconnect Twitch (new scope `moderator:manage:warnings`), create a rule in observe, check the log, switch to enforce with a test account |
| `chat.warn` on existing Twitch connections | needs a **reauthorisation**: an old token returns a clear "ricollega Twitch" error | Owner, when reconnecting |
| **YouTube, for real** | **not done.** No Google project used | Owner: a Google Cloud project with the YouTube Data API, an OAuth client of type "TV and limited input", a live stream |
| Actual YouTube quota cost of ban/unban | estimated at 200 units from the documentation; to be checked on the Google console | Owner, during the real test |
| YouTube `streamList` (gRPC streaming) | not used: polling only, which is simpler and needs no new dependency | to reconsider with measurements |
| Kick | not implemented (D-36, Q2) | owner's decision |
| 500 and 1,000 rules | **engine stress configurations, not configurations the API accepts.** The rules are loaded straight into the engine by the benchmark. Through the API the cap stays 200 rules (`MOD_LIMITS.maxRules`): the 201st gets HTTP 400 "Massimo 200 regole". An automatic test covers it (§ 6.1). Raising it is not part of this phase | owner's decision |
| Warm-up | The first message, and the first one with emoji or non-Latin text, compile every rule's expressions once. Up to 200 rules: at most 64 ms (Mac) or 45 ms (arm64 runner with 100 rules). Stress configurations of 500–1,000 rules: 165–500 ms. It doesn't recur as long as the rules don't change | documented (§ 4.2.3) |
| Automation throughput | 5–8% lower than 0.2.0 in the three-way comparison; cause not isolated (§ 4.1) | to watch; owner's decision |
| Performance on the real Mac Pro | **not measured.** Only the development Mac (M2 Pro) and the CI runners | Owner, after the 0.2.0 hardware test (§ 4.2.5) |
| False positives in real chat | **not measured.** Only the targeted 50-message corpus and the benchmark's own message types (0 matches on the legitimate types). Real chat in observe mode is the check | Owner, in observe mode with the log |
| Message lost in a crash | the listener is ephemeral (D-32): a message received exactly during a crash is not moderated. Accepted, since the delivery is not transactional | documented |
| Chat per-message actions in the browser | not checked by hand (§ 7) | Owner with Twitch connected, or R5 |
| Browser E2E | not done (R5, open) | — |
| Real Umbrel (Mac Pro) | **not done**; the 0.2.0 hardware test still waits for the step 1 output | Owner, docs/MACPRO_REAL_HARDWARE_TEST.md |
| Retention of chat messages in `events` | unchanged (Q1) | owner's decision |
| Rollback with M3 data | lost on rollback (§ 5.3); R1/R2 open | release backlog |

### 8.1 Real integrations still to verify

**None of these has been tested for real.** All the M3 results about platforms come from simulated servers.
1. **Twitch moderation on a real channel:**
   - reconnect Twitch (new scope `moderator:manage:warnings`);
   - check delete, warn, timeout, ban, unban and undo with a test account;
   - first in observe mode, then in enforce.
2. **YouTube on a real live stream:**
   - your own Google Cloud project and an OAuth client of type "TV and limited input";
   - live chat reading within the quota;
   - delete, timeout, ban and unban;
   - the actual quota cost on the Google console.
3. **False positives in real chat:** observe mode with the log, before switching to enforce.
4. **umbrelOS on the real Mac Pro:**
   - first the pending 0.2.0 hardware test;
   - then the upgrade, restart and rollback with M3 data;
   - the moderation benchmark with 20, 100 and 200 rules.
5. **Update through the Community App Store:** only with the 0.3.0 release (R1–R5 open). The store has not been touched.
6. **Per-message actions on the Chat page** with real Twitch messages (§ 7), and browser E2E tests (R5).

**Open questions for the owner** (details in [M3_ARCHITECTURE.md § 9](M3_ARCHITECTURE.md)):
- **Q1:** retention of chat messages in `events`. Proposal: an opt-in setting in M8.
- **Q2:** Kick through a public webhook. Proposal: not now.
- **Q3:** the broad YouTube scope. Proposal: accept it, keep YouTube off by default.

## 9. Commits

| Commit | Content |
|---|---|
| `cd111e6` | M3 architecture |
| `4c85e93` | Moderation module, API, permissions, M2 trigger and sub-actions, Twitch unban/warn/emotes, tests |
| `4618f2d` | Moderation dashboard and per-message actions in Chat |
| `2c70dbd` | YouTube module, Integrations card, tests with a simulated Google server |
| `fbc16b7` | Word lists compiled once per rule; first moderation benchmark; `upgrade-check` with M3 data |
| `31e3315` | Documentation (D-32…D-36, architecture § 14, changelog, parity matrices) |
| `a28e495` | **Verification (performance and umbrelOS measured here):** benchmark with 20/100/500/1,000 rules and 16 message types; one transaction per message; strikes per mode; audit of automations' moderation actions; the new tests; three-way comparison 0.2.0 / M1 / commit (D-37). 200 rules measured on the Mac with the same sources |
| `b500740` | **Final commit:** test of the API rule limit (200 accepted, the 201st refused, nothing written). Tests only |

**I'm stopping here** and waiting for the owner's review and approval of this report. M4 does not start on its own.
