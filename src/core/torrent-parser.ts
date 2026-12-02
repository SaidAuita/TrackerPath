import { bi, getEffectiveLanguage } from './i18n.ts';
import type { TorrentPreviewInfo } from './types.ts';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32ToHex(input: string): string | null {
  const clean = input.trim().toUpperCase().replace(/=+$/, '');
  if (!clean || clean.length !== 32) return null;

  let bits = 0;
  let value = 0;
  let hex = '';

  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      const byte = (value >>> bits) & 0xff;
      hex += byte.toString(16).padStart(2, '0');
    }
  }
  return hex.length === 40 ? hex.toLowerCase() : null;
}

export function extractMagnetInfo(magnetUrl: string): TorrentPreviewInfo {
  const trimmed = magnetUrl.trim();
  const queryIndex = trimmed.indexOf('?');
  const query = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '';
  const params = new URLSearchParams(query);

  let infoHash = '';
  const xts = params.getAll('xt');
  for (const xt of xts) {
    const matchHex = /^urn:btih:([a-fA-F0-9]{40})$/i.exec(xt.trim());
    if (matchHex) {
      infoHash = matchHex[1].toLowerCase();
      break;
    }
    const matchB32 = /^urn:btih:([A-Za-z2-7]{32})$/i.exec(xt.trim());
    if (matchB32) {
      infoHash = base32ToHex(matchB32[1]) ?? '';
      if (infoHash) break;
    }
  }

  const rawTitle = params.get('dn')?.trim() || '';
  const decodedTitle = safeDecodeURIComponent(rawTitle) || (infoHash ? `Magnet ${infoHash.slice(0, 8)}` : bi('Magnet link', 'Magnet-ссылка'));

  const xlRaw = params.get('xl');
  const xl = xlRaw ? Number(xlRaw) : NaN;

  return {
    title: decodedTitle,
    infoHash,
    totalBytes: Number.isFinite(xl) && xl > 0 ? xl : null,
    fileCount: null,
    sourceKind: 'magnet',
  };
}

function safeDecodeURIComponent(str: string): string {
  if (!str) return '';
  try {
    return decodeURIComponent(str.replace(/\+/g, ' '));
  } catch {
    return str;
  }
}

type BencodeValue =
  | number
  | Uint8Array
  | BencodeValue[]
  | { [key: string]: BencodeValue };

interface DecodeCursor {
  bytes: Uint8Array;
  pos: number;
  infoStart: number;
  infoEnd: number;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function bytesToAscii(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += String.fromCharCode(bytes[i]);
  }
  return s;
}

function decodeBencodeValue(cur: DecodeCursor, captureInfoKey: boolean): BencodeValue {
  if (cur.pos >= cur.bytes.length) {
    throw new Error('Unexpected end of bencode data');
  }
  const ch = cur.bytes[cur.pos];

  // Integer: i<num>e
  if (ch === 0x69) {
    cur.pos++;
    const end = cur.bytes.indexOf(0x65, cur.pos);
    if (end === -1) throw new Error('Unterminated bencode integer');
    const numStr = bytesToAscii(cur.bytes.subarray(cur.pos, end));
    cur.pos = end + 1;
    const num = Number(numStr);
    if (!Number.isFinite(num)) throw new Error(`Invalid bencode integer: ${numStr}`);
    return num;
  }

  // List: l...e
  if (ch === 0x6c) {
    cur.pos++;
    const list: BencodeValue[] = [];
    while (cur.pos < cur.bytes.length && cur.bytes[cur.pos] !== 0x65) {
      list.push(decodeBencodeValue(cur, false));
    }
    if (cur.bytes[cur.pos] !== 0x65) throw new Error('Unterminated bencode list');
    cur.pos++;
    return list;
  }

  // Dictionary: d...e
  if (ch === 0x64) {
    cur.pos++;
    const dict: { [key: string]: BencodeValue } = {};
    while (cur.pos < cur.bytes.length && cur.bytes[cur.pos] !== 0x65) {
      const keyBytes = decodeBencodeString(cur);
      const key = utf8Decoder.decode(keyBytes);
      const valStart = cur.pos;
      const val = decodeBencodeValue(cur, false);
      const valEnd = cur.pos;
      if (captureInfoKey && key === 'info') {
        cur.infoStart = valStart;
        cur.infoEnd = valEnd;
      }
      dict[key] = val;
    }
    if (cur.bytes[cur.pos] !== 0x65) throw new Error('Unterminated bencode dict');
    cur.pos++;
    return dict;
  }

  // Byte string: <len>:<bytes>
  return decodeBencodeString(cur);
}

