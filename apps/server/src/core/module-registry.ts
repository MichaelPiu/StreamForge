import { MODULES, type ModuleInfo, type ModuleStateDto } from '@streamforge/shared';
import type { Database } from './db/database.ts';
import type { Migration } from './db/migrate.ts';

/**
 * Registro dei moduli: quali sono attivi, con quali dipendenze, e perché.
 *
 * - I moduli **core** sono sempre attivi.
 * - I moduli **opzionali** si attivano o disattivano dalla dashboard (solo il proprietario,
 *   capability `system:modules`). Lo stato è salvato in `module_settings`.
 * - `STREAMFORGE_DISABLED_MODULES=effects,extapi` forza la disattivazione (non modificabile
 *   dalla dashboard): utile per l'operatore e per le misure per modulo.
 *
 * Il cambio di stato riavvia il server nello stesso processo: un modulo disattivato non viene
 * importato (import dinamico), non registra rotte e non avvia timer, connessioni o code.
 * Lo schema del database di tutti i moduli resta applicato: i dati di un modulo spento
 * restano intatti e tornano disponibili alla riattivazione.
 */

export const MODULE_REGISTRY_MIGRATIONS: Migration[] = [
  {
    id: 'core/0010_module_settings',
    sql: `
      CREATE TABLE module_settings (
        id         TEXT PRIMARY KEY,
        enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        updated_at TEXT NOT NULL
      );
    `,
  },
];

export class ModuleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function parseDisabledEnv(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}

export class ModuleRegistry {
  private readonly db: Database;
  private readonly defs: readonly ModuleInfo[];
  private readonly forcedOff: Set<string>;
  private stored = new Map<string, boolean>();

  constructor(o: { db: Database; forcedOff?: Set<string>; defs?: readonly ModuleInfo[] }) {
    this.db = o.db;
    this.defs = o.defs ?? MODULES;
    this.forcedOff = o.forcedOff ?? new Set();
    for (const id of this.forcedOff) if (!this.defs.some((d) => d.id === id)) throw new ModuleError('unknown_module', `STREAMFORGE_DISABLED_MODULES: modulo sconosciuto "${id}"`);
    for (const id of this.forcedOff) if (this.def(id)?.kind === 'core') throw new ModuleError('core_module', `STREAMFORGE_DISABLED_MODULES: "${id}" è un modulo core e non si può disattivare`);
  }

  /** Legge lo stato salvato (dopo le migrazioni). */
  load(): void {
    this.stored = new Map(this.db.all<{ id: string; enabled: number }>('SELECT id, enabled FROM module_settings').map((r) => [r.id, r.enabled === 1]));
  }

  private def(id: string): ModuleInfo | undefined {
    return this.defs.find((d) => d.id === id);
  }

  private wanted(id: string): boolean {
    const d = this.def(id);
    if (!d) return false;
    if (d.kind === 'core') return true;
    if (this.forcedOff.has(id)) return false;
    return this.stored.get(id) ?? d.defaultEnabled;
  }

  /** Attivo = voluto e con tutte le dipendenze attive. */
  isEnabled(id: string, seen = new Set<string>()): boolean {
    if (seen.has(id)) return false;
    seen.add(id);
    const d = this.def(id);
    if (!d || !this.wanted(id)) return false;
    return d.dependsOn.every((dep) => this.isEnabled(dep, seen));
  }

  enabledIds(): string[] {
    return this.defs.filter((d) => this.isEnabled(d.id)).map((d) => d.id);
  }

  list(): ModuleStateDto[] {
    return this.defs.map((d) => ({
      ...d,
      enabled: this.isEnabled(d.id),
      forcedOff: this.forcedOff.has(d.id),
      dependents: this.defs.filter((x) => x.dependsOn.includes(d.id) && this.isEnabled(x.id)).map((x) => x.id),
    }));
  }

  /** Cambia lo stato di un modulo opzionale. Ritorna true se lo stato effettivo è cambiato. */
  set(id: string, enabled: boolean): boolean {
    const d = this.def(id);
    if (!d) throw new ModuleError('unknown_module', `Modulo sconosciuto: ${id}`);
    if (d.kind === 'core') throw new ModuleError('core_module', `«${d.title}» è un modulo core: resta sempre attivo`);
    if (this.forcedOff.has(id)) throw new ModuleError('forced_off', `«${d.title}» è disattivato da STREAMFORGE_DISABLED_MODULES`);
    if (enabled) {
      const off = d.dependsOn.filter((dep) => !this.isEnabled(dep));
      if (off.length) throw new ModuleError('dependency_disabled', `Attiva prima: ${off.map((x) => this.def(x)?.title ?? x).join(', ')}`);
    } else {
      const deps = this.defs.filter((x) => x.dependsOn.includes(id) && this.isEnabled(x.id));
      if (deps.length) throw new ModuleError('has_dependents', `Disattiva prima: ${deps.map((x) => x.title).join(', ')}`);
    }
    const before = this.isEnabled(id);
    this.db.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at', [id, enabled ? 1 : 0, new Date().toISOString()]);
    this.stored.set(id, enabled);
    return before !== this.isEnabled(id);
  }
}
