import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * Lettura e scrittura ZIP senza dipendenze (zlib di Node), pensata per file NON fidati.
 *
 * Difese in lettura:
 * - solo metodi "stored" (0) e "deflate" (8); niente cifratura, niente ZIP64, niente multi-volume;
 * - limite di voci, di dimensione per voce, di dimensione totale e di rapporto di compressione
 *   (zip bomb); la dimensione dichiarata è verificata dopo la decompressione (maxOutputLength);
 * - CRC32 verificato;
 * - percorsi normalizzati: niente assoluti, niente "..", niente backslash, niente caratteri di
 *   controllo, niente nomi duplicati (anche differenti solo per maiuscole), niente link simbolici.
 */

export class ZipError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxRatio: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 500,
  maxEntryBytes: 25 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxRatio: 200,
};

export interface ZipEntry {
  path: string;
  data: Buffer;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/** Normalizza e valida un percorso di un archivio. Ritorna null per le cartelle. */
export function safeEntryPath(raw: string): string | null {
  if (raw.endsWith('/')) return null;
  if (raw.includes('\\')) throw new ZipError('path', `Percorso con backslash non ammesso: ${raw}`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new ZipError('path', 'Percorso con caratteri di controllo');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new ZipError('path', `Percorso assoluto non ammesso: ${raw}`);
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw new ZipError('path', `Percorso fuori dall'archivio (ZIP Slip): ${raw}`);
  if (parts.length === 0) throw new ZipError('path', 'Percorso vuoto');
  if (parts.length > 12) throw new ZipError('path', 'Percorso troppo profondo');
  const p = parts.join('/');
  if (p.length > 240) throw new ZipError('path', 'Percorso troppo lungo');
  // File di sistema inutili (macOS) ignorati dal chiamante: qui vengono solo segnalati.
  return p;
}

export function readZip(buf: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipEntry[] {
  if (buf.length < 22) throw new ZipError('format', 'Archivio ZIP non valido');
  // Fine della directory centrale: cercata negli ultimi 64 KiB + 22 byte.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('format', 'Archivio ZIP non valido (directory centrale assente)');
  const disk = buf.readUInt16LE(eocd + 4);
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0) throw new ZipError('format', 'Archivi multi-volume non supportati');
  if (total === 0xffff || cdOffset === 0xffffffff) throw new ZipError('format', 'ZIP64 non supportato');
  if (total > limits.maxEntries) throw new ZipError('limit', `Troppi file nell'archivio (${total}, massimo ${limits.maxEntries})`);
  if (cdOffset + cdSize > eocd) throw new ZipError('format', 'Directory centrale non valida');

  const out: ZipEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let p = cdOffset;
  for (let n = 0; n < total; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) throw new ZipError('format', 'Voce della directory centrale non valida');
    const versionMadeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const extAttr = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) throw new ZipError('encrypted', 'Archivi cifrati non supportati');
    // Link simbolico (Unix): tipo file nei 16 bit alti degli attributi esterni.
    if (versionMadeBy >> 8 === 3 && ((extAttr >>> 16) & 0o170000) === 0o120000) throw new ZipError('symlink', `Link simbolico non ammesso: ${name}`);
    const path = safeEntryPath(name);
    if (path === null) continue;
    if (path.startsWith('__MACOSX/') || path.endsWith('.DS_Store')) continue;
    const key = path.toLowerCase();
    if (seen.has(key)) throw new ZipError('duplicate', `File duplicato nell'archivio: ${path}`);
    seen.add(key);
    if (size > limits.maxEntryBytes) throw new ZipError('limit', `File troppo grande: ${path}`);
    totalBytes += size;
    if (totalBytes > limits.maxTotalBytes) throw new ZipError('limit', 'Contenuto dell\'archivio troppo grande');
    // Il rapporto conta solo per file grandi: testi piccoli e ripetitivi si comprimono molto senza essere bombe.
    if (compSize > 0 && size > 1024 * 1024 && size / compSize > limits.maxRatio) throw new ZipError('bomb', `Rapporto di compressione sospetto: ${path}`);
    if (compSize === 0 && size > 0) throw new ZipError('bomb', `Dimensioni non coerenti: ${path}`);

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOC_SIG) throw new ZipError('format', `Intestazione locale non valida: ${path}`);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    if (start + compSize > buf.length) throw new ZipError('format', `Dati troncati: ${path}`);
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) {
      if (compSize !== size) throw new ZipError('format', `Dimensioni non coerenti: ${path}`);
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
      } catch {
        throw new ZipError('corrupt', `Dati compressi non validi o più grandi del dichiarato: ${path}`);
      }
      if (data.length !== size) throw new ZipError('corrupt', `Dimensione non coerente dopo la decompressione: ${path}`);
    } else {
      throw new ZipError('method', `Metodo di compressione non supportato (${method}): ${path}`);
    }
    if (crc32(data) >>> 0 !== crc >>> 0) throw new ZipError('crc', `File danneggiato (CRC): ${path}`);
    out.push({ path, data });
  }
  return out;
}

export function writeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  // Data fissa (1980-01-01): archivi riproducibili, stesso contenuto = stessi byte.
  const dosTime = 0;
  const dosDate = (0 << 9) | (1 << 5) | 1;
  for (const e of entries) {
    const path = safeEntryPath(e.path);
    if (!path) continue;
    const name = Buffer.from(path, 'utf8');
    const deflated = deflateRawSync(e.data, { level: 9 });
    const useDeflate = deflated.length < e.data.length;
    const body = useDeflate ? deflated : e.data;
    const crc = crc32(e.data) >>> 0;
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(LOC_SIG, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(0x800, 6);
    loc.writeUInt16LE(useDeflate ? 8 : 0, 8);
    loc.writeUInt16LE(dosTime, 10);
    loc.writeUInt16LE(dosDate, 12);
    loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(body.length, 18);
    loc.writeUInt32LE(e.data.length, 22);
    loc.writeUInt16LE(name.length, 26);
    loc.writeUInt16LE(0, 28);
    locals.push(loc, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(CEN_SIG, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(useDeflate ? 8 : 0, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(e.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  const count = central.length / 2;
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
