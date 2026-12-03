import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Download, KeyRound, RotateCw, ShieldAlert, Upload } from 'lucide-react';
import type { BackupInfoDto, SecurityStatusDto } from '@streamforge/shared';
import { api, ApiError, downloadFile, saveBlob, uploadFile } from '../lib/api.ts';
import { timeAgo } from '../lib/format.ts';
import { Badge, Button, Card, Field, Input, Modal, Notice, PageHeader, useToast } from '../components/ui.tsx';

const RESET_CONFIRMATION = 'SCARTA I SEGRETI';
const errorText = (e: unknown) => (e instanceof ApiError ? e.message : 'Errore imprevisto');
const when = (iso: string | null) => (iso ? `${new Date(iso).toLocaleString()} (${timeAgo(new Date(iso).getTime())})` : 'mai');

export function useSecurityStatus() {
  return useQuery({ queryKey: ['security'], queryFn: () => api.get<SecurityStatusDto>('/api/v1/security/status'), refetchInterval: 60_000 });
}

/** Avviso globale mostrato sopra ogni pagina quando le chiavi sono bloccate o manca la recovery key. */
export function SecurityBanner({ onOpen }: { onOpen: () => void }) {
  const { data } = useSecurityStatus();
  if (!data) return null;
  const open = (
    <Button className="h-8 text-xs" onClick={onOpen}>
      Apri Sicurezza dati
    </Button>
  );
  if (data.state === 'locked') {
    return (
      <div className="mb-6">
        <Notice tone="bad" title="Chiavi di cifratura non disponibili" action={open}>
          Gli overlay esistenti continuano a funzionare, ma non è possibile vedere o creare segreti finché non sblocchi con la recovery key o ripristini un backup.
        </Notice>
      </div>
    );
  }
  if (data.recovery.status !== 'confirmed') {
    return (
      <div className="mb-6">
        <Notice tone="warn" title={data.recovery.status === 'none' ? 'Recovery key non ancora creata' : 'Recovery key da confermare'} action={open}>
          Senza recovery key un backup non può essere ripristinato su un altro server, e la perdita della chiave locale renderebbe i segreti irrecuperabili.
        </Notice>
      </div>
    );
  }
  return null;
}

