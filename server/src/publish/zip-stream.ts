import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

export interface ZipStreamEntry {
  name: string;
  data: Buffer | string | (() => Promise<AsyncIterable<Uint8Array> | Buffer>);
}

interface CentralEntryMeta {
  nameBytes: Buffer;
  crc: number;
  size: number;
  offset: number;
  dosTime: number;
  dosDate: number;
}

const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const FLAGS = FLAG_DATA_DESCRIPTOR | FLAG_UTF8;

function dosDateTime(date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosTime, dosDate };
}

function buildLocalHeader(nameBytes: Buffer, dosTime: number, dosDate: number): Buffer {
  const buf = Buffer.allocUnsafe(30 + nameBytes.length);
  buf.writeUInt32LE(0x04034b50, 0);
  buf.writeUInt16LE(20, 4);
  buf.writeUInt16LE(FLAGS, 6);
  buf.writeUInt16LE(0, 8); // STORE
  buf.writeUInt16LE(dosTime, 10);
  buf.writeUInt16LE(dosDate, 12);
  buf.writeUInt32LE(0, 14);
  buf.writeUInt32LE(0, 18);
  buf.writeUInt32LE(0, 22);
  buf.writeUInt16LE(nameBytes.length, 26);
  buf.writeUInt16LE(0, 28);
  nameBytes.copy(buf, 30);
  return buf;
}

function buildDataDescriptor(crc: number, size: number): Buffer {
  const buf = Buffer.allocUnsafe(16);
  buf.writeUInt32LE(0x08074b50, 0);
  buf.writeUInt32LE(crc >>> 0, 4);
  buf.writeUInt32LE(size >>> 0, 8);
  buf.writeUInt32LE(size >>> 0, 12);
  return buf;
}

function buildCentralHeader(meta: CentralEntryMeta): Buffer {
  const buf = Buffer.allocUnsafe(46 + meta.nameBytes.length);
  buf.writeUInt32LE(0x02014b50, 0);
  buf.writeUInt16LE(20, 4);
  buf.writeUInt16LE(20, 6);
  buf.writeUInt16LE(FLAGS, 8);
  buf.writeUInt16LE(0, 10); // STORE
  buf.writeUInt16LE(meta.dosTime, 12);
  buf.writeUInt16LE(meta.dosDate, 14);
  buf.writeUInt32LE(meta.crc >>> 0, 16);
  buf.writeUInt32LE(meta.size >>> 0, 20);
  buf.writeUInt32LE(meta.size >>> 0, 24);
  buf.writeUInt16LE(meta.nameBytes.length, 28);
  buf.writeUInt16LE(0, 30);
  buf.writeUInt16LE(0, 32);
  buf.writeUInt16LE(0, 34);
  buf.writeUInt16LE(0, 36);
  buf.writeUInt32LE(0, 38);
  buf.writeUInt32LE(meta.offset >>> 0, 42);
  meta.nameBytes.copy(buf, 46);
  return buf;
}

function buildEndOfCentralDirectory(count: number, cdSize: number, cdOffset: number): Buffer {
  const buf = Buffer.allocUnsafe(22);
  buf.writeUInt32LE(0x06054b50, 0);
  buf.writeUInt16LE(0, 4);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(count, 8);
  buf.writeUInt16LE(count, 10);
  buf.writeUInt32LE(cdSize >>> 0, 12);
  buf.writeUInt32LE(cdOffset >>> 0, 16);
  buf.writeUInt16LE(0, 20);
  return buf;
}

async function* generateZipChunks(entries: ZipStreamEntry[]): AsyncGenerator<Buffer> {
  const central: CentralEntryMeta[] = [];
  const { dosTime, dosDate } = dosDateTime();
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, '').replace(/\\/g, '/');
    const nameBytes = Buffer.from(cleanName, 'utf8');
    const localHeader = buildLocalHeader(nameBytes, dosTime, dosDate);
    const entryOffset = offset;
    offset += localHeader.length;
    yield localHeader;

    let entryCrc = 0;
    let entrySize = 0;

    const raw = typeof entry.data === 'function' ? await entry.data() : entry.data;
    if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
      const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
      if (buf.length > 0) {
        entryCrc = crc32(buf, entryCrc);
        entrySize += buf.length;
        offset += buf.length;
        yield buf;
      }
    } else {
      for await (const part of raw) {
        const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
        if (chunk.length === 0) continue;
        entryCrc = crc32(chunk, entryCrc);
        entrySize += chunk.length;
        offset += chunk.length;
        yield chunk;
      }
    }

    const desc = buildDataDescriptor(entryCrc, entrySize);
    offset += desc.length;
    yield desc;

    central.push({
      nameBytes,
      crc: entryCrc,
      size: entrySize,
      offset: entryOffset,
      dosTime,
      dosDate,
    });
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const meta of central) {
    const header = buildCentralHeader(meta);
    cdSize += header.length;
    yield header;
  }

  yield buildEndOfCentralDirectory(central.length, cdSize, cdOffset);
}

export function createStreamingZip(entries: ZipStreamEntry[]): Readable {
  return Readable.from(generateZipChunks(entries));
}
