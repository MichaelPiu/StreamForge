# M4 report: Community & Soundboard

> **Status:** **approved and closed by the owner on 2026-12-01**, with the deviations documented below (two performance targets missed and accepted, § 4.3; features of the M4 row not implemented and kept in the backlog, § 8). The owner's decisions on Q1–Q5 are D-45 in [DECISIONS.md](DECISIONS.md); the backlog is in [PLATFORM_EXPANSION_ROADMAP.md § 9](PLATFORM_EXPANSION_ROADMAP.md).
> - **Final commit: `7b23725`.** CI, the five-way performance comparison and the umbrelOS upgrade/rollback all ran on this commit (§ 6.2).
>   - This report and the measurement files are in the commit after `7b23725`, which changes only documentation.
> - Nothing has been published: no image, no tag, no intermediate release, no change to the Umbrel Community App Store.
> - 0.2.0 stays the rollback point. The release backlog R1–R5 and the unverified M3 integrations stay open: M4 does not close any of them.
> - **M5 has not started** and needs the owner's explicit go-ahead.
> - The original targets are unchanged and stay **not met**: Community p99 under 0.1 ms per message (measured 2–14 ms on CI runners) and under +2 MB of RAM per module (measured +4.7 MB on the Mac with both modules on).

Every result below says what kind of evidence it is:

| Label | Meaning |
|---|---|
| **automatic** | test (vitest) or script run in CI or locally against the real server |
| **simulated** | with simulated platform events or a fake server (no real Twitch, no real OBS) |
| **real** | on the real system it names: umbrelOS in a container, real processes, a real browser |
| **manual** | done by me in the browser on the local development instance |
| **not done** | not run; who runs it and how |

**No real platform API was called in M4.** Twitch redemptions and chat messages in the tests are events published on the Event Bus the way the Twitch adapter would publish them. Nothing was played in a real OBS.

**Points are virtual only.** They cannot be bought, sold, cashed out, deposited, withdrawn or exchanged for anything of monetary value. There is no bonus proportional to bits or donations (both 0 by default and never multiplied). Dice and roulette exist only as entertainment with these points, and they are off by default.

## 1. What M4 adds

Analysis, gaps, design, data, permissions, external limits and the test plan: [M4_ARCHITECTURE.md](M4_ARCHITECTURE.md). Decisions D-38…D-44 in [DECISIONS.md](DECISIONS.md).

**Nothing is duplicated.** M4 reuses the Event Bus (one durable subscriber), the Scheduler (only for timed polls and giveaways), the Queue Manager (one new lane, `soundboard`), the Module Registry, the M2 automation engine and its commands, the M3 trust levels, the effects overlay channel and sound library, the asset store, the ZIP reader, the permission system and the audit log. **No new npm dependency** (server or dashboard).

### 1.1 Points ledger (core, D-38)

- `points_ledger` is **append-only**. Every change of a balance writes one row with kind, reason, actor, reference and an **idempotency key (UNIQUE)**.
- The 0.2.0 balance table `automation_points` stays the materialised balance. It is updated **in the same SQLite transaction** as the ledger row, so the 0.2.0 sub-actions, the command cost and the overlay leaderboard work unchanged.
- **Migration:** one `opening` row per existing balance. From then on `SUM(delta) = balance` for every user; `GET /api/v1/automation/points/verify` checks it.
- **No double award:** automatic credits and debits carry a key (for example `earn:<event>:<rule>`, `quest:<id>:<user>:<period>`, `cmd:<event>:<command>`). A second insert with the same key changes nothing.
- **Pre-existing bug fixed:** the M2 automation subscriber is at-least-once, so before M4 a re-delivered chat event could charge a command's cost twice. The cost now has the key `cmd:<event>:<command>`.
- **Corrections:** rows are never edited or deleted. A correction is a `reversal` row pointing at the original; each row can be reversed once (unique partial index), and never below zero if the points were already spent. Manual adjustments need a reason. Both are audited.
- **Reset:** writes one `reset` row per user instead of deleting.
- **XP** uses the same ledger with currency `xp`.

### 1.2 Community module (`community`: optional, **off by default**, D-39, D-40)

- **Earning from chat (anti-farming):** a message earns points and XP only if the user is not `blocked` (M3), not a bot, not excluded; at least `minIntervalSec` (60 s) after the last earning message; at least `minLength` (3) characters; not a repeat of the previous message; not a command; under the daily cap (500). Test events earn nothing unless the owner allows it.
- **Fixed bonuses** for follow, sub, resub, gift sub and raid. **Bits, donations and channel points: 0**, and never proportional to money.
- **XP and levels:** configurable curve `base · level^exponent` (default 100 · n^1.5, up to level 100). A level-up publishes `community_level_up` once.
- **Badges:** threshold on a metric (messages, XP, level, points earned, streak days, quests, giveaways won, purchases, sounds, votes). Awarded once (primary key).
- **Quests:** daily, weekly (ISO week) and custom (start and end date). The period is computed when needed, so there is no timer. The reward is paid once per user and period.
- **Streak:** consecutive days with an earning message, kept on the profile; usable as a badge metric.
- **Loyalty shop:** cost, stock, per-user limit, cooldown, minimum level, roles. Fulfilment: an M2 action, a soundboard sound, or manual (a queue a moderator fulfils or refunds). Purchase = one transaction (stock, balance, debit, redemption). A failed automatic fulfilment is refunded.
- **Leaderboards and statistics:** by balance, XP, points earned in a period, messages; totals per kind and per day.
- **Giveaways:** entry by `!join` or the API, with an optional cost in virtual points (refunded on cancel), roles, minimum level, tickets with a subscriber multiplier. The draw uses `crypto.randomInt`, supports several winners and re-roll, and is audited.
- **Polls:** one vote per user (primary key), timed or manual close, results published as `community_poll_closed`.
- **Games (virtual points only, off by default):** dice (guess 1–6, ×5) and roulette (red/black/even/odd ×2, a number ×35, single green 0). Minimum and maximum bet, per-user cooldown, daily loss cap, a master switch. Every result is a `game` row in the ledger.

