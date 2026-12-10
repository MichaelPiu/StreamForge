# M4: Community & Soundboard (architecture and test plan)

> **Branch:** `milestone/platform-expansion`, started from `cf7b746` (M3 approved and closed; verified code `b500740`, report `87b4631`).
> - Nothing gets published: no GHCR image, no Umbrel Community Store change, no intermediate release.
> - 0.2.0 stays the rollback point. The only release is 0.3.0.
> - R1–R5 and the unverified M3 integrations stay open in the 0.3.0 backlog. M4 does not close any of them.
> - M5 does not start without the owner's explicit approval.

**Points are virtual only.** They cannot be bought, sold, cashed out, deposited, withdrawn or exchanged for anything of monetary value. Dice and roulette exist only as entertainment with these virtual points.

A statement about an external API cites the official page. One marked **(to verify)** is not confirmed and must not be relied on.

---

## 1. What already exists and is reused

The analysis started from the code on the branch (commit `cf7b746`), not from the roadmap.

| Area | Where | What it already does | Reuse in M4 |
|---|---|---|---|
| **Internal points (since 0.2.0)** | `automation/store.ts` (`automation_points`), `automation/core-subactions.ts`, `automation/commands.ts`, `GET/POST /api/v1/automation/points` | one balance per `platform:login`; sub-actions `points.add/get/transfer/leaderboard/award_active`; command cost in points; overlay leaderboard widget reads the table | **the same balance becomes the materialised balance of a new ledger** (§3.3). No second points system. |
| Event Bus | `core/events/bus.ts` | persistent log, dedup on `(platform,type,sourceId)`, durable subscribers with at-least-once delivery and retry | community earns points through one **durable** subscriber; idempotency keys make re-delivery harmless |
| Automation engine (M2) | `modules/automation/*` | triggers on any bus event, sub-actions registered by modules, `markUnavailable` for modules that are off, commands with roles/cooldowns/limits | community and soundboard register sub-actions and publish events; chat commands (`!points`, `!sound`, …) are ordinary commands whose action calls those sub-actions |
| Moderation (M3) | `modules/moderation/*`, `ctx.chatPolicy` | trust levels; `blocked` users cannot run commands | blocked users earn nothing and cannot play sounds; moderation events can trigger a correction |
| Queue Manager | `core/queue.ts` | `Lane` + `PriorityBacklog` (priority, FIFO, max size, overflow, stats in Diagnostics) | the soundboard is **one more lane** (`soundboard`) of the same manager: no second queue system |
| Effects (0.2.0) | `modules/effects/*`, `overlay-runtime/effects-player.ts` | sound library `effect_sounds` (synth pack + local assets), mixer (master, effects, max), fade in/out, stop with fade, ack from the overlay, Twitch reward bindings | the soundboard plays through the **same overlay channel** (Interactive GIF & Sound Browser Source) and the same sound library |
| Assets | `overlays/studio-store.ts` `putAsset` | files sniffed by magic bytes, stored by id (no user path), deduplicated by hash, 300 MB quota | uploaded and imported sounds become assets |
| ZIP reader | `core/zip.ts` | safe entry paths, size/ratio/count limits | sound pack import |
| Twitch channel points | `integrations/twitch/connector.ts` | Helix: create/update/list rewards, redemption status FULFILLED/CANCELED; EventSub redemption events | a soundboard sound can be linked to a reward through the existing reward trigger |
| Scheduler | `core/scheduler.ts` | single system timer, tasks per owner | only for timed polls/giveaways; nothing when none is open |
| Permissions | `core/permissions.ts`, `shared/modules.ts` | capability per route prefix, fallback owner-only, test that every route is described | new capabilities (§3.8) |
| Audit | `core/audit.ts` | append-only log | every correction, refund, configuration change, draw, kill switch |
| Module Registry | `core/module-registry.ts` | optional modules not imported when off; schema always applied | new optional modules `community` and `soundboard`, both **off by default** |

## 2. Gaps against the M4 goals

