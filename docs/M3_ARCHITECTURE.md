# M3: Chat & Moderation (architecture and test plan)

> **Branch:** `milestone/platform-expansion`, started from `83bd4c4` (M2 approved, verified code `2ac8ce9`).
> - Nothing gets published: no GHCR image, no Umbrel Community Store change, no intermediate release.
> - 0.2.0 stays the rollback point. The only release is 0.3.0.
> - The release backlog R1–R5 stays open; M3 does not close any of it.
> - M4 does not start without the owner's explicit approval.

Every statement about an external API below cites the official page it comes from. A statement marked **(to verify)** is not confirmed by an official page and must not be relied on until it is.

---

## 1. What already exists and is reused

The analysis started from the code on the branch, not from the roadmap.

| Area | Where | What it already does | Reuse in M3 |
|---|---|---|---|
| Twitch chat in | `integrations/twitch/connector.ts` | EventSub WebSocket, `channel.chat.message` mapped to `chat_message` with roles (broadcaster, moderator, vip, subscriber), colour, reply parent, message id; duplicate notifications dropped; messages sent by StreamForge marked `isBot` | adapter for Twitch, extended (emote count, two new actions) |
| Twitch chat out and moderation | same | Helix `chat.send`, `chat.announce`, `chat.shoutout`, `chat.timeout`, `chat.ban`, `chat.delete_message`; token refresh on 401; 429 reported as an error | the moderation dispatcher calls these through the Integration Registry |
| Twitch moderation events | same | `channel.ban` → `ban` / `timeout` events on the bus | moderation log records bans made outside StreamForge |
| OAuth | same + `integrations/config-store.ts` | Device Code Flow, no redirect or public URL; access and refresh tokens stored as encrypted secrets (key manager), never returned by any API | same store for YouTube; same rules |
| Adapter contract | `core/integrations.ts` | `Connector` with manifest capabilities `events:*` and `actions:*`; `invoke()` refuses an action the connector does not declare, a disconnected connector, or a disabled module | the chat adapter contract is a set of capabilities, not a new interface |
| Commands | `modules/automation/commands.ts` | aliases (prefix is part of the alias), modes start/exact/anywhere/regex, roles, allow/deny users, user groups, global and per-user cooldowns, per-live limits, cost in points, reply and cooldown reply with `%variables%`, bot messages ignored | kept as is; M3 adds one gate (blocked users) |
| Automation engine (M2) | `modules/automation/*` | triggers on any bus event, conditions, variables, sub-actions, queues, simulated Prova/Debug (D-30) | moderation publishes events and registers sub-actions; no second engine |
| Event Bus | `core/events/bus.ts` | persistent log, dedup, durable subscribers with retry, ephemeral listeners | moderation listens ephemerally (see §3.2) and publishes `moderation_*` events |
| Queue Manager | `core/queue.ts` | lanes with concurrency, pause, stats | moderation actions go through one lane |
| Scheduler | `core/scheduler.ts` | single system timer, tasks per owner, `cancelOwner` | YouTube polling only; moderation itself needs no timer |
| Outbound HTTP | `core/net/outbound.ts` | timeouts, size limits, SSRF policy, per-host rate limit (120/min) | YouTube adapter |
| Module Registry | `core/module-registry.ts` | optional modules not imported when off; schema always applied | new optional modules `moderation` and `youtube` |
| Permissions | `core/permissions.ts`, `shared` roles | `chat:read`, `chat:moderate`; the moderator role already has `chat:moderate` | new capability `moderation:write` for rule configuration |
| Audit | `core/audit.ts` | security log, no secrets in details | every manual moderation action and every configuration change |
| Dashboard chat | `pages/ChatPage.tsx` | live chat list and send box | extended with per-message moderation actions |

## 2. Gaps against the M3 goals

