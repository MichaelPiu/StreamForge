import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthStatus, Diagnostics, ModuleStateDto } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Card, Notice, PageHeader } from '../components/ui.tsx';
import { Toggle, useRun } from '../components/forms.tsx';

/** Attende che il server, riavviato nello stesso processo, torni a rispondere. */
async function waitForServer(): Promise<void> {
  const until = Date.now() + 30_000;
  await new Promise((r) => setTimeout(r, 600));
  while (Date.now() < until) {
    try {
      const r = await fetch('/healthz', { cache: 'no-store' });
      if (r.ok) return;
    } catch {
      /* in riavvio */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

export function ModulesPage() {
  const qc = useQueryClient();
  const auth = qc.getQueryData<AuthStatus>(['auth']);
  const canManage = (auth?.capabilities ?? []).includes('system:modules');
  const modules = useQuery({ queryKey: ['modules'], queryFn: () => api.get<ModuleStateDto[]>('/api/v1/system/modules') });
  const diag = useQuery({ queryKey: ['diagnostics', 'modules'], queryFn: () => api.get<Diagnostics>('/api/v1/system/diagnostics'), refetchInterval: 10_000 });
  const { run, busy } = useRun();
  const [restarting, setRestarting] = useState(false);

  const toggle = (m: ModuleStateDto, enabled: boolean) =>
    void run(m.id, async () => {
      const r = await api.put<{ restarting: boolean }>(`/api/v1/system/modules/${m.id}`, { enabled });
      if (r.restarting) {
        setRestarting(true);
        await waitForServer();
        // Pagine e navigazione dipendono dai moduli attivi: si ricarica tutto.
        location.reload();
      } else await qc.invalidateQueries({ queryKey: ['modules'] });
    });

  const core = modules.data?.filter((m) => m.kind === 'core') ?? [];
  const optional = modules.data?.filter((m) => m.kind === 'optional') ?? [];
  const tasks = diag.data?.tasks ?? [];
  const queues = diag.data?.queues ?? [];

  return (
    <>
      <PageHeader
        title="Moduli"
        description="Ogni modulo opzionale si può spegnere: un modulo disattivato non viene caricato, non apre connessioni e non avvia timer. I suoi dati restano nel database e tornano disponibili alla riattivazione."
      />
      {restarting && (
        <Notice tone="info" title="Riavvio del server in corso">
          StreamForge si ricostruisce con i nuovi moduli: gli overlay in OBS si ricollegano da soli.
        </Notice>
      )}
      {!canManage && (
        <Notice tone="info" title="Solo lettura">
          Solo il proprietario può attivare o disattivare i moduli.
        </Notice>
      )}
      <div className="mt-4 grid gap-6 lg:grid-cols-2">
        <Card title="Moduli opzionali" description="Cambiare stato riavvia il server nello stesso processo (circa un secondo).">
          <div className="space-y-3">
            {optional.map((m) => (
              <div key={m.id} className="rounded-lg border border-line px-3 py-2.5">
                {canManage && !m.forcedOff ? (
                  <Toggle checked={m.enabled} onChange={(v) => !busy && !restarting && toggle(m, v)} label={m.title} hint={m.description} />
                ) : (
                  <div className="text-sm">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{m.title}</span>
                      <Badge tone={m.enabled ? 'ok' : 'neutral'}>{m.enabled ? 'attivo' : 'disattivato'}</Badge>
                    </div>
                    <div className="mt-0.5 text-xs text-faint">{m.description}</div>
                  </div>
                )}
                {m.forcedOff && <div className="mt-1.5 text-xs text-warn">Disattivato da STREAMFORGE_DISABLED_MODULES: si cambia solo dalla configurazione del container.</div>}
                {m.dependents.length > 0 && <div className="mt-1.5 text-xs text-faint">Usato da: {m.dependents.join(', ')}</div>}
              </div>
            ))}
          </div>
        </Card>
        <div className="space-y-6">
          <Card title="Moduli core" description="Sempre attivi: il resto della piattaforma si appoggia su di loro.">
            <div className="space-y-1.5">
              {core.map((m) => (
                <div key={m.id} className="flex items-start gap-2 text-sm">
                  <Badge tone="violet">core</Badge>
                  <div>
                    <div className="font-medium">{m.title}</div>
                    <div className="text-xs text-faint">{m.description}</div>
                  </div>
                </div>
              ))}
            </div>
          </Card>
          <Card title="Compiti periodici attivi" description="Scheduler unico: un compito esiste solo finché serve (per esempio il ping degli overlay con almeno una sorgente aperta).">
            {tasks.length === 0 ? (
              <div className="text-sm text-faint">Nessun compito periodico: il server è a riposo.</div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="text-faint">
                  <tr>
                    <th className="py-1 font-medium">Modulo</th>
                    <th className="font-medium">Compito</th>
                    <th className="font-medium">Ogni</th>
                    <th className="font-medium">Esecuzioni</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((t) => (
                    <tr key={`${t.owner}/${t.name}`} className="border-t border-line">
                      <td className="py-1">{t.owner}</td>
                      <td>{t.name}</td>
                      <td>{t.everyMs ? `${Math.round(t.everyMs / 1000)} s` : 'una volta'}</td>
                      <td>{t.runs}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
          <Card title="Code" description="Queue Manager comune: code delle azioni ed effetti.">
            {queues.length === 0 ? (
              <div className="text-sm text-faint">Nessuna coda attiva.</div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="text-faint">
                  <tr>
                    <th className="py-1 font-medium">Coda</th>
                    <th className="font-medium">In attesa</th>
                    <th className="font-medium">In corso</th>
                    <th className="font-medium">Avviate</th>
                    <th className="font-medium">Rifiutate</th>
                  </tr>
                </thead>
                <tbody>
                  {queues.map((q) => (
                    <tr key={q.name} className="border-t border-line">
                      <td className="py-1">{q.name}</td>
                      <td>{q.queued}</td>
                      <td>
                        {q.running}/{q.capacity}
                      </td>
                      <td>{q.started}</td>
                      <td>{q.rejected + q.displaced}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
