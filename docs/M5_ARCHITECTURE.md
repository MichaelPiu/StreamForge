# M5 architecture: Overlay & Creator Tools

> **Status:** proposal, **waiting for the owner's approval of the architecture and scope**. No M5 code has been written.
> - Branch `milestone/platform-expansion`, starting from `8f815c1` (M4 approved and closed).
> - Nothing is published: no GHCR image, no change to the Umbrel Community App Store, no intermediate release. The only release is 0.3.0; 0.2.0 stays the rollback point.
> - The 0.3.0 backlog stays open and M5 does not close any of it: R1–R5, the unverified real integrations of M3 and M4, the M4 features kept in the backlog (quiz, trivia, challenges, team battles, ducking, sound packs), the two missed M4 performance targets, and the web soundboard checks S1–S5 ([roadmap § 9](PLATFORM_EXPANSION_ROADMAP.md)).

The roadmap row for M5 ([§ 4](PLATFORM_EXPANSION_ROADMAP.md)) covers phases 4 (Overlay Studio), 5 (import/export), 6 (GIF & Sound) and 12 (Creator Tools). It lists:
- animation timeline and grouping;
- missing types and animations, checked one by one against the phase 4 list;
- conversion of the supported StreamElements widgets;
- collections, favourites, Chaos Mode, GIF requests from chat;
- Goal Studio, top supporters, contests, Now Playing.

Exit criterion in the roadmap: every template and type passes a rendering test, and the export round-trip loses nothing.

How each statement below was established:

| Label | Meaning |
|---|---|
| **code** | read in the source on `8f815c1`; not run for this document |
| **test** | covered by an existing automatic test |
| **to build** | does not exist |

---

## 1. What already exists after M4

Much of phases 4, 5 and 6 shipped in 0.2.0. M5 is therefore much smaller than the roadmap row suggests, and is mostly about phase 12.

### 1.1 Phase 4: Overlay Studio

| Item from the phase 4 list | State | Where |
|---|---|---|
| ≥ 30 original templates, 20 styles | **exists**: 37 templates; every style is covered (test) | `packages/overlay-runtime/src/templates/*`, `studio.test.ts` |
| Types: follow, sub, gifted, donation, raid, super chat, membership, chat alert, goal bar, countdown, starting soon / BRB / ending, event feed, top donor, leaderboard, webcam frame, sponsor/social banner, music player, custom widget | **exist** as template categories (`TemplateCategory`) | `packages/shared/src/overlay-doc.ts` |
| Follower goal, donation goal | **exist** as the `goal` widget with `metric: follows | donations` (code). There is no dedicated template for each | `widgets.ts` |
| Animations: glitch, RGB split, scanline, liquid, blur, particles, neon pulse, light sweep, holographic shimmer, morphing, spring, elastic, typewriter, cinematic reveal | **exist** as enter/loop presets and the particle layer; every preset gives valid frames (test) | `anim.ts`, `particles.ts` |
| **Glass reflection** | **partial**: `light-sweep` and `holo` come close, but there is no preset with that name and look | to build (small) |
| **Animated counters** | **to build**: `counter`, `goal` and `now-playing` widgets swap the value with a fade, they do not count up | `widgets.ts:173` |
| Editor: drag & drop, layers, grouping, alignment, snapping, text, image, SVG, video, audio, gradients, shadows, blur, transparency, undo/redo, copy/paste, 16:9 / 9:16 / 1:1, Browser Source URL, test events | **exist** (code) | `apps/dashboard/src/pages/studio/*` |
| **Animation timeline** | **to build**: each layer has fixed `enter / loop / exit` steps with delay and duration, edited as numbers in the properties panel; there is no timeline view and no keyframes | — |
| Rendering of the templates | **partial**: every template passes server validation without losing layers (test). **No test renders them in a real browser** (R5 open) | `studio.test.ts:54` |

### 1.2 Phase 5: import/export