function decodeBencodeString(cur: DecodeCursor): Uint8Array {
  const colon = cur.bytes.indexOf(0x3a, cur.pos);
  if (colon === -1) throw new Error('Invalid bencode string length');
  const lenStr = bytesToAscii(cur.bytes.subarray(cur.pos, colon));
  const len = Number(lenStr);
  if (!Number.isInteger(len) || len < 0) {
    throw new Error(`Invalid bencode string length: ${lenStr}`);
  }
  const start = colon + 1;
  const end = start + len;
  if (end > cur.bytes.length) throw new Error('Bencode string out of bounds');
  cur.pos = end;
  return cur.bytes.subarray(start, end);
}

export function isProbablyTorrentBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 10) return false;
  // Valid .torrent is a bencode dictionary starting with 'd' (0x64)
  return bytes[0] === 0x64;
}

export async function parseTorrentBytes(
  bytes: Uint8Array,
  fallbackName = 'torrent',
): Promise<TorrentPreviewInfo> {
  if (!isProbablyTorrentBytes(bytes)) {
    throw new Error(bi('Invalid .torrent file (bencode dictionary expected)', 'Файл не является корректным .torrent (ожидается bencode-словарь)'));
  }

  const cur: DecodeCursor = {
    bytes,
    pos: 0,
    infoStart: -1,
    infoEnd: -1,
  };

  const root = decodeBencodeValue(cur, true);
  if (typeof root !== 'object' || root === null || Array.isArray(root) || root instanceof Uint8Array) {
    throw new Error(bi('Invalid .torrent root structure', 'Некорректный корень .torrent файла'));
  }

  const info = root['info'];
  if (typeof info !== 'object' || info === null || Array.isArray(info) || info instanceof Uint8Array) {
    throw new Error(bi('Missing info dictionary in .torrent file', 'В .torrent отсутствует словарь info'));
  }

  const rawName = info['name.utf-8'] ?? info['name'];
  const title = rawName instanceof Uint8Array
    ? utf8Decoder.decode(rawName).trim() || fallbackName
    : fallbackName;

  let totalBytes: number | null = null;
  let fileCount: number | null = null;

  const files = info['files'];
  if (Array.isArray(files)) {
    fileCount = files.length;
    let sum = 0;
    for (const item of files) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item) && !(item instanceof Uint8Array)) {
        const len = item['length'];
        if (typeof len === 'number' && Number.isFinite(len)) {
          sum += len;
        }
      }
    }
    totalBytes = sum;
  } else if (typeof info['length'] === 'number' && Number.isFinite(info['length'])) {
    totalBytes = info['length'];
    fileCount = 1;
  }

  let infoHash = '';
  if (cur.infoStart >= 0 && cur.infoEnd > cur.infoStart) {
    const infoSlice = bytes.slice(cur.infoStart, cur.infoEnd);
    const digest = await globalThis.crypto.subtle.digest('SHA-1', infoSlice);
    const hashBytes = new Uint8Array(digest);
    infoHash = Array.from(hashBytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  return {
    title,
    infoHash,
    totalBytes,
    fileCount,
    sourceKind: 'torrent',
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function formatBytes(bytes: number | null | undefined): string {
  const isRu = getEffectiveLanguage() === 'ru';
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} ${isRu ? 'Б' : 'B'}`;
  const units = isRu ? ['КБ', 'МБ', 'ГБ', 'ТБ'] : ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[idx]}`;
}