| # | Goal | Gap |
|---|---|---|
| 1 | Unified chat | Twitch only. YouTube and Kick have no adapter. The chat page has no actions on a message. |
| 2 | Custom commands | Already complete (see §1). Missing: a blocked user can still run commands. A separate "prefix" setting is not needed: the prefix is part of each alias, which also allows commands without a prefix. |
| 3 | Automatic moderation | Missing entirely: no filters for spam, flood, repetition, links, banned words, caps, symbols, emotes or mentions. |
| 4 | User management | Timeout, ban and delete exist as actions. Missing: unban, warn, whitelist/blacklist, trust levels, strikes. |
| 5 | Configurable filters | Missing: rules, exceptions, thresholds, automatic actions, escalation. |
| 6 | Automations | Chat messages and bans already trigger actions. Missing: an event when a moderation rule matches, and sub-actions to change trust, permit a link, unban, warn. |
| 7 | Dashboard | Missing: rule editor, moderation log with undo, statistics, user list. |
| 8 | Safety | Missing: observation mode, protection against mass actions, limits on automatic timeouts and bans, undo. |
| — | Pre-existing | `events` has no retention: every chat message stays in the database forever (about 0.5 KB per message). Not caused by M3, but M3 makes chat central, so it is raised as decision **Q1** (§9) and not changed without the owner. |

## 3. Proposed architecture

### 3.1 Modules

| Module id | Kind | Default | Contains |
|---|---|---|---|
| `moderation` | optional | **on, in observation mode** | filters, rules, trust levels, strikes, log, statistics, manual actions API, sub-actions, dashboard page `/moderation` |
| `youtube` | optional | **off** | YouTube adapter (connects only after the user sets up their own Google Cloud client and authorises) |
| (Kick) | — | — | evaluated, **not implemented in M3**: see §4.3 and decision **Q2** |

A module that is off is not imported, registers no routes, no bus listener, no timer and no connection (same mechanism as `effects` and `extapi`). Its tables stay in the database so its data come back when it is turned on again.

### 3.2 Message flow

```
platform adapter ──emit──▶ Event Bus (chat_message, persisted)
                              │
           ┌──────────────────┼────────────────────────┐
           ▼ ephemeral        ▼ durable                ▼ ephemeral
     Moderation engine   Automation (commands,     Dashboard live
     (filters, trust,     triggers, M2 engine)
      strikes)
           │ match
           ├─▶ mod_log (SQLite)            ├─▶ moderation_match event on the bus ─▶ M2 triggers
           └─▶ action lane (Queue Manager) ─▶ Integration Registry.invoke(platform, chat.delete_message | chat.timeout | chat.ban | chat.warn)
```

**Why an ephemeral listener and not a durable subscriber.** A durable subscriber writes one delivery row per event and retries after a restart. For moderation both are wrong: a timeout applied minutes later for an old message is worse than none, and every chat message would cost an extra write. The engine therefore:
- reads messages from the in-memory notification after commit;
- ignores messages received more than 30 s ago (backlog after a reconnect);
- writes to SQLite only when a rule matches.

The price is explicit: if the process stops between receiving a message and acting on it, that message is not moderated. This is documented as a limit.

**Commands and moderation are independent.** A message that a rule deletes can still match a command, because both read the same event. The one link added is a gate: users with trust level `blocked` do not run commands. It goes through a small `chatPolicy` hook in the app context, so the core automation module does not import the optional moderation module.

### 3.3 Adapters

An adapter is a `Connector` that declares chat capabilities. No new interface:

| Capability | Meaning | Twitch | YouTube | Kick (design only) |
|---|---|---|---|---|
| `events:chat_message` | publishes `chat_message` with `user`, `message`, `data.messageId`, `data.roles` | yes | yes | — |
| `actions:chat.send` | send a message | yes | yes | — |
| `actions:chat.delete_message` | delete one message | yes | yes | — |
| `actions:chat.timeout` | temporary ban, seconds | yes (1 s – 14 days) | yes (`temporary`) | — |
| `actions:chat.ban` | permanent ban | yes | yes (`permanent`) | — |
| `actions:chat.unban` | lift a ban or timeout | **new** | **new** (by ban id) | — |
| `actions:chat.warn` | formal warning | **new** (needs a new scope) | no API | — |

The moderation engine asks the registry which capabilities a platform has. A rule whose action a platform does not support falls back to the next weaker action the platform does support (ban → timeout → delete) and the log says so. A warning with no API is logged as "not supported" and nothing else happens.

### 3.4 Filters and rules

Each message is normalised once:
- lower case, Unicode NFKC;
- diacritics removed;
- common character substitutions folded (`0→o`, `1→i`, `3→e`, `4→a`, `5→s`, `7→t`, `@→a`, `$→s`);
- runs of more than two identical letters collapsed.

Rules then run on the normalised text, or on the original where it matters (caps, symbols).

