import { createDbFromBuffer } from '../initSqlJs';
import { tableExists } from './sqlHelpers';

interface ChangeLogQuery {
  recordTable?: number;
  recordId?: number;
  actionCode?: number | null;
  offset: number;
  limit: number;
}

export async function readAtdbChangeLog(bytes: Uint8Array, query: ChangeLogQuery) {
  const { recordTable, recordId, actionCode, limit, offset } = query;
  const db = await createDbFromBuffer(bytes);
  try {
    db.run('PRAGMA query_only = ON');
    if (!tableExists(db, 'Log')) return { available: false, total: 0, entries: [] };

    const filter = `FROM Log AS l
      WHERE (?1 IS NULL OR l.rec_table = ?1) AND (?2 IS NULL OR l.rec_id = ?2)
        AND (?3 = 0 OR l.action IS ?4)`;
    const params = [recordTable ?? null, recordId ?? null, Number(actionCode !== undefined), actionCode ?? null];
    const total = db.exec(`SELECT COUNT(*) ${filter}`, params)[0].values[0][0];
    const exists = tableExists(db, 'Recs')
      ? `CASE WHEN l.rec_table > 0 AND l.rec_id > 0 THEN EXISTS (
           SELECT 1 FROM Recs AS r WHERE r.rec_table = l.rec_table AND r.rec_id = l.rec_id
         ) END`
      : 'NULL';
    const rows = db.exec(`SELECT l.id, l.rec_table, l.rec_id, l.action, l.moment, ${exists}
      ${filter} ORDER BY l.moment DESC, l.id DESC LIMIT ?5 OFFSET ?6`, [...params, limit, offset])[0]?.values ?? [];

    return {
      available: true, total,
      entries: rows.map(([id, recordTable, recordId, actionCode, moment, recordExists]) => ({
        id, recordTable, recordId, actionCode, moment,
        recordExists: recordExists === null ? null : recordExists === 1,
      })),
    };
  } finally {
    db.close();
  }
}
