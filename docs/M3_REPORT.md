# M3 report: Chat & Moderation

> **Status:** M3 is complete on the branch `milestone/platform-expansion` and **waits for the owner's approval**.
> - Code verified at commit `fbc16b7`; documentation `31e3315`; this report is in the commit after it.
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
  - manual actions and every settings or rule change are also in the audit log;
  - the log is bounded: 90 days or 50,000 rows.
- **Statistics:** messages seen, matches, counts per rule and per action, mode and result, and breaker trips, over a chosen number of hours.

### 1.2 Safety (D-33)

| Guarantee | How |
|---|---|
| Cautious start | Global mode **observe** on install and on upgrade. New rules start in observe. No rule exists until the user creates one |
| No irreversible automatic action without an explicit, verifiable rule | An automatic ban needs a rule with a ban step **and** `confirmBan` set on it (a confirmation in the editor). The blocked-user action can't be a ban. Timeouts are capped at `maxAutoTimeoutSec` (600 s by default) |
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

## 2. Requirements of the go-ahead

| Requirement | Result | Type | Where |
|---|---|---|---|
| No mandatory dependency on external cloud services | ✅ Twitch as before. YouTube uses the user's own Google project and is off by default. Kick is not done because it would need one | design + automatic | § 1.5, § 1.6 |
| Modules can be turned off with no timer or active connection | ✅ Tests with the modules off: `moderation` has no route (404), no queue lane and no chat policy, and its tables stay (no data loss); `youtube` (off by default) has no route and no connector, so no timer or connection. Both are imported only when on | automatic | § 5 |
| OAuth credentials encrypted, never exposed to the dashboard or the logs | ✅ Tests check that the API responses and the captured logs contain neither the secret nor the tokens | automatic, simulated | § 5 |
| Rate limits, retries and API limits | ✅ 429 retries, a FIFO lane, the breaker and the YouTube quota budget | automatic, simulated | § 1.2, § 5 |
| No irreversible automatic ban or timeout without an explicit, verifiable rule | ✅ § 1.2 | automatic | § 5 |
| Log and audit of moderation actions | ✅ `mod_log` plus the audit log | automatic + manual | § 1.1 |
| Cautious initial configuration with an observe mode | ✅ global observe; new rules in observe | automatic, real (upgrade) | § 4 |
| AMD64 and ARM64, Node.js 26, SQLite WAL | see § 3 and § 6 | automatic, real | § 3, § 6 |
| No heavy dependency without justification | ✅ **no new dependency** (server or dashboard) | — | — |

## 3. Performance

PERF_PLACEHOLDER

## 4. Upgrade and rollback

UPGRADE_PLACEHOLDER

### 4.3 What a rollback does to M3 data (expected limit, see R1/R2)

The rollback (ROLLBACK.md, point B) restores the **copy made before the migration**, which does not contain the moderation tables. Everything created after the upgrade is lost on rollback:
- rules and settings;
- trust levels;
- the moderation log;
- the YouTube configuration.

The test checks exactly this: after the rollback the tables are absent. There is no export for moderation rules yet. This loss adds to R1/R2 in the release backlog, which **stay open**.

## 5. Tests and CI

- **Automatic tests:** 260 (vitest), all green on macOS. That is 216 at M2 plus 44 new in M3:
  - `m3-moderation.test.ts`: 34;
  - `m3-youtube.test.ts`: 9;
  - `automation-effects.test.ts`: 1.
  - Two existing tests were updated:
    - `m1-core`: the list of optional modules now includes the new ones;
    - `automation-effects`: `moderation.*` is `state`.
- **What they cover:**
  - **automatic:**
    - normalisation, every filter, `safeRegex`;
    - the engine with fake ports: ladder, strikes, the most severe step winning, exemptions, trust levels, observe mode, the breaker, the timeout cap, the ban requiring confirmation, stale and test messages, fallbacks, 429 retries, FIFO order, undo once;
    - permissions for every route;
    - the module turned off.
  - **simulated:**
    - Twitch through a fake Helix server: delete, timeout, ban, unban and warn really leave the HTTP client, and the scope error for an old token is checked;
    - YouTube through a fake Google server: device flow, live search, budget polling, skipping history, mapping, delete/timeout/ban/unban, `quotaExceeded` until the next Pacific day, offline chat, secrets never exposed.