| Item | State |
|---|---|
| `.sf-overlay` with manifest, HTML/CSS/JS, assets, audio, video, SVG, fonts, variables, bindings, metadata, licence | **exists** ([OVERLAY_FORMAT_SPEC.md](OVERLAY_FORMAT_SPEC.md)) |
| ZIP import, ZIP slip, path traversal, size limits, scan, URL control, sandbox, permissions, preview, confirmation before running code | **exists** ([OVERLAY_SECURITY.md](OVERLAY_SECURITY.md)) |
| StreamElements custom widgets | **exists**: original shim for the documented interfaces. The table of what works and what does not is in [OVERLAY_IMPORT_EXPORT.md](OVERLAY_IMPORT_EXPORT.md) |
| Unsupported StreamElements events: `delete-message(s)`, `bot:counter`, `event:skip`, `alertService:toggleSound`, `widget-button` | **to build** (some), see § 3 |
| Lossless export round-trip | **exists** for the current format. Fields added in M5 must be covered too (§ 7) |

### 1.3 Phase 6: GIF & Sound

All items **exist** from 0.2.0 (code):
- providers: GIPHY and Tenor (from the browser, as their terms require), plus the local library;
- search, trending, categories, favourites, history;
- collections (effect tags, `effects.play_random` by collection);
- the queue with priority, cooldown, dedup and overflow;
- modes: sequential, stack, random position, fullscreen, and Chaos with its own limits;
- GIF requests from chat, with moderation: source, categories, blocklist, allowlist, rating, approval, who may request;
- triggers from commands, channel points, events and automations; the M4 soundboard.

M5 adds nothing here unless the owner asks (§ 3.3).

### 1.4 Phase 12: Creator Tools

| Item | State |
|---|---|
| Follower, subscriber and donation goals | **partial**. A goal is one widget property (metric + target), counted since the last `stream_online` or the last 24 h. There are no saved goals, no start/end dates, no milestones, no goal reached event and no goal list |
| Goal Studio | **to build** |
| Milestone rewards | **to build** (automation triggered when a goal milestone is reached) |
| Event feed, recent events | **exist** (widgets) |
| Top donor | **exists**: one name, donations and Super Chats in the session |
| Top supporters | **to build**: ranking that also counts bits, subs and gifts, by period |
| Tipping page | **not available** (§ 3.2) |
| Giveaway | **exists** in M4 (Community, virtual points only) |
| Contest | **to build**, or covered by M4 polls and giveaways (decision C5) |
| Sponsor banner, social links | **partial**: banner templates and the `social-rotator` widget with free text. No shared list of links |
| Music player, Now Playing | **partial**: the `now-playing` widget shows a global variable (`nowPlaying`). Only an automation or an external API key with `globals:write` can set it today; there is no title, artist, cover or duration |
| Creator profile | **to build** (name, avatar, links, schedule; used by widgets and templates) |

### 1.5 Shared services from M1–M4 that M5 reuses

| Service | Origin | M5 use |
|---|---|---|
| Module registry (`MODULES`, `defaultEnabled`, `dependsOn`), hot enable/disable | M1 | new optional module `creator` |
| QueueManager (lanes) | M1 | **no new lane**: goals and supporters do not queue anything. Effects keep their lane |
| Scheduler (single timer wheel) | M1 | goal start/end, countdown to an end date. No `setInterval` of its own |
| Capabilities / RBAC | M1 | `creator:read`, `creator:write`, `creator:operate` |
| Outbound HTTP (SSRF guard) | M1 | not needed: M5 calls no external service from the server |
| Trigger, action and condition registry, node editor | M2 | triggers `creator.goal_progress`, `creator.goal_reached`, `creator.goal_milestone`; sub-actions for goals and Now Playing |
| Event Bus | core | goals and supporters are updated from bus events, not by scanning the table |
| Unified chat, user profiles | M3 | supporter names come from the M3 profile when linked |
| Points ledger, giveaways, polls | M4 | contest (C5); goals with `metric: points` read the ledger |
| Overlay gateway and `OverlayState` | 0.2.0 | goals, supporters and profile travel in the existing `state` message |