### 1.3 Soundboard module (`soundboard`: optional, **off by default**, D-41, D-43)

- **Library:** the existing effects sound library (the built-in "StreamForge Synth" pack plus local assets). Per-sound rules: enabled, `!sound` name, volume, cost in virtual points, per-sound and per-user cooldown, roles, priority, availability in the web soundboard.
- **Upload (local):** WAV, MP3, OGG (Vorbis/Opus) and M4A. The type comes from the **magic bytes**, never the extension. The **duration is measured** from the container headers; a file whose duration can't be measured is refused. Limits: 2 MB and 10 s by default, at most 10 MB and 60 s. Files are stored as assets with a generated id (the user's file name is never a path) and are never executed.
- **Packs:** import of a ZIP with `soundpack.json`, **all or nothing** (one bad entry refuses the whole pack), at most 100 sounds, ZIP Slip refused. Export as ZIP; synth sounds are exported as references.
- **Playback:** lane `soundboard` of the shared Queue Manager (priority, then FIFO, bounded queue). Overlap policy: `queue` (one at a time), `overlap` (up to N together), `interrupt` (fade out the current one).
- **Limits:** global, per-sound, per-user and per-user-per-sound cooldowns, plus a cap of sounds per minute. The broadcaster is exempt.
- **Kill switches:** global (stops what is playing, empties the queue, refuses new sounds until resumed) and per user (mute). Both audited, both available as M2 sub-actions.
- **Costs:** a sound with a cost is charged through the ledger and **refunded** if it never plays (kill switch, no overlay connected, restart).
- **Delivery:** the same effects overlay channel (Interactive GIF & Sound Browser Source), with the soundboard volume on top of the effects mixer. The overlay's ack frees the lane; a safety timeout covers a lost ack. No overlay change was needed.

### 1.4 Web soundboard (off by default, D-42)

- Starts only when **both** `remote.enabled` and an explicit `remote.publicUrl` are set (https; http only for `localhost` / `.local`; no credentials in the URL). Otherwise every route answers 404.
- Per-viewer links: 32 random bytes, **only the SHA-256 is stored**, shown once. The token is in the URL fragment (`/sb/#<token>`), so it never reaches server logs or `Referer`; the page sends it as a bearer header.
- Each link has an expiry (at most 30 days), an optional maximum number of plays, an optional list of allowed sounds, an optional viewer binding (for costs), and can be revoked.
- Separate routes: `/sb/` (static page with a strict CSP) and `/api/sb/v1/{sounds,play}`. **No route under `/api/v1`, no session cookie and no admin data is reachable with a token.**
- Rate limits: per link (6 plays/min by default) and per IP (30 plays/min, 60 reads/min). Every play goes through the same checks and the same lane as any other.
  - **Behind a tunnel or reverse proxy** every request may come from the proxy's address. Unless the proxy is listed in the existing `TRUST_PROXY` setting, the per-IP limit then becomes one limit shared by all viewers (§ 8).
- **Changed during the verification:** a refused play (cooldown, kill switch, sound not allowed) used to consume one of the link's plays. It is now given back (commit `7b23725`).

### 1.5 Integrations (each independent and switchable off)

| Integration | How | Off when |
|---|---|---|
| **M2 automations** | Sub-actions `community.add_points`, `add_xp`, `get_profile`, `leaderboard`, `buy`, `giveaway_enter`, `poll_vote`, `game`; `soundboard.play`, `play_pack`, `kill`, `mute_user`. Triggers `community_level_up`, `community_badge`, `community_quest_completed`, `community_redemption`, `community_giveaway_winner`, `community_poll_closed`, `soundboard_played` | the module is off: its sub-actions are marked unavailable (a run fails with a clear message) and the catalog lists them as unavailable |
| **Chat commands** | `!points`, `!level`, `!top`, `!buy`, `!join`, `!vote`, `!dice`, `!roulette`, `!sound`, `!soundpack`: installed on request as ordinary M2 commands, **disabled**, once (a second install skips them) | each command is disabled until the owner enables it; cooldowns, roles and replies stay editable |
| **M3 moderation** | a `blocked` user earns nothing, can't buy, can't play sounds | — |
| **Twitch channel points** | a sound can be bound to an **existing** reward (id or title) through the existing reward trigger. The sound plays without charging virtual points (already paid with channel points). Optional: mark the redemption FULFILLED or CANCELED, only for rewards StreamForge created | the binding is per sound and can be deleted like any action |
| **Overlay / OBS** | the effects Browser Source page, already used since 0.2.0 | the soundboard module is off |
| **Community ↔ Soundboard** | a played sound publishes `soundboard_played`; Community counts it for badges and quests | either module off |
| **Dashboard** | pages `/community` and `/soundboard`, live updates over the admin WebSocket | hidden while the module is off |

### 1.6 Permissions

| Capability | owner | admin | moderator |
|---|---|---|---|
| `community:read` (profiles, leaderboards, ledger, shop queue) | ✓ | ✓ | ✓ |
| `community:operate` (fulfil/refund redemptions, polls, giveaways) | ✓ | ✓ | ✓ |
| `community:write` (rules, items, badges, quests, games, commands) | ✓ | ✓ | — |
| `community:adjust` (manual credit/debit, reversal, reset) | ✓ | ✓ | — |
| `soundboard:read` | ✓ | ✓ | ✓ |
| `soundboard:control` (play, stop, kill switch, mute) | ✓ | ✓ | ✓ |
| `soundboard:write` (rules, upload, import, delete, commands, rewards) | ✓ | ✓ | — |
| `soundboard:remote` (web soundboard and its links) | ✓ | ✓ | — |

