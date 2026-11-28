import type { ConnectorStatus, IntegrationDto } from '@streamforge/shared';
import type { EventBus, EventInput } from './events/bus.ts';
import type { Logger } from './logger.ts';

/**
 * SDK delle integrazioni (Integration Manager).
 *
 * Una nuova piattaforma si aggiunge implementando `Connector` e passandola al
 * registro dal punto di composizione (`src/integrations/index.ts`). Il Core
 * non importa mai integrazioni concrete: vedi DECISIONS ADR-018.
 *
 * Nello Sprint 1 il registro è vuoto: nessuna integrazione reale è ancora
 * implementata, e nessuna viene simulata.
 */

export interface ConnectorManifest {
  id: string;
  name: string;
  /** Capacità dichiarate, es. "events:follow", "actions:chat.send". */
  capabilities: string[];
}

export interface ConnectorContext {
  /** Pubblica un evento normalizzato sull'Event Bus (persistente, deduplicato). */
  emit(event: Omit<EventInput, 'platform'>): void;
  log: Logger;
  setStatus(status: ConnectorStatus, detail?: string | null): void;
}

export interface Connector {
  manifest: ConnectorManifest;
  start(ctx: ConnectorContext): Promise<void> | void;
  stop(): Promise<void> | void;
  /** "Test connessione" dalla dashboard. */
  test?(): Promise<{ ok: boolean; detail: string }>;
}

const ID_RE = /^(plugin:)?[a-z][a-z0-9-]{1,40}$/;

interface Entry {
  connector: Connector;
  status: ConnectorStatus;
  detail: string | null;
}

export class IntegrationRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly log: Logger;
  private readonly bus: EventBus;
  private statusListener: ((dto: IntegrationDto) => void) | null = null;

  constructor(opts: { bus: EventBus; log: Logger }) {
    this.bus = opts.bus;
    this.log = opts.log.child({ module: 'integrations' });
  }

  register(connector: Connector): void {
    const { id } = connector.manifest;
    if (!ID_RE.test(id)) throw new Error(`Id integrazione non valido: ${id}`);
    if (this.entries.has(id)) throw new Error(`Integrazione già registrata: ${id}`);
    this.entries.set(id, { connector, status: 'disconnected', detail: null });
  }

  onStatus(fn: (dto: IntegrationDto) => void): void {
    this.statusListener = fn;
  }

  private ctx(id: string): ConnectorContext {
    const log = this.log.child({ integration: id });
    return {
      log,
      emit: (event) => {
        try {
          this.bus.publish({ ...event, platform: id as EventInput['platform'] });
        } catch (e) {
          log.warn({ err: e }, 'Evento rifiutato dall\'Event Bus');
        }
      },
      setStatus: (status, detail = null) => {
        const entry = this.entries.get(id);
        if (!entry) return;
        entry.status = status;
        entry.detail = detail;
        this.statusListener?.(this.toDto(id, entry));
      },
    };
  }

  async startAll(): Promise<void> {
    for (const [id, entry] of this.entries) {
      try {
        await entry.connector.start(this.ctx(id));
      } catch (e) {
        // Un'integrazione che fallisce non deve impedire l'avvio delle altre.
        entry.status = 'error';
        entry.detail = e instanceof Error ? e.message : String(e);
        this.log.error({ err: e, integration: id }, 'Avvio integrazione fallito');
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const [id, entry] of this.entries) {
      try {
        await entry.connector.stop();
      } catch (e) {
        this.log.error({ err: e, integration: id }, 'Stop integrazione fallito');
      }
    }
  }

  private toDto(id: string, e: Entry): IntegrationDto {
    return { id, name: e.connector.manifest.name, status: e.status, statusDetail: e.detail, capabilities: e.connector.manifest.capabilities };
  }

  list(): IntegrationDto[] {
    return [...this.entries].map(([id, e]) => this.toDto(id, e));
  }
}