---

## 2. Dependencies on M1–M4

| Depends on | Why | Risk |
|---|---|---|
| M1 module registry | `creator` must be optional and off by default; when off, no listener, no timer, no route | none: same pattern as `community` and `soundboard` |
| M1 Scheduler | goals with an end date; countdown widgets with a fixed end | low |
| M2 registry and editor | milestone rewards are ordinary actions triggered by goal events; no second engine | low: same pattern as M4 triggers |
| M3 profiles | names in top supporters | low: falls back to the event display name |
| M4 ledger | goals on virtual points; contests on polls and giveaways | contests depend on `community` being on |
| 0.2.0 `computeState()` | today every event recomputes `SUM` over the whole `events` table, debounced 400 ms (`studio.ts:65`). Goal Studio must not add more scans of this kind | **medium**: see § 5 |

The M4 open items are **not** dependencies of M5:
- R1–R5;
- the WAL tail (Q4, deferred to M8);
- the web soundboard checks S1–S5.

M5 adds no public page. Nothing here waits for them, and nothing here closes them.

---

## 3. Scope

### 3.1 Included (proposal)

**Overlay Studio (phase 4)**
1. **Animation timeline** in the editor. It has one track per layer, showing enter, loop and exit as bars. You drag a bar to change its delay or duration, and a playhead previews the result.
2. **Keyframes (optional)** for each layer: opacity, x, y, scale and rotation, with easing. The runtime compiles them to the Web Animations API, which the runtime already uses through `anim.ts`. No server rendering is involved. Decision C2.
3. **Animated counters:** an `animate: 'count-up'` option on the `goal`, `counter` and `top-supporters` widgets, done with `requestAnimationFrame` in the browser. It respects `reducedMotion`.
4. **Glass reflection:** a new loop preset, `glass-reflection`, made with CSS only.
5. **Templates for the new widgets:** follower goal, subscriber goal, donation goal, top supporters, Now Playing / music player, and social links. They are original and in the existing styles.
6. **Rendering test** for every template and every widget type in a real browser (C6).

**Import/export (phase 5)**
7. Add the M5 fields to `.sf-overlay` (keyframes, new widget types and options), with a lossless round-trip test.
8. StreamElements shim:
   - `widget-button` (buttons of the `fields`, shown in the review);
   - `event:skip` (skips the current alert of the overlay);
   - `bot:counter` (mapped to StreamForge counters).
   
   `delete-message(s)` and `alertService:toggleSound` stay unsupported and stay documented as such.

**Creator Tools (phase 12)**, in the new optional module `creator`:
9. **Goal Studio:** saved goals, each with:
   - a metric: follows, subs, donations, bits, virtual points, or a custom value;
   - a target;
   - a period: stream, from a date, between two dates, or all time;
   - milestones (for example 25%, 50% and 100%, or absolute values);
   - a currency (donations are counted in their own currency; see risk K4);
   - a "show in overlay" flag.
   
   It also offers manual adjustment (audited) and reset. The `goal` widget can show a saved goal (`goalId`), or keep working as in 0.2.0.
10. **Milestone rewards:**
    - triggers `creator.goal_progress`, `creator.goal_milestone` and `creator.goal_reached` in the M2 registry;
    - sub-actions `creator.goal_adjust`, `creator.goal_reset` and `creator.goal_get`.
    
    A reward is any M2 action: effect, sound, OBS, points.
11. **Top supporters:** a ranking for the stream, 7 days, 30 days or all time. It weights donations, bits, subs and gifted subs, with weights you can configure. It powers a new widget and a sub-action. Donations in different currencies are not mixed (K4).
12. **Now Playing:**
    - can be set by hand in the dashboard, by a sub-action, or through the existing external API and inbound webhook;
    - has a title, an artist, optional cover art (an uploaded asset or an allowed https URL) and an optional duration;
    - shows in the `now-playing` widget with a progress bar when a duration is given.
    
    No streaming service is connected (C3).
