/**
 * How much a ZIP (a DOCX) inflates to, measured before a parser opens it
 * (§129). A chat attachment is untrusted, and the DOCX parser inflates the
 * whole archive in this process: a 5 MB file can declare small sizes and
 * inflate to gigabytes. The sizes the archive declares cannot be trusted, so
 * each entry is inflated here with zlib's `maxOutputLength`, which stops at the
 * budget whatever the entry claims.
 *
 * Reads the central directory (no ZIP64, no encryption: a DOCX needs
 * neither). Anything it cannot follow is `unreadable`, so the caller treats the
 * file as one it could not read rather than handing it to the parser.
 */
import { inflateRawSync } from 'node:zlib';

/** What measuring an archive came to. */
export type ZipMeasure =
  { kind: 'within'; bytes: number } | { kind: 'too_large' } | { kind: 'unreadable' };

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/**
 * The total size `zip` inflates to, if it is at most `budget` bytes.
 * `too_large` as soon as the entries inflated so far pass it.
 */
export function measureZip(zip: Buffer, budget: number): ZipMeasure {
  // The end-of-central-directory record is in the last 22 + 65535 bytes.
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) return { kind: 'unreadable' };
  const entries = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  // Split across disks, or values that send a reader to ZIP64 records this
  // does not follow: not a DOCX this reads.
  if (
    zip.readUInt16LE(end + 4) !== 0 ||
    zip.readUInt16LE(end + 6) !== 0 ||
    zip.readUInt16LE(end + 8) !== entries ||
    entries === 0xffff ||
    zip.readUInt32LE(end + 12) === 0xffffffff ||
    at === 0xffffffff
  ) {
    return { kind: 'unreadable' };
  }
  let total = 0;
  try {
    for (let n = 0; n < entries; n++) {
      if (zip.readUInt32LE(at) !== CENTRAL) return { kind: 'unreadable' };
      const flags = zip.readUInt16LE(at + 8);
      const method = zip.readUInt16LE(at + 10);
      const compressed = zip.readUInt32LE(at + 20);
      const local = zip.readUInt32LE(at + 42);
      const next =
        at + 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
      // Encrypted, or ZIP64: not a DOCX this reads.
      if ((flags & 1) !== 0 || compressed === 0xffffffff || local === 0xffffffff) {
        return { kind: 'unreadable' };
      }
      if (zip.readUInt32LE(local) !== LOCAL) return { kind: 'unreadable' };
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + compressed);
      if (data.length !== compressed) return { kind: 'unreadable' };
      const remaining = budget - total;
      if (method === STORED) {
        total += compressed;
      } else if (method === DEFLATED) {
        try {
          total += inflateRawSync(data, { maxOutputLength: Math.max(1, remaining) }).length;
        } catch (err) {
          if (err instanceof RangeError) return { kind: 'too_large' };
          return { kind: 'unreadable' };
        }
      } else {
        return { kind: 'unreadable' };
      }
      if (total > budget) return { kind: 'too_large' };
      at = next;
    }
    // The count is the archive's own claim, and the parser's ZIP reader does
    // not go by it: it reads central records for as long as they follow one
    // another. A record past the declared count is an entry the parser would
    // inflate and this did not measure.
    if (at + 4 <= zip.length && zip.readUInt32LE(at) === CENTRAL) return { kind: 'unreadable' };
  } catch {
    // A read past the end of the buffer: offsets that point nowhere.
    return { kind: 'unreadable' };
  }
  return { kind: 'within', bytes: total };
}