The existing test that every route has a capability covers the new routes.

### 1.7 Dashboard

- **Community:** overview and statistics, settings (earning, levels, games), profiles with ledger and adjustments, leaderboards, badges, quests, shop and redemption queue, giveaways, polls, ledger with reversal.
- **Soundboard:** buttons per sound, now-playing and queue, kill switch and stop, per-sound rules, upload and pack import/export, muted users, Twitch reward binding, web soundboard settings and links.

## 2. Requirements of the go-ahead

### 2.1 Community & Loyalty

| Requirement | Result | Type | Where |
|---|---|---|---|
| Points, XP and levels, badges and achievements | ✅ | automatic | § 1.2, § 6.1 |
| Daily, weekly and custom quests | ✅ periods, reward once, rollover | automatic | § 6.1 |
| Participation and chat rewards | ✅ chat with anti-farming, fixed event bonuses | automatic, simulated chat | § 6.1 |
| Loyalty shop | ✅ stock, limits, levels, roles, cooldown; automatic, sound or manual fulfilment; refunds | automatic | § 6.1 |
| Leaderboards, statistics, transaction history | ✅ the ledger is the history | automatic | § 6.1 |
| Giveaways, polls and interactive games | ✅ giveaways, polls, dice, roulette. **Not done:** quiz, trivia, challenges and team battles listed in the roadmap row for M4 (§ 8) | automatic | § 1.2, § 8 |
| Configurable balance | ✅ every amount, cap, curve and limit is a setting | automatic | § 6.1 |
| Anti-farming, anti-spam, anti-abuse | ✅ interval, length, repeats, commands, bots, exclusions, blocked users, daily cap; game limits | automatic | § 6.1 |
| No double award | ✅ idempotency keys; re-delivery of the same event earns nothing | automatic | § 6.1 |
| Atomic transactions | ✅ one SQLite transaction per operation; 200 parallel debits against a balance for 50 → exactly 50 | automatic | § 6.1 |
| Limits and cooldowns | ✅ shop, games, giveaways, commands | automatic | § 6.1 |
| Audited corrections | ✅ reason required, reversal row, audit with actor | automatic | § 6.1 |
| No data loss across restarts and updates | ✅ restart test; upgrade from 0.2.0 on umbrelOS with points; rollback loses M4 data as expected (§ 5.3) | automatic, real | § 5, § 6.1 |
| Virtual points only; games without money | ✅ no purchase, cash-out, deposit or withdrawal anywhere; no bonus proportional to money; games off by default | design + automatic | § 1.2 |

### 2.2 Soundboard

| Requirement | Result | Type | Where |
|---|---|---|---|
| Library, original and importable packs, local upload | ✅ built-in synth pack, ZIP import/export, upload. **No new original sound pack was produced in M4**: the library ships only the synth pack from 0.2.0 | automatic | § 1.3 |
| Chat commands | ✅ `!sound`, `!soundpack` | automatic, simulated chat | § 6.1 |
| Twitch channel points where supported | ✅ binding to an existing reward, **simulated redemption only** | automatic, simulated | § 6.1, § 8 |
| Dashboard buttons; optional viewer web soundboard | ✅ | automatic + manual | § 1.4, § 7 |
| Per-sound volume and mixer; priority and queues | ✅ per-sound and soundboard volume over the effects mixer; lane with priority | automatic | § 6.1 |
| Per-user, per-sound and global cooldowns | ✅ plus per-user-per-sound and per minute | automatic | § 6.1 |
| Duration and size limits; overlap handling | ✅ measured duration; queue, overlap, interrupt | automatic | § 6.1 |
| Global and per-user kill switch | ✅ | automatic + manual | § 6.1, § 7 |
| Overlay and OBS Browser Source | ✅ effects Browser Source page in a real browser. **Not in a real OBS** | manual | § 7, § 8 |
| Reuse the Queue Manager, no second queue system | ✅ lane `soundboard` | automatic | § 6.1 |
| Web soundboard: off by default; only with an explicit public URL; no dashboard, admin API or credentials; authentication, rate limits, specific permissions | ✅ | automatic | § 1.4, § 6.1 |

### 2.3 Non-negotiable requirements

| Requirement | Result | Type | Where |
|---|---|---|---|
| No mandatory cloud dependency | ✅ everything is local; the web soundboard needs a tunnel only if the owner wants it | design | § 1.4 |
| Disabled modules are not loaded | ✅ no route, no subscriber, no lane, no scheduler task; tables exist and are empty | automatic | § 6.1 |
| No idle timers or connections | ✅ the only scheduler tasks are timed polls and giveaways while open | automatic | § 6.1 |
| Spam, flood and abuse protection | ✅ § 2.1 and § 2.2 | automatic | § 6.1 |
| Strict audio validation; no path traversal or malicious files; no execution | ✅ magic bytes, measured duration, renamed executable refused, ZIP Slip refused, assets by generated id | automatic | § 6.1 |
| Granular permissions | ✅ 8 new capabilities | automatic | § 1.6 |
| Audit of admin operations and transactions | ✅ every setting, correction, refund, draw, kill switch, upload, import, token; every transaction is in the ledger | automatic | § 6.1 |
| Protected configuration and credentials | ✅ no new secrets; web links stored as hashes only | automatic | § 1.4 |
| AMD64 and ARM64, Node 26, SQLite WAL | ✅ | automatic, real | § 4, § 6 |
| Low resource use | measured: see § 4. **Two of my own targets are missed** (§ 4.3) | real | § 4 |

## 3. What was checked at the end

