import * as fs from 'node:fs';

/**
 * Minimal WAL-aware read-only SQLite B-tree parser for reading VS Code's state.vscdb
 * without requiring native addons or external sqlite3 binaries on Windows.
 */
function applyWal(db: Buffer, walPath: string, dbPageSize: number): Buffer {
  let wal: Buffer;
  try {
    wal = fs.readFileSync(walPath);
  } catch {
    return db;
  }
  if (wal.length < 32) return db;
  const magic = wal.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return db;
  const pageSize = wal.readUInt32BE(8);
  if (pageSize !== dbPageSize) return db;
  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);

  const frames: Array<{ pageNo: number; offset: number }> = [];
  let committed = 0;
  for (let off = 32; off + 24 + pageSize <= wal.length; off += 24 + pageSize) {
    const pageNo = wal.readUInt32BE(off);
    const dbSize = wal.readUInt32BE(off + 4);
    if (wal.readUInt32BE(off + 8) !== salt1 || wal.readUInt32BE(off + 12) !== salt2) break;
    if (pageNo === 0) break;
    frames.push({ pageNo, offset: off + 24 });
    if (dbSize !== 0) committed = frames.length;
  }
  if (committed === 0) return db;

  let maxPage = 0;
  for (let i = 0; i < committed; i++) {
    maxPage = Math.max(maxPage, frames[i].pageNo);
  }
  const needed = maxPage * pageSize;
  let img: Buffer;
  if (db.length < needed) {
    img = Buffer.alloc(needed);
    db.copy(img, 0);
  } else {
    img = Buffer.from(db);
  }
  for (let i = 0; i < committed; i++) {
    const { pageNo, offset } = frames[i];
    wal.copy(img, (pageNo - 1) * pageSize, offset, offset + pageSize);
  }
  return img;
}

export interface SqliteKeyValueRow {
  key: string;
  value: string;
}

/** Read all matching (key, value) rows from ItemTable in rowid ascending order. */
export function readRowsByKeyMatch(
  filePath: string,
  match: (key: string) => boolean
): SqliteKeyValueRow[] {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return [];
  }
  if (buf.length < 100 || buf.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') {
    return [];
  }
  const rawPageSize = buf.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  const reserved = buf[20] ?? 0;
  const usable = pageSize - reserved;
  if (pageSize <= 0 || usable <= 40) return [];

  buf = applyWal(buf, `${filePath}-wal`, pageSize);

  const page = (no: number): Buffer => buf.subarray((no - 1) * pageSize, no * pageSize);
  const headerOffset = (no: number): number => (no === 1 ? 100 : 0);

  const varint = (b: Buffer, off: number): { value: number; length: number } => {
    let value = 0;
    for (let i = 0; i < 9; i++) {
      const byte = b[off + i] ?? 0;
      if (i === 8) return { value: value * 256 + byte, length: 9 };
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) return { value, length: i + 1 };
    }
    return { value, length: 1 };
  };

  const payloadAt = (pg: Buffer, cellOff: number): Buffer => {
    const size = varint(pg, cellOff);
    const rowid = varint(pg, cellOff + size.length);
    const start = cellOff + size.length + rowid.length;
    const total = size.value;
    const maxLocal = usable - 35;
    const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
    let localSize = total;
    if (total > maxLocal) {
      localSize = minLocal + ((total - minLocal) % (usable - 4));
      if (localSize > maxLocal) localSize = minLocal;
    }
    const local = pg.subarray(start, start + localSize);
    if (total <= maxLocal) return Buffer.from(local);

    const chunks: Buffer[] = [Buffer.from(local)];
    let remaining = total - localSize;
    let next = pg.readUInt32BE(start + localSize);
    let guard = 0;
    while (next !== 0 && remaining > 0 && guard < 10000) {
      guard++;
      const p = page(next);
      if (p.length < 4) break;
      const take = Math.min(usable - 4, remaining);
      chunks.push(Buffer.from(p.subarray(4, 4 + take)));
      remaining -= take;
      next = p.readUInt32BE(0);
    }
    return Buffer.concat(chunks);
  };

  const parseRecord = (payload: Buffer): Array<string | number | undefined> => {
    const head = varint(payload, 0);
    const serials: number[] = [];
    let off = head.length;
    while (off < head.value && off < payload.length) {
      const v = varint(payload, off);
      serials.push(v.value);
      off += v.length;
    }
    const INT_SIZES = [0, 1, 2, 3, 4, 6, 8];
    const out: Array<string | number | undefined> = [];
    let vo = head.value;
    for (const t of serials) {
      if (t === 0) {
        out.push(undefined);
      } else if (t >= 1 && t <= 6) {
        const n = INT_SIZES[t] ?? 0;
        let v = 0;
        for (let i = 0; i < n; i++) v = v * 256 + (payload[vo + i] ?? 0);
        out.push(v);
        vo += n;
      } else if (t === 7) {
        out.push(payload.readDoubleBE(vo));
        vo += 8;
      } else if (t === 8) {
        out.push(0);
      } else if (t === 9) {
        out.push(1);
      } else if (t >= 12) {
        const n = t % 2 === 0 ? (t - 12) / 2 : (t - 13) / 2;
        out.push(payload.subarray(vo, vo + n).toString('utf8'));
        vo += n;
      } else {
        out.push(undefined);
      }
    }
    return out;
  };

  const visitedPages = new Set<number>();
  const walk = (pageNo: number, visit: (cols: Array<string | number | undefined>) => void): void => {
    if (pageNo <= 0 || visitedPages.has(pageNo)) return;
    visitedPages.add(pageNo);
    const pg = page(pageNo);
    const h = headerOffset(pageNo);
    if (pg.length < h + 8) return;
    const type = pg[h];
    const numCells = pg.readUInt16BE(h + 3);
    if (type === 13) {
      for (let i = 0; i < numCells; i++) {
        const cellOff = pg.readUInt16BE(h + 8 + i * 2);
        if (cellOff + 2 > pg.length) continue;
        visit(parseRecord(payloadAt(pg, cellOff)));
      }
      return;
    }
    if (type === 5) {
      if (pg.length < h + 12) return;
      for (let i = 0; i < numCells; i++) {
        const ptr = pg.readUInt16BE(h + 12 + i * 2);
        if (ptr + 4 > pg.length) continue;
        walk(pg.readUInt32BE(ptr), visit);
      }
      walk(pg.readUInt32BE(h + 8), visit);
    }
  };

  let rootPage: number | undefined;
  walk(1, (cols) => {
    if (rootPage === undefined && cols[1] === 'ItemTable') {
      rootPage = Number(cols[3]);
    }
  });
  if (!rootPage) return [];

  visitedPages.clear();
  const rows: SqliteKeyValueRow[] = [];
  walk(rootPage, (cols) => {
    const key = cols[0];
    const value = cols[1];
    if (typeof key === 'string' && typeof value === 'string' && match(key)) {
      rows.push({ key, value });
    }
  });
  return rows;
}
