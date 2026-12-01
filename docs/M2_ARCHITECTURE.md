# M2: Automation Center (architecture and test plan)

> **Branch:** `milestone/platform-expansion`.
> - Nothing gets published: no image, no store change, no intermediate release.
> - 0.2.0 stays the rollback point.
>
> **Rule for this document:** for every feature, the report says how it was verified:
> - **automatic test**;
> - **simulated integration** (a fake server in the tests);
> - **real integration** (OBS or Twitch in person: done by the owner, not by me).

## 1. What already exists (0.2.0 and M1)

| Phase 2 feature | State | Where |
|---|---|---|
| Actions, sub-actions (~90 types), triggers (~40 types) | ✅ | `shared/automation.ts`, `automation/engine.ts` |
| Conditions (17 operators, groups, roles) | ✅ `logic.if`, `logic.switch`/`case` | `engine.evalCondition`, `vars.ts` |
| Global variables (persistent and temporary), user variables, arguments (local variables) | ✅ | `store.ts`, `vars.ts` |
| Argument stack | ✅ arguments per run, shared by the inline "Esegui azione" | `RunCtx.args` |
| Branching, loops (while, repeat, break, continue), sequences, random, parallel | ✅ | `core-subactions.ts` |
| Action queues (blocking, parallel, paused, Always Run), persistent | ✅ on the M1 Queue Manager | `engine.laneFor` |
| Cooldown | ⚠️ only on chat commands | `commands.ts` |
| Timers, cron scheduler | ✅ but with their own `setTimeout`s (outside the M1 Scheduler) | `automation/scheduler.ts` |
| Retry with backoff, `onError` stop/continue, timeout | ✅ | `engine.execute` |
| Event routing, custom events (trigger + sub-action) | ✅ | `engine` + `core.trigger_custom_event` |
| History | ✅ 7 days, text log per run | `automation_runs` |
| Import and export | ✅ `streamforge.automation` bundle | `module.ts` |
| Backup and restore | ✅ full encrypted backup of the DB | `core/backup.ts` |
| Editor | ⚠️ nested list (form), not a node editor | `AutomationsPage.tsx` |

## 2. Gaps M2 closes

| # | Gap | Solution (reusing M1, without duplicating) |
|---|---|---|
| G1 | **Priority** in the action queues (today FIFO) | `priority` field 0–100 on the action, and on the run (manual or API override). `priority` column on `automation_runs` with an index; `nextQueued` orders by priority, then FIFO. Same lane of the Queue Manager |
| G2 | **Cooldown** on actions (global and per user) | `cooldownSec` and `userCooldownSec` on the action. They apply to runs started by triggers, not to manual tests. Skips are counted (`cooldown` counter in the queue stats), not written to the history, so cooldowns don't flood it |
| G3 | **Structured error handling** | `logic.try` sub-action: the `children` branch is "try", the `elseChildren` branch is "catch", with `%lastError%` and `%lastErrorType%` |
| G4 | **Macros** | Action with `kind: 'macro'`, declared inputs and outputs. `core.call_macro` runs it with **isolated arguments** (inputs only) and copies only the outputs back to the caller. Same engine, same depth limits. Versions and export are shared with actions |
| G5 | **Step-by-step debugger** | (a) **Trace** for every run: node, outcome, duration, error. Capped at 500 entries, stored in the `trace` column. (b) **Debug sessions** from the dashboard: breakpoints on nodes, step, continue, stop, argument state on pause. A dedicated `automation:debug` lane (capacity 1) keeps the live queues free. Automatic abort after 10 minutes paused. **The sub-actions run for real**: no fake "dry run" |
| G6 | **Versioning** with diff and restore | `automation_action_versions` table: one snapshot per save, the last 50 kept per action. Restore creates a new version. Versions of deleted actions are kept for 30 days, so the action can be restored. Structural diff (`diffActions`, nodes added, removed or changed, with parameters) in `shared`, tested on the server |
| G7 | **Autosave** | `automation_action_drafts` table: the editor saves the draft (debounced) **without touching the active action**. "Salva" publishes it, creates a version and deletes the draft. Reopening offers to resume it |
| G8 | **Templates** | Library of original templates in `shared`. Each one creates actions, triggers and the commands it needs through the existing import path. User templates ("Save as template") in `automation_templates` |
| G9 | **Integrations expose their actions** | Registry: `engine.register(type, handler, descriptor?)`, plus trigger descriptors registered by modules. `/catalog` returns what the active modules registered, plus what belongs to disabled modules marked "unavailable". **Smart Device:** the category appears only when a provider registers (M6). Nothing simulated |
| G10 | **Visual node editor** | See § 3 |
| G11 | **Timers outside the Scheduler** | The engine's due-run pump, the TimerDef timers and cron move to the M1 Scheduler (`ctx.scheduler`). The only timers left are the per-run timeout and `core.delay`, bound to a single run |

