/**
 * Validazione dei file audio caricati o importati (M4, D-43).
 *
 * Il tipo si riconosce dai "magic bytes" e la durata si misura leggendo le intestazioni del
 * contenitore: WAV (chunk fmt/data), MP3 (tutti i frame MPEG, anche VBR), Ogg Vorbis/Opus
 * (granule position dell'ultima pagina), M4A (box mvhd). Un file di cui non si riesce a misurare
 * la durata viene rifiutato. Nessun file viene decodificato né eseguito.
 */

export type AudioFormat = 'wav' | 'mp3' | 'ogg' | 'm4a';

export interface AudioInfo {
  format: AudioFormat;
  mime: string;
  durationMs: number;
}

export class AudioError extends Error {
  readonly code: 'format' | 'corrupt' | 'duration' | 'size';
  constructor(code: AudioError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const ascii = (b: Buffer, at: number, s: string) => at >= 0 && at + s.length <= b.length && b.toString('latin1', at, at + s.length) === s;

function wav(b: Buffer): number {
  if (!ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WAVE')) throw new AudioError('format', 'Non è un file WAV');
  let off = 12;
  let byteRate = 0;
  let dataSize = -1;
  let format = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('latin1', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > b.length) throw new AudioError('corrupt', 'Intestazione WAV non valida');
      format = b.readUInt16LE(body);
      byteRate = b.readUInt32LE(body + 8);
    } else if (id === 'data') {
      dataSize = Math.min(size, b.length - body);
      break;
    }
    off = body + size + (size % 2);
  }
  if (![1, 3, 0xfffe].includes(format) || byteRate <= 0 || dataSize <= 0) throw new AudioError('corrupt', 'WAV senza dati audio PCM leggibili');
  return (dataSize / byteRate) * 1000;
}

const BR = {
  v1: [
    [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  ],
  v2: [
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  ],
};
const SR: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** Intestazione di un frame MPEG audio: lunghezza in byte e campioni, oppure null. */
function mpegFrame(b: Buffer, at: number): { len: number; samples: number; rate: number } | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1]! & 0xe0) !== 0xe0) return null;
  const ver = (b[at + 1]! >> 3) & 3;
  const layerBits = (b[at + 1]! >> 1) & 3;
  const bri = b[at + 2]! >> 4;
  const sri = (b[at + 2]! >> 2) & 3;
  const pad = (b[at + 2]! >> 1) & 1;
  if (ver === 1 || layerBits === 0 || bri === 0 || bri === 15 || sri === 3) return null;
  const layer = 4 - layerBits; // 1, 2, 3
  const kbps = (ver === 3 ? BR.v1 : BR.v2)[layer - 1]![bri]!;
  const rate = SR[ver]![sri]!;
  let len: number;
  let samples: number;
  if (layer === 1) {
    len = (Math.floor((12 * kbps * 1000) / rate) + pad) * 4;
    samples = 384;
  } else if (layer === 2 || ver === 3) {
    len = Math.floor((144 * kbps * 1000) / rate) + pad;
    samples = 1152;
  } else {
    len = Math.floor((72 * kbps * 1000) / rate) + pad;
    samples = 576;
  }
  return len >= 4 ? { len, samples, rate } : null;
}

function mp3(b: Buffer): number {
  let off = 0;
  if (ascii(b, 0, 'ID3')) {
    if (b.length < 10) throw new AudioError('corrupt', 'Tag ID3 troncato');
    const size = ((b[6]! & 0x7f) << 21) | ((b[7]! & 0x7f) << 14) | ((b[8]! & 0x7f) << 7) | (b[9]! & 0x7f);
    off = 10 + size + (b[5]! & 0x10 ? 10 : 0);
  }
  // Primo frame: deve essere seguito da altri due frame validi (evita falsi positivi).
  const limit = Math.min(b.length, off + 64 * 1024);
  let start = -1;
  for (let i = off; i < limit; i++) {
    const f = mpegFrame(b, i);
    if (!f) continue;
    const g = mpegFrame(b, i + f.len);
    const h = g ? mpegFrame(b, i + f.len + g.len) : null;
    if (g && h && g.rate === f.rate && h.rate === f.rate) {
      start = i;
      break;
    }
  }
  if (start < 0) throw new AudioError('corrupt', 'Nessun frame MP3 valido');
  let samples = 0;
  let rate = 0;
  let frames = 0;
  let at = start;
  while (at < b.length) {
    const f = mpegFrame(b, at);
    if (!f) {
      if (ascii(b, at, 'TAG') || ascii(b, at, 'APETAGEX') || ascii(b, at, 'LYRICS')) break;
      // Byte spuri tra i frame: si cerca il frame successivo entro 4 KB, poi si smette.
      let next = -1;
      for (let j = at + 1; j < Math.min(b.length, at + 4096); j++) {
        if (mpegFrame(b, j)) {
          next = j;
          break;
        }
      }
      if (next < 0) break;
      at = next;
      continue;
    }
    if (at + f.len > b.length) break;
    samples += f.samples;
    rate = f.rate;
    frames++;
    at += f.len;
  }
  if (frames < 3 || rate <= 0) throw new AudioError('corrupt', 'MP3 troppo corto o danneggiato');
  return (samples / rate) * 1000;
}