| # | Goal | Gap found |
|---|---|---|
| 1 | Points | Balance only: no history, no idempotency. **A pre-existing bug:** the automation subscriber is at-least-once, so a re-delivered chat event can charge a command's cost twice. Nothing earns points automatically. |
| 2 | XP and levels | Missing. |
| 3 | Badges, achievements | Missing. |
| 4 | Quests | Missing. |
| 5 | Participation rewards | Only `points.award_active` (manual/timer). No anti-farming. |
| 6 | Loyalty shop | Missing. Only command cost. |
| 7 | Leaderboards, statistics | Top 10 by balance only. |
| 8 | Transaction history | Missing. `POST /points/reset` deletes rows with no trace. |
| 9 | Giveaways | Missing. |
| 10 | Polls and games | Missing. |
| S | Soundboard | Sounds play only as effects (they share the effect queue and its visual mode, so `sequential` makes a sound wait for a GIF). Missing: per-sound cooldown and cost, overlap policy, duration limit, kill switch, per-user mute, upload validation of duration, pack import, web soundboard. |

## 3. Proposed architecture

### 3.1 Modules

| Module id | Kind | Default | Depends on | Contains |
|---|---|---|---|---|
| (core) points ledger | core, in `automation` | always | — | ledger + balance, idempotency, corrections. Core because points are core since 0.2.0. |
| `community` | optional | **off** | automation | earning rules, XP and levels, badges, quests, shop, leaderboards, giveaways, polls, dice and roulette, page `/community` |
| `soundboard` | optional | **off** | effects | per-sound rules, lane `soundboard`, kill switches, uploads and pack import, web soundboard (itself off by default), page `/soundboard` |

Both new modules start off, so an upgrade changes nothing until the owner turns them on. A module that is off is not imported: no routes, no bus subscriber, no lane, no timer.

### 3.2 Flow

```
chat_message / follow / sub / raid / reward_redeemed (bus, persistent)
   │
   ├── durable subscriber "automation" (M2) ── commands (!points, !shop, !sound …) → actions → sub-actions
   │                                                       community.* / soundboard.* / points.*
   └── durable subscriber "community" (M4) ── earning rules → ledger (idempotent) → XP → level/badge/quest checks
                                                         └── publishes community_* events (level_up, badge, quest_done …)
soundboard.play (sub-action, dashboard button, web soundboard)
   └── checks (kill switch, mute, blocked, cooldowns, cost) → lane "soundboard" (Queue Manager)
         └── effects overlay channel (same Browser Source) → ack → next
```

### 3.3 Points ledger (core, migration `automation/0005_points_ledger`)

- `points_ledger` is **append-only**: `id`, `user` (`platform:login`), `currency` (`points` or `xp`), `delta` (≠ 0), `balance_after`, `kind` (`opening`, `earn`, `spend`, `command`, `admin`, `refund`, `reversal`, `game`, `transfer`, `reset`, `reward`, `automation`, `watch`; the list is `LEDGER_KINDS` in `ledger.ts`, and `watch` was added by Platform Completion Step 4.4.2 without a schema change), `reason`, `idem_key` **UNIQUE**, `ref`, `actor`, `reverses`, `created_at`.
- The balance stays in `automation_points`. It is updated **in the same SQLite transaction** as the ledger row, so the 0.2.0 sub-actions, the command cost and the overlay leaderboard keep working unchanged.
- **Opening entries:** the migration writes one `opening` row per existing balance. From then on `SUM(delta) = balance` for every user. `GET /api/v1/automation/points/verify` checks it.
- **No double award:** every automatic credit or debit carries an idempotency key, for example `earn:<eventId>:<rule>`, `cmd:<eventId>:<commandId>` or `watch:<eventId>`. A second insert with the same key changes nothing and returns the first result. This also fixes the double command charge found in §2.
- **Atomicity:** `better-sqlite3` is synchronous and every operation is one transaction (`BEGIN IMMEDIATE`). Concurrent requests serialise on the database, so a balance can never go below zero when `requireBalance` is set.
- **Corrections:** rows are never edited or deleted. A correction is a `reversal` row that points at the original (`reverses`). Each row can be reversed only once (partial unique index). Every correction is audited with actor and reason.
- **Reset:** "reset points" writes one `reset` row per user instead of deleting.
- **Retention:** ledger rows are kept. At about 120 bytes per row this is about 12 MB per 100,000 transactions. Pruning is a later decision (**Q1**).

### 3.4 Community module

**Earning rules (anti-farming):**
- A chat message earns `chatPoints` and `chatXp` only if all of these hold:
  - the user is not `blocked` (M3), not a bot, and not excluded;
  - at least `minIntervalSec` has passed since the user's last earning message;
  - the message is at least `minLength` characters;
  - the message is not the same as the user's previous one;
  - the user is under `dailyCap`, counted from the ledger.
