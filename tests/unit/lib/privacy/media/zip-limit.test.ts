/**
 * Tests: measuring what a ZIP inflates to before a DOCX is parsed (§129).
 */
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { measureZip } from '@/lib/privacy/media/zip-limit';
import { coreMediaProcessor } from '@/lib/privacy/media/core-processor';
import { DOCX_MEDIA_TYPE, makeDocx } from '@/tests/helpers/attachment-files';

/** A one-entry ZIP whose entry is deflated, declaring `declared` as its inflated size. */
function deflatedZip(content: Buffer, declared = content.length): Buffer {
  const data = deflateRawSync(content);
  const name = Buffer.from('word/document.xml');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(declared, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(declared, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const dir = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, dir, end]);
}

describe('measureZip', () => {
  it('measures a stored archive by what it holds', () => {
    const docx = makeDocx(['Hello']);
    const measured = measureZip(docx, 1_000_000);
    expect(measured.kind).toBe('within');
    expect(measured.kind === 'within' && measured.bytes).toBeGreaterThan(100);
  });

  it('inflates a deflated entry to measure it', () => {
    expect(measureZip(deflatedZip(Buffer.alloc(5_000, 65)), 10_000)).toEqual({
      kind: 'within',
      bytes: 5_000,
    });
  });

  it('is too large when the entry inflates past the budget, whatever size it declares', () => {
    // Declares 10 bytes; inflates to 200 KB from a few hundred bytes.
    const bomb = deflatedZip(Buffer.alloc(200_000), 10);
    expect(bomb.length).toBeLessThan(1_000);
    expect(measureZip(bomb, 100_000)).toEqual({ kind: 'too_large' });
  });

  it('is unreadable when there is no end-of-directory record', () => {
    expect(measureZip(Buffer.from('not a zip at all'), 1_000)).toEqual({ kind: 'unreadable' });
  });

  it('is unreadable when the directory points past the file', () => {
    const zip = deflatedZip(Buffer.alloc(100, 65));
    zip.writeUInt32LE(zip.length + 10, zip.length - 22 + 16);
    expect(measureZip(zip, 1_000)).toEqual({ kind: 'unreadable' });
  });

  /** Offsets of the one entry's central and local headers. */
  function headers(zip: Buffer) {
    return {
      central: zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])),
      local: zip.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04])),
    };
  }

  it('is unreadable for a compression method other than stored or deflated', () => {
    const zip = deflatedZip(Buffer.alloc(100, 65));
    zip.writeUInt16LE(12, headers(zip).central + 10); // bzip2
    expect(measureZip(zip, 1_000)).toEqual({ kind: 'unreadable' });
  });

  it('is unreadable for a ZIP64 entry', () => {
    const zip = deflatedZip(Buffer.alloc(100, 65));
    zip.writeUInt32LE(0xffffffff, headers(zip).central + 20);
    expect(measureZip(zip, 1_000)).toEqual({ kind: 'unreadable' });
  });

  it('is unreadable when the directory entry or the local header is not where it says', () => {
    const badCentral = deflatedZip(Buffer.alloc(100, 65));
    badCentral.writeUInt32LE(0, headers(badCentral).central);
    expect(measureZip(badCentral, 1_000)).toEqual({ kind: 'unreadable' });

    const badLocal = deflatedZip(Buffer.alloc(100, 65));
    badLocal.writeUInt32LE(0, headers(badLocal).local);
    expect(measureZip(badLocal, 1_000)).toEqual({ kind: 'unreadable' });
  });

  it('is unreadable when an entry claims more compressed bytes than the file holds', () => {
    const zip = deflatedZip(Buffer.alloc(100, 65));
    zip.writeUInt32LE(zip.length * 2, headers(zip).central + 20);
    expect(measureZip(zip, 1_000)).toEqual({ kind: 'unreadable' });
  });

  it('is unreadable when an entry is not valid deflate data', () => {
    const zip = deflatedZip(Buffer.alloc(100, 65));
    const { local } = headers(zip);
    const start = local + 30 + zip.readUInt16LE(local + 26);
    zip.fill(0xff, start, start + 4);
    expect(measureZip(zip, 1_000)).toEqual({ kind: 'unreadable' });
  });

  it('is too large when stored entries together pass the budget', () => {
    const docx = makeDocx(['Hello']);
    expect(measureZip(docx, 10)).toEqual({ kind: 'too_large' });
  });

  it('is unreadable when the archive holds more entries than it declares', () => {
    // The parser's ZIP reader reads directory records until they stop, not
    // the declared count: an undeclared entry would be inflated unmeasured.
    const zip = Buffer.from(makeDocx(['Hello']));
    const end = zip.length - 22;
    expect(zip.readUInt32LE(end)).toBe(0x06054b50);
    expect(zip.readUInt16LE(end + 10)).toBeGreaterThan(1);
    zip.writeUInt16LE(1, end + 8);
    zip.writeUInt16LE(1, end + 10);

    expect(measureZip(zip, 1_000_000)).toEqual({ kind: 'unreadable' });
  });

  it.each([
    ['a disk number', 4, 1],
    ['a directory on another disk', 6, 1],
    ['a per-disk count that differs from the total', 8, 7],
  ])('is unreadable when the end record carries %s', (_name, offset, value) => {
    const zip = Buffer.from(makeDocx(['Hello']));
    zip.writeUInt16LE(value, zip.length - 22 + offset);

    expect(measureZip(zip, 1_000_000)).toEqual({ kind: 'unreadable' });
  });

  it('is unreadable when the end record points a reader to ZIP64', () => {
    const zip = Buffer.from(makeDocx(['Hello']));
    zip.writeUInt32LE(0xffffffff, zip.length - 22 + 16);

    expect(measureZip(zip, 1_000_000)).toEqual({ kind: 'unreadable' });
  });

  it('is unreadable for an encrypted entry', () => {
    const zip = deflatedZip(Buffer.alloc(100, 65));
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt16LE(1, central + 8);
    expect(measureZip(zip, 1_000)).toEqual({ kind: 'unreadable' });
  });
});

describe('core.media with a DOCX that inflates too far', () => {
  it('reads it as too large without parsing it', async () => {
    const bomb = deflatedZip(Buffer.alloc(60 * 1024 * 1024), 10);
    const result = await coreMediaProcessor().read(
      { mediaType: DOCX_MEDIA_TYPE, bytes: new Uint8Array(bomb) },
      { signal: new AbortController().signal, scopeId: 's' }
    );
    expect(result).toEqual({ kind: 'unreadable', reason: 'too_large' });
  });

  it('reads a DOCX whose directory cannot be followed as corrupt', async () => {
    const result = await coreMediaProcessor().read(
      { mediaType: DOCX_MEDIA_TYPE, bytes: new Uint8Array(Buffer.from('PK not really')) },
      { signal: new AbortController().signal, scopeId: 's' }
    );
    expect(result).toEqual({ kind: 'unreadable', reason: 'corrupt' });
  });
});
