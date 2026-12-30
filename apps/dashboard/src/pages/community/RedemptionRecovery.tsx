import { useEffect, useRef, useState } from 'react';
import type { ChannelRewardRedemption, RedemptionRecoveryInspection, RedemptionRecoveryResult, RemoteReconcileResult } from '@streamforge/shared';
import { api } from '../../lib/api.ts';
import { localOutcome, viewerName } from '../../lib/channel-rewards.ts';
import { ttlText } from '../../lib/inventory.ts';
import { RECOVERY_RESULT, RECOVERY_URL, REMOTE_READ, reconcileText } from '../../lib/recovery.ts';
import { Badge, Button, Notice, useToast } from '../../components/ui.tsx';
import { ConfirmDialog, Time, useAction, useCatalog } from './common.tsx';

const URL = `${RECOVERY_URL}/redemptions`;

/** Esame di un riscatto, letto adesso da Twitch, e consegna confermata a mano. Non aggiorna mai Twitch. */
export function RedemptionRecovery({ linkId, redemptionId, onRecovered }: { linkId: string; redemptionId: string; onRecovered: () => void }) {
  const toast = useToast();
  const [seen, setSeen] = useState<RedemptionRecoveryInspection | null>(null);
  const [ask, setAsk] = useState(false);
  const { act, busy, failure } = useAction();
  const alive = useRef(true);
  const inspect = () =>
    act(async () => {
      // Un esame vecchio non resta sullo schermo mentre si legge di nuovo, né se la lettura fallisce.
      setSeen(null);
      const r = await api.post<RedemptionRecoveryInspection>(`${URL}/inspect`, { linkId, redemptionId });
      if (alive.current) setSeen(r);
    });
  const first = useRef(inspect);
  useEffect(() => {
    alive.current = true;
    void first.current();
    return () => {
      alive.current = false;
    };
  }, []);
  return (
    <div className="space-y-3 text-sm">
      {busy && <p role="status" className="text-muted">Lettura del riscatto da Twitch…</p>}
      {failure && <div role="alert"><Notice tone="bad" title={failure.message} /></div>}
      {seen && <InspectionView seen={seen} />}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={() => void inspect()} disabled={busy}>Esamina di nuovo</Button>
        {seen?.result === 'recoverable' && <Button variant="danger" disabled={busy} onClick={() => setAsk(true)}>Consegna a mano…</Button>}
      </div>
      {ask && seen && (
        <RecoverDialog
          seen={seen}
          onClose={() => setAsk(false)}
          onDone={(r) => {
            toast('ok', r.status === 'recovered' ? `Consegnato: ${r.quantity} × ${r.itemName}. Su Twitch non è cambiato nulla.` : 'Era già consegnato: nessun oggetto aggiunto');
            setAsk(false);
            onRecovered();
            void inspect();
          }}
        />
      )}
    </div>
  );
}

export function InspectionView({ seen }: { seen: RedemptionRecoveryInspection }) {
  const catalog = useCatalog();
  const result = RECOVERY_RESULT[seen.result];
  const local = seen.registered && localOutcome(seen.registered);
  const a = seen.applied;
  return (
    <>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt className="text-muted">Esito dell’esame</dt>
        <dd><Badge tone={result.tone}>{result.label}</Badge></dd>
        <dt className="text-muted">In StreamForge</dt>
        <dd>{local ? <Badge tone={local.tone}>{local.label}</Badge> : 'non registrato: non prova che non sia stato consegnato'}</dd>
        <dt className="text-muted">Su Twitch, adesso</dt>
        <dd>{seen.remote.status === 'unread' ? 'non leggibile' : <>{REMOTE_READ[seen.remote.status]} · <bdi>{seen.remote.displayName || viewerName(seen.remote.user)}</bdi> · <Time ms={seen.remote.redeemedAt} /></>}</dd>
        {a.kind === 'inventory' && (
          <>
            <dt className="text-muted">Consegna prevista</dt>
            <dd className="break-words">{a.quantity} × <bdi>{catalog.data?.items.find((i) => i.id === a.itemId)?.name ?? 'oggetto non più nel catalogo'}</bdi> · {a.expiresInSec === null ? 'durata del catalogo' : ttlText(a.expiresInSec)}</dd>
          </>
        )}
      </dl>
      {seen.blocker && <Notice tone="warn" title="Consegna a mano non disponibile">{seen.blocker.message}</Notice>}
    </>
  );
}

