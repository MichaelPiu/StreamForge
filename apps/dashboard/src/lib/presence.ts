// Punti per permanenza (Step 4.4.4): logica pura della sezione «Permanenza in chat» della pagina
// Community, senza React, verificata da test. Il motore è sul server (Step 4.4.2); qui si leggono
// le impostazioni, si validano i campi come il server e si prepara il corpo da salvare.

import { DEFAULT_COMMUNITY_SETTINGS, PRESENCE_LIMITS as L, type PresenceSettings } from '@streamforge/shared';

/** Campi numerici modificabili; `blockMin` è fisso (5 minuti) e non compare come campo. */
export type PresenceField = 'idleMin' | 'pointsPerBlock' | 'liveCap' | 'dailyCap';

export const PRESENCE_FIELDS: readonly { key: PresenceField; label: string; min: number; max: number; unit: string }[] = Object.freeze([
  { key: 'idleMin', label: 'Soglia di inattività', min: L.minIdleMin, max: L.maxIdleMin, unit: 'minuti' },
  { key: 'pointsPerBlock', label: `Punti ogni ${L.blockMin} minuti`, min: L.minPointsPerBlock, max: L.maxPointsPerBlock, unit: 'punti' },
  { key: 'liveCap', label: 'Tetto per live', min: L.minCap, max: L.maxCap, unit: 'punti' },
  { key: 'dailyCap', label: 'Tetto giornaliero', min: L.minCap, max: L.maxCap, unit: 'punti' },
]);

/** Testo dei campi numerici in modifica. */
export type PresenceText = Record<PresenceField, string>;

const field = (k: PresenceField) => PRESENCE_FIELDS.find((f) => f.key === k)!;
const inRange = (k: PresenceField, v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= field(k).min && v <= field(k).max;

/** Impostazioni lette dal server; sezione assente o valori fuori intervallo: i default (spenta). */
export function readPresence(s: { presence?: Partial<PresenceSettings> | null } | null | undefined): PresenceSettings {
  const d = DEFAULT_COMMUNITY_SETTINGS.presence;
  const p = s?.presence && typeof s.presence === 'object' ? s.presence : {};
  const pick = (k: PresenceField) => (inRange(k, p[k]) ? p[k] : d[k]);
  return { enabled: p.enabled === true, idleMin: pick('idleMin'), blockMin: L.blockMin, pointsPerBlock: pick('pointsPerBlock'), liveCap: pick('liveCap'), dailyCap: pick('dailyCap') };
}

export const textFromPresence = (p: PresenceSettings): PresenceText => ({ idleMin: String(p.idleMin), pointsPerBlock: String(p.pointsPerBlock), liveCap: String(p.liveCap), dailyCap: String(p.dailyCap) });

/**
 * Valore di un campo: numero intero (niente decimali, segni o esponenti), entro l'intervallo approvato.
 * `null` se non valido. Il server riconduce all'intervallo; qui si blocca il salvataggio, così ciò
 * che si vede è ciò che viene salvato.
 */
export function parsePresenceField(k: PresenceField, text: string): number | null {
  const raw = text.trim();
  // Il punto è ammesso solo come separatore delle migliaia («100.000»): «1.5» non diventa 15.
  const t = /^\d{1,3}(\.\d{3})+$/.test(raw) ? raw.replace(/\./g, '') : raw;
  if (!/^\d{1,7}$/.test(t)) return null;
  const n = Number(t);
  return inRange(k, n) ? n : null;
}

export const fieldError = (k: PresenceField) => {
  const f = field(k);
  return `Numero intero da ${f.min.toLocaleString('it-IT')} a ${f.max.toLocaleString('it-IT')}`;
};

/** Campi con testo non valido. */
export const presenceErrors = (t: PresenceText): PresenceField[] => PRESENCE_FIELDS.filter((f) => parsePresenceField(f.key, t[f.key]) === null).map((f) => f.key);

/** Impostazioni dalla bozza, o `null` se un campo non è valido. */
export function presenceFromDraft(enabled: boolean, t: PresenceText): PresenceSettings | null {
  const v = Object.fromEntries(PRESENCE_FIELDS.map((f) => [f.key, parsePresenceField(f.key, t[f.key])])) as Record<PresenceField, number | null>;
  if (Object.values(v).some((x) => x === null)) return null;
  return { enabled, idleMin: v.idleMin!, blockMin: L.blockMin, pointsPerBlock: v.pointsPerBlock!, liveCap: v.liveCap!, dailyCap: v.dailyCap! };
}

/** Bozza diversa dai valori salvati: anche un testo non ancora valido conta come modifica. */
export function presenceDirty(saved: PresenceSettings, enabled: boolean, t: PresenceText): boolean {
  const s = textFromPresence(saved);
  return enabled !== saved.enabled || PRESENCE_FIELDS.some((f) => t[f.key] !== s[f.key]);
}

/** Corpo per PUT /api/v1/community/settings: solo la sezione `presence`, le altre impostazioni restano. */
export function presencePayload(p: PresenceSettings): { presence: Omit<PresenceSettings, 'blockMin'> } {
  return { presence: { enabled: p.enabled, idleMin: p.idleMin, pointsPerBlock: p.pointsPerBlock, liveCap: p.liveCap, dailyCap: p.dailyCap } };
}

/** Punti massimi in un'ora di chat continua, prima dei tetti. */
export const pointsPerHour = (p: Pick<PresenceSettings, 'pointsPerBlock'>) => (60 / L.blockMin) * p.pointsPerBlock;