| Filter | Parameters | Default threshold |
|---|---|---|
| `words` | terms, whole word or substring, exceptions | — (empty list) |
| `links` | allowed domains; temporary permits per user | any URL or bare domain with a known TLD |
| `caps` | minimum length, percentage of capitals | ≥ 15 letters and ≥ 70 % |
| `symbols` | minimum length, percentage of non-alphanumerics | ≥ 15 chars and ≥ 50 % |
| `length` | maximum characters | 400 |
| `emotes` | maximum emotes | 15 (Twitch only: the count comes from EventSub fragments) |
| `mentions` | maximum `@mentions` | 5 |
| `flood` | messages per user in a window | 6 in 10 s |
| `repeat` | same normalised message by the same user in a window | 3 in 60 s |
| `regex` | pattern (guarded by the same `safeRegex` as commands) | — |

A rule is: filter + parameters + **mode** (`observe` / `enforce`) + **action ladder** + roles exempt + platforms + priority.

**The action ladder** is the escalation. Each step is one of `log`, `delete`, `warn`, `timeout N s` or `ban`, picked by the user's number of strikes within the rule's window (default 10 min). For example `delete → timeout 60 → timeout 600`. When several rules match one message, the most severe step wins and every match is logged.

**Trust levels** are per platform and user:

| Level | Effect |
|---|---|
| `blocked` (blacklist) | every message gets the "blocked users" action (default: delete); no commands |
| `normal` | default |
| `trusted` | exempt from links, caps, symbols, emotes, mentions; still subject to words, flood, repeat, regex |
| `exempt` (whitelist) | no automatic moderation |

Broadcaster and moderators are always exempt. VIPs are exempt by default (setting).

### 3.5 Safety

| Risk | Protection |
|---|---|
| False positives on day one | Global mode **observe** by default after the upgrade and on new installs: rules match, the log and events show what *would* happen, nothing is sent to the platform. Every new rule also starts in `observe`. |
| A bad rule mass-timeouts the chat | **Circuit breaker**: more than *N* enforced actions in 60 s (default 20) switches the whole engine to observe, logs it, writes an audit entry and notifies the dashboard. Only a person can switch it back. |
| Irreversible automatic actions | `ban` happens only as an explicit step of a rule's ladder; no default rule has one; saving such a rule needs a confirmation flag in the API. Escalation never invents a ban. Automatic timeouts are capped by a setting (default 600 s, maximum 14 days). |
| Acting on stale or fake input | Test events (`test: true`) and messages from StreamForge itself are never acted on. Messages older than 30 s are ignored. |
| Mistakes | Every enforced timeout or ban in the log has **Undo** (unban). Every manual action records who did it. |
| Acting during Prova/Debug | Moderation sub-actions are `external` effects: simulated by default in M2's Prova and Debug (D-30). |
| Escalation across users or platforms | Strikes are per platform, user, rule and mode (observed strikes never push the enforced ladder, D-37); they decay with the window. |
| Rule evaluation cost (ReDoS) | Regex rules go through `safeRegex` (length cap, nested quantifiers refused); messages are capped at 2,000 chars by the adapter. |

### 3.6 Data (migration `moderation/0001`, additive only)

| Table | Content | Growth |
|---|---|---|
| `mod_settings` | key → JSON (mode, breaker, caps, exemptions, blocked-user action) | constant |
| `mod_rules` | one row per rule | tens of rows |
| `mod_users` | platform, user id, login, trust, note, updated by and at | only users someone marked |
| `mod_log` | time, platform, user, rule, step, mode (observe/enforce), status (ok/error/unsupported/skipped), message excerpt (300 chars), event id, actor, platform reference for undo | one row per match or manual action; pruned on insert beyond 90 days or 50,000 rows |

Strikes, flood and repeat windows, and link permits live in memory, bounded (LRU of 10,000 users, entries expire with their window). A restart clears them. That is a deliberate choice: it errs on the side of fewer actions.

0.2.0 has none of these tables. Rolling back with the pre-migration copy ([ROLLBACK.md](ROLLBACK.md) § B) loses rules, trust levels and the log. This is the same limit as for M2 data and falls under backlog items R1 and R2.

### 3.7 Integration with the M2 engine

- **New bus event** `moderation_match`, platform `system`, published on every match in either mode. Its data hold rule id and name, filter, step, mode, whether the action was applied, user, platform, message id and excerpt. It gets a trigger in the catalogue ("Moderation rule matched"), with filters for rule and mode.
- **New sub-actions:**
  - `chat.unban` and `chat.warn` (platform of the source event, or a chosen one);
  - `moderation.set_trust`;
  - `moderation.permit_link` (user, seconds);
  - `moderation.reset_strikes`.
