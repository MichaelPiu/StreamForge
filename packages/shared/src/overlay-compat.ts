import { COMMUNITY_WIDGETS, type Layer, type OverlayDoc } from './overlay-doc.ts';

/**
 * Compatibilità dei documenti con le versioni precedenti (M5, decisione C2).
 *
 * La 0.2.0 importa un `.sf-overlay` della 0.3.0 ma scarta in silenzio i campi che non conosce
 * (`cleanDoc` ricostruisce ogni campo) e sostituisce i preset sconosciuti con `none`. Questa funzione
 * elenca cosa andrebbe perso, così l'esportazione lo dichiara invece di perderlo in silenzio.
 */
export interface CompatLoss {
  /** Funzione M5 usata. */
  feature: 'keyframes' | 'glass-reflection' | 'top-supporters' | 'social-links' | 'goal-studio' | 'animate-none' | 'community-widgets';
  label: string;
  /** Livelli che la usano (nomi). */
  layers: string[];
}

const LABELS: Record<CompatLoss['feature'], string> = {
  keyframes: 'Fotogrammi chiave (timeline): nella 0.2.0 il livello resta fermo',
  'glass-reflection': 'Effetto «Riflesso vetro»: nella 0.2.0 il livello non ha effetto di permanenza',
  'top-supporters': 'Widget «Top supporter»: la 0.2.0 non lo conosce e il livello resta vuoto',
  'social-links': 'Widget «Link social»: la 0.2.0 non lo conosce e il livello resta vuoto',
  'goal-studio': 'Obiettivo del Goal Studio: nella 0.2.0 il widget conta dall’inizio della live',
  'community-widgets': 'Widget della Community (riscatti, saldo, oggetti): la 0.2.0 e la 0.3.0 non li conoscono e il livello resta vuoto',
  'animate-none': 'Numero senza animazione: nella 0.2.0 il numero torna a contare',
};

function walk(ls: Layer[], fn: (l: Layer) => void) {
  for (const l of ls) {
    fn(l);
    if (l.children) walk(l.children, fn);
  }
}

export function v020Losses(docs: OverlayDoc[]): CompatLoss[] {
  const found = new Map<CompatLoss['feature'], Set<string>>();
  const add = (f: CompatLoss['feature'], l: Layer) => {
    const s = found.get(f) ?? new Set<string>();
    s.add(l.name || l.id);
    found.set(f, s);
  };
  for (const d of docs) {
    walk(d.layers, (l) => {
      if (l.keyframes?.length) add('keyframes', l);
      if (l.anim?.loop?.preset === 'glass-reflection') add('glass-reflection', l);
      if (l.widget?.type === 'top-supporters') add('top-supporters', l);
      if (l.widget?.type === 'social-links') add('social-links', l);
      if (l.widget && COMMUNITY_WIDGETS.includes(l.widget.type)) add('community-widgets', l);
      if (l.widget?.goalId) add('goal-studio', l);
      if (l.widget?.animate === 'none') add('animate-none', l);
    });
  }
  return [...found].map(([feature, layers]) => ({ feature, label: LABELS[feature], layers: [...layers].slice(0, 20) }));
}