13. **Creator profile and social links:**
    - display name, avatar (asset), a short bio, a list of links (platform, label, URL), and an optional weekly schedule;
    - read by the `social-rotator` widget and by templates through `{{creator.*}}`;
    - stored locally and never published by StreamForge.
14. **Contest:** depends on decision C5.

### 3.2 Excluded from 0.3.0

| Item | Reason |
|---|---|
| **Tipping page** | Payments are handled by external providers, and the page would need public exposure. Umbrel has no public URL, and the owner requires conservative settings with no automatic public exposure. StreamForge would not store payment data in any case. Donation events keep arriving from the platforms (Twitch bits, YouTube Super Chat) as they do today |
| Spotify, Apple Music, YouTube Music or Last.fm integrations for Now Playing | They need OAuth, and the redirect URI must be HTTPS or loopback; the Umbrel dashboard is neither. Some also have terms that limit display. Instead, a tool on the PC can push the track through the existing external API or webhook (documented with an example) |
| Import of whole StreamElements overlays, alert boxes or editor data | There is no official export (already documented) |
| Server-side rendering or video export of overlays | Forbidden by phase 1.3: rendering happens in the browser or OBS only |
| New GIF providers | Phase 6 allows "compatible additional providers", but none is needed. Each one adds terms and a key to manage |

### 3.3 Deferred (kept out of M5, nothing removed)

| Item | Where it goes |
|---|---|
| Quiz, trivia, challenges, team battles, ducking, extra original sound packs | stay in the 0.3.0 backlog from M4 (D-45); **not part of M5** |
| Phase 6 polish (shared collections between effects and soundboard, more Chaos presets) | only if the owner asks; the features exist |
| `delete-message(s)` and `alertService:toggleSound` in the StreamElements shim | backlog; they need moderation and alert-queue hooks inside a sandboxed widget |
| Timeline for effects (GIF & Sound) | not requested; effects have their own enter/exit |

---

## 4. Proposed architecture

### 4.1 Modules

| Module | Kind | Change |
|---|---|---|
| `studio` (core) | core | timeline and keyframes in the editor and runtime; new widget options and types; `glass-reflection`; templates; StreamElements shim events. With `creator` off, everything behaves as in 0.2.0–M4 |
| `creator` (**new**) | optional, `defaultEnabled: false`, `dependsOn: []` | Goal Studio, top supporters, Now Playing, creator profile, (contest). Routes `/api/v1/creator/*`, dashboard page `/creator` (lazy) |
| `effects` | optional | unchanged |
| `community` | optional | contest, only if C5 chooses reuse |

**When `creator` is off** (M1 rules):
- no bus subscription, no scheduler task, no routes;
- `goal` widgets with a `goalId` show "goal not available";
- widgets without a `goalId` keep the 0.2.0 behaviour;
- its triggers and sub-actions show as "module off" in the editor.

### 4.2 Flow

```
Platform event ──► Event Bus ──► creator.onEvent (in memory, O(1) per goal)
                                   ├─► goal_progress row updated (one UPDATE per affected goal)
                                   ├─► supporter_totals upsert (one row per user×period bucket)
                                   ├─► crossing a milestone? ──► bus: creator.goal_milestone / goal_reached ──► M2 triggers
                                   └─► studio.scheduleState() (existing 400 ms debounce)
OverlayState.creator ◄── read from the in-memory snapshot (no SUM over events)
```

- **Incremental counting.** A goal keeps its running value. It is updated per event and recomputed from `events` only when the goal is created, its period changes, or someone presses "recount". This avoids adding full scans to the 400 ms state refresh.
- **Dedup.** The bus is at-least-once. Each goal records the last `event.id` it counted (`last_event_id`), and the update is `WHERE last_event_id < ?`, so a replayed event is not counted twice.
- **Test events** (`is_test = 1`) do not move real goals. "Simulate" in Goal Studio moves a preview value only.

