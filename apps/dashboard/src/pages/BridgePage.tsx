import { useEffect, useRef, useState } from 'react';
import { Gamepad2, Keyboard, Mic, Music2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Notice, PageHeader } from '../components/ui.tsx';
import { Toggle } from '../components/forms.tsx';

/**
 * Desktop Bridge: questa pagina, aperta nel browser del PC di streaming, porta a StreamForge
 * funzioni che il server Umbrel non può avere (MIDI, microfono, tasti, controller) usando solo API
 * standard del browser: Web MIDI, Web Speech, eventi tastiera, Gamepad. Nessun programma da installare.
 * Limiti onesti: i tasti funzionano solo con la pagina in primo piano (niente scorciatoie globali);
 * il riconoscimento vocale di Chrome usa i server di Google.
 */

type Log = { at: number; text: string };

const SpeechRec = (window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike }).SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecognitionLike }).webkitSpeechRecognition;
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string; confidence: number }> & { isFinal: boolean }>; resultIndex: number }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export function BridgePage() {
  const [midi, setMidi] = useState(false);
  const [voice, setVoice] = useState(false);
  const [keys, setKeys] = useState(false);
  const [pad, setPad] = useState(false);
  const [log, setLog] = useState<Log[]>([]);
  const midiOut = useRef<{ send(d: number[]): void }[]>([]);
  const add = (text: string) => setLog((l) => [{ at: Date.now(), text }, ...l].slice(0, 30));
  const send = (type: string, data: Record<string, string | number | boolean>) => void api.post('/api/v1/bridge/event', { type, data }).catch((e: unknown) => add(`Errore: ${e instanceof Error ? e.message : String(e)}`));
  const features = [midi && 'midi', voice && 'voice', keys && 'hotkey', pad && 'gamepad'].filter(Boolean) as string[];

  useEffect(() => {
    const beat = () => void api.post('/api/v1/bridge/heartbeat', { features }).catch(() => undefined);
    beat();
    const t = setInterval(beat, 20_000);
    return () => clearInterval(t);
  }, [features.join()]);

  // Comandi in uscita dal server (notifiche, MIDI out, sintesi vocale).
  useEffect(() => {
    const on = (ev: Event) => {
      const c = (ev as CustomEvent<{ op: string; params: Record<string, string | number> }>).detail;
      if (c.op === 'notify') {
        if ('Notification' in window && Notification.permission === 'granted') new Notification(String(c.params.title ?? 'StreamForge'), { body: String(c.params.body ?? '') });
        add(`Notifica: ${c.params.title}`);
      } else if (c.op === 'speak' && 'speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(String(c.params.text ?? ''));
        u.lang = String(c.params.lang ?? 'it-IT');
        speechSynthesis.speak(u);
        add(`Voce: ${c.params.text}`);
      } else if (c.op === 'midi_out') {
        const d = [Number(c.params.command), Number(c.params.data1 ?? 0), Number(c.params.data2 ?? 0)];
        midiOut.current.forEach((o) => o.send(d));
        add(`MIDI out: ${d.join(' ')}`);
      }
    };
    window.addEventListener('sf:bridge', on);
    return () => window.removeEventListener('sf:bridge', on);
  }, []);

  useEffect(() => {
    if (!midi) return;
    const nav = navigator as Navigator & { requestMIDIAccess?: () => Promise<{ inputs: Map<string, { name: string | null; onmidimessage: ((e: { data: Uint8Array | null }) => void) | null }>; outputs: Map<string, { send(d: number[]): void }> }> };
    if (!nav.requestMIDIAccess) {
      add('Web MIDI non disponibile in questo browser (usa Chrome o Edge)');
      setMidi(false);
      return;
    }
    let inputs: { onmidimessage: unknown }[] = [];
    nav.requestMIDIAccess().then((a) => {
      inputs = [...a.inputs.values()];
      midiOut.current = [...a.outputs.values()];
      for (const i of a.inputs.values()) {
        i.onmidimessage = (e) => {
          const [command = 0, data1 = 0, data2 = 0] = e.data ? [...e.data] : [];
          if ((command & 0xf0) === 0x80 || ((command & 0xf0) === 0x90 && data2 === 0)) return;
          send('midi', { command: command & 0xf0, channel: (command & 0x0f) + 1, data1, data2, device: i.name ?? '' });
          add(`MIDI ${i.name}: ${command} ${data1} ${data2}`);
        };
      }
      add(`MIDI: ${a.inputs.size} ingressi, ${a.outputs.size} uscite`);
    }, () => {
      add('Accesso MIDI negato');
      setMidi(false);
    });
    return () => inputs.forEach((i) => (i.onmidimessage = null));
  }, [midi]);

  useEffect(() => {
    if (!voice) return;
    if (!SpeechRec) {
      add('Riconoscimento vocale non disponibile in questo browser');
      setVoice(false);
      return;
    }
    const r = new SpeechRec();
    r.lang = 'it-IT';
    r.continuous = true;
    r.interimResults = false;
    let on = true;
    r.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]!;
        if (!res.isFinal) continue;
        const phrase = res[0]!.transcript.trim();
        send('voice', { phrase, confidence: Math.round(res[0]!.confidence * 100) });
        add(`Voce: “${phrase}”`);
      }
    };
    r.onend = () => on && r.start();
    r.start();
    return () => {
      on = false;
      r.stop();
    };
  }, [voice]);

  useEffect(() => {
    if (!keys) return;
    const onKey = (e: KeyboardEvent) => {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
      const combo = [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'meta', e.key.length === 1 ? e.key.toLowerCase() : e.key].filter(Boolean).join('+');
      send('hotkey', { key: combo });
      add(`Tasto: ${combo}`);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keys]);

  useEffect(() => {
    if (!pad) return;
    let raf = 0;
    const prev = new Map<string, boolean>();
    const loop = () => {
      for (const g of navigator.getGamepads()) {
        if (!g) continue;
        g.buttons.forEach((b, i) => {
          const k = `${g.index}:${i}`;
          if (b.pressed && !prev.get(k)) {
            send('gamepad', { button: i, pad: g.index, id: g.id.slice(0, 60) });
            add(`Controller ${g.index}: pulsante ${i}`);
          }
          prev.set(k, b.pressed);
        });
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [pad]);

  return (
    <>
      <PageHeader title="Desktop Bridge" description="Apri questa pagina nel browser del PC di streaming per usare MIDI, comandi vocali, tasti e controller nelle automazioni." />
      <Notice tone="info" title="Funziona solo mentre la pagina resta aperta">
        I tasti vengono letti solo con questa scheda in primo piano (il browser non permette scorciatoie globali). Il riconoscimento vocale di Chrome invia l’audio ai server di Google. Per notifiche e sintesi vocale in uscita usa le sub-action “Desktop Bridge”.
      </Notice>
      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card title={<span className="flex items-center gap-2"><Music2 className="size-4" /> MIDI</span>} description="Web MIDI (Chrome/Edge)"><Toggle checked={midi} onChange={setMidi} label="Attivo" /></Card>
        <Card title={<span className="flex items-center gap-2"><Mic className="size-4" /> Voce</span>} description="Web Speech, italiano"><Toggle checked={voice} onChange={setVoice} label="Attivo" /></Card>
        <Card title={<span className="flex items-center gap-2"><Keyboard className="size-4" /> Tasti</span>} description="Con la pagina in primo piano"><Toggle checked={keys} onChange={setKeys} label="Attivo" /></Card>
        <Card title={<span className="flex items-center gap-2"><Gamepad2 className="size-4" /> Controller</span>} description="Gamepad API"><Toggle checked={pad} onChange={setPad} label="Attivo" /></Card>
      </div>
      <Card className="mt-6" title="Attività" action={<div className="flex gap-2">{features.map((f) => <Badge key={f} tone="ok">{f}</Badge>)}{'Notification' in window && Notification.permission !== 'granted' && <Button variant="ghost" onClick={() => void Notification.requestPermission()}>Consenti notifiche</Button>}</div>}>
        <div className="max-h-72 space-y-1 overflow-y-auto font-mono text-[12px] text-muted">
          {log.map((l, i) => (
            <div key={i}>
              {new Date(l.at).toLocaleTimeString()} · {l.text}
            </div>
          ))}
          {!log.length && <p>Nessuna attività.</p>}
        </div>
      </Card>
    </>
  );
}