function ogg(b: Buffer): number {
  if (!ascii(b, 0, 'OggS')) throw new AudioError('format', 'Non è un file Ogg');
  let off = 0;
  let rate = 0;
  let preSkip = 0;
  let opus = false;
  let lastGranule = -1n;
  let pages = 0;
  while (off + 27 <= b.length && ascii(b, off, 'OggS')) {
    const segs = b[off + 26]!;
    if (off + 27 + segs > b.length) break;
    let bodyLen = 0;
    for (let i = 0; i < segs; i++) bodyLen += b[off + 27 + i]!;
    const body = off + 27 + segs;
    if (body + bodyLen > b.length) throw new AudioError('corrupt', 'Pagina Ogg troncata');
    if (pages === 0) {
      if (ascii(b, body, 'OpusHead') && bodyLen >= 19) {
        opus = true;
        rate = 48000;
        preSkip = b.readUInt16LE(body + 10);
      } else if (b[body] === 1 && ascii(b, body + 1, 'vorbis') && bodyLen >= 30) {
        rate = b.readUInt32LE(body + 12);
      } else throw new AudioError('format', 'Ogg senza flusso Vorbis o Opus');
    }
    const granule = b.readBigInt64LE(off + 6);
    if (granule >= 0n) lastGranule = granule;
    pages++;
    off = body + bodyLen;
  }
  if (pages < 2 || rate <= 0 || lastGranule <= 0n) throw new AudioError('corrupt', 'Ogg danneggiato o senza audio');
  const samples = Number(lastGranule) - (opus ? preSkip : 0);
  return (Math.max(0, samples) / rate) * 1000;
}

function m4a(b: Buffer): number {
  const find = (start: number, end: number, type: string): { body: number; end: number } | null => {
    let off = start;
    while (off + 8 <= end) {
      let size = b.readUInt32BE(off);
      let hdr = 8;
      if (size === 1) {
        if (off + 16 > end) return null;
        size = Number(b.readBigUInt64BE(off + 8));
        hdr = 16;
      } else if (size === 0) size = end - off;
      if (size < hdr || off + size > end) return null;
      if (b.toString('latin1', off + 4, off + 8) === type) return { body: off + hdr, end: off + size };
      off += size;
    }
    return null;
  };
  const moov = find(0, b.length, 'moov');
  if (!moov) throw new AudioError('corrupt', 'M4A senza indice (moov)');
  const mvhd = find(moov.body, moov.end, 'mvhd');
  if (!mvhd || mvhd.body + 32 > mvhd.end) throw new AudioError('corrupt', 'M4A senza durata (mvhd)');
  const v = b[mvhd.body]!;
  const scale = v === 1 ? b.readUInt32BE(mvhd.body + 20) : b.readUInt32BE(mvhd.body + 12);
  const dur = v === 1 ? Number(b.readBigUInt64BE(mvhd.body + 24)) : b.readUInt32BE(mvhd.body + 16);
  if (scale <= 0) throw new AudioError('corrupt', 'M4A con scala temporale non valida');
  return (dur / scale) * 1000;
}

/** Tipo dai magic bytes (l'estensione non conta). */
export function detectAudio(b: Buffer): { format: AudioFormat; mime: string } | null {
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return { format: 'wav', mime: 'audio/wav' };
  if (ascii(b, 0, 'OggS')) return { format: 'ogg', mime: 'audio/ogg' };
  if (ascii(b, 4, 'ftyp') && /^(M4A |M4B |mp42|isom|dash)/.test(b.toString('latin1', 8, 12))) return { format: 'm4a', mime: 'audio/mp4' };
  if (ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)) return { format: 'mp3', mime: 'audio/mpeg' };
  return null;
}

export function probeAudio(b: Buffer, limits: { maxBytes: number; maxDurationMs: number }): AudioInfo {
  if (b.length === 0) throw new AudioError('format', 'File vuoto');
  if (b.length > limits.maxBytes) throw new AudioError('size', `File troppo grande (massimo ${Math.round(limits.maxBytes / 1024)} KB)`);
  const kind = detectAudio(b);
  if (!kind) throw new AudioError('format', 'Formato non riconosciuto: sono ammessi WAV, MP3, OGG (Vorbis/Opus) e M4A');
  let ms: number;
  try {
    ms = kind.format === 'wav' ? wav(b) : kind.format === 'mp3' ? mp3(b) : kind.format === 'ogg' ? ogg(b) : m4a(b);
  } catch (e) {
    if (e instanceof AudioError) throw e;
    throw new AudioError('corrupt', 'File audio danneggiato');
  }
  if (!Number.isFinite(ms) || ms <= 0) throw new AudioError('duration', 'Durata non misurabile');
  if (ms > limits.maxDurationMs) throw new AudioError('duration', `Suono troppo lungo (${(ms / 1000).toFixed(1)} s, massimo ${limits.maxDurationMs / 1000} s)`);
  return { ...kind, durationMs: Math.round(ms) };
}