| # | Check | Result | Type | Where |
|---|---|---|---|---|
| 1 | Complete CI on AMD64 and ARM64 on the final commit | ✅ `7b23725`: run 46697256179, all 6 jobs, **321 tests** on Node 26.13.1 and on 26.0.0. Docker images built for amd64 and arm64, **not published** | automatic, native amd64 and arm64 runners | § 6.2 |
| 2 | Performance comparison 0.2.0 / M1 / M2 / M3 / M4 on the same machine | ✅ amd64 and arm64, 5 rounds (run 46697257036). **Against M3:** idle RAM +0.4% / +0.6%; latency, bursts and automation within ±1%. Nothing lost or duplicated. The automation gap against 0.2.0 already reported in M3 is still there (−6.1% / −4.1%) | real (processes on the CI runner) | § 4.1 |
| 3 | Community and Soundboard benchmark | ✅ runs, nothing lost, ledger consistent (22,000 rows per 10,000 messages). **Two of my own targets are missed:** the p99 per chat message is 2.3–13.5 ms on CI and 1.6 ms on the Mac, against a target of 0.1 ms; idle RAM with both modules on is +1.4 to +4.7 MB (§ 4.3) | automatic, real engine and real SQLite; platform simulated | § 4.2 |
| 4 | umbrelOS upgrade, restart and rollback on both architectures, with M4 data | ✅ amd64 and arm64 (run 46697263657, `from_version` 0.2.0): 7 migrations, integrity ok, 0.2.0 points identical with `SUM = balance`, M4 modules off after the upgrade, M4 data kept after a restart, 0.2.0 refuses the migrated database without changing it, the rollback to the pre-migration copy works. M4 data is lost on rollback, as expected. **The candidate is a local build, not a release** (§ 5.1) | real (umbrelOS 2.0.2 in a container) | § 5 |
| 5 | Report separating automatic tests, simulations, real APIs and manual checks | this document. **No real API was called** | — | § 8 |

**Changes made during the verification:**
- **Test added for the Twitch reward binding** (commit `ecc637e`). The route had no automatic test. The test binds a sound to a reward, publishes a simulated redemption for another reward (nothing plays) and for the bound one (it plays once, with no virtual points charged). With the charge turned on in the code the test fails (checked by hand).
- **Web soundboard plays given back on refusal** (commit `7b23725`), with tests for link expiry, the maximum number of plays and the 30-day cap (D-44). The existing test's name promised expiry but did not check it. With the fix removed the test fails (checked by hand).
- **Benchmark procedure** (commit `86e8468`): the idle RAM of "modules off" and "modules on" is now measured with the same start procedure; before, only the "on" case restarted, which was unfair.
- **A dispatch error of mine:** the first umbrelOS run of the verification (`d60dba9`) failed on both architectures because I started it without `from_version=0.2.0`, so it expected 0.1.0 installed. It was not a code failure. The runs reported here have `from_version` 0.2.0.

## 4. Performance

All the CI measurements below were taken on the final commit `7b23725`. A previous complete run on `86e8468` (same application code except the web soundboard play route) is kept to show how much the runners vary. The Mac measurements were taken on the sources of `86e8468`: `7b23725` changes only the web soundboard play route, which they don't exercise.

### 4.1 Five-way comparison: 0.2.0, M1, M2, M3, M4 (real processes on the CI runner)

