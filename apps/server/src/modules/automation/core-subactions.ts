import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { OutboundHttp, isNonPublicAddress } from '../../core/net/outbound.ts';
import { BreakSignal, decide, decidePick, failedNodeType, subActionKey, type AutomationEngine, type Flow, type RunCtx } from './engine.ts';
import { stringify } from './vars.ts';
import type { SubActionNode } from '@streamforge/shared';

/**
 * Sub-action del core: logica, variabili, azioni e code, contatori, citazioni, gruppi, punti,
 * file (solo dentro DATA_DIR/files) e rete (HTTP con protezione SSRF, webhook Discord).
 */

const MAX_LOOP = 1000;
const MAX_FILE_BYTES = 1024 * 1024;

export interface CoreOptions {
  filesDir: string;
  /** Permette richieste HTTP verso la rete locale (disattivato di default: SSRF). */
  allowPrivateNetwork: () => boolean;
  broadcastWs: (name: string, data: unknown) => void;
  /** Client HTTP in uscita comune (protezione SSRF nella connessione, limiti, timeout). */
  outbound?: OutboundHttp;
}

/** Indice casuale in [0, n), ripetuto nei nuovi tentativi finché il numero di opzioni non cambia. */
function pickIndex(ctx: RunCtx, node: SubActionNode, n: number): number {
  if (n === 0) return 0;
  return decide(ctx, node, (): [number, number] => [n === 1 ? 0 : Math.floor(Math.random() * n), n], (v) => Array.isArray(v) && v[1] === n && v[0] < n, n > 1)[0];
}

function setArg(ctx: RunCtx, name: unknown, value: unknown) {
  const n = ctx.sub(name).trim();
  if (n) ctx.args.set(n, value);
}