/** Visualizzazione una tantum della recovery key, poi conferma reinserendola. */
function RecoveryKeyFlow({ initialKey, onDone }: { initialKey: string | null; onDone: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [key] = useState(initialKey);
  const [step, setStep] = useState<'show' | 'confirm'>(initialKey ? 'show' : 'confirm');
  const [saved, setSaved] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(key!);
      toast('ok', 'Recovery key copiata: incollala subito nel tuo gestore di password');
    } catch {
      toast('bad', 'Copia non riuscita: selezionala e copiala a mano');
    }
  };
  const download = () => {
    const text = `StreamForge — recovery key\n\n${key}\n\nCreata il ${new Date().toLocaleString()}.\nServe per ripristinare un backup su un altro server o dopo la perdita della chiave locale.\nConservala offline o in un gestore di password. Chi la possiede, insieme a un backup, può leggerne i dati.\n`;
    saveBlob(new Blob([text], { type: 'text/plain' }), 'streamforge-recovery-key.txt');
  };
  const confirm = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/v1/security/recovery-key/confirm', { recoveryKey: typed });
      toast('ok', 'Recovery key confermata');
      void qc.invalidateQueries({ queryKey: ['security'] });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (step === 'show' && key) {
    return (
      <Modal title="La tua recovery key">
        <Notice tone="warn" title="Viene mostrata solo adesso">
          StreamForge non la conserva: se chiudi questa finestra senza salvarla, dovrai generarne una nuova. Se perdi la recovery key e anche la cartella dati originale, i tuoi backup non saranno più decifrabili da nessuno, nemmeno dagli sviluppatori.
        </Notice>
        <div className="rounded-lg border border-line-strong bg-bg px-4 py-4 text-center font-mono text-[15px] leading-7 tracking-wide break-all select-all" data-testid="recovery-key">
          {key}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button onClick={copy}>
            <Copy className="size-4" /> Copia
          </Button>
          <Button onClick={download}>
            <Download className="size-4" /> Scarica come file .txt
          </Button>
        </div>
        <label className="flex items-start gap-2.5 text-sm">
          <input type="checkbox" className="mt-0.5 size-4 accent-violet" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          Ho salvato la recovery key in un posto sicuro, fuori da questo server.
        </label>
        <div className="flex justify-end">
          <Button variant="primary" disabled={!saved} onClick={() => setStep('confirm')}>
            Continua
          </Button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title="Conferma la recovery key" onClose={onDone}>
      <p className="text-sm text-muted">Inseriscila di nuovo, copiandola da dove l'hai salvata: così verifichiamo che la copia sia corretta. Trattini, spazi e minuscole non contano.</p>
      <form onSubmit={confirm} className="space-y-4">
        <Field label="Recovery key">
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" placeholder="XXXXX-XXXXX-…" required />
        </Field>
        {error && <p className="text-sm text-bad">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onDone}>
            Conferma più tardi
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            Conferma
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function PasswordPrompt({ title, children, confirmLabel, danger, onSubmit, onClose }: { title: string; children?: ReactNode; confirmLabel: string; danger?: boolean; onSubmit: (password: string) => Promise<void>; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(password);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        {children}
        <Field label="Password del tuo account">
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
        </Field>
        {error && <p className="text-sm text-bad">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Annulla
          </Button>
          <Button type="submit" variant={danger ? 'danger' : 'primary'} loading={busy}>
            {confirmLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function waitForRestart(): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = async () => {
      try {
        if ((await fetch('/healthz', { cache: 'no-store' })).ok && Date.now() - start > 1500) return resolve();
      } catch {
        /* server in riavvio */
      }
      setTimeout(tick, 1000);
    };
    setTimeout(tick, 1000);
  });
}

export function SecurityPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const status = useSecurityStatus();
  const [flow, setFlow] = useState<{ key: string | null } | null>(null);
  const [prompt, setPrompt] = useState<'create' | 'rotate' | 'reset' | 'backup' | null>(null);
  const [keepKey, setKeepKey] = useState('');
  const [resetText, setResetText] = useState('');
  const [unlockKey, setUnlockKey] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [restore, setRestore] = useState<BackupInfoDto | null>(null);
  const [restoreKey, setRestoreKey] = useState('');
  const [restorePassword, setRestorePassword] = useState('');
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['security'] });

  const s = status.data;
  if (!s) return <PageHeader title="Sicurezza dati" description="Caricamento…" />;
  const recoveryTone = s.recovery.status === 'confirmed' ? 'ok' : s.recovery.status === 'pending' ? 'warn' : 'bad';
  const recoveryLabel = { none: 'non creata', pending: 'da confermare', confirmed: 'confermata' }[s.recovery.status];

  // SR-10: la password si chiede di nuovo; un errore resta nella finestra (PasswordPrompt).
  const backup = async (password: string) => {
    setBusy('backup');
    try {
      const { blob, fileName, headers } = await downloadFile('/api/v1/backup', { password });
      setPrompt(null);
      saveBlob(blob, fileName);
      toast('ok', headers.get('x-streamforge-backup-recovery') === 'included' ? 'Backup scaricato' : 'Backup scaricato, ma senza recovery key: si potrà ripristinare solo su questa installazione');
      refresh();
    } finally {
      setBusy(null);
    }
  };

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    setRestoreError(null);
    setBusy('upload');
    try {
      setRestore(await uploadFile<BackupInfoDto>('/api/v1/backup/restore/upload', file));
    } catch (err) {
      toast('bad', errorText(err));
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const applyRestore = async (e: FormEvent) => {
    e.preventDefault();
    setRestoreError(null);
    setBusy('restore');
    try {
      await api.post('/api/v1/backup/restore/apply', { password: restorePassword, ...(restoreKey ? { recoveryKey: restoreKey } : {}) });
      setRestarting(true);
      await waitForRestart();
      location.assign('/');
    } catch (err) {
      setRestoreError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const unlock = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('unlock');
    try {
      await api.post('/api/v1/security/unlock', { recoveryKey: unlockKey });
      setUnlockKey('');
      toast('ok', 'Chiavi sbloccate');
      refresh();
      void qc.invalidateQueries({ queryKey: ['overlays'] });
    } catch (err) {
      toast('bad', errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <PageHeader title="Sicurezza dati" description="Chiavi di cifratura, recovery key, backup e ripristino." />

      {restarting && (
        <Modal title="Ripristino in corso">
          <p className="text-sm text-muted">Il backup è stato verificato e StreamForge si sta riavviando per applicarlo. Al termine dovrai accedere di nuovo con le credenziali contenute nel backup.</p>
        </Modal>
      )}
      {flow && <RecoveryKeyFlow initialKey={flow.key} onDone={() => (setFlow(null), refresh())} />}
      {prompt === 'backup' && (
        <PasswordPrompt title="Scarica il backup" confirmLabel="Scarica" onClose={() => setPrompt(null)} onSubmit={backup}>
          <p className="text-sm text-muted">Il backup contiene tutti i dati di StreamForge: per scaricarlo conferma la password.</p>
        </PasswordPrompt>
      )}
      {prompt === 'create' && (
        <PasswordPrompt
          title={s.recovery.status === 'none' ? 'Genera la recovery key' : 'Sostituisci la recovery key'}
          confirmLabel="Genera"
          onClose={() => setPrompt(null)}
          onSubmit={async (password) => {
            const r = await api.post<{ recoveryKey: string }>('/api/v1/security/recovery-key', { password });
            setPrompt(null);
            setFlow({ key: r.recoveryKey });
            refresh();
          }}
        >
          {s.recovery.status !== 'none' && <Notice tone="warn" title="La recovery key attuale smetterà di valere">I backup già creati restano apribili solo con la recovery key che era attiva quando li hai creati: conservala finché li tieni.</Notice>}
        </PasswordPrompt>
      )}
      {prompt === 'rotate' && (
        <PasswordPrompt
          title="Ruota la master key"
          confirmLabel="Ruota"
          onClose={() => setPrompt(null)}
          onSubmit={async (password) => {
            const r = await api.post<{ recoveryKey: string | null; reencrypted: number }>('/api/v1/security/rotate', { password, ...(keepKey ? { recoveryKey: keepKey } : {}) });
            setPrompt(null);
            setKeepKey('');
            toast('ok', `Master key sostituita: ${r.reencrypted} segreti cifrati di nuovo`);
            if (r.recoveryKey) setFlow({ key: r.recoveryKey });
            refresh();
          }}
        >
          <p className="text-sm text-muted">Viene generata una nuova master key e tutti i segreti vengono cifrati di nuovo in un'unica operazione. Gli URL degli overlay non cambiano.</p>
          <Field label="Recovery key attuale (facoltativa)" hint="Se la inserisci resta valida anche per la nuova chiave. Se la lasci vuota ne viene generata una nuova, da salvare.">
            <Input value={keepKey} onChange={(e) => setKeepKey(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" />
          </Field>
        </PasswordPrompt>
      )}
      {prompt === 'reset' && (
        <PasswordPrompt
          title="Scarta i segreti cifrati"
          confirmLabel="Scarta definitivamente"
          danger
          onClose={() => setPrompt(null)}
          onSubmit={async (password) => {
            const r = await api.post<{ discarded: number }>('/api/v1/security/reset', { password, confirm: resetText });
            setPrompt(null);
            setResetText('');
            toast('ok', `${r.discarded} segreti scartati: rigenera gli URL degli overlay`);
            refresh();
            void qc.invalidateQueries({ queryKey: ['overlays'] });
          }}
        >
          <Notice tone="bad" title="Operazione irreversibile">
            I segreti cifrati (URL degli overlay e, in futuro, token delle piattaforme) vengono eliminati e tutti gli URL degli overlay revocati. Eventi, overlay e account restano. Usala solo se non hai né la recovery key né un backup.
          </Notice>
          <Field label={`Per confermare scrivi: ${RESET_CONFIRMATION}`}>
            <Input value={resetText} onChange={(e) => setResetText(e.target.value)} autoComplete="off" />
          </Field>
        </PasswordPrompt>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Chiavi di cifratura" description="I segreti nel database sono cifrati con AES-256-GCM. La master key resta in un file del volume dati, mai nel database né nei backup.">
          {s.state === 'locked' ? (
            <div className="space-y-4">
              <Notice tone="bad" title={s.lockReason === 'mismatch' ? 'La chiave su disco non corrisponde ai dati' : 'Master key mancante'}>
                {s.lockReason === 'mismatch'
                  ? 'Il file keys/master.key appartiene a un’altra installazione. Non è stato sovrascritto.'
                  : 'Il file keys/master.key non c’è, ma il database contiene dati cifrati. StreamForge non ha generato una chiave nuova, per non renderli illeggibili.'}
              </Notice>
              {s.canUnlockWithRecoveryKey ? (
                <form onSubmit={unlock} className="space-y-3">
                  <Field label="Sblocca con la recovery key">
                    <Input value={unlockKey} onChange={(e) => setUnlockKey(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" required />
                  </Field>
                  <Button type="submit" variant="primary" loading={busy === 'unlock'}>
                    <KeyRound className="size-4" /> Sblocca
                  </Button>
                </form>
              ) : (
                <p className="text-sm text-muted">Il file di recupero non è disponibile: ripristina un backup con la sua recovery key. Se non hai né l'una né l'altro, i segreti non sono recuperabili.</p>
              )}
              <Button variant="danger" onClick={() => setPrompt('reset')}>
                <ShieldAlert className="size-4" /> Scarta i segreti e riparti
              </Button>
            </div>
          ) : (
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
              <dt className="text-muted">Stato</dt>
              <dd>
                <Badge tone="ok">disponibili</Badge>
              </dd>
              <dt className="text-muted">Identificativo</dt>
              <dd className="font-mono text-[13px]">{s.masterKeyId}</dd>
              <dt className="text-muted">Creata</dt>
              <dd>{when(s.masterKeyCreatedAt)}</dd>
              <dt className="text-muted">Ultima rotazione</dt>
              <dd>{when(s.lastRotationAt)}</dd>
            </dl>
          )}
          {s.state === 'ready' && (
            <div className="mt-5">
              <Button onClick={() => setPrompt('rotate')}>
                <RotateCw className="size-4" /> Ruota la master key
              </Button>
            </div>
          )}
        </Card>

        <Card
          title="Recovery key"
          description="Una chiave da 256 bit mostrata una sola volta. Serve a ripristinare un backup su un altro server, o a sbloccare i dati se la master key va persa."
          action={<Badge tone={recoveryTone}>{recoveryLabel}</Badge>}
        >
          <div className="space-y-4">
            {s.recovery.status === 'none' && (
              <Notice tone="warn" title="Non hai ancora una recovery key">
                Se perdi la cartella dati e non hai una recovery key, i tuoi backup non saranno decifrabili da nessuno, nemmeno dagli sviluppatori.
              </Notice>
            )}
            {s.recovery.id && (
              <p className="text-sm text-muted">
                Identificativo <span className="font-mono text-ink">{s.recovery.id}</span>, creata {when(s.recovery.createdAt)}
                {s.recovery.confirmedAt ? `, confermata ${when(s.recovery.confirmedAt)}` : ''}.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {s.state === 'ready' && (
                <Button variant={s.recovery.status === 'none' ? 'primary' : 'secondary'} onClick={() => setPrompt('create')}>
                  <KeyRound className="size-4" /> {s.recovery.status === 'none' ? 'Genera la recovery key' : 'Sostituisci'}
                </Button>
              )}
              {s.recovery.status === 'pending' && (
                <Button variant="primary" onClick={() => setFlow({ key: null })}>
                  Conferma di averla salvata
                </Button>
              )}
            </div>
          </div>
        </Card>

        <Card title="Backup" description="Un file .sfbak con l'intero database, cifrato. Contiene la busta di recupero, mai la master key né la recovery key.">
          <div className="space-y-4">
            <p className="text-sm text-muted">Ultimo backup: {when(s.lastBackupAt)}.</p>
            {s.recovery.status !== 'confirmed' && s.state === 'ready' && (
              <Notice tone="warn" title="Prima crea e conferma la recovery key">
                Senza, il backup si potrà ripristinare solo su questa installazione, con la sua master key.
              </Notice>
            )}
            <Button variant="primary" onClick={() => setPrompt('backup')} loading={busy === 'backup'} disabled={s.state !== 'ready'}>
              <Download className="size-4" /> Scarica backup
            </Button>
            <p className="text-xs text-faint">Su Umbrel, anche il backup di sistema dell'app include la cartella dati (e quindi la master key): in quel caso il ripristino funziona senza recovery key.</p>
          </div>
        </Card>

        <Card title="Ripristino" description="Sostituisce tutti i dati di questa installazione con quelli del backup. Il database attuale viene conservato in backups/pre-restore-…">
          <div className="space-y-4">
            <input ref={fileRef} type="file" accept=".sfbak,application/octet-stream" className="hidden" onChange={(e) => void pickFile(e.target.files?.[0])} />
            <Button onClick={() => fileRef.current?.click()} loading={busy === 'upload'}>
              <Upload className="size-4" /> Scegli un file di backup
            </Button>
            {restore && (
              <form onSubmit={applyRestore} className="space-y-4 rounded-lg border border-line bg-bg/40 p-4">
                <div className="text-sm">
                  Backup del <strong>{new Date(restore.createdAt).toLocaleString()}</strong>, StreamForge {restore.appVersion}, {restore.sameInstallation ? 'di questa installazione' : 'da un’altra installazione o da una chiave precedente'}.
                </div>
                {restore.problem ? (
                  <Notice tone="bad" title="Non ripristinabile">
                    {restore.problem}
                  </Notice>
                ) : (
                  <>
                    {restore.needsRecoveryKey && (
                      <Field label="Recovery key del backup" hint={restore.recoveryId ? `Quella con identificativo ${restore.recoveryId}.` : undefined}>
                        <Input value={restoreKey} onChange={(e) => setRestoreKey(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" required />
                      </Field>
                    )}
                    <Field label="Password del tuo account attuale">
                      <Input type="password" autoComplete="current-password" value={restorePassword} onChange={(e) => setRestorePassword(e.target.value)} required />
                    </Field>
                    <p className="text-xs text-faint">Dopo il ripristino valgono gli account e le password <strong>del backup</strong>, e tutte le sessioni vengono chiuse: tieni a portata di mano la password che usavi quando hai creato il backup.</p>
                    {restoreError && <p className="text-sm text-bad">{restoreError}</p>}
                    <div className="flex gap-2">
                      <Button type="submit" variant="danger" loading={busy === 'restore'}>
                        Ripristina e riavvia
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={async () => {
                          await api.del('/api/v1/backup/restore').catch(() => {});
                          setRestore(null);
                        }}
                      >
                        Annulla
                      </Button>
                    </div>
                  </>
                )}
              </form>
            )}
          </div>
        </Card>
      </div>
    </>
  );
}