## 3. Visual editor: a single engine, two views

The tree of `SubActionNode`s **stays the only executable format**. The graph is a view of it, and conversion goes both ways (pure functions in `packages/shared/src/automation-graph.ts`):

- `toGraph(action, triggers)`:
  - one **Start** node (action properties: queue, priority, random, parallel, cooldown, errors);
  - **Trigger** nodes connected to Start;
  - one node per sub-action.
- **Edges** with semantic ports:
  - `next`: sequence;
  - `body`: first child of a container;
  - `then` / `else`: If, and Try/Catch;
  - `case`: the cases of Switch.
- **Deterministic layout** when the action has no saved positions.
- `toTree(graph)` validates the graph, then rebuilds the tree. It rejects:
  - a node with two parents;
  - a cycle;
  - a disconnected node;
  - a port not allowed for its type (e.g. `body` on a non-container node);
  - two `next` edges from the same port.

  Each error carries the id of its node, so the editor highlights it.
- **Positions:** saved in the optional field `ActionDef.layout`. They are not part of the tree and are ignored by the engine.
- **Exit criterion (roadmap):** every action opens in the editor and comes back identical: `toTree(toGraph(a))` ≡ `a`, ignoring only `layout`.

**Dashboard:**
- `@xyflow/react` (MIT, pure JS, decision D3) is loaded **only** in the editor route, as a separate chunk. The list page doesn't change.
- **Editing:**
  - palette by category with drag and drop;
  - connections with port validation;
  - node and action duplication;
  - undo and redo;
  - contextual parameters, generated from the catalog as today.
- **Test, debug, versions:**
  - **Test**: runs with editable arguments;
  - **Debug**: breakpoints on nodes, trace highlighted on the graph;
  - **Versions** panel with diff and restore.
- **Starting points:** autosaved draft; create from template.
- **Fallback:** the list editor stays available as an "accessible view" and for quick edits.

Node types requested by phase 2, mapped onto real catalog types:

| Editor node | Sub-action or trigger |
|---|---|
| Trigger | any `TriggerDef` |
| Condition, Branch | `logic.if`, `logic.switch`/`case`, `logic.try` |
| Action | `core.run_action`, `core.call_macro` |
| Delay | `core.delay` |
| Variable | `core.set_argument`, `core.global_*`, `core.user_var_*` |
| Loop | `logic.while`, `logic.repeat`, break, continue |
| Random | `logic.group` (random), `core.random_*` |
| Queue | `queue.*` |
| Webhook / HTTP Request | `net.discord`, `net.fetch` (Outbound HTTP from M1) |
| OBS Action | `obs.*` (OBS module) |
| Audio Action | `effects.sound*`, `bridge.speak` |
| Overlay Action | `overlay.*` |
| Smart Device Action | **appears only when a provider registers it (M6)**, never simulated |

## 4. Data and compatibility