/** Le conferme arrivano dal server e si mostrano per intero: l'invio ripete esattamente quelle. */
export function RecoverDialog({ seen, onClose, onDone }: { seen: RedemptionRecoveryInspection; onClose: () => void; onDone: (r: RedemptionRecoveryResult) => void }) {
  const twice = seen.acknowledge.some((a) => a.code === 'duplicate_delivery_possible');
  return (
    <ConfirmDialog
      title="Consegnare a mano questo riscatto?"
      confirm="Consegna ora"
      danger
      reason
      checks={seen.acknowledge.map((a) => ({ id: a.code, label: a.message }))}
      uncertainHint="La consegna potrebbe essere riuscita: chiudi ed esamina di nuovo. Se risulta «già consegnato» non ripeterla."
      onClose={onClose}
      onConfirm={async (reason) => onDone(await api.post<RedemptionRecoveryResult>(`${URL}/recover`, { linkId: seen.linkId, redemptionId: seen.redemptionId, reason, acknowledge: seen.acknowledge.map((a) => a.code) }))}
    >
      {twice && <Notice tone="bad" title="Rischio di seconda consegna">StreamForge non può sapere se lo spettatore ha già ricevuto l’oggetto dopo il backup. Controlla il suo inventario prima di continuare.</Notice>}
      <InspectionView seen={seen} />
      <p className="text-sm text-muted">La consegna riguarda solo l’inventario. Il riscatto su Twitch non viene completato né annullato.</p>
    </ConfirmDialog>
  );
}

/** Aggiornamento su Twitch senza conferma: rileggerlo o rinunciarvi. Nessuno dei due invia l'aggiornamento. */
export function RemoteIntentActions({ r, onChanged }: { r: Pick<ChannelRewardRedemption, 'broadcasterId' | 'redemptionId'>; onChanged: () => void }) {
  const toast = useToast();
  const { act, busy, failure } = useAction();
  const [ask, setAsk] = useState(false);
  const key = { broadcasterId: r.broadcasterId, redemptionId: r.redemptionId };
  const verify = () =>
    act(async () => {
      const t = reconcileText(await api.post<RemoteReconcileResult>(`${URL}/reconcile`, key));
      toast(t.tone, t.text);
      onChanged();
    });
  return (
    <>
      <Button className="!h-7 !px-2 text-xs" onClick={() => void verify()} loading={busy}>Verifica su Twitch</Button>
      <Button className="!h-7 !px-2 text-xs" onClick={() => setAsk(true)} disabled={busy}>Rinuncia…</Button>
      {failure && <span role="alert" className="text-xs text-bad">{failure.message}</span>}
      {ask && (
        <ConfirmDialog
          title="Rinunciare all’aggiornamento su Twitch?"
          confirm="Rinuncia"
          danger
          reason
          checks={[{ id: 'incerto', label: 'Ho capito che su Twitch può essere già stato applicato: StreamForge non lo controllerà più' }]}
          onClose={() => setAsk(false)}
          onConfirm={async (reason) => {
            await api.post(`${URL}/close-intent`, { ...key, reason });
            toast('ok', 'Aggiornamento abbandonato');
            setAsk(false);
            onChanged();
          }}
        >
          <p className="text-sm">StreamForge smette di attendere una conferma. Il riscatto su Twitch e la consegna già registrata non cambiano.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