- **CI:** CI_PLACEHOLDER
- **New script:** `measure-moderation.mjs`, which runs the real engine on a real SQLite WAL database.
- **Updated scripts:**
  - `upgrade-check.mjs`: M3 data in the upgrade, restart and rollback phases;
  - `perf-compare.yml`: three-way comparison 0.2.0 / M2 / HEAD plus the moderation cost.

## 6. Checks in the browser (manual, on the local development instance)

| Check | Result |
|---|---|
| Panoramica: statistics, switching between observe and enforce with confirmation | ✅ |
| Registro: test events shown as "mai applicato"; filters | ✅ |
| Prova: "TRUFF4" normalised to "truffa", "evil . com" recognised as a link | ✅ |
| Rule editor: filter parameters, ladder, ban confirmation | ✅ |
| YouTube card in Integrazioni with the module on; a note with the module off | ✅ (the module was turned off again afterwards) |
| Per-message actions on the Chat page | **not checked:** test events on the dev instance have platform `system`, which has no moderation capability, so the buttons are hidden (correct behaviour). The code path is covered by the automatic tests with simulated Twitch |

## 7. Limits and tests not run

| Item | Status | Who runs it / how |
|---|---|---|
| **Twitch moderation, for real** | **not done.** Delete, timeout, ban, unban and warn have been tested only against a fake Helix server | Owner: reconnect Twitch (new scope `moderator:manage:warnings`), create a rule in observe, check the log, switch to enforce with a test account |
| `chat.warn` on existing Twitch connections | needs a **reauthorisation**: an old token returns a clear "ricollega Twitch" error | Owner, when reconnecting |
| **YouTube, for real** | **not done.** No Google project used | Owner: Google Cloud project with the YouTube Data API, an OAuth client of type "TV and limited input", a live stream |
| Actual YouTube quota cost of ban/unban | estimated at 200 units from the documentation; to be checked on the Google console | Owner, during the real test |
| YouTube `streamList` (gRPC streaming) | not used: polling only, which is simpler and needs no new dependency | to reconsider with measurements |
| Kick | not implemented (D-36, Q2) | owner's decision |
| Message lost in a crash | the listener is ephemeral (D-32): a message received exactly during a crash is not moderated. Accepted, since the delivery is not transactional | documented |
| Chat per-message actions in the browser | not checked by hand (§ 6) | Owner with Twitch connected, or R5 |
| Browser E2E | not done (R5, open) | — |
| Real Umbrel (Mac Pro) | **not done**; the 0.2.0 hardware test still waits for the step 1 output | Owner, docs/MACPRO_REAL_HARDWARE_TEST.md |
| Retention of chat messages in `events` | unchanged (Q1) | owner's decision |
| Rollback with M3 data | lost on rollback (§ 4.3); R1/R2 open | release backlog |

**Open questions for the owner** (details in [M3_ARCHITECTURE.md § 9](M3_ARCHITECTURE.md)):
- **Q1:** retention of chat messages in `events`. Proposal: an opt-in setting in M8.
- **Q2:** Kick through a public webhook. Proposal: not now.
- **Q3:** the broad YouTube scope. Proposal: accept it, keep YouTube off by default.

## 8. Commits

| Commit | Content |
|---|---|
| `cd111e6` | M3 architecture |
| `4c85e93` | Moderation module, API, permissions, M2 trigger and sub-actions, Twitch unban/warn/emotes, tests |
| `4618f2d` | Moderation dashboard and per-message actions in Chat |
| `2c70dbd` | YouTube module, Integrations card, tests with a simulated Google server |
| `fbc16b7` | Word lists compiled once per rule; `measure-moderation.mjs`; three-way comparison; `upgrade-check` with M3 data |
| `31e3315` | Documentation (D-32…D-36, architecture § 14, changelog, parity matrices) |

**I'm stopping here** and waiting for the owner's review and approval of this report. M4 does not start on its own.
