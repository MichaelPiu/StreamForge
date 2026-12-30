import { ConfirmDialog } from './community/common.tsx';

/** Consenso esplicito prima di usare il microfono con Web Speech: non si ricorda, vale per questa accensione. */
export function VoiceConsent({ onAccept, onClose }: { onAccept: () => void; onClose: () => void }) {
  return (
    <ConfirmDialog
      title="Attivare il riconoscimento vocale?"
      confirm="Attiva il microfono"
      checks={[{ id: 'audio', label: 'Accetto che l’audio del microfono esca dal mio PC' }]}
      onConfirm={() => {
        onAccept();
        onClose();
        return Promise.resolve();
      }}
      onClose={onClose}
    >
      <p className="text-sm">Finché resta attivo, il browser invia tutto ciò che il microfono sente ai server del suo produttore: Google per Chrome, Microsoft per Edge. StreamForge riceve solo il testo riconosciuto, frasi non destinate ai comandi comprese.</p>
    </ConfirmDialog>
  );
}
