import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { ChannelRewardLink, ChannelRewardRedemption, ChannelRewardState, RedemptionRecoveryInspection, RestoreHold, RestoreHoldDetail } from '@streamforge/shared';
import { ApiError } from '../src/lib/api-error.ts';
import { EMPTY_LINK, EMPTY_REDEMPTION_FILTERS, adminFailure, createRequest, localOutcome, remoteOutcome } from '../src/lib/channel-rewards.ts';
import { canRelease, currentFacts, reconcileText, unreleasable } from '../src/lib/recovery.ts';
import { oddSelect } from '../src/components/forms.tsx';
import { ActivateDialog, ChannelRewardsTab, LinkForm, RedemptionRow, RepairDialog } from '../src/pages/community/ChannelRewardsTab.tsx';
import { reasonOk } from '../src/pages/community/common.tsx';
import { RecoverDialog } from '../src/pages/community/RedemptionRecovery.tsx';
import { VoiceConsent } from '../src/pages/VoiceConsent.tsx';
import { HoldDetail, HoldRow, RecoveryPage } from '../src/pages/RecoveryPage.tsx';

// Logica e rendering STATICO (react-dom/server) di Channel Points e Recupero, con dati già in cache. Non è un test di interazione: clic,
// focus, doppio clic e layout sono nelle prove nel browser.

const link = (o: Partial<ChannelRewardLink> = {}): ChannelRewardLink => ({ id: 'link-interno', platform: 'twitch', broadcasterId: 'canale-interno', rewardId: 'rw-interno', rewardTitle: 'Cassa', kind: 'inventory', itemId: 'i1', quantity: 2, expiresInSec: null, targetActionId: null, actionId: 'azione-interna', autoFulfill: false, autoCancel: false, enabled: false, activeSince: null, archivedAt: null, createdAt: 1, updatedAt: 1, ...o });
const state = (o: Partial<ChannelRewardState> = {}, l: Partial<ChannelRewardLink> = {}): ChannelRewardState => ({ link: link(l), configuration: 'valid', issues: [], reward: 'available', manageability: 'unknown', wrapper: 'ok', conflicts: { status: 'none_detected', findings: [] }, conflictsKey: null, activation: 'not_available', ...o }) as ChannelRewardState;
const red = (o: Partial<ChannelRewardRedemption> = {}): ChannelRewardRedemption => ({ platform: 'twitch', broadcasterId: 'canale-interno', redemptionId: 'riscatto-interno', rewardId: 'rw-interno', linkId: 'link-interno', user: 'twitch:anna', redeemedAt: 1000, applied: { kind: 'inventory', itemId: 'i1', quantity: 2, expiresInSec: null }, status: 'delivered', operationId: 'op-interna', errorCode: null, createdAt: 1, updatedAt: 1, remote: { status: 'unknown', observedAt: null, pending: null }, held: false, ...o }) as ChannelRewardRedemption;
const all = { write: true, operate: true, adjust: true };
const none = { write: false, operate: true, adjust: false };
const INTERNAL = /link-interno|canale-interno|rw-interno|azione-interna|riscatto-interno|op-interna/;

function render(el: ReactElement, seed: (qc: QueryClient) => void = () => {}, caps: string[] = []) {
  const qc = new QueryClient();
  qc.setQueryData(['auth'], { user: { id: 'u1', username: 'x', role: 'admin' }, capabilities: caps, enabledModules: ['community'] });
  qc.setQueryData(['community', 'inventory-items'], { items: [{ id: 'i1', name: 'Pozione', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, archivedAt: null }], total: 1, max: 300 });
  qc.setQueryData(['automation', 'actions'], []);
  seed(qc);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, el));
}
const page = (p: unknown) => ({ pages: [p], pageParams: [undefined] });
const tab = (links: ChannelRewardState[], can = all, redemptions: ChannelRewardRedemption[] = []) =>
  render(createElement(ChannelRewardsTab, { can }), (qc) => {
    qc.setQueryData(['channel-rewards', 'links'], { links, max: 50 });
    qc.setQueryData(['channel-rewards', 'redemptions', EMPTY_REDEMPTION_FILTERS], page({ redemptions, nextBefore: null }));
  });
const noop = () => undefined;