### 4.3 Data (additive migrations only)

| Table | Columns (essential) |
|---|---|
| `creator_goals` | `id`, `name`, `metric`, `currency`, `target`, `period` (`stream` | `since` | `range` | `all`), `starts_at`, `ends_at`, `milestones` (JSON), `value`, `last_event_id`, `reached_at`, `enabled`, `created_at`, `updated_at` |
| `creator_goal_log` | `id`, `goal_id`, `kind` (`milestone` | `reached` | `adjust` | `reset` | `recount`), `value`, `by`, `at`. Audit and the goal history |
| `creator_supporters` | `user_key` (platform:id), `display_name`, `bucket` (day, `YYYY-MM-DD`), `donations` (JSON per currency), `bits`, `subs`, `gifts`; PK (`user_key`, `bucket`). Periods are sums over buckets, with a retention you can configure |
| `creator_profile` | a single row: `display_name`, `avatar`, `bio`, `links` (JSON), `schedule` (JSON), `updated_at` |
| `creator_settings` | JSON: supporter weights, retention, Now Playing defaults |

**Overlay doc** (`packages/shared/src/overlay-doc.ts`), all optional, `version` stays `1`:
- `Layer.keyframes?: { prop: 'opacity' | 'x' | 'y' | 'scale' | 'rotation'; at: number; value: number; easing?: string }[]`;
- `Layer.anim.timeline?: { enterAt?: number; exitAt?: number }`, the timeline positions; the existing `delayMs` stays authoritative;
- `WidgetConfig.goalId?`, `WidgetConfig.animate?: 'none' | 'count-up'`, `WidgetConfig.period?`;
- new `WidgetType` values `top-supporters` and `social-links`;
- `LoopPreset` gains `glass-reflection`;
- `OverlayState.creator?: { goals; supporters; nowPlaying; profile }`. It is present only when the module is on.

### 4.4 Interfaces

**HTTP** (all under the dashboard session; nothing public):

| Route | Capability |
|---|---|
| `GET /api/v1/creator` (goals, supporters, now playing, profile, settings) | `creator:read` |
| `PUT/DELETE /api/v1/creator/goals/:id`, `POST …/recount` | `creator:write` |
| `POST /api/v1/creator/goals/:id/adjust`, `…/reset` | `creator:operate` (audited) |
| `PUT /api/v1/creator/now-playing`, `DELETE` (clear) | `creator:operate` |
| `PUT /api/v1/creator/profile`, `PUT /api/v1/creator/settings` | `creator:write` |

**External API** (existing `extapi` keys, same scope naming as `globals:write`):
- new scopes `creator:now_playing` and `creator:goal_adjust`;
- not granted to any existing key automatically.

**Roles:**
- `moderator` gets `creator:read` and `creator:operate`;
- `admin` gets everything except module and user management (as today).

**M2:**
- triggers `creator.goal_progress`, `creator.goal_milestone` (with `goalId` and `milestone` filters) and `creator.goal_reached`;
- sub-actions `creator.goal_adjust`, `creator.goal_reset`, `creator.goal_get`, `creator.now_playing_set`, `creator.now_playing_clear` and `creator.top_supporters`.

**Overlay runtime:**
- `keyframes.ts` compiles keyframes to `Element.animate` and joins them with enter/loop/exit;
- the widgets get count-up and the two new types.

**Dashboard:**
- the Studio gets a timeline panel under the canvas, lazy-loaded with the editor;
- a new `/creator` page, lazy.

### 4.5 What is deliberately not added

- No new queue, scheduler, event system or animation engine.
- No new runtime dependency on the server. On the dashboard and in the runtime too: the timeline is plain React and SVG, keyframes use the native Web Animations API.
- No public page and no new listener port.

---

## 5. Performance impact (targets to measure, not results)

