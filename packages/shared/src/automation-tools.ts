// Strumenti dell'Automation Center condivisi tra server e dashboard: visita dell'albero delle
// sub-action, differenze tra due versioni di un'azione, libreria di template originali.

import type { ActionDef, AutomationBundle, CommandDef, SubActionNode, TimerDef, TriggerDef } from './automation.ts';

export type Branch = 'children' | 'elseChildren';

export interface NodePlace {
  /** Id del nodo contenitore (null = primo livello dell'azione). */
  parent: string | null;
  branch: Branch | null;
  index: number;
}

/** Visita in profondità (pre-ordine) di tutti i nodi, con la loro posizione nell'albero. */
export function walkNodes(nodes: SubActionNode[], fn: (n: SubActionNode, place: NodePlace, depth: number) => void, parent: string | null = null, branch: Branch | null = null, depth = 0): void {
  nodes.forEach((n, index) => {
    fn(n, { parent, branch, index }, depth);
    if (n.children) walkNodes(n.children, fn, n.id, 'children', depth + 1);
    if (n.elseChildren) walkNodes(n.elseChildren, fn, n.id, 'elseChildren', depth + 1);
  });
}

export interface FieldChange {
  key: string;
  from: unknown;
  to: unknown;
}

export interface ActionDiff {
  /** Proprietà dell'azione (nome, coda, priorità, cooldown, ingressi della macro…). */
  props: FieldChange[];
  added: { id: string; type: string }[];
  removed: { id: string; type: string }[];
  /** Nodi presenti in entrambe le versioni con tipo, parametri, abilitazione o peso diversi. */
  changed: { id: string; type: string; fields: FieldChange[] }[];
  /** Nodi spostati (altro contenitore, altro ramo o altra posizione). */
  moved: { id: string; type: string; from: NodePlace; to: NodePlace }[];
  triggers: { added: TriggerLike[]; removed: TriggerLike[]; changed: { id: string; type: string; fields: FieldChange[] }[] };
}

type TriggerLike = Pick<TriggerDef, 'id' | 'type' | 'enabled' | 'criteria'>;

/** Campi dell'azione confrontati. `layout` è presentazione: non conta come modifica. */
const ACTION_PROPS = ['name', 'group', 'queueId', 'enabled', 'random', 'concurrent', 'alwaysRun', 'maxAttempts', 'retryDelayMs', 'onError', 'timeoutMs', 'priority', 'cooldownSec', 'userCooldownSec', 'kind', 'inputs', 'outputs'] as const;

const same = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);