- **Additive migrations** (`automation/0003…`):
  - `priority` and `trace` on `automation_runs`, plus the index;
  - `automation_action_versions`, `automation_action_drafts`, `automation_templates`.
  - Existing actions are untouched (new fields have defaults).
- **Rollback to 0.2.0:**
  - 0.2.0 refuses a DB with unknown migrations;
  - rollback goes through the pre-migration copy, as in M1 (already tested in `umbrel-update.yml`).
- **Export:**
  - the bundle stays `version: 1`, with optional fields (`priority`, `cooldown*`, `kind`, `inputs`, `outputs`, `layout`);
  - a 0.2.0 bundle imports unchanged.
- **Permissions:**
  - debugging and versions use the existing capabilities (`automation:run` for test and debug, `automation:write` for restore and templates);
  - no new role.

## 5. Performance

- **Trace:** an in-memory array (≤ 500 entries), written in the same `UPDATE` that already closes the run, so no extra query. Arguments are snapshotted only in debug sessions.
- **Budget, checked with an A/B run against M1 on the same runner:**
  - throughput and p95 within noise;
  - idle RAM ≤ +2 MB;
  - the editor costs nothing until it is opened (lazy chunk).
- **Dashboard:**
  - the first load must not grow;
  - the editor chunk is measured and reported.

## 6. Test plan

| Area | Automatic tests (vitest) | Type |
|---|---|---|
| Graph ⇄ tree | Round-trip of every template, every action in the existing test fixtures and **1,000 random trees** (seeded generator, all container types). Validation: cycles, two parents, disconnected nodes, wrong ports | automatic |
| Diff | Added, removed, moved and changed nodes; identical actions → empty diff | automatic |
| Priority | Paused queue + 3 priorities → order on resume; FIFO at equal priority; persistence across a restart | automatic |
| Cooldown | Global and per user; manual test not blocked; counter in the stats | automatic |
| Try/Catch | Error in the try → catch with `%lastError%`; no error → catch skipped; nested | automatic |
| Macros | Arguments isolated (the macro doesn't see or change the caller's arguments), outputs copied, recursion limit, a macro is not triggerable | automatic |
| Versions and drafts | Save → version; restore; limit of 50; restore after deletion; a draft doesn't change the active action | automatic |
| Debugger | Breakpoint → pause with state; step, continue, stop; timeout; debug lane separate from the live queues; permissions (a moderator can debug, not restore) | automatic |
| Registry | A sub-action registered by a module appears in the catalog; disabling the module makes it "unavailable" | automatic |
| Scheduler | The automation timers (pump, TimerDef, cron) appear in `scheduler.list()` and disappear when not needed | automatic |
| Load | 2,000 events with the trace active: none lost or duplicated, as in M1 | automatic |
| Migration | 0.2.0 DB → M2: existing actions identical and executable; `umbrel-update.yml` from 0.2.0 | automatic (CI) |
| Editor (dashboard) | Typecheck and lint; conversion tested on the server. Checks in the dev server's browser (screenshots): open existing actions, edit, invalid connections, debug, versions. **No browser E2E test** (no new dependency) | manual check in the browser preview |
| OBS, Twitch actions in the editor | Run through the same handlers as 0.2.0, with simulated tests already present | simulated; **real** = owner's test |

## 7. Increments (each one: tests green, commit, CI)

1. **Engine:** Scheduler (G11), registry (G9), priority (G1), cooldown (G2), Try/Catch (G3).
2. **Versions, drafts, templates** (G6, G7, G8).
3. **Macros** (G4).
4. **Debugger:** trace and debug sessions (G5).
5. **Graph model** in `shared` and the round-trip tests.
6. **Visual editor** (G10) in the dashboard, lazy.
7. **Measurements** (A/B against M1 and 0.2.0, bundle), CI on amd64/arm64, documents, **M2 report**. Then I stop and wait for approval: M3 does not start.