| Item | Expected cost | Target | How it is measured |
|---|---|---|---|
| Idle RAM, `creator` off | none (code not loaded) | ≤ +0.5 MB vs M4 (noise) | `perf-compare.yml`, six-way: 0.2.0 / M1 / M2 / M3 / M4 / M5 |
| Idle RAM, `creator` on | goals and supporters cache in memory | ≤ +2 MB | `measure.mjs` per module |
| Per event, `creator` on | one or two indexed `UPDATE`s, in-memory milestone check | p99 ≤ 1 ms added per event (not 0.1 ms: same WAL tail as M4, Q4) | new `scripts/measure-creator.mjs`, 20 goals, 50 events/s, amd64 and arm64 |
| `computeState()` | unchanged; `creator` adds a read of the in-memory snapshot | no extra SQL per refresh | count of SQL statements per refresh in a test |
| Overlay frame time with keyframes | WAAPI on the compositor for opacity and transform | no dropped frames on a 1080p template with 20 animated layers in Chromium (OBS uses Chromium) | browser test (C6) with `requestAnimationFrame` timing; **not on OBS** |
| Dashboard first load | the timeline sits in the Studio chunk, `/creator` is lazy | main chunk unchanged (± 2 KB) | build output, compared in CI |
| Overlay runtime bundle | `keyframes.ts` and count-up | ≤ +6 KB minified | build output |

If a target is missed, it is reported as missed, as in M4.

## 6. Security

- **No public exposure.** `creator` adds no unauthenticated route. The Browser Source receives goals, supporters and profile through the existing overlay token.
- **The profile and Now Playing are user text.** Widgets render them as text (`textContent`), never as HTML. Link URLs must be `https:`. Cover art follows `cleanSrc` (asset, builtin or allowed https).
- **The supporter list is personal data** (names and amounts):
  - retention can be configured (default 90 days of buckets);
  - deletion is per user and for everything;
  - backups (`.sfbak`) include it;
  - the overlay export (`.sf-overlay`) never includes it.
- **Keyframes** are numbers and enums, clamped by `doc-validate.ts` like every other field. Easing is checked against an allowlist (`linear`, `ease*`, `cubic-bezier(n,n,n,n)`, `steps(n)`), so no CSS injection is possible.
- **StreamElements shim:** `widget-button` runs inside the existing sandboxed frame and only posts to the widget itself. `bot:counter` only reads or writes StreamForge counters the widget was granted in the review.
- **Audit:** goal adjust and reset, profile changes and Now Playing changes made through the API are written to `audit_log`.
- **No payments.** Nothing in M5 handles money or payment data.

## 7. Compatibility, upgrade and rollback

- **Upgrade 0.2.0 or M4 → M5:**
  - the migrations are additive;
  - `creator` is off, so existing goal widgets behave as before (test);
  - existing overlay docs open unchanged.
- **Rollback to 0.2.0:**
  - the database is restored from the pre-migration copy, so goals, supporters, the profile and keyframes created after the upgrade are lost. This is the same situation as R1/R2 and must be listed with them.
- **Export from M5, import into 0.2.0:**
  - 0.2.0's `cleanDoc` drops unknown fields (code), so keyframes, `goalId`, `animate` and the new widget types are **silently dropped**;
  - an unknown loop preset (`glass-reflection`) becomes `none` (`doc-validate.ts:128`).
  
  It imports, but it does not look the same. Under R1 the 0.3.0 export must say so before saving. Proposal: one warning listing the M5-only features used in the overlay.
- **Lossless round-trip** within 0.3.0: export → import gives a deep-equal document, tested for every template and for a document that uses every M5 field.

## 8. Acceptance criteria

M5 is done when all of these hold. Each says its evidence class.

1. **Automatic:** every template (37 plus the new ones) and every widget type renders in a real Chromium in CI, with no console error. A screenshot is compared with the template's own baseline. Rendering happens in the browser on amd64 and arm64 (C6).
2. **Automatic:**
   - every enter, loop and exit preset and every keyframe property animates in that browser;
   - `reducedMotion: 'respect'` disables animations and count-up.