- **Existing sub-actions** `chat.timeout`, `chat.ban` and `chat.delete_message` become platform-aware (source platform by default), like `chat.send` already is.
- All moderation sub-actions are classified `external`, or `state` for trust, permit and strikes, so M2's simulation covers them.

### 3.8 API and permissions

| Function | Route | Capability | Roles |
|---|---|---|---|
| See rules, settings, log, statistics, users | `GET /api/v1/moderation/*` | `chat:read` | owner, admin, moderator |
| Test a message against the rules (no action) | `POST /api/v1/moderation/test` | `chat:read` | owner, admin, moderator |
| Manual delete, timeout, warn, unban | `POST /api/v1/moderation/actions` | `chat:moderate` | owner, admin, moderator |
| Manual ban | same, with `confirm: true` | `chat:moderate` | owner, admin, moderator |
| Undo from the log | `POST /api/v1/moderation/log/:id/undo` | `chat:moderate` | owner, admin, moderator |
| Change trust level | `PUT/DELETE /api/v1/moderation/users/*` | `chat:moderate` | owner, admin, moderator |
| Create, change, delete rules; settings; mode | `PUT/DELETE /api/v1/moderation/rules/*`, `PUT /api/v1/moderation/settings` | **`moderation:write`** (new) | owner, admin |
| Connect YouTube | `/api/v1/integrations/youtube/*` | `integrations:write` | owner, admin |

**Platform permissions** (scopes) per function:

| Function | Twitch scope | YouTube scope | Kick scope (design) |
|---|---|---|---|
| Read chat | `user:read:chat` (have) | `youtube` | `events:subscribe` |
| Send | `user:write:chat` (have) | `youtube` | `chat:write` |
| Delete message | `moderator:manage:chat_messages` (have) | `youtube` | `moderation:chat_message:manage` |
| Timeout, ban, unban | `moderator:manage:banned_users` (have) | `youtube` | `moderation:ban` |
| Warn | `moderator:manage:warnings` (**new**) | — | — |

A token authorised before M3 lacks the new Twitch scope. `chat.warn` then fails with a clear "reauthorise Twitch" message, and nothing else changes. Every other action keeps working without reauthorising.

## 4. Official integrations and their limits

### 4.1 Twitch (implemented, extended)