/** Interpreta un valore testuale: numeri e booleani tornano tipizzati, il resto resta testo. */
export function autoType(v: string): unknown {
  const t = v.trim();
  if (t !== '' && Number.isFinite(Number(t)) && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
  return v;
}

export function safeFilePath(base: string, rel: string): string {
  const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  const p = resolve(base, clean);
  if (p !== base && !p.startsWith(base + sep)) throw new Error('Percorso fuori dalla cartella file di StreamForge');
  return p;
}

/** Compatibilità: la verifica degli indirizzi ora sta in core/net/outbound.ts. */
export const isPrivateAddress = isNonPublicAddress;

export function registerCoreSubActions(engine: AutomationEngine, o: CoreOptions): void {
  const r = (t: string, h: (ctx: RunCtx, p: Record<string, unknown>, node: SubActionNode) => Promise<Flow> | Flow) => engine.register(t, h);
  const store = engine.store;
  const outbound = o.outbound ?? new OutboundHttp();

  // --- Logica -----------------------------------------------------------------
  r('logic.if', async (ctx, p, node) => (engine.evalCondition(ctx, p) ? ctx.exec(node.children) : ctx.exec(node.elseChildren)));
  // Prova / In caso di errore: il primo errore nel ramo "prova" ne interrompe il resto e passa al
  // ramo "errore" con %lastError% e %lastErrorType%. Annullamento e timeout non si intercettano.
  r('core.call_macro', async (ctx, p) => {
    let raw: unknown = {};
    const text = typeof p.inputs === 'string' ? p.inputs.trim() : '';
    if (text) {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new Error('Chiama macro: gli ingressi devono essere un oggetto JSON');
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Chiama macro: gli ingressi devono essere un oggetto JSON');
    }
    // Sostituzione dopo il parse: un valore con virgolette non rompe il JSON.
    const inputs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) inputs[k] = typeof v === 'string' ? ctx.sub(v) : v;
    await engine.runMacro(ctx, ctx.sub(p.macroId), inputs, typeof p.prefix === 'string' ? p.prefix : '');
  });
  r('logic.try', async (ctx, _p, node) => {
    ctx.tryDepth++;
    let failed: unknown;
    try {
      return await ctx.exec(node.children);
    } catch (e) {
      if (e instanceof BreakSignal || ctx.signal.aborted) throw e;
      failed = e;
    } finally {
      ctx.tryDepth--;
    }
    // Le voci della traccia dentro il blocco sono già "intercettate" (execNode con tryDepth > 0).
    ctx.args.set('lastError', failed instanceof Error ? failed.message : String(failed));
    ctx.args.set('lastErrorType', failed instanceof Error ? (failedNodeType.get(failed) ?? '') : '');
    ctx.log.push(`↪ errore intercettato: ${failed instanceof Error ? failed.message : String(failed)}`);
    return ctx.exec(node.elseChildren);
  });
  r('logic.while', async (ctx, p, node) => {
    const max = Math.min(Math.max(Number(p.maxIterations ?? 100), 1), MAX_LOOP);
    for (let i = 0; i < max && engine.evalCondition(ctx, p); i++) {
      ctx.args.set('loopIndex', i);
      const f = await ctx.exec(node.children);
      if (f === 'loop_break') break;
    }
  });
  r('logic.repeat', async (ctx, p, node) => {
    const n = Math.min(Math.max(Math.trunc(ctx.num(p.count, 1)), 0), MAX_LOOP);
    for (let i = 0; i < n; i++) {
      ctx.args.set('loopIndex', i);
      const f = await ctx.exec(node.children);
      if (f === 'loop_break') break;
    }
  });
  r('logic.group', async (ctx, p, node) => {
    const kids = (node.children ?? []).filter((c) => c.enabled);
    if (p.random === true) {
      const pick = decidePick(ctx, node, kids);
      return pick ? engine.execNode(ctx, pick) : undefined;
    }
    if (p.concurrent === true) {
      await engine.runParallel(ctx, kids);
      return;
    }
    return ctx.exec(kids);
  });
  r('logic.switch', async (ctx, p, node) => {
    const v = ctx.sub(p.value).trim().toLowerCase();
    const cases = (node.children ?? []).filter((c) => c.enabled && c.type === 'logic.case');
    const hit = cases.find((c) => ctx.sub(c.params.match).trim().toLowerCase() === v && String(c.params.match ?? '') !== '') ?? cases.find((c) => !String(c.params.match ?? '').trim());
    return hit ? ctx.exec(hit.children) : undefined;
  });
  r('logic.case', async (ctx, _p, node) => ctx.exec(node.children));
  r('logic.break', () => {
    throw new BreakSignal();
  });
  r('logic.loop_break', () => 'loop_break');
  r('logic.loop_continue', () => 'loop_continue');
  r('core.delay', async (ctx, p) => {
    const a = Math.max(0, ctx.num(p.ms, 0));
    const b = p.maxMs !== undefined && String(p.maxMs).trim() !== '' ? Math.max(a, ctx.num(p.maxMs, a)) : a;
    const ms = Math.min(a + Math.random() * (b - a), 600_000);
    await new Promise<void>((res, rej) => {
      const stop = () => {
        clearTimeout(t);
        rej(ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('Annullata'));
      };
      const t = setTimeout(() => {
        ctx.signal.removeEventListener('abort', stop);
        res();
      }, ms);
      ctx.signal.addEventListener('abort', stop, { once: true });
    });
  });
  r('core.fail', (ctx, p) => {
    throw new Error(ctx.sub(p.message) || 'Errore');
  });

  // --- Variabili ----------------------------------------------------------------
  r('core.set_argument', (ctx, p) => setArg(ctx, p.name, autoType(ctx.sub(p.value))));
  // Valori casuali ripetuti nei nuovi tentativi (decide): un importo estratto resta lo stesso.
  r('core.random_number', (ctx, p, node) => {
    const a = Math.ceil(ctx.num(p.min, 1));
    const b = Math.floor(ctx.num(p.max, 100));
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const v = decide(ctx, node, () => (lo === hi ? lo : lo + Math.floor(Math.random() * (hi - lo + 1))), (x) => Number.isInteger(x) && (x as number) >= lo && (x as number) <= hi, lo !== hi);
    setArg(ctx, p.name ?? 'randomNumber', v);
  });
  r('core.random_choice', (ctx, p, node) => {
    const opts = ctx.sub(p.options).split('\n').map((s) => s.trim()).filter(Boolean);
    setArg(ctx, p.name ?? 'choice', opts[pickIndex(ctx, node, opts.length)] ?? '');
  });
  r('core.global_set', (ctx, p) => {
    const name = ctx.sub(p.name).trim();
    if (!name) throw new Error('Nome variabile mancante');
    const persisted = p.persisted !== false;
    const val = ctx.sub(p.value);
    const cur = engine.getGlobal(name);
    const next = p.operation === 'add' ? Number(cur ?? 0) + Number(val) : p.operation === 'append' ? `${stringify(cur)}${val}` : autoType(val);
    engine.setGlobal(name, next, persisted);
  });
  r('core.global_get', (ctx, p) => {
    const name = ctx.sub(p.name).trim();
    const v = engine.getGlobal(name);
    setArg(ctx, p.into || name, v === undefined ? autoType(ctx.sub(p.default)) : v);
  });
  r('core.global_delete', (ctx, p) => {
    engine.deleteGlobal(ctx.sub(p.name).trim());
  });
  r('core.user_var_set', (ctx, p) => {
    const user = ctx.sub(p.user).trim().toLowerCase();
    const name = ctx.sub(p.name).trim();
    if (!user || !name) throw new Error('Utente o nome mancante');
    const val = ctx.sub(p.value);
    const next = p.operation === 'add' ? Number(store.getUserVar(user, name) ?? 0) + Number(val) : autoType(val);
    store.setUserVar(user, name, next);
  });
  r('core.user_var_get', (ctx, p) => {
    const user = ctx.sub(p.user).trim().toLowerCase();
    const name = ctx.sub(p.name).trim();
    const v = store.getUserVar(user, name);
    setArg(ctx, p.into || name, v === undefined ? autoType(ctx.sub(p.default)) : v);
  });
  r('core.clear_temp_globals', () => engine.clearTempGlobals());

  // --- Azioni, trigger, code -----------------------------------------------------
  r('core.run_action', async (ctx, p) => {
    const id = ctx.sub(p.actionId);
    if (p.wait === false) engine.enqueueChained(ctx, id);
    else await engine.runInline(ctx, id);
  });
  r('core.set_action_state', (ctx, p) => {
    if (!store.setActionEnabled(ctx.sub(p.actionId), p.enabled !== false)) throw new Error('Azione non trovata');
  });
  r('core.set_trigger_state', (ctx, p) => {
    if (!store.setTriggerEnabled(ctx.sub(p.triggerId), p.enabled !== false)) throw new Error('Trigger non trovato');
  });
  r('core.set_command_state', (ctx, p) => {
    const c = store.command(ctx.sub(p.commandId));
    if (!c) throw new Error('Comando non trovato');
    store.saveCommand({ ...c, enabled: p.enabled !== false });
  });
  r('core.set_timer_state', (ctx, p) => {
    const t = store.timers().find((x) => x.id === ctx.sub(p.timerId));
    if (!t) throw new Error('Timer non trovato');
    store.saveTimer({ ...t, enabled: p.enabled !== false }, ctx.idem.restored);
    engine.onTimersChanged?.();
  });
  const queueOf = (ctx: RunCtx, p: Record<string, unknown>) => {
    const q = store.queue(ctx.sub(p.queueId));
    if (!q) throw new Error('Coda non trovata');
    return q;
  };
  r('queue.pause', (ctx, p) => {
    store.saveQueue({ ...queueOf(ctx, p), paused: p.paused !== false });
    setImmediate(() => engine.pump());
  });
  r('queue.blocking', (ctx, p) => {
    store.saveQueue({ ...queueOf(ctx, p), blocking: p.blocking !== false });
    setImmediate(() => engine.pump());
  });
  r('queue.clear', (ctx, p) => {
    store.clearQueue(queueOf(ctx, p).id);
  });
  r('queue.pending_count', (ctx, p) => setArg(ctx, p.into || 'queuePending', store.pendingCount(queueOf(ctx, p).id)));
  r('core.trigger_custom_event', (ctx, p) => {
    const name = ctx.sub(p.name).trim();
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(name)) throw new Error('Nome evento non valido');
    let data: Record<string, unknown> = {};
    const raw = ctx.sub(p.data).trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
      } catch {
        throw new Error('Dati JSON non validi');
      }
    }
    const chain = ctx.idem.chain + 1;
    if (chain > 16) throw new Error('Catena di eventi personalizzati troppo lunga: possibile ricorsione');
    engine.publish({ platform: 'custom', type: 'custom', user: null, data: { ...data, name, __chain: chain, origin: ctx.action.name } });
  });

  // --- Contatori, citazioni, gruppi, punti --------------------------------------
  r('counter.update', (ctx, p) => {
    const name = ctx.sub(p.name).trim();
    if (!name) throw new Error('Contatore mancante');
    const v = store.updateCounter(name, (p.operation as 'add' | 'set' | 'reset') ?? 'add', ctx.num(p.value, 1));
    ctx.args.set('counter', v);
    ctx.args.set(`counter.${name}`, v);
  });
  r('counter.get', (ctx, p) => setArg(ctx, p.into || 'counter', store.counter(ctx.sub(p.name).trim())));
  r('quote.add', (ctx, p) => {
    const text = ctx.sub(p.text).trim();
    if (!text) throw new Error('Testo della citazione vuoto');
    const n = store.addQuote(text, ctx.sub(p.author).trim() || 'anonimo', String(ctx.args.get('userLogin') ?? '') || null, String(ctx.args.get('platform') ?? '') || null);
    ctx.args.set('quoteNumber', n);
    ctx.args.set('quote', text);
    engine.publish({ platform: 'system', type: 'quote_added', data: { number: n, text } });
  });
  r('quote.get', (ctx, p) => {
    const raw = ctx.sub(p.number).trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : null;
    const q = store.quote(n);
    ctx.args.set('quoteFound', !!q);
    if (q) {
      ctx.args.set('quoteNumber', q.number);
      ctx.args.set('quote', q.text);
      ctx.args.set('quoteAuthor', q.author);
      ctx.args.set('quoteDate', q.createdAt.slice(0, 10));
    }
  });
  r('quote.delete', (ctx, p) => {
    ctx.args.set('quoteDeleted', store.deleteQuote(ctx.num(p.number, -1)));
  });
  r('quote.count', (ctx, p) => setArg(ctx, p.into || 'quoteCount', store.quoteCount()));
  const userArg = (ctx: RunCtx, v: unknown) => ctx.sub(v).trim().replace(/^@/, '').toLowerCase();
  r('group.add_user', (ctx, p) => {
    const g = ctx.sub(p.group).trim();
    if (store.addToGroup(g, userArg(ctx, p.user))) engine.publish({ platform: 'system', type: 'group_changed', data: { group: g, change: 'added', target: userArg(ctx, p.user) } });
  });
  r('group.remove_user', (ctx, p) => {
    const g = ctx.sub(p.group).trim();
    if (store.removeFromGroup(g, userArg(ctx, p.user))) engine.publish({ platform: 'system', type: 'group_changed', data: { group: g, change: 'removed', target: userArg(ctx, p.user) } });
  });
  r('group.clear', (ctx, p) => {
    const g = ctx.sub(p.group).trim();
    store.clearGroup(g);
    engine.publish({ platform: 'system', type: 'group_changed', data: { group: g, change: 'cleared' } });
  });
  const pointsUser = (ctx: RunCtx, v: unknown) => {
    const login = userArg(ctx, v);
    if (!login) throw new Error('Utente mancante');
    const platform = String(ctx.args.get('platform') ?? 'twitch');
    return { key: login.includes(':') ? login : `${platform === 'system' ? 'twitch' : platform}:${login}`, login };
  };
  // Le tre sotto-azioni sui punti usano una chiave stabile tra i tentativi (subActionKey): un nuovo
  // tentativo della stessa esecuzione non accredita né trasferisce due volte.
  r('points.add', (ctx, p, node) => {
    const u = pointsUser(ctx, p.user);
    const res = store.addPoints(u.key, u.login, Math.trunc(ctx.num(p.amount, 0)), false, { kind: 'automation', idemKey: subActionKey(ctx, node), ref: ctx.runId, reason: `Azione ${ctx.action.name}`.slice(0, 120) });
    ctx.args.set('points', res.balance);
  });
  r('points.get', (ctx, p) => setArg(ctx, p.into || 'points', store.points(pointsUser(ctx, p.user).key)));
  r('points.transfer', (ctx, p, node) => {
    const from = pointsUser(ctx, p.from);
    const to = pointsUser(ctx, p.to);
    const amount = Math.trunc(ctx.num(p.amount, 0));
    if (amount <= 0) throw new Error('Importo non valido');
    if (from.key === to.key) throw new Error('Trasferimento a sé stessi');
    // Un'unica transazione: o entrambe le righe del registro o nessuna.
    const ok = store.ledger.transfer({ from: from.key, fromName: from.login, to: to.key, toName: to.login, amount, idemKey: subActionKey(ctx, node), actor: null, reason: `Azione ${ctx.action.name}`.slice(0, 120) });
    ctx.args.set('transferOk', ok.ok);
  });
  r('points.leaderboard', (ctx, p) => {
    const prefix = ctx.sub(p.into).trim() || 'top';
    const list = store.leaderboard(Number(p.limit ?? 5));
    list.forEach((e, i) => {
      ctx.args.set(`${prefix}${i + 1}`, e.displayName);
      ctx.args.set(`${prefix}${i + 1}Points`, e.points);
    });
    ctx.args.set(`${prefix}Text`, list.map((e, i) => `${i + 1}. ${e.displayName} (${e.points})`).join(' · '));
  });
  r('points.award_active', (ctx, p, node) => {
    const amount = Math.trunc(ctx.num(p.amount, 0));
    const users = store.activeChatters(Math.max(1, Number(p.minutes ?? 10)) * 60_000);
    const base = subActionKey(ctx, node);
    for (const u of users) {
      const key = u.user.includes(':') ? u.user : `twitch:${u.user}`;
      // Impronta dell'utente: la chiave resta sotto i 200 caratteri del registro anche con nomi lunghi.
      const who = createHash('sha256').update(key.toLowerCase()).digest('hex').slice(0, 24);
      store.addPoints(key, u.displayName, amount, false, { kind: 'automation', idemKey: `${base}:${who}`, ref: ctx.runId, reason: 'Punti agli attivi' });
    }
    ctx.args.set('awardedUsers', users.length);
  });

  // --- Rete ----------------------------------------------------------------------
  r('net.fetch', async (ctx, p) => {
    const method = String(p.method ?? 'GET').toUpperCase();
    let headers: Record<string, string> = {};
    const rawH = ctx.sub(p.headers).trim();
    if (rawH) {
      try {
        headers = JSON.parse(rawH) as Record<string, string>;
      } catch {
        throw new Error('Header JSON non validi');
      }
    }
    const url = ctx.sub(p.url);
    let res;
    try {
      res = await outbound.request({ url, method, headers, body: ['GET', 'HEAD'].includes(method) ? null : ctx.sub(p.body), policy: o.allowPrivateNetwork() ? 'lan' : 'public', timeoutMs: 10_000, maxResponseBytes: 256 * 1024, signal: ctx.signal });
    } catch (e) {
      // Il suggerimento vale solo quando la rete locale è davvero spenta (non per loopback e metadati).
      if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'blocked' && !o.allowPrivateNetwork()) throw new Error(`${e.message} (attiva la rete locale nelle impostazioni delle automazioni se necessario)`, { cause: e });
      throw e;
    }
    const text = res.text();
    const into = ctx.sub(p.into).trim() || 'response';
    let body: unknown = text;
    if (p.parseJson !== false) {
      try {
        body = JSON.parse(text);
      } catch {
        /* testo */
      }
    }
    ctx.args.set(into, body);
    ctx.args.set(`${into}Status`, res.status);
    if (res.status >= 400) ctx.log.push(`HTTP ${res.status} da ${new URL(res.url).host}`);
  });
  r('net.discord', async (ctx, p) => {
    const url = ctx.sub(p.webhookUrl).trim();
    if (!/^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) throw new Error('URL webhook Discord non valido');
    const body: Record<string, unknown> = { content: ctx.sub(p.content).slice(0, 2000), allowed_mentions: { parse: [] } };
    const username = ctx.sub(p.username).trim();
    if (username) body.username = username.slice(0, 80);
    const res = await outbound.request({ url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), policy: 'public', timeoutMs: 10_000, maxResponseBytes: 64 * 1024, signal: ctx.signal });
    if (!res.ok) throw new Error(`Discord ha risposto HTTP ${res.status}`);
  });
  r('net.websocket_broadcast', (ctx, p) => {
    let data: unknown = ctx.sub(p.data);
    try {
      data = JSON.parse(String(data));
    } catch {
      /* testo */
    }
    o.broadcastWs(ctx.sub(p.name), data);
  });

  // --- File (sandbox DATA_DIR/files) -----------------------------------------------
  mkdirSync(o.filesDir, { recursive: true, mode: 0o700 });
  const base = resolve(o.filesDir);
  r('file.write', (ctx, p) => {
    const f = safeFilePath(base, ctx.sub(p.path));
    const text = ctx.sub(p.text) + (p.append !== false ? '\n' : '');
    if (existsSync(f) && statSync(f).size + text.length > MAX_FILE_BYTES) throw new Error('File troppo grande (massimo 1 MB)');
    mkdirSync(dirname(f), { recursive: true });
    if (p.append !== false) appendFileSync(f, text, { mode: 0o600 });
    else writeFileSync(f, text, { mode: 0o600 });
  });
  r('file.read_lines', (ctx, p, node) => {
    const f = safeFilePath(base, ctx.sub(p.path));
    if (!existsSync(f)) throw new Error('File non trovato');
    if (statSync(f).size > MAX_FILE_BYTES) throw new Error('File troppo grande');
    const lines = readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
    const into = ctx.sub(p.into).trim() || 'line';
    ctx.args.set(`${into}Count`, lines.length);
    if (p.mode === 'all') ctx.args.set(into, lines.join('\n'));
    else if (p.mode === 'line') ctx.args.set(into, lines[Math.trunc(ctx.num(p.line, 1)) - 1] ?? '');
    else ctx.args.set(into, lines[pickIndex(ctx, node, lines.length)] ?? '');
  });
  r('file.exists', (ctx, p) => setArg(ctx, p.into || 'fileExists', existsSync(safeFilePath(base, ctx.sub(p.path)))));

  // --- Varie -------------------------------------------------------------------------
  r('core.log', (ctx, p) => {
    const msg = ctx.sub(p.message).slice(0, 1000);
    ctx.log.push(msg);
    const lvl = p.level === 'error' ? 'error' : p.level === 'warn' ? 'warn' : 'info';
    engine.log[lvl]({ action: ctx.action.name }, msg);
  });
  r('core.comment', () => undefined);
}

export function filesDirOf(dataDir: string): string {
  return join(dataDir, 'files');
}