3. **Automatic:** the round-trip `.sf-overlay` export → import is deep-equal for every template and for an "all M5 features" document.
4. **Automatic:** an M5 document passes through 0.2.0's `cleanDoc` (copied into the test as a fixture) without an error, and the export warning lists what will be lost.
5. **Automatic:** Goal Studio:
   - counts correctly per metric, period and currency;
   - a replayed (duplicate) event is not counted twice;
   - test events do not move real goals;
   - milestone and reached events fire exactly once per crossing, also under a burst of 200 events;
   - recount equals the incremental value.
6. **Automatic:** goal triggers start M2 actions (simulated events); adjust and reset are audited and need `creator:operate`.
7. **Automatic:** top supporters, with weights, periods, currencies kept apart, retention and deletion.
8. **Automatic:** Now Playing is set by hand, by a sub-action, through the external API (key with the `creator:now_playing` scope) and through the inbound webhook. A key without the permission gets 403.
9. **Automatic:** the profile and Now Playing text never become HTML in the widget, and non-https links are refused.
10. **Automatic:** with `creator` off:
    - no route answers (404);
    - no bus listener and no scheduler task exist;
    - the 0.2.0 goal widget still works.
11. **Automatic:** the StreamElements shim: `widget-button`, `event:skip` and `bot:counter` work in the sandbox; unsupported events are still listed in the review.
12. **Real (containerized umbrelOS):** upgrade 0.2.0 → M5 and rollback on amd64 and arm64 (`umbrel-update.yml`, `from_version=0.2.0`). M4 and 0.2.0 data are intact after the upgrade, and the M5 data loss on rollback is documented.
13. **Automatic, CI runners:** the § 5 measurements are in a six-way comparison, with any missed target stated.
14. **Manual (local dev instance, browser):**
    - timeline drag;
    - keyframe preview;
    - Goal Studio;
    - Now Playing page;
    - screenshots in the report.
15. All existing tests stay green on Node 26.13.1 and 26.0.0, and no test or security check is removed.

## 9. Test plan (amd64 and arm64)

| Class | What | Where |
|---|---|---|
| **1. Automatic tests** | vitest: goals (incremental vs recount, dedup, milestones, periods, currencies), supporters, Now Playing routes and permissions, profile sanitising, module off, doc validation of the new fields, round-trip, 0.2.0 fixture compatibility, shim events. Browser: template and widget rendering, animations, reduced motion (C6) | `ci.yml` on amd64 (Node 26.13.1 and 26.0.0) and arm64 runners |
| **2. Simulated integrations** | platform events (follow, sub, gift, bits, donation, Super Chat, raid) published on the Event Bus the way the Twitch and YouTube adapters do; Now Playing pushed by a fake PC tool to the external API and webhook | same CI jobs; labelled "simulated" in the report |
| **3. Real APIs** | **none in M5.** M5 calls no external API. Real donations, bits and subs only reach goals through the existing adapters, which stay "not verified" (R3) | — |
| **4. Manual checks** | browser on the local dev instance: editor timeline, keyframes, Goal Studio, profile, Now Playing | my machine; screenshots |
| umbrelOS (real container) | upgrade 0.2.0 → M5, restart, rollback; `measure-creator.mjs` | `umbrel-update.yml` amd64 and arm64 |
| Performance | six-way comparison and the M5 benchmark | `perf-compare.yml` amd64 and arm64 |

## 10. What needs real services, OAuth, OBS or manual checks

None of these can be done by me. They are added to the backlog as "not verified" and are never reported as tested.