describe('esiti', () => {
  it('ogni situazione ha il proprio nome; la consegna non si confonde mai con il completamento su Twitch', () => {
    const local = (o: Partial<ChannelRewardRedemption>) => localOutcome(red(o)).label;
    expect([local({}), local({ status: 'rejected', errorCode: 'limit' }), local({ status: 'started' }), local({ status: 'received', errorCode: 'database_busy' }), local({ status: 'received', errorCode: 'configuration_error' }), local({ held: true })]).toEqual(['Consegnato', 'Rifiutato', 'Azione avviata', 'Errore temporaneo', 'Configurazione non valida', 'Sospeso dopo ripristino']);
    const remote = (r: ChannelRewardRedemption['remote'], errorCode: string | null = null) => remoteOutcome(red({ remote: r, errorCode }))?.label;
    expect(remote({ status: 'unknown', observedAt: null, pending: null })).toBe('Stato su Twitch non noto');
    expect(remote({ status: 'fulfilled', observedAt: 1, pending: null })).toBe('Completato su Twitch');
    expect(remote({ status: 'unknown', observedAt: null, pending: 'FULFILLED' })).toBe('Aggiornamento remoto pendente');
    expect(remote({ status: 'unknown', observedAt: null, pending: 'FULFILLED' }, 'remote_timeout')).toBe('Esito remoto incerto');
    expect(remoteOutcome(red({ remote: undefined }))).toBeNull();
  });
  it('un errore è incerto solo se il server può aver scritto', () => {
    expect(adminFailure(new TypeError('rete')).uncertain).toBe(true);
    expect(adminFailure(new ApiError(500, 'internal', 'x')).uncertain).toBe(true);
    expect(adminFailure(new ApiError(503, 'database_busy', 'Occupato'))).toEqual({ code: 'database_busy', message: 'Occupato', uncertain: false });
    expect(adminFailure(new ApiError(409, 'restore_hold', 'Sospeso')).uncertain).toBe(false);
  });
});

describe('modulo del collegamento', () => {
  it('mai `enabled`; ogni campo mancante ha il suo errore; per un’azione niente quantità né Twitch', () => {
    expect(createRequest(EMPTY_LINK, false)).toEqual({ errors: { rewardId: 'Scegli una ricompensa', itemId: 'Scegli un oggetto' } });
    for (const quantity of ['0', '1.5', '-1', '']) expect(createRequest({ ...EMPTY_LINK, rewardId: 'r', itemId: 'i', quantity }, false)).toHaveProperty('errors.quantity');
    expect(createRequest({ ...EMPTY_LINK, rewardId: 'r', itemId: 'i' }, false)).toEqual({ request: { rewardId: 'r', kind: 'inventory', itemId: 'i', quantity: 1, expiresInSec: null, autoFulfill: false, autoCancel: false } });
    expect(createRequest({ ...EMPTY_LINK, rewardId: 'r', kind: 'action', targetActionId: 'a', autoFulfill: true }, true)).toEqual({ request: { rewardId: 'r', kind: 'action', targetActionId: 'a', confirmCoexistence: true } });
  });
  it('aggiornamenti remoti offerti solo se Twitch conferma la gestibilità; salvare non attiva', () => {
    const form = (s: ChannelRewardState) => render(createElement(LinkForm, { state: s, links: [s], onClose: noop, onDone: noop }));
    expect(form(state())).toContain('Twitch non conferma che questa ricompensa sia gestibile');
    expect(form(state({ manageability: 'manageable' }))).toContain('Completa il riscatto dopo la consegna');
    expect(render(createElement(LinkForm, { state: null, links: [], onClose: noop, onDone: noop }), (qc) => qc.setQueryData(['twitch', 'rewards'], []))).toContain('Salvare non attiva il collegamento.');
  });
});

