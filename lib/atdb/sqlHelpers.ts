import { SQLITE_HEADER_LENGTH, SQLITE_HEADER_PREFIX } from './constants';
import type { SqlJsDatabase } from './dbTypes';
import type { EventRoleDefinition } from './schemaContext';

export function validateSqliteHeader(buffer: Uint8Array | Buffer): void {
  if (buffer.length < SQLITE_HEADER_LENGTH) {
    throw new Error('Invalid .atdb file: too small to be valid SQLite database');
  }

  const header = buffer.subarray(0, SQLITE_HEADER_LENGTH);
  const headerStr = String.fromCharCode(...header);

  if (!headerStr.startsWith(SQLITE_HEADER_PREFIX)) {
    throw new Error('Invalid .atdb file: not a valid SQLite database');
  }
}

export function tableExists(db: SqlJsDatabase, tableName: string): boolean {
  return db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?;", [tableName]).length > 0;
}

export function findEventForRole(db: SqlJsDatabase, personId: number, role: EventRoleDefinition): number | null {
  const value = db.exec(`
    SELECT d.e_id FROM EventDetails d JOIN Events e ON e.id = d.e_id
    WHERE d.p_id = ? AND d.er_id = ? AND e.et_id = ? ORDER BY d.id LIMIT 1
  `, [personId, role.id, role.eventTypeId])[0]?.values[0]?.[0];
  return typeof value === 'number' ? value : null;
}

export function readPlaceLinkIds(
  db: SqlJsDatabase, fieldId: number, recordTable: number, recordId: number, placeTable: number,
): number[] {
  const rows = db.exec(
    'SELECT vlink_id FROM ValuesLinks WHERE f_id = ? AND rec_table = ? AND rec_id = ? AND vlink_table = ? ORDER BY id',
    [fieldId, recordTable, recordId, placeTable],
  )[0]?.values ?? [];
  return rows.flatMap(([id]) => typeof id === 'number' ? [id] : []);
}

export function getLastInsertRowId(db: SqlJsDatabase): number | null {
  const result = db.exec('SELECT last_insert_rowid()');
  const value = result.length > 0 ? result[0].values[0][0] : null;
  return typeof value === 'number' ? value : null;
}