| Item | Needs | Class | Backlog |
|---|---|---|---|
| Goals moved by real Twitch follows, subs, gifts and bits | real channel, Twitch OAuth (existing) | real API, owner | R3 |
| Goals moved by real YouTube Super Chats and memberships | Google Cloud project, quota (existing) | real API, owner | R3 |
| Templates, keyframes and count-up **inside real OBS** (frame pacing, audio of templates) | OBS Studio on the owner's PC | manual, owner | R3 |
| Now Playing pushed by a real music tool on the PC (any tool that can call an HTTP API) | the owner's tool and an API key | manual, owner | R3 |
| StreamElements widgets from the owner's own collection | the owner's widgets | manual, owner | R5 / manual |
| umbrelOS on the real Mac Pro, upgrade with M5 data | hardware | real, owner | R4 |
| Store update | 0.3.0 release only | release | R4 |
| Any OAuth music service | **excluded** (§ 3.2) | — | — |

## 11. Risks

| # | Risk | Mitigation |
|---|---|---|
| K1 | **Browser rendering tests need a browser in CI** (C6). Playwright with Chromium is a large *dev* download (~150 MB per job), never in the image | CI-only job, cached; runtime and image unchanged. Alternative: a DOM-only test (happy-dom), which does not prove rendering. It would also give R5 its first browser harness |
| K2 | **Keyframes and the existing enter/loop/exit overlap** (two ways to animate the same property) | keyframes on `transform` and `opacity` are composed (`composite: 'add'`) after enter. The editor warns when both touch the same property. Tested |
| K3 | **0.2.0 silently drops M5 fields** on import | export warning (§ 7), covered by R1 |
| K4 | **Donation goals across currencies:** summing EUR and USD would be wrong, and converting needs exchange rates | a goal has one currency and counts only that one; other currencies are listed apart. No conversion (it would also look like monetary handling) |
| K5 | **Supporter data is personal data** | retention, deletion, excluded from overlay exports (§ 6) |
| K6 | **Scope creep from the long phase 4–6 lists** | § 1 shows that most items exist; M5 only builds the "to build" rows |
| K7 | **The WAL checkpoint tail** also affects goal updates | target set at 1 ms, not 0.1 ms; measured; Q4 stays in M8 |

## 12. Decisions requested from the owner

| # | Decision | Proposal |
|---|---|---|
| **C1** | Where Creator Tools live | a new optional module `creator`, **off by default**, with no dependency. The 0.2.0 goal widget keeps working without it |
| **C2** | Keyframes in the overlay format | yes: optional `Layer.keyframes`, format `version` stays 1. 0.2.0 drops them on import, so the export warns |
| **C3** | Now Playing sources | manual, M2 sub-action, external API and webhook. **No** Spotify or other OAuth music service in 0.3.0 |
| **C4** | Tipping page | **excluded** from 0.3.0 (payments, public exposure) |
| **C5** | Contest | **reuse M4:** a contest is a poll among entries collected by a giveaway-like entry phase, with virtual points only, and needs `community`. Alternative: defer it to the backlog |
| **C6** | Browser rendering tests | Playwright (Chromium) as a **dev dependency, CI only**, never in the image. It also lays the ground for R5. Alternative: happy-dom, which does not prove rendering, so acceptance criteria 1 and 2 would be weaker |
| **C7** | Performance target for `creator` | idle ≤ +2 MB on, ≤ +0.5 MB off; p99 ≤ 1 ms per event; six-way comparison |
| **C8** | StreamElements shim additions | `widget-button`, `event:skip`, `bot:counter`; `delete-message(s)` and `alertService:toggleSound` stay unsupported |

## 13. Increments (after approval)

1. Data, module and Goal Studio core (incremental counting, dedup, milestones, triggers and sub-actions), with tests.
2. Top supporters, Now Playing, profile; routes, permissions, external API; `/creator` page.
3. Runtime: keyframes, count-up, `glass-reflection`, new widgets; doc validation and round-trip; 0.2.0 compatibility fixture and export warning.
4. Editor timeline; new templates.
5. StreamElements shim additions.
6. Browser rendering tests (C6), `measure-creator.mjs`, six-way `perf-compare.yml`, `umbrel-update.yml` with M5 data.
7. Verification on the final commit (CI, perf, umbrelOS on amd64 and arm64), `M5_REPORT.md`, roadmap. Then stop for approval.