Sources: [API reference: moderation](https://dev.twitch.tv/docs/api/reference/moderation), [API guide](https://dev.twitch.tv/docs/api/guide), [EventSub reference](https://dev.twitch.tv/docs/eventsub/reference/).
- Warn: `POST /helix/moderation/warnings`, scope `moderator:manage:warnings`, reason up to 500 chars. It returns 429 above a per-broadcaster limit that the documentation does not quantify.
- Unban: `DELETE /helix/moderation/bans`, scope `moderator:manage:banned_users`.
- Rate limit: Helix is a token bucket. The guide's example headers show `Ratelimit-Limit: 800` but state no fixed per-minute value. StreamForge's breaker (20 actions/min by default) stays far below any plausible bucket.
- **Not used in M3:**
  - `channel.moderate` v2, which needs eight more scopes;
  - `automod.message.hold`, which needs `moderator:manage:automod`;
  - blocked terms, which need `moderator:manage:blocked_terms`.
  Each would make every existing user reauthorise for features that are not needed: Twitch's own AutoMod keeps working on its side.

### 4.2 YouTube (implemented in M3, simulated tests only)

Sources: [Live Streaming API](https://developers.google.com/youtube/v3/live/docs), [liveChatMessages.streamList](https://developers.google.com/youtube/data/live/reference/rest/v3/liveChatMessages/streamList.md.txt), [liveChatBans](https://developers.google.com/youtube/data/live/reference/rest/v3/liveChatBans.md.txt), [liveChatMessages.delete](https://developers.google.com/youtube/data/live/reference/rest/v3/liveChatMessages/delete.md.txt), [quota](https://developers.google.com/youtube/data/getting-started.md.txt), [OAuth for limited-input devices](https://developers.google.com/identity/protocols/oauth2/limited-input-device).

| Topic | Fact | Consequence |
|---|---|---|
| Account | The user creates their own Google Cloud project and an OAuth client of type "TVs and Limited Input devices" (decision D2) | no StreamForge-owned cloud service |
| OAuth | Device flow; allowed YouTube scopes are `youtube` and `youtube.readonly` (`youtube.force-ssl` is **not** allowed). The token request includes `client_secret` | scope `youtube` (broad: manage the account), stated plainly in the UI; client secret stored encrypted like tokens |
| Quota | 10,000 units/day by default. `liveChatMessages.list` and `streamList` cost 5 each; `delete` costs 20 | quota usage counted and shown; actions refused before the budget runs out |
| Reading chat | `streamList` keeps a server-streaming connection (5 units per call). Its HTTP chunk format is not described precisely enough to implement without a real test **(to verify)** | M3 uses `liveChatMessages.list` with the server's `pollingIntervalMillis`, raised to stay inside a daily budget the user sets. Default 6,000 units over 8 h of live, which gives one poll every 24 s. `streamList` is a follow-up after a real test |
| Finding the chat | The live chat id comes from the active broadcast **(to verify: cost of `liveBroadcasts.list`)** | looked up when the user presses "Find live" or when a Twitch `stream_online` arrives, never on a timer |
| Bans | `liveChatBans.insert` with `permanent` or `temporary` (`banDurationSeconds`, default 300); quota cost not stated on the page | unban needs the ban id, kept in `mod_log` |
| Warnings | no API | `chat.warn` not declared |

### 4.3 Kick (evaluated, not implemented in M3)

Sources: [events introduction](https://docs.kick.com/events/introduction.md), [subscribe to events](https://docs.kick.com/events/subscribe-to-events.md), [OAuth](https://docs.kick.com/getting-started/generating-tokens-oauth2-flow.md), [scopes](https://docs.kick.com/getting-started/scopes.md), [chat](https://docs.kick.com/apis/chat.md), [moderation](https://docs.kick.com/apis/moderation.md).

| Topic | Fact |
|---|---|
| Real-time events | Webhooks only, to "a publicly accessible URL" set in the Kick developer settings; localhost works only if exposed. No official WebSocket in the docs. `chat.message.sent` subscriptions are capped at 1,000 for unverified apps |
| OAuth | Authorization code with PKCE (S256), refresh, client credentials. No device flow. The redirect URI must match the app settings exactly; localhost is recommended |
| Actions | send `POST /public/v1/chat` (500 chars), delete `DELETE /public/v1/chat/{id}`, ban/timeout `POST /public/v1/moderation/bans` (duration in minutes, max 10,080), unban `DELETE` on the same path |
| Rate limits | not documented |

**Why not in M3:** reading Kick chat requires a public HTTPS endpoint, which needs an external tunnel. Decision D1 keeps any public exposure off by default and opt-in. Unofficial Pusher WebSocket feeds exist but are not an official API and are excluded. Kick is therefore an **"integration that requires external configuration"**. The adapter can be added later behind D1, reusing the webhook entry point of the `extapi` module plus signature verification. That decision is the owner's (**Q2**).

## 5. Impact (targets to be measured, not results)

| Resource | Expected | How it will be measured |
|---|---|---|
| Idle RAM | ≤ +3 MB vs M2 with `moderation` on and `youtube` off | `perf-compare.yml`: three builds on the same runner (0.2.0, M2 `2ac8ce9`, HEAD), 5 rotated rounds, medians |
| RAM under load | bounded by the LRU (10,000 users); ≤ +5 MB at the 1,000-event burst | same, plus a chat-heavy burst |
| CPU per message | < 0.2 ms median with 20 rules | `scripts/measure-moderation.mjs` (new): 10,000 messages through the real engine |
| Event Bus throughput and latency | unchanged within noise (the listener is ephemeral and does no I/O without a match) | `measure.mjs` in the three-way comparison |
| Database | 0 writes per message without a match; 1 `mod_log` row per match; pruning bounded | test counts writes; size after 10,000 matches |
| Network | Twitch: one Helix call per enforced action, and the breaker caps them. YouTube: about 4 polls/min at the default budget, only while a live chat is found | simulated servers count requests |
| Disabled modules | no listener, timer, route or connection | test with both modules off, as for `effects` |

New dependencies: **none**. Normalisation uses `String.prototype.normalize`, and URL detection is a bounded regex.

## 6. Test plan

### 6.1 Automatic (vitest, in CI on amd64 and arm64)
- normalisation and each filter: positive, negative and evasion cases;
- ladder and strikes: window decay, most severe step wins, cap on timeouts, no ban unless explicit;
- trust levels and exemptions (broadcaster, moderator, VIP setting, `trusted`, `exempt`, `blocked` with the command gate);
- observe mode: nothing reaches the adapter; the log and events are still written;
- circuit breaker trips, switches to observe and writes an audit entry;
- stale messages, test events and bot messages are ignored;
- fallback when a platform lacks an action; `unsupported` is logged;
- API: permissions per role, ban without `confirm` refused, undo calls unban;
- `moderation_match` triggers an M2 action; moderation sub-actions are simulated in Prova;
- module off: no routes, no listener, no timer;
- migration from a populated 0.2.0 database: additive, integrity ok;
- log pruning bounds.

### 6.2 Simulated integrations (fake servers in tests; not real APIs)
- **Twitch fake Helix:** warn and unban requests (path, body, scopes), 429 and 401 handling, timeout duration bounds.
- **YouTube fake API and OAuth:** device flow with client secret, live chat discovery, polling that honours `pollingIntervalMillis` and the budget, message mapping, delete and ban and unban, quota exhaustion, token refresh.

### 6.3 Real APIs (not run by me; owner's environment)
- **Twitch:** observe mode on a real chat; enforce a `delete` rule; timeout and undo; warn after reauthorising; breaker.
- **YouTube:** own Google Cloud client, device flow, reading a real live chat, delete and timeout, quota shown versus the Google console.
- **Kick:** not applicable in M3.

These go into the R3 plan in the release backlog and stay "not verified" until the owner runs them.

### 6.4 Manual checks (browser, by me, on the local dev server)
- Moderation page (rules, test box, log with undo, statistics, users) with simulated events.
- Per-message actions in the chat page.
- Ban confirmation dialog.
- No external request in observe mode (checked in the network panel).

### 6.5 Verification at the end of M3 (same as M2)
- CI amd64 and arm64;
- three-way performance comparison on the same machine;
- `umbrel-update.yml` from 0.2.0 on both architectures, with upgrade-check extended to the moderation tables;
- local upgrade and rollback.

## 7. Increments

1. **Engine core:** module skeleton, migration, normalisation, filters, ladder, trust, observe mode, breaker, log; unit tests.
2. **Dispatcher and adapters:** action lane, platform capabilities and fallback, Twitch `chat.unban` and `chat.warn`, emote count, `chatPolicy` gate for commands; tests with the fake Helix.
3. **API and permissions:** routes, `moderation:write`, audit, undo, test box; tests.
4. **M2 integration:** `moderation_match` trigger, sub-actions, effect classification; tests.
5. **Dashboard:** `/moderation` page, chat page actions; manual checks.
6. **YouTube adapter:** OAuth device flow, polling with budget, actions; fake-server tests.
7. **Verification and report:** CI, perf, umbrelOS upgrade and rollback, `M3_REPORT.md`.

## 8. Decisions recorded (to be added to DECISIONS.md as D-32…)

| # | Decision |
|---|---|
| D-32 | Moderation is an optional module that reads chat through an ephemeral bus listener, not a durable subscriber. It writes nothing per message without a match and ignores messages older than 30 s. |
| D-33 | Safe defaults: global observe mode, new rules in observe, breaker at 20 actions/min, automatic timeout cap 600 s, ban only as an explicit ladder step saved with confirmation, test and bot messages never acted on. |
| D-34 | Chat adapters are `Connector`s that declare chat capabilities. Unsupported actions fall back to a weaker supported one, and the fallback is logged. |
| D-35 | YouTube reads chat by polling `liveChatMessages.list` inside a user-set quota budget. `streamList` waits for a real test. |
| D-36 | Kick is not implemented in M3. It needs a public webhook URL; it waits for decision Q2 under D1. |

## 9. Questions for the owner (work proceeds with the proposal until answered)

| # | Question | Proposal |
|---|---|---|
| Q1 | Retention of chat messages in `events` (pre-existing, no limit today) | Leave unchanged in M3. Propose an opt-in retention setting in M8. |
| Q2 | Kick adapter via public webhook (tunnel chosen by the user) | Not in M3. Reconsider together with the other public features of D1. |
| Q3 | YouTube scope `youtube` is broad (the device flow does not allow narrower writable scopes) | Accept, state it in the UI, keep YouTube off by default. |