Workflow `perf-compare.yml`, run [46697257036](https://github.com/MichaelPiu/StreamForge/actions/runs/46697257036): **✅ amd64 and ✅ arm64**.
- **Builds compared:** five builds on the same native runner with the same scripts: 0.2.0 (tag `v0.2.0`), M1 (`e25fdc1`), M2 (`2ac8ce9`), M3 (`b500740`) and M4 (`7b23725`).
- **Method:** 5 rounds per build, in an order rotated each round. Median, with min–max in the full tables.
- **Community and Soundboard are off** in these measurements, which is the default after an upgrade. Their own cost is in § 4.2.
- **Full tables:** [m4-five-way-linux-amd64.md](measurements/m4-five-way-linux-amd64.md), [m4-five-way-linux-arm64.md](measurements/m4-five-way-linux-arm64.md). Previous run on `86e8468`: [amd64](measurements/m4-five-way-86e8468-linux-amd64.md), [arm64](measurements/m4-five-way-86e8468-linux-arm64.md).

| Measure (median of 5) | amd64: 0.2.0 / M1 / M2 / M3 / M4 | arm64: 0.2.0 / M1 / M2 / M3 / M4 | M4 vs M3 | M4 vs 0.2.0 |
|---|---|---|---|---|
| Idle RAM, RSS (MB) | 142 / 154 / 153 / 156 / 156 | 145 / 151 / 151 / 152 / 153 | +0.4% / +0.6% | +10.3%¹ / +5.7% |
| Idle CPU (%) | 0.4 / 0.2 / 0.2 / 0.2 / 0.2 | 0.1 / 0.1 / 0.1 / 0.1 / 0.1 | same | at the resolution of the measure |
| Latency at 20 events/s, p50 · p95 (ms) | 2.6 / 2.6 / 2.7 / 2.7 / 2.6 · 3.4 / 3.5 / 3.4 / 3.4 / 3.4 | 2.2 / 2.3 / 2.3 / 2.4 / 2.4 · 3.0 / 3.3 / 3.4 / 3.2 / 3.1 | same | same / +0.1–0.2 ms |
| Burst of 1,000: events/s | 1,756 / 1,675 / 1,728 / 1,703 / 1,703 | 734 / 722 / 728 / 719 / 726 | 0.0% / +1.0% | −3.0% / −1.1% |
| Burst of 5,000: events/s | 2,012 / 1,982 / 1,988 / 1,986 / 1,988 | 770 / 778 / 767 / 755 / 755 | +0.1% / 0.0% | −1.2% / −1.9% |
| Recovery of 1,000 missed events (ms) | 16 / 16 / 18 / 17 / 18 | 28 / 27 / 26 / 28 / 26 | same | same |
| Automation: runs/s (1,000 runs of 106 steps) | 797 / 762 / 749 / 752 / 749 | 404 / 398 / 387 / 391 / 388 | −0.5% / −0.7% | **−6.1% / −4.1%** |
| Automation: peak RAM under load (MB) | 187 / 192 / 192 / 195 / 196 | 185 / 189 / 190 / 193 / 193 | +0.3% / 0.0% | +4.8% / +4.2% |
| Events or runs lost, failed or duplicated | none | none | — | — |

¹ The 0.2.0 median on amd64 is low in this run (142 MB, range 141–150). In the run on `86e8468` it was 148 MB and M4 was +5.5% against it. Against M3 both runs agree: +0.4–0.6%.

**How I read it:**
- **With its modules off, M4 is about 1 MB above M3 at rest.** I did not break that MB down. Everything else against 0.2.0 was already there in M1–M3.
- **Latency, bursts and recovery:** the same as M3.
- **Automation throughput:** the same as M3. It is still 4–6% below 0.2.0, as reported in M3, and still without an isolated cause. In the earlier run on `86e8468` the amd64 runner had a different CPU (Xeon 6973P-C instead of 6975P-C) and there M4 was −0.3% against 0.2.0: the runners vary by a few percent from run to run.
- **The automation benchmark has no command with a cost in points**, so it doesn't measure the extra ledger insert of a paid command. The closest measure is the shop purchase in § 4.2.

### 4.2 Community and Soundboard benchmark

**Method:** `measure-community.mjs`, with the real engines and real SQLite in WAL mode; chat is simulated.
- 10,000 chat messages from 2,000 users, one every 20 ms of simulated time, with 10 badges and 10 quests configured. Each message goes through the durable subscriber: anti-farming, points, XP, level, badges, quests.
- Then shop purchases, dice games, and soundboard plays (checks, lane, delivery to a simulated overlay, ack).
- Idle: the compiled server started with the two modules off, then on, **with the same procedure** for both; RSS, heap and CPU over 30 s (20 s on the Mac).
- 5 rounds on CI, 3 on the Mac; the median is reported.
- Raw tables: § 4.1 files (CI) and [m4-community-macos-arm64.md](measurements/m4-community-macos-arm64.md) (Mac).

| Operation: p50 / p99 (ms) | CI amd64, `7b23725` · `86e8468` | CI arm64, `7b23725` · `86e8468` | Mac (M2 Pro) |
|---|---|---|---|
| Chat message → points, XP, badges, quests | 0.120 / **2.29** · 0.110 / **9.87** | 0.253 / **13.48** · 0.247 / **8.73** | 0.155 / **1.57** |
| Shop purchase | 0.069 / **14.41** · 0.064 / **10.13** | 0.144 / **12.87** · 0.143 / **8.89** | 0.092 / **1.31** |
| Dice game | 0.033 / 0.27 · 0.029 / 0.42 | 0.055 / 0.40 · 0.057 / 0.35 | 0.045 / 0.17 |
| Soundboard play: checks + delivery + ack | 0.074 / 0.18 · 0.068 / 0.18 | 0.147 / 0.33 · 0.144 / 0.30 | 0.085 / 0.13 |
| Chat messages per second (engine alone) | 6,447 · 3,807 | 2,430 · 2,885 | 6,418 |

- **Ledger:** 22,000 rows per 10,000 messages (points and XP, plus quest rewards); `SUM = balance` in every round on every machine.
- **Dice and soundboard** have no tail: they write little (one ledger row, or one play row).

| Idle, compiled server (median) | Modules off (default) | Modules on | Difference |
|---|---|---|---|
| CI amd64: RSS / heap (MB) | 139.3 / 26.3 | 140.7 / 27.3 | **+1.4 / +1.0** |
| CI arm64: RSS / heap (MB) | 134.7 / 26.1 | 137.4 / 27.1 | **+2.7 / +1.0** |
| Mac: RSS / heap (MB) | 173.9 / 27.0 | 178.6 / 28.0 | **+4.7 / +1.0** |
| CPU at rest (%) | 0.2 · 0.2 · 0.4 | 0.2 · 0.2 · 0.4 | none |

The idle RSS here is lower than in § 4.1 because it comes from a different script with its own start options (for example `--max-old-space-size=192`). Compare the columns of one table, not values across tables.

### 4.3 Targets I set in M4_ARCHITECTURE.md § 5: two are missed

| Target | Result | Status |
|---|---|---|
| Module off: 0 RAM, 0 CPU | not imported; no timer, no subscriber, no lane (§ 6.1). M4 with the modules off is +1 MB over M3 (§ 4.1) | ✅ |
| Module on, idle: no timer | no scheduler task unless a timed poll or giveaway is open; CPU unchanged | ✅ |
| Module on, idle: **< +2 MB per module** | both modules together: RSS +1.4 MB (amd64), +2.7 MB (arm64), **+4.7 MB (Mac)**; heap +1.0 MB everywhere | ✅ on CI (under 2 MB per module); **❌ on the Mac by RSS** (+2.35 MB per module on average). The Mac's "on" range is wide (164–179 MB) |
| **Community < 0.1 ms per chat message at p99 on CI** | p99 **2.3–13.5 ms** on CI, 1.6 ms on the Mac. Even the p50 (0.12–0.25 ms) is above 0.1 ms | **❌ missed** |

**Why the p99 is high, and how much it matters:**
- **Cause (checked on the Mac):** the tail comes from SQLite's WAL checkpoint, which runs synchronously inside the transaction that crosses the threshold (1,000 pages). With auto-checkpoint turned off in the benchmark only, the Mac's p99 drops from 1.6–1.7 to 0.46–0.65 ms per message, and from 1.4 to 0.24–0.32 ms per purchase. Dice and soundboard, which write little, have no such tail.
- **On the CI runners** the tail is 2–14 ms and varies a lot between runs of the same code (amd64 chat p99: 9.9 ms on `86e8468`, 2.3 ms on `7b23725`). That fits a disk-bound checkpoint. **I did not run the experiment on the runners**, so there it is the likely cause, not a proven one.
- **The checkpoint is a core database setting, shared by the whole app** (Event Bus, automation, moderation). M4 makes it happen more often because every earning message writes. I did not change it in M4: changing it affects every module and belongs to a whole-app decision (**Q4**).
- **Practical cost:** at 50 chat messages per second the average engine time is 0.8–2.1% of one core (from the messages per second above). About one message in a hundred waits a few ms longer, and during that time the process does nothing else (one event loop). The latency at 20 events/s in § 4.1 is measured with Community off, so it does not include this.
- **Real Mac Pro:** not measured; its disk decides the size of the tail.

## 5. Upgrade and rollback

### 5.1 umbrelOS, both architectures (real: umbrelOS 2.0.2 in a container on native CI runners)

Workflow `umbrel-update.yml`, run [46697263657](https://github.com/MichaelPiu/StreamForge/actions/runs/46697263657) on `7b23725`, `from_version` 0.2.0: **✅ amd64 and ✅ arm64**. (Also ✅ on `86e8468`, run 46661873084.)

- **Candidate: the image built from `7b23725` inside the job**, served by a registry on the runner (`localhost:5555`). Nothing was pushed to GHCR.
- **It is labelled `0.2.0` locally, but it is not the real 0.2.0.** The label only comes from `package.json`, which stays at 0.2.0 because there is no intermediate release.
  - candidate amd64: `sha256:e1cacb70a7d9e19a2e3feb217c0c5b131c486578d88a015368085d7799895784`;
  - candidate arm64: `sha256:41e92a4bca9edb94dd8cf2f8ff5e4db4fdcbe87a41170b18139e3d0f7809268a`;
  - real 0.2.0 on GHCR, used in the rollback phases: index `ghcr.io/michaelpiu/streamforge:0.2.0@sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`.
- **Starting point:** 0.2.0 installed from the public Community App Store, which was only read, not changed.

| Phase | amd64 | arm64 | What is checked |
|---|---|---|---|
| Data written with 0.2.0 | ✅ | ✅ | 2 actions with triggers and nested branches, a paused queue with 3 pending runs, a global and a counter, overlay state, **points for two viewers** |
| Upgrade through umbreld | ✅ 11 s | ✅ 10 s | The running image is the candidate, for the right architecture |
| **Migrations** | ✅ | ✅ | **7 new ones applied, none lost:** `automation/0003_priority_trace`, `automation/0004_versions_drafts_templates`, `automation/0005_points_ledger`, `community/0001_init`, `core/0010_module_settings`, `moderation/0001_init`, `soundboard/0001_init`. `PRAGMA integrity_check`: ok |
| 0.2.0 data after the upgrade | ✅ | ✅ | Actions, triggers, global, counter unchanged; pending runs complete. **Points: identical balances, 2 opening rows in the ledger, `SUM = balance`** |
| M2 and M3 data on the candidate | ✅ | ✅ | As in M3: versions, draft, macro, template; moderation in observe with no rule; an M3 rule and a blocked user |
| **M4 after the upgrade** | ✅ | ✅ | **Community and Soundboard off** (nothing changes until the owner turns them on). Turned on through the API (in-process restart) |
| **M4 data created** | ✅ | ✅ | A badge, a quest, a shop item, a giveaway with a paid entry, a correction with a reason, an uploaded sound (0.5 s WAV) |
| Smoke test, and the same through the Umbrel gateway | ✅ | ✅ | Login, overlay over WebSocket, event delivered, external APIs protected |
| **Restart of the app** | ✅ | ✅ | **M4 modules still on; badge, quest, item, giveaway with its entry, balances and ledger consistent, uploaded sound present.** M2 and M3 data too |
| Rollback step 1: 0.2.0 on the migrated database | ✅ | ✅ | 0.2.0 **refuses to start** ("versione più recente", ADR-033). **It doesn't touch the database:** same logical fingerprint before and after (95 objects, 222 rows) |
| Rollback step 2: copy made before the migration (ROLLBACK.md, point B) | ✅ | ✅ | 0.2.0 starts with the same migrations and data as before the upgrade; **points as before the upgrade** |

The same job of `perf-compare.yml` also runs the upgrade and rollback with local processes (`upgrade-local.mjs`, the same checks without umbrelOS): ✅ on both architectures.

### 5.2 What this does not cover

- **Real hardware: not done.** The Mac Pro test of 0.2.0 still waits for the step 1 output. M4 on the Mac Pro comes after it.
- **The real Community App Store: not done.** The store was not changed; an update through it happens only with the release (R1–R5 open).
- **umbrelOS version:** only 2.0.2 in a container.

### 5.3 What a rollback does to M4 data (expected limit, see R1/R2)

The rollback restores the **copy made before the migration**. Everything created after the upgrade is lost, and the test checks it:
- the ledger, and **every change of points after the upgrade** (balances return to their pre-upgrade values);
- profiles, XP, levels, badges, quests, shop, redemptions, giveaways, polls;
- soundboard rules, uploaded sounds, web soundboard links.

There is no export for Community or Soundboard data yet. This adds to R1/R2 in the release backlog, which **stay open**.

## 6. Tests and CI

### 6.1 Automatic tests

**Totals:**
- **321 tests (vitest)**, all green on macOS and in CI (§ 6.2).
- At M3 there were 271, so M4 adds 50:
  - `m4-ledger.test.ts`: 8;
  - `m4-community.test.ts`: 21;
  - `m4-soundboard.test.ts`: 13;
  - `m4-integration.test.ts`: 8.
- **Updated existing tests:**
  - `automation.test.ts`: the catalog lists `community.` and `soundboard.` as unavailable when the modules are off;
  - `automation-effects.test.ts` (shared): `community.get_profile` and `community.leaderboard` have no side effect.

| Area | Tests | Type |
|---|---|---|
| **Ledger** | Migration of 0.2.0–M3 balances with `SUM = balance`. Same key twice → one row, one debit. **200 parallel debits** against a balance for 50 → exactly 50, never below zero. Atomic transfer (both rows or none). Reversal once, never of an opening row, never below zero. Reset traced. Invalid values refused with no write. Through the API: adjustment with reason, history, verify, reversal and reset audited | automatic |
| **Earning** | Interval, length, repeats, commands, bots, exclusions, blocked users, test events. Daily cap, reset the next day. **Re-delivery of the same event earns nothing.** Fixed bonuses; bits and donations 0 | automatic |
| **XP, levels, badges, quests** | Curve and derived levels; ISO day and week keys. Level-up published once, badge once. Daily quest paid once, new period the next day. Custom quest counts only inside its dates | automatic |
| **Shop** | Insufficient points, level, roles, limit, cooldown, out of stock: no charge. **Concurrent purchases** respect stock and balance exactly. Idempotency, traced refund, automatic fulfilment, refund when fulfilment fails | automatic |
| **Giveaways and polls** | Entry once, paid entry, draw only among entrants, re-roll, cancel with refund. Weighted draw by tickets over 10,000 draws. One vote per user, valid option, close with results | automatic |
| **Games** | Off by default. Dice and roulette: bets, payouts, limits, cooldown, daily loss cap. Roulette distribution over 10,000 rounds with a seeded generator (single green 0) | automatic |
| **Audio validation** | Duration measured for WAV, MP3, Ogg Opus and M4A. Refused: non-audio, renamed executable, corrupt, too large, too long | automatic |
| **Soundboard engine** | Uses the shared lane; queue one at a time with priority order; overlap up to N; interrupt. Global, per-sound, per-user and per-minute cooldowns; broadcaster exempt. Cost charged, refunded when the sound doesn't play (kill switch, no overlay, restart). After a restart queued sounds are closed and refunded. Muted or blocked user, restricted sound, full queue | automatic |
| **Soundboard API** | Upload (valid accepted with its duration, executable and long files refused). Packs all-or-nothing, ZIP Slip refused, export and reimport. Kill switch and mute with audit | automatic |
| **Web soundboard** | Off by default (404). Public URL required (https, no credentials). Token stored only as a hash and never returned again. Only sounds allowed for the web and for that link. No token / wrong token → 401. **The token opens nothing under `/api/v1`.** Per-link rate limit (429). Maximum plays (403), a refused play doesn't consume one. Expired link (401), revoked link (401), more than 30 days refused. Off again → 404 | automatic |
| **Integration** | Command cost charged once on re-delivery (the M2 bug). Modules off: no routes, no subscriber, no lane, no scheduler task, tables present, sub-actions unavailable, 0.2.0 points still work. Default commands installed disabled, once. Chat → `!buy`, `!sound` (cooldown and mute applied), `!join`, `!vote` through the Event Bus. `soundboard_played` → Community quest. **Twitch reward bound to a sound (simulated redemption).** Moderator permissions. Restart keeps balances, profiles, redemptions and the ledger | automatic, simulated chat and Twitch |
| **Permissions** | A moderator plays and stops sounds, runs giveaways and polls, fulfils redemptions; cannot adjust balances, reverse, configure, upload or create links | automatic |

### 6.2 CI

Workflow `ci.yml` (manual dispatch on the branch, native runners):

| Job | `86e8468` (run [46661767920](https://github.com/MichaelPiu/StreamForge/actions/runs/46661767920)) | **`7b23725`** (run [46697256179](https://github.com/MichaelPiu/StreamForge/actions/runs/46697256179)) |
|---|---|---|
| Lint, typecheck, test, build (Node 26.13.1) | ✅ 320 tests | ✅ 321 tests |
| Test on Node 26.0.0 (minimum version) | ✅ 320 tests | ✅ 321 tests |
| Docker amd64 (build and start, **not published**) | ✅ | ✅ |
| Docker arm64 (build and start, **not published**) | ✅ | ✅ |
| Performance amd64 (informative) | ✅ | ✅ |
| Performance arm64 (informative) | ✅ | ✅ |

- The CI run on `ecc637e` (tests only) was cancelled when `7b23725` was pushed; `7b23725` contains it.
- The test count is 321 on both commits after `86e8468`: `ecc637e` adds one test, and `7b23725` extends an existing one.

### 6.3 Scripts

- **New:**
  - `measure-community.mjs`: real engines, real SQLite WAL, simulated chat; plus idle RAM and CPU of the compiled server with the modules off and on, same start procedure;
  - `community-table.mjs`: tables with medians.
- **Updated:**
  - `upgrade-check.mjs`: 0.2.0 points through upgrade, M4 data (badge, quest, item, paid giveaway entry, correction, uploaded sound), restart and rollback;
  - `perf-compare.yml`: five-way comparison 0.2.0 / M1 / M2 / M3 / commit, plus the Community benchmark.

## 7. Checks in the browser (manual, on the local development instance)

| Check | Result |
|---|---|
| Community pages: overview, settings, profiles and ledger, badges, quests, shop, giveaways, polls | ✅ render and save |
| Soundboard page: buttons, rules, upload, kill switch | ✅ |
| A sound played from the dashboard into the **effects Browser Source page opened in the in-app browser** | ✅ played and acknowledged ("done") |
| Kill switch | ✅ the page shows the notice; new sounds refused |
| A sound with no overlay connected | ✅ dropped, as designed |
| **Real OBS** | **not done** |

The fix in `7b23725` touches only the web soundboard route, not the dashboard. The manual checks were done before it and were not repeated.

## 8. Real integrations, limits and tests not run

| Item | Status | Who runs it / how |
|---|---|---|
| **Twitch channel points bound to sounds, for real** | **not done.** Only simulated redemptions on the Event Bus | Owner: bind a sound to a reward on a channel with channel points (Affiliate or Partner), redeem it, check that it plays and, for rewards created by StreamForge, the redemption status |
| **Chat earning on a real live stream** | **not done.** Only simulated chat events | Owner: turn Community on, watch the ledger during a stream, tune the anti-farming settings |
| **Web soundboard through a tunnel** | **not done.** Only local HTTP tests | Owner: configure a tunnel or reverse proxy, set the public URL, open a link from another network |
| **Audio in a real OBS** | **not done.** Only the Browser Source page in a browser | Owner: the effects Browser Source in OBS, with the soundboard volume and the kill switch |
| **umbrelOS on the real Mac Pro** | **not done**; the 0.2.0 hardware test still waits for the step 1 output | Owner, docs/MACPRO_REAL_HARDWARE_TEST.md |
| **Update through the Community App Store** | not done: only with the 0.3.0 release (R1–R5 open). The store has not been touched | release |
| Performance on the real Mac Pro | **not measured.** Only the development Mac (M2 Pro) and the CI runners | Owner, after the 0.2.0 hardware test |
| **Quiz, trivia, challenges, team battles** | **not implemented.** They are in the roadmap row for M4; the owner's M4 request names polls and interactive games, and M4 delivers polls, giveaways, dice and roulette | owner's decision: later milestone or drop |
| **Ducking** | **not implemented.** In the roadmap row for M4. The soundboard has fade and the overlap policies, but it does not lower other audio (OBS audio is outside StreamForge) | owner's decision |
| **New original sound packs** | not produced: the library ships the 0.2.0 synth pack; packs can be imported | owner's decision |
| Soundboard cooldowns across a restart | kept in memory: a restart clears them (the per-user cooldown of a viewer starts over) | documented; acceptable for seconds-long cooldowns |
| Queued sounds when the soundboard is turned off | the module restarts without them; their rows stay "queued" and are closed and refunded the next time the soundboard starts. If it is never turned on again, the cost stays charged | documented; a later fix if the owner wants it |
| Web soundboard per-IP limit behind a tunnel | without `TRUST_PROXY` set to the proxy, all viewers share the per-IP limit (30 plays/min) because they all appear to come from the proxy. The per-link limit still works | Owner, when configuring the tunnel; to document in the web soundboard guide |
| Latency tail from WAL checkpoints | § 4.3 | owner's decision (Q4) |
| Rollback with M4 data | lost on rollback (§ 5.3); R1/R2 open | release backlog |
| Browser E2E | not done (R5, open) | — |

### 8.1 Real integrations still to verify

**None of these has been tested for real.**
1. **Twitch channel points → soundboard** on a real channel (Affiliate or Partner).
2. **Chat earning** on a real live stream, with the anti-farming settings.
3. **Web soundboard** through the owner's tunnel or reverse proxy, opened from another network.
4. **Audio in a real OBS**, with the soundboard volume, the overlap policy and the kill switch.
5. **umbrelOS on the real Mac Pro**: first the pending 0.2.0 hardware test; then the upgrade, restart and rollback with M4 data; then `measure-community.mjs`.
6. **Update through the Community App Store**: only with the 0.3.0 release.

**Owner's decisions (2026-12-01, D-45).** Q1 approved: keep the whole ledger and transaction history. Q2 approved: 0.2.0 points give no retroactive XP. Q3 approved: transfers only through M2 automations, with permissions, limits and audit. Q4 deferred to M8: no global WAL change now; any later optimisation measured on the whole app. Q5: do not drop; quiz, trivia, challenges, team battles, ducking and extra original sound packs stay in the backlog, not implemented, and M4 is not extended. The questions as they were asked:
- **Q1:** ledger retention. Proposal: keep everything for now (about 2.2 rows per earning chat message in the benchmark). Optional pruning with a summary row in M8.
- **Q2:** do 0.2.0 points count for XP? Done as proposed: no. XP starts at 0; balances are kept.
- **Q3:** viewer-to-viewer transfer. Done as proposed: only through an M2 action (`points.transfer`), now atomic and in the ledger.
- **Q4 (new):** the latency tail from SQLite WAL checkpoints (§ 4.3). Proposal: leave the core database settings as they are in M4, and evaluate a checkpoint outside the hot path in M8 for the whole app.
- **Q5 (new):** quiz, trivia, challenges, team battles and ducking (§ 8): later milestone or drop.

## 9. Commits

| Commit | Content |
|---|---|
| `d27f8e6` | M4 architecture |
| `776dd3d` | Points ledger (core): append-only, idempotent, reversals; idempotent command cost |
| `b0948aa` | Community module (off by default) |
| `d609562` | Soundboard module (off by default) |
| `5f9fc5e` | Default chat commands (disabled), Twitch reward binding for sounds, integration tests |
| `3336430` | Dashboard pages Community and Soundboard |
| `d60dba9` | Benchmarks, five-way comparison, upgrade check with M4 data |
| `86e8468` | Same start procedure for idle RAM with the modules off and on |
| `ecc637e` | Test for the Twitch reward binding (tests only) |
| `7b23725` | **Final commit:** web soundboard plays given back on refusal; tests for expiry and maximum plays |

**I'm stopping here** and waiting for the owner's review and approval of this report. M5 does not start on its own.