/** JSON con le chiavi degli oggetti ordinate: due oggetti uguali danno la stessa stringa. */
export function stableJson(v: unknown): string {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(',')}}`;
}

function fieldChanges(a: Record<string, unknown>, b: Record<string, unknown>, prefix = ''): FieldChange[] {
  const out: FieldChange[] = [];
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) if (!same(a[k], b[k])) out.push({ key: `${prefix}${k}`, from: a[k], to: b[k] });
  return out;
}

export function diffActions(a: ActionDef, b: ActionDef, ta: TriggerLike[] = [], tb: TriggerLike[] = []): ActionDiff {
  const props: FieldChange[] = [];
  for (const k of ACTION_PROPS) if (!same(a[k], b[k])) props.push({ key: k, from: a[k], to: b[k] });

  const index = (list: SubActionNode[]) => {
    const m = new Map<string, { node: SubActionNode; place: NodePlace }>();
    walkNodes(list, (node, place) => m.set(node.id, { node, place }));
    return m;
  };
  const ia = index(a.subActions);
  const ib = index(b.subActions);
  const added: ActionDiff['added'] = [];
  const removed: ActionDiff['removed'] = [];
  const changed: ActionDiff['changed'] = [];
  const moved: ActionDiff['moved'] = [];
  for (const [id, x] of ia) if (!ib.has(id)) removed.push({ id, type: x.node.type });
  for (const [id, y] of ib) {
    const x = ia.get(id);
    if (!x) {
      added.push({ id, type: y.node.type });
      continue;
    }
    const fields: FieldChange[] = [];
    if (x.node.type !== y.node.type) fields.push({ key: 'type', from: x.node.type, to: y.node.type });
    if (x.node.enabled !== y.node.enabled) fields.push({ key: 'enabled', from: x.node.enabled, to: y.node.enabled });
    if ((x.node.weight ?? 1) !== (y.node.weight ?? 1)) fields.push({ key: 'weight', from: x.node.weight, to: y.node.weight });
    fields.push(...fieldChanges(x.node.params ?? {}, y.node.params ?? {}, 'params.'));
    if (fields.length) changed.push({ id, type: y.node.type, fields });
    if (!same(x.place, y.place)) moved.push({ id, type: y.node.type, from: x.place, to: y.place });
  }

  const tMapA = new Map(ta.map((t) => [t.id, t]));
  const tMapB = new Map(tb.map((t) => [t.id, t]));
  const triggers: ActionDiff['triggers'] = { added: [], removed: [], changed: [] };
  for (const [id, t] of tMapA) if (!tMapB.has(id)) triggers.removed.push(t);
  for (const [id, t] of tMapB) {
    const o = tMapA.get(id);
    if (!o) triggers.added.push(t);
    else {
      const fields = [...(o.type !== t.type ? [{ key: 'type', from: o.type, to: t.type }] : []), ...(o.enabled !== t.enabled ? [{ key: 'enabled', from: o.enabled, to: t.enabled }] : []), ...fieldChanges(o.criteria, t.criteria, 'criteria.')];
      if (fields.length) triggers.changed.push({ id, type: t.type, fields });
    }
  }
  return { props, added, removed, changed, moved, triggers };
}

export function isEmptyDiff(d: ActionDiff): boolean {
  return !d.props.length && !d.added.length && !d.removed.length && !d.changed.length && !d.moved.length && !d.triggers.added.length && !d.triggers.removed.length && !d.triggers.changed.length;
}

// ---------------------------------------------------------------------------
// Template originali. Ogni template è un piccolo bundle: l'applicazione lo importa in
// modalità "copia" (id nuovi, nessuna sovrascrittura). I valori da personalizzare (nome della
// scena OBS, URL del webhook) sono segnalati nella descrizione e nei parametri.
// ---------------------------------------------------------------------------

export interface AutomationTemplate {
  id: string;
  name: string;
  category: string;
  description: string;
  /** Integrazioni o moduli necessari per funzionare (informativo). */
  requires: string[];
  bundle: Pick<AutomationBundle, 'actions' | 'triggers'> & Partial<Pick<AutomationBundle, 'commands' | 'timers'>>;
}

const base = (id: string, name: string, subActions: SubActionNode[], extra: Partial<ActionDef> = {}): ActionDef => ({
  id,
  name,
  group: 'Template',
  queueId: 'default',
  enabled: true,
  random: false,
  concurrent: false,
  alwaysRun: false,
  maxAttempts: 1,
  retryDelayMs: 2000,
  onError: 'stop',
  timeoutMs: 60_000,
  priority: 50,
  subActions,
  ...extra,
});
const n = (id: string, type: string, params: Record<string, unknown> = {}, extra: Partial<SubActionNode> = {}): SubActionNode => ({ id, type, enabled: true, params, ...extra });
const trig = (id: string, actionId: string, type: string, criteria: Record<string, unknown> = {}): TriggerDef => ({ id, actionId, type, enabled: true, criteria });
const cmd = (id: string, name: string, aliases: string[], extra: Partial<CommandDef> = {}): CommandDef => ({
  id,
  name,
  enabled: true,
  group: 'Template',
  aliases,
  mode: 'start',
  caseSensitive: false,
  platforms: [],
  roles: [],
  allowUsers: [],
  denyUsers: [],
  allowGroups: [],
  globalCooldownSec: 0,
  userCooldownSec: 0,
  cost: 0,
  maxPerUser: 0,
  maxTotal: 0,
  ignoreBot: true,
  reply: '',
  cooldownReply: '',
  ...extra,
});
const timer = (id: string, name: string, intervalSec: number, lines: number): TimerDef => ({ id, name, enabled: true, repeat: true, intervalSec, randomMaxSec: 0, lines });

export const AUTOMATION_TEMPLATES: AutomationTemplate[] = [
  {
    id: 'tpl-follow-thanks',
    name: 'Ringrazia i nuovi follower',
    category: 'Community',
    description: 'Messaggio in chat e alert negli overlay a ogni nuovo follower, con un cooldown per utente contro i follow/unfollow ripetuti.',
    requires: ['chat'],
    bundle: {
      actions: [base('a1', 'Grazie per il follow', [n('n1', 'chat.send', { platform: 'source', message: 'Grazie %user% per il follow! 💜', reply: false }), n('n2', 'overlay.alert', { overlayId: '', title: '%user%', message: 'Nuovo follower', alertType: 'follow' })], { userCooldownSec: 3600 })],
      triggers: [trig('t1', 'a1', 'event.follow', { platform: '*' })],
    },
  },
  {
    id: 'tpl-raid-welcome',
    name: 'Benvenuto ai raid',
    category: 'Community',
    description: 'Saluta chi arriva in raid e, su Twitch, fa lo shoutout dopo qualche secondo.',
    requires: ['chat', 'twitch'],
    bundle: {
      actions: [base('a1', 'Benvenuto raid', [n('n1', 'chat.send', { platform: 'source', message: 'Benvenuti raider di %user%! Siete in %viewers% 🎉' }), n('n2', 'core.delay', { ms: '4000' }), n('n3', 'chat.shoutout', { user: '%userLogin%' })], { priority: 80 })],
      triggers: [trig('t1', 'a1', 'event.raid', { platform: '*', minViewers: 1 })],
    },
  },
  {
    id: 'tpl-dice',
    name: 'Comando !dado',
    category: 'Giochi',
    description: 'Un dado a sei facce in chat, con cooldown per utente. Nessun punto o premio in gioco.',
    requires: ['chat'],
    bundle: {
      actions: [base('a1', 'Tira il dado', [n('n1', 'core.random_number', { name: 'dado', min: '1', max: '6' }), n('n2', 'chat.send', { platform: 'source', message: '%user% tira il dado: 🎲 %dado%', reply: true })])],
      triggers: [trig('t1', 'a1', 'command', { commandId: 'c1' })],
      commands: [cmd('c1', 'dado', ['!dado'], { userCooldownSec: 10 })],
    },
  },
  {
    id: 'tpl-death-counter',
    name: 'Contatore di morti',
    category: 'Creator',
    description: '!morte aggiunge uno al contatore (solo moderatori e broadcaster), !morti lo mostra a tutti.',
    requires: ['chat'],
    bundle: {
      actions: [
        base('a1', 'Morte +1', [n('n1', 'counter.update', { name: 'morti', operation: 'add', value: '1' }), n('n2', 'counter.get', { name: 'morti', into: 'morti' }), n('n3', 'chat.send', { platform: 'source', message: 'Morti in questa live: %morti% 💀' })]),
        base('a2', 'Mostra morti', [n('n1', 'counter.get', { name: 'morti', into: 'morti' }), n('n2', 'chat.send', { platform: 'source', message: 'Morti finora: %morti%' })]),
      ],
      triggers: [trig('t1', 'a1', 'command', { commandId: 'c1' }), trig('t2', 'a2', 'command', { commandId: 'c2' })],
      commands: [cmd('c1', 'morte', ['!morte'], { roles: ['broadcaster', 'moderator'] }), cmd('c2', 'morti', ['!morti'], { globalCooldownSec: 15 })],
    },
  },
  {
    id: 'tpl-brb',
    name: 'Pausa (BRB)',
    category: 'OBS Studio',
    description: 'Da avviare a mano o da Stream Deck: passa alla scena di pausa e avvisa la chat. Cambia "Pausa" con il nome della tua scena.',
    requires: ['obs', 'chat'],
    bundle: {
      actions: [base('a1', 'Vai in pausa', [n('n1', 'obs.set_scene', { scene: 'Pausa' }), n('n2', 'chat.send', { platform: 'twitch', message: 'Pausa breve, torno subito! ☕' })], { alwaysRun: true, priority: 90 })],
      triggers: [],
    },
  },
  {
    id: 'tpl-safe-http',
    name: 'Richiesta HTTP con gestione degli errori',
    category: 'Rete',
    description: 'Esempio di "Prova / In caso di errore": se la richiesta fallisce (rete, timeout, indirizzo bloccato) l\'errore finisce nel log e l\'azione continua. Sostituisci l\'URL con il tuo servizio.',
    requires: [],
    bundle: {
      actions: [
        base('a1', 'Chiamata a un servizio', [
          n('n1', 'logic.try', {}, { children: [n('n2', 'net.fetch', { url: 'https://example.com/api', method: 'GET', into: 'response', parseJson: true })], elseChildren: [n('n3', 'core.log', { message: 'Servizio non raggiungibile: %lastError%', level: 'warn' })] }),
        ]),
      ],
      triggers: [],
    },
  },
  {
    id: 'tpl-announce-macro',
    name: 'Macro: annuncio in chat e nel log',
    category: 'Macro',
    description: 'Una macro con un ingresso obbligatorio "testo": la richiamano altre azioni con "Chiama macro". Include un\'azione di esempio che la usa.',
    requires: ['chat'],
    bundle: {
      actions: [
        base('m1', 'Annuncio', [n('n1', 'chat.send', { platform: 'source', message: '📣 %testo%' }), n('n2', 'core.log', { message: 'Annuncio: %testo%', level: 'info' }), n('n3', 'core.set_argument', { name: 'inviato', value: 'sì' })], { kind: 'macro', inputs: [{ name: 'testo', required: true }], outputs: ['inviato'] }),
        base('a1', 'Esempio di annuncio', [n('n1', 'core.call_macro', { macroId: 'm1', inputs: '{"testo": "La live è iniziata, benvenuti!"}', prefix: '' })]),
      ],
      triggers: [],
    },
  },
  {
    id: 'tpl-social-timer',
    name: 'Promemoria social a intervalli',
    category: 'Creator',
    description: 'Ogni 15 minuti, solo se in chat sono arrivati almeno 5 messaggi, ricorda i tuoi canali social.',
    requires: ['chat'],
    bundle: {
      actions: [base('a1', 'Promemoria social', [n('n1', 'chat.send', { platform: 'twitch', message: 'Seguimi anche sui social: scrivi qui i tuoi link 🔗' })])],
      triggers: [trig('t1', 'a1', 'timer', { timerId: 'tm1' })],
      timers: [timer('tm1', 'Promemoria social', 900, 5)],
    },
  },
  {
    id: 'tpl-live-discord',
    name: 'Avviso su Discord a inizio live',
    category: 'Rete',
    description: 'Quando la live inizia invia un messaggio a un webhook Discord. Incolla l\'URL del webhook del tuo server nel parametro.',
    requires: [],
    bundle: {
      actions: [base('a1', 'Avviso Discord', [n('n1', 'net.discord', { webhookUrl: 'https://discord.com/api/webhooks/…', content: 'Sono in live! 🔴', username: 'StreamForge' })], { maxAttempts: 3, retryDelayMs: 5000 })],
      triggers: [trig('t1', 'a1', 'event.stream_online', { platform: '*' })],
    },
  },
];