- Optional fixed bonuses for follow, sub, raid and reward redemption.
  - **There is no bonus proportional to money (bits, donations). The donation bonus is 0 by default.** Points must not become a way to buy chips.
- All values are set by the admin. Test events (`test`) earn nothing unless the owner enables it for tests.

**Watch-time points** (Platform Completion, Step 4.4.2; settings section `presence`):
- **Off by default** (`presence.enabled: false`). Settings saved before this step get the defaults; the other settings sections are unchanged.
- **Who earns:** only viewers who are active in chat. A user's time between two of their own valid messages counts, if the gap is at most `idleMin` minutes (default 10, range 1–30).
- **Lazy accrual:** nothing is credited while the user is silent. Points are credited when the user's **next** message arrives, in the same transaction as that message (`markSeen`, presence state, `watch` ledger row and balance). An error rolls everything back.
  - Times come from the event's `receivedAt`, never from processing time, so a redelivery gives the same result.
  - The idempotency key is `watch:<eventId>`.
  - Out-of-order or invalid timestamps credit nothing.
- **Blocks:** time accrues in blocks of `blockMin` minutes (fixed at 5) worth `pointsPerBlock` points (default 1, range 1–100). The remainder carries over to the next message, also across an idle gap; it resets when the session changes.
- **Filters:** the same as chat earning: blocked, bots, excluded users, platform, commands, repeats and `minLength`. `minIntervalSec` does **not** apply: it paces per-message points only.
- **Sessions:**
  - **Twitch:** from `stream_online` (session key = the stream's `started_at`) to `stream_offline`, at most 12 hours. The live state is stored in `community_live` even while presence is off.
  - **YouTube:** the `liveChatId` the connector is reading, carried on each chat message as `data.liveChatId` (no extra API call). At most 12 hours per user from their first valid message.
  - Other platforms: no session, no credit.
- **Caps:** `liveCap` per session (default 60) and `dailyCap` per local server day (default 120), both 1–100,000. They are separate from the chat `dailyCap`. The day is that of the crediting message; an interval spanning midnight is not split. Time over a cap is lost (no back-pay).
- **Not multiplied, no XP:** watch-time credits ignore multipliers and never add XP. They do count as points earned (profile, `earned` quests and badges).
- **No timers (D-39):** no tick, scheduler or polling is added. Presence rows idle for more than 30 days are pruned together with `community_seen`.
- **Limits:**
  - viewers who watch without writing earn nothing;
  - Twitch depends on `stream_online`/`stream_offline`. If `stream_online` is lost, nothing accrues until the next live. If `stream_offline` is lost, chat after the live can be credited up to the 12-hour limit;
  - YouTube chat events stored before Step 4.4.2 have no `liveChatId` and are never credited.
- **Configuration:**
  - The backend is in place: `GET /api/v1/community` returns `presence`, and `PUT /api/v1/community/settings` validates it (`community:write`, out-of-range values are clamped).
  - The dashboard shows `watch` rows in the transaction history (label «permanenza», kind filter).
  - The dashboard has **no** form for the `presence` settings yet. That is a later step.

**XP and levels:**
- The XP needed for each level comes from a configurable curve, `base * level^exponent`, from 1 to 100 levels.
- Levels are derived from XP and stored for fast reads.
- A level-up publishes `community_level_up`, which can trigger M2 actions.

**Badges and achievements:**
- Rules are built from a condition on a metric with a threshold: messages, XP, level, points earned, streak days, quests completed, giveaways won.
- Awarding is idempotent (primary key `(user, badge)`).
- An award publishes `community_badge`.

**Quests:**
- Kinds are `daily`, `weekly` and `custom`. A custom quest has a start and end date.
- Goals are metrics: messages, earned points, commands used, sounds played, shop redemptions, polls voted.
- Progress is stored per period key, for example `2026-12-01` or `2026-W49`. Periods are computed when needed, so no timer is involved.
- The reward is points and/or XP, paid once through the idempotency key `quest:<id>:<user>:<period>`.

**Shop:**
- Each item has a cost, a stock (unlimited or N), a per-user limit per stream or day, a cooldown, a minimum level and allowed roles.
- Fulfilment is one of:
  - an M2 action;
  - a soundboard sound;
  - manual, through a queue that a moderator fulfils or refunds.
- A purchase is one transaction: stock check, balance check, debit and redemption row together. A refund is a `refund` row that points at the debit.

**Leaderboards and statistics:**
- Leaderboards by balance, XP, points earned in a period, and messages.
- Statistics: totals per kind, per day, and per user.

**Giveaways:**
- Entry by command or keyword, with an optional virtual-point cost (refunded if the giveaway is cancelled).
- Settings: eligibility by roles and minimum level, and tickets per user (subscriber multiplier, configurable).
- The draw uses `crypto.randomInt` and is audited. It supports re-roll and multiple winners.

**Polls:** one vote per user per poll, enforced by the primary key. A poll can be timed, using one scheduler task only while it is open. Results go to the overlay through the existing variables.

**Games (virtual points only):**
- Kinds:
  - **dice:** guess a number from 1 to 6, payout ×5;
  - **roulette:** red, black, even, odd, or a number. Payouts are ×2, and ×35 for a number. There is a single green 0, as in a European wheel.
- Limits: a minimum and maximum bet, per-user cooldown, a daily loss limit, and an owner switch that disables all games.
- Outcomes are `game` ledger rows, so every result is traceable.
- **Games are off by default.**

### 3.5 Soundboard module

**Library:**
- The soundboard uses the existing `effect_sounds` (synth pack + local assets).
- `soundboard_sounds` adds per-sound rules:
  - enabled, volume, duration, priority, and command name for `!sound <name>`;
  - roles, point cost (through the ledger);
  - per-user and per-sound cooldown.

**Upload and import:**
- **Accepted formats:** WAV, MP3, OGG (Vorbis/Opus) and M4A.
  - The real type is recognised from the magic bytes. The file extension is not trusted.
  - The duration is measured by parsing the container headers. If the duration cannot be measured, the file is rejected.
- **Limits:**
  - size: 2 MB by default, at most 10 MB;
  - duration: 10 s by default, at most 60 s.
- **Storage:** sounds are saved as assets with a generated id. The file name chosen by the user is never used as a path. Files are never executed and are served with `Content-Type` from the sniffed type and `X-Content-Type-Options: nosniff`.
- **Pack import:** a ZIP containing `soundpack.json` (name, author, license, sounds). Each entry goes through the same checks, and each pack can hold at most 100 sounds.
- **Pack export:** ZIP. Synth sounds are exported as references.

**Playback:**
- **Lane:** `soundboard` in the shared Queue Manager. Order is by priority, then FIFO, with a maximum queue size.
- **Overlap policy:**
  - `queue`: one sound at a time;
  - `overlap`: up to N sounds together;
  - `interrupt`: a new sound stops the current one, with a fade.
- **Cooldowns:** global, per sound, and per user. There is also a cap on sounds per minute.
- **Kill switches:**
  - **global:** stops what is playing, empties the queue and refuses new sounds until turned back on;
  - **per user:** mute.
- Both are audited and both are available as sub-actions.
- **Delivery:** the same effects overlay channel (`sf.effect` command with a sound-only effect), with the soundboard volume applied on top of the effects mixer. The overlay's ack frees the lane; a safety timeout covers a lost ack. The effects module gains a small hook so that acks it does not own reach the soundboard. No overlay change is needed.
- **Twitch channel points:** a sound can be bound to a reward through the existing reward trigger, which creates the M2 action `soundboard.play`. Real redemptions are **not verified** (simulated server only).

**Web soundboard:**
- **Off by default.**
- It starts only when **both** of these are set:
  - `remote.enabled`;
  - an explicit `remote.publicUrl` (https, or http only for `localhost` / `.local`).
- It is reached through a per-viewer token link, `/sb/<token>`.
- **Tokens:**
  - 32 random bytes; only the SHA-256 hash is stored;
  - each token has an expiry (at most 30 days), an optional maximum number of plays, and a list of allowed sounds or packs;
  - tokens can be revoked;
  - a token can optionally be bound to a viewer login for point costs.
- **Routes:**
  - the separate prefix `/api/sb/v1/` serves only two endpoints: the list of allowed sounds and play. Each request is rate-limited per token and per IP.
  - **No route under `/api/v1`, no session cookie and no admin data is reachable with a token.** Token routes ignore the dashboard session entirely.
- Everything goes through the same checks and the same lane as any other play.

### 3.6 Data (additive migrations only)

| Migration | Tables |
|---|---|
| `automation/0005_points_ledger` | `points_ledger` (+ opening rows from `automation_points`) |
| `community/0001_init` | `community_settings`, `community_profiles`, `community_badges`, `community_user_badges`, `community_quests`, `community_quest_progress`, `community_shop_items`, `community_redemptions`, `community_giveaways`, `community_giveaway_entries`, `community_polls`, `community_poll_votes` |
| `community/0002_presence` (Platform Completion, Step 4.4.2) | `community_live`, `community_presence` |
| `soundboard/0001_init` | `soundboard_settings`, `soundboard_sounds`, `soundboard_users`, `soundboard_plays`, `soundboard_tokens` |

- The migrations do not change or drop any existing table.
- 0.2.0 already refuses a database with migrations it does not know. Rollback therefore means restoring the pre-migration backup, as in M2 and M3. Points earned after the upgrade are lost, as R1/R2 already document.

### 3.7 Integration with M2 and M3

- **Sub-actions:**
  - `community.add_points`, `community.add_xp`, `community.get_profile`, `community.buy`, `community.giveaway_enter`, `community.poll_vote`, `community.game`;
  - `soundboard.play`, `soundboard.play_pack`, `soundboard.kill`, `soundboard.mute_user`.
- When a module is off, its sub-actions are marked unavailable, as for effects and moderation.
- **Events (triggers):** `community_level_up`, `community_badge`, `community_quest_completed`, `community_redemption`, `community_giveaway_winner`, `community_poll_closed`, `soundboard_played`.
- **Default commands:** `!points`, `!level`, `!top`, `!shop`, `!buy`, `!join`, `!vote`, `!dice`, `!roulette`, `!sound`, `!soundpack`.
  - They are generated **disabled** as ordinary M2 commands, so the owner keeps full control: cooldowns, roles, replies.
- **M3:**
  - a `blocked` user earns nothing, cannot buy and cannot play sounds;
  - a moderation timeout or ban can trigger a correction through an M2 action. There is no automatic confiscation.

### 3.8 Permissions

| Capability | owner | admin | moderator |
|---|---|---|---|
| `community:read` (profiles, leaderboards, ledger, shop queue) | ✓ | ✓ | ✓ |
| `community:operate` (fulfil/refund redemptions, open/close polls, draw giveaways) | ✓ | ✓ | ✓ |
| `community:write` (rules, balance, items, badges, quests, games) | ✓ | ✓ | — |
| `community:adjust` (manual credit/debit, reversal, reset) | ✓ | ✓ | — |
| `soundboard:read` | ✓ | ✓ | ✓ |
| `soundboard:control` (play, stop, global kill, mute user) | ✓ | ✓ | ✓ |
| `soundboard:write` (rules, upload, import, delete) | ✓ | ✓ | — |
| `soundboard:remote` (web soundboard and tokens) | ✓ | ✓ | — |

### 3.9 Configuration and credentials

There are no new secrets. Web soundboard tokens are stored only as hashes and shown once at creation, as with API keys.

## 4. External dependencies and their limits

| Dependency | Use | Limit |
|---|---|---|
| Twitch Helix custom rewards ([docs](https://dev.twitch.tv/docs/api/reference/#create-custom-rewards)) | reward bound to a sound or shop item | the app can manage only the rewards it created, which needs Twitch Affiliate or Partner. Real calls are **not verified** in M4. |
| EventSub `channel.channel_points_custom_reward_redemption.add` ([docs](https://dev.twitch.tv/docs/eventsub/eventsub-subscription-types/)) | redemption trigger | already used since 0.2.0. Simulated in tests. |
| Tunnel or reverse proxy (owner's choice) | web soundboard | not provided by StreamForge. Without a public URL the feature stays off. |

No new npm dependency is planned. Audio headers are parsed by a small parser written for this purpose (WAV, MP3 frames, Ogg granule, MP4 `mvhd`).

## 5. Impact (targets to measure, not results)

| | Module off | Module on, idle | Module on, busy |
|---|---|---|---|
| RAM | 0 (not imported) | target < +2 MB per module | bounded maps (cooldowns, last message per user) cleared above 5,000 users |
| CPU | 0 | 0: no timer while no poll or giveaway is timed | target: community < 0.1 ms per chat message at p99 on CI, measured by `scripts/measure-community.mjs` |
| Database | tables exist, empty | — | ledger about 120 B per transaction; one indexed lookup for the daily cap |
| Ledger core (always on) | — | — | one extra insert per points change. The cost of a command with points is measured in the M2 benchmark (target: within noise). |

Regressions against 0.2.0, M1 and M3 are measured with `perf-compare.yml` (three-way, same runner) on amd64 and arm64.

## 6. Test plan

### 6.1 Automatic tests (vitest, in CI on amd64 and arm64)

- **Ledger:**
  - idempotency (same key twice gives one row);
  - concurrent debits (`Promise.all` of 200 purchases against a balance that covers 50 gives exactly 50);
  - balance never below zero;
  - reversal only once;
  - `SUM = balance` after the migration of 0.2.0 balances;
  - reset is traced.
- **Earning:**
  - minimum interval, minimum length, duplicate message, daily cap;
  - blocked user, bots;
  - re-delivery of the same event earns nothing.
- **XP:** level curve, level-up event, badges awarded once.
- **Quests:** progress per period, reward paid once, rollover to a new period.
- **Shop:** stock, per-user limit, minimum level, refund, manual fulfilment.
- **Giveaways and polls:**
  - entry once, cost and refund;
  - draw from eligible users only, re-roll;
  - one vote per user, timed close.
- **Games:**
  - bet limits, daily loss cap, payouts;
  - all games off by default;
  - outcome distribution over 10,000 rounds with a seeded random source.
- **Soundboard:**
  - **upload:** wrong magic bytes, a renamed executable, too long, too large, path traversal in a ZIP;
  - **playback:** cooldowns, priority, overlap policies, the global kill switch and per-user mute;
  - **web soundboard:** off by default; without a public URL; an expired or revoked token; scopes; rate limit; no access to `/api/v1`.
- **Integration:**
  - sub-actions from M2 actions;
  - chat commands;
  - a blocked user (M3);
  - modules off (no routes, no subscriber, no lane; sub-actions unavailable).
- **Persistence:** restart keeps balances, quests and redemptions. The migration from a 0.2.0 database keeps points.
- **Permissions:** every new route has a capability; a moderator cannot adjust balances.

### 6.2 Simulated integrations

- Twitch EventSub and Helix rewards through the existing fake server.
- The overlay ack through a WebSocket test client.

### 6.3 Real APIs (not run by me; owner's environment)

- Twitch rewards bound to sounds and to shop items.
- Real chat earning on a live stream.
- The web soundboard through the owner's tunnel.

### 6.4 Manual checks (browser, local dev server)

- The Community and Soundboard pages.
- Upload, playback in the effects Browser Source page, and the kill switch.

### 6.5 Verification at the end of M4

As in M3, all on native amd64 and arm64 runners:
- full CI;
- `perf-compare.yml`;
- `umbrel-update.yml` (0.2.0 → M4 with points data, then restart and rollback).

## 7. Increments

1. Points ledger (core) + migration of 0.2.0 balances + idempotent command cost + verify endpoint.
2. Community: settings, earning rules, profiles, XP, levels, badges.
3. Quests, shop, leaderboards, statistics.
4. Giveaways, polls, games.
5. Soundboard: rules, lane, kill switches, M2 sub-actions.
6. Audio validation, upload, pack import/export.
7. Web soundboard (off by default).
8. Dashboard pages, default commands, permissions.
9. Benchmarks, CI, umbrelOS upgrade, report.

## 8. Decisions recorded (to add to DECISIONS.md as D-38…)

- **D-38:** points ledger in core, append-only, with idempotency keys. `automation_points` stays the materialised balance. Corrections are reversals.
- **D-39:** `community` is an optional module, off by default. Earning happens through a durable subscriber and is idempotent per event and rule. There is no points bonus proportional to money.
- **D-40:** games use only virtual points. They are off by default, with bet limits and a daily loss cap. There is no cash-out, deposit or withdrawal, anywhere.
- **D-41:** `soundboard` is an optional module, off by default, depending on effects. It uses lane `soundboard` of the shared Queue Manager and the effects overlay channel.
- **D-42:** the web soundboard is off by default. It needs an explicit public URL, uses hashed tokens with expiry and scopes, and has its own route prefix outside `/api/v1`.
- **D-43:** audio uploads are checked by magic bytes and by a measured duration. A file whose duration cannot be measured is rejected.

## 9. Questions for the owner (work proceeds with the proposal until answered)

- **Q1:** ledger retention. Proposal: keep everything for now (small). Optional pruning with a summary row in M8.
- **Q2:** should points earned before the community module existed (0.2.0 points) count for XP? Proposal: no. XP starts at 0, and points keep their balance.
- **Q3:** should viewers be able to transfer points to each other (`points.transfer` exists since 0.2.0)? Proposal: keep it as is, because only an M2 action can do it, but record it in the ledger.