describe('scheda Channel Points', () => {
  it('stato, automazione generata, conflitti e problemi a parole; nessun id interno', () => {
    const h = tab([
      state({ wrapper: 'modified', configuration: 'invalid', issues: ['wrapper_modified'] }),
      state({ issues: ['restore_hold'], configuration: 'invalid' }, { id: 'l2', rewardTitle: 'Sospesa' }),
      state({ conflicts: { status: 'conflict', findings: [{ code: 'manages_redemption', severity: 'conflict', actionId: 'x9', actionName: 'Mia automazione' }] }, conflictsKey: 'impronta-interna' }, { id: 'l3', rewardTitle: 'Attiva', enabled: true, activeSince: 1 }),
    ], all, [red()]);
    for (const t of ['configurazione non valida', 'modificata', 'Ripara…', 'sospeso dopo ripristino', '«Mia automazione» può completare o annullare', 'Disattiva', 'Consegnato', 'Stato su Twitch non noto', '2 × ']) expect(h).toContain(t);
    // Il filtro del registro usa l'id come valore dell'opzione: qui conta ciò che si legge.
    expect(h.replace(/ value="[^"]*"/g, '')).not.toMatch(INTERNAL);
    expect(h).not.toContain('impronta-interna');
  });
  it('sola lettura: nessun comando; elenchi vuoti spiegati', () => {
    const ro = tab([state()], none, [red({ status: 'received', errorCode: 'busy' })]);
    expect(ro).toContain('Cassa');
    expect(ro).not.toMatch(/aria-label="(Attiva|Modifica|Archivia|Ripara) |Esamina su Twitch|Nuovo/);
    const empty = tab([]);
    expect(empty).toContain('Nessun collegamento');
    expect(empty).toContain('Nessun riscatto registrato');
  });
  it('archiviato: resta leggibile solo su richiesta', () => {
    const h = tab([state({ configuration: 'archived' }, { archivedAt: 5 })]);
    expect(h).toContain('Mostra gli archiviati (1)');
    expect(h).not.toContain('aria-label="Attiva Cassa"');
  });
  it('attivazione con conflitti: pulsante spento finché non si conferma; riparazione di un wrapper modificato: idem', () => {
    const p = { onClose: noop, onDone: noop };
    const free = render(createElement(ActivateDialog, { state: state(), ...p }));
    expect(free).not.toContain('type="checkbox"');
    const conflict = render(createElement(ActivateDialog, { state: state({ conflicts: { status: 'conflict', findings: [{ code: 'same_reward', severity: 'conflict', actionId: 'x', actionName: 'Altra' }] }, conflictsKey: 'k' }), ...p }));
    expect(conflict).toContain('Accetto la convivenza');
    expect(conflict).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Attiva/);
    const repair = render(createElement(RepairDialog, { state: state({ wrapper: 'modified' }), ...p }));
    expect(repair).toContain('Sostituisci le modifiche fatte a mano');
    expect(repair).toContain('il collegamento è spento');
  });
  it('riscatto con aggiornamento in attesa: si verifica o si rinuncia; se sospeso, no', () => {
    const row = (o: Partial<ChannelRewardRedemption>) => render(createElement(RedemptionRow, { r: red(o), title: 'Cassa', item: 'Pozione', can: all, onInspect: noop, onChanged: noop }));
    const pending = { remote: { status: 'unknown', observedAt: null, pending: 'FULFILLED' } } as const;
    expect(row(pending)).toMatch(/Consegnato.*Aggiornamento remoto pendente.*Verifica su Twitch.*Rinuncia…/s);
    expect(row({ ...pending, held: true })).not.toContain('Verifica su Twitch');
    expect(row({ status: 'rejected', errorCode: 'limit', operationId: null })).toContain('Esamina su Twitch');
  });
});

describe('recupero', () => {
  const hold: RestoreHold = { id: 'h1', kind: 'redemption', ref: 'twitch:canale-interno:riscatto-interno', restoreId: 'ripristino-interno', reason: 'codice_interno', explanation: 'Il riscatto era aperto nel backup.', previous: null, heldAt: '2026-06-10T10:00:00Z', releasedAt: null, releasedBy: null };
  const seen: RedemptionRecoveryInspection = { linkId: 'link-interno', broadcasterId: 'canale-interno', redemptionId: 'riscatto-interno', registered: null, saved: null, remote: { status: 'UNFULFILLED', user: 'twitch:anna', displayName: 'Anna', redeemedAt: 1 }, applied: { kind: 'inventory', itemId: 'i1', quantity: 2, expiresInSec: null }, result: 'recoverable', blocker: null, acknowledge: [{ code: 'duplicate_delivery_possible', message: 'Può essere già stato consegnato.' }] } as RedemptionRecoveryInspection;

  it('consegna a mano: rischio di seconda consegna in evidenza, conferma e motivazione obbligatorie, Twitch invariato', () => {
    const h = render(createElement(RecoverDialog, { seen, onClose: noop, onDone: noop }));
    for (const t of ['Rischio di seconda consegna', 'Può essere già stato consegnato.', 'Motivazione', 'non viene completato né annullato', 'non prova che non sia stato consegnato']) expect(h).toContain(t);
    expect(h).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Consegna ora/);
    expect([reasonOk('  a '), reasonOk('abc'), reasonOk('x'.repeat(501))]).toEqual([false, true, false]);
  });
  it('una sospensione è chiamata così, mai esito incerto, e non mostra riferimenti o codici', () => {
    const row = render(createElement(HoldRow, { h: hold, onOpen: noop }));
    const detail = render(createElement(HoldDetail, { d: { hold, restore: null, current: { status: 'received', redemptionId: 'riscatto-interno', user: 'twitch:anna' }, otherActive: [], restriction: null } as unknown as RestoreHoldDetail }));
    expect(row).toContain('sospeso dopo ripristino');
    expect(detail).toContain('non concluso');
    for (const h of [row, detail]) expect(h).not.toMatch(/incerto|codice_interno|ripristino-interno|riscatto-interno|canale-interno/);
    expect(currentFacts({ args: 'segreto', actionId: 'x' })).toEqual([]);
  });
  it('restrizioni: solo un contrassegno valido si rilascia', () => {
    expect(unreleasable({ mark: 'valid' })).toBeNull();
    expect(unreleasable({ mark: 'incomplete' } as never)).toContain('Non rilasciabile');
  });
  it('permessi: rilasciare vuole community:adjust e, per esecuzioni e consegne, anche il permesso del loro modulo', () => {
    const adjust = new Set(['community:adjust']);
    expect((['link', 'redemption', 'run', 'delivery'] as const).map((k) => canRelease(adjust, k))).toEqual([true, true, false, false]);
    expect(canRelease(new Set(['automation:run']), 'run')).toBe(false);
  });
  it('pagina: elenco vuoto, credenziali da rigenerare dopo un ripristino, schede secondo il ruolo', () => {
    const view = (restores: unknown[], caps: string[]) => render(createElement(RecoveryPage), (qc) => qc.setQueryData(['recovery', 'restores'], { restores }), caps);
    expect(view([], ['community:read'])).toContain('Nessun ripristino');
    const h = view([{ restoreId: 'ripristino-interno', protocol: 5, backupCreatedAt: '2026-06-05T00:00:00Z', finalizedAt: '2026-06-10T00:00:00Z', active: 2, released: 1 }], ['community:read']);
    for (const t of ['2 sospesi', '1 rilasciati', 'chiavi API', 'webhook in entrata']) expect(h).toContain(t);
    expect(h).not.toMatch(/Esame di un riscatto|Esecuzioni|ripristino-interno/);
    expect(view([], ['community:read', 'community:adjust', 'automation:read', 'events:read'])).toMatch(/Esecuzioni.*Consegne eventi.*Restrizioni residue.*Esame di un riscatto/s);
  });
  it('verifica su Twitch: solo la conferma è un successo', () => {
    const t = (status: string, persisted = true, intent = 'open') => reconcileText({ status, code: null, intent, persisted } as never).tone;
    expect(['matching', 'opposite', 'unfulfilled', 'withheld', 'unread'].map((x) => t(x))).toEqual(['ok', 'bad', 'bad', 'bad', 'bad']);
  });
});

describe('voce nel browser', () => {
  it('il microfono non si accende senza un consenso che dice dove va l’audio', () => {
    const h = render(createElement(VoiceConsent, { onAccept: noop, onClose: noop }));
    expect(h).toContain('Google per Chrome, Microsoft per Edge');
    expect(h).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Attiva il microfono/);
  });
});

describe('editor: valori non previsti', () => {
  it('uno stato del riscatto non valido non appare come la prima scelta', () => {
    const options = [{ value: 'FULFILLED', label: 'Completato' }, { value: 'CANCELED', label: 'Annullato' }];
    expect(oddSelect('FULFILLED', options as never)).toBeNull();
    for (const v of ['completato', '%stato%', '']) expect(oddSelect(v, options as never), v).not.toBeNull();
  });
});
