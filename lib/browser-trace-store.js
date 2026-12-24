import fs from 'node:fs';
import os from 'node:os';

export function hasTraceSpace(directory = os.tmpdir()) {
  const { bavail, bsize } = fs.statfsSync(directory);
  return bavail * bsize >= 256 * 1024 * 1024;
}

export function createTraceStore() {
  // Only Electron needs SQLite. An empty filename creates a private temporary
  // database that spills beyond the page cache and is deleted on close.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync('');
  try {
    db.exec(`
      PRAGMA temp_store = FILE;
      PRAGMA cache_size = -128;
      CREATE TABLE events (
        sequence INTEGER PRIMARY KEY, method TEXT, route TEXT, status INTEGER,
        failed INTEGER, cached INTEGER, mimeType TEXT, payload TEXT
      );
    `);
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const page = db.prepare(`SELECT payload FROM events WHERE sequence > ?
      AND method LIKE ? AND (? = -1 OR status = ?)
      AND instr(route, ?) > 0 ORDER BY sequence LIMIT ?`);
    const summary = db.prepare(`SELECT method, route, status, failed, mimeType,
      min(sequence) AS sequence, count(*) AS count, sum(cached) AS cached
      FROM events WHERE sequence <= ? AND method LIKE ? AND (? = -1 OR status = ?) AND instr(route, ?) > 0
      GROUP BY method, route, status, failed, mimeType ORDER BY sequence LIMIT 17 OFFSET ?`);
    function params({ method, status = -1, route = '' } = {}) {
      return [method || '%', status, status, route];
    }
    return {
      append(event) {
        insert.run(event.sequence, event.method, event.route, event.status, Number(event.failed),
          Number(event.cached), event.mimeType, JSON.stringify(event));
      },
      read(cursor, limit, filter) {
        return page.all(cursor, ...params(filter), limit).map(row => JSON.parse(row.payload));
      },
      groups(end, offset, filter) {
        return summary.all(end, ...params(filter), offset).map(row => ({ ...row, failed: !!row.failed }));
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
