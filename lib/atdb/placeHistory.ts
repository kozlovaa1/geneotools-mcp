import { createDbFromBuffer } from '../initSqlJs';
import { calendarDateKey, splitAtdbDate } from './dates';
import type { SqlJsDatabase } from './dbTypes';
import { silentAtdbLogger } from './diagnostics';
import { createAtdbSchemaContext } from './schemaContext';
import { runAtdbTransaction } from './transaction';

type Boundary = { date: string; calendar?: 'gregorian' | 'julian' };
interface HistoryBatch {
  periods?: { placeId: number; period: { start?: Boundary; end?: Boundary } | null }[];
  groups?: number[][];
}

export class PlaceHistoryError extends Error {
  constructor(message: string, readonly missingIds?: number[]) { super(message); }
}

function boundary(input: Boundary | undefined, upper: boolean, previous: unknown) {
  const wildcard = upper ? 99 : 0;
  if (!input) return { y: null, m: null, d: null, calendar: null, sort: upper ? 999999990 : 2 };
  const parts = splitAtdbDate(input.date);
  if (!parts) throw new PlaceHistoryError('Неверная дата границы.');
  const [y, m, d] = parts;
  const calendar = input.calendar === undefined ? (previous ?? null) : input.calendar === 'julian' ? 1 : null;
  if (calendar !== null && calendar !== 1 && calendar !== 0) throw new PlaceHistoryError('Неизвестный календарь.');
  let key = y * 10000 + (m || wildcard) * 100 + (d || wildcard);
  if (d) {
    const exact = calendarDateKey(y, m, d, calendar);
    if (exact === null) throw new PlaceHistoryError('Несуществующая календарная дата.');
    key = exact;
  }
  return { y, m: m || null, d: d || null, calendar, sort: key * 10 + (upper ? 0 : 2) };
}

function updateGroups(db: SqlJsDatabase, places: Map<number, number | null>, groups: number[][]) {
  const requested = groups.flat();
  const ids = new Set(requested);
  if (ids.size !== requested.length) throw new PlaceHistoryError('Место повторяется в составе групп.');
  const affected = new Set(requested.map((id) => places.get(id)));
  const missing = [...places].filter(([id, group]) => group != null && affected.has(group) && !ids.has(id));
  if (missing.length) throw new PlaceHistoryError('Укажите всех участников затронутых групп.', missing.map(([id]) => id));
  const used = new Set([...places.values()].filter((group) => !affected.has(group)));
  const changes = [];
  for (const members of groups) {
    let groupId: number | null = null;
    if (members.length > 1) {
      const existing = members.map((id) => places.get(id)).find((g) => g != null && !used.has(g));
      groupId = existing ?? members.find((id) => !used.has(id)) ?? null;
      if (groupId == null) throw new PlaceHistoryError('Нет свободного идентификатора группы.');
      used.add(groupId);
    }
    for (const id of members) {
      const before = places.get(id);
      if (before === groupId) continue;
      db.run('UPDATE Places SET group_id=? WHERE id=?', [groupId, id]);
      changes.push({ placeId: id, before, after: groupId });
    }
  }
  return changes;
}

export async function previewPlaceHistory(bytes: Uint8Array, { periods = [], groups = [] }: HistoryBatch) {
  const db = await createDbFromBuffer(new Uint8Array(bytes));
  try {
    db.run('PRAGMA foreign_keys = ON');
    const context = createAtdbSchemaContext(db);
    const table = context.tableCode('places', 'write');
    const field = context.resolveFieldRule('placeNamingDate', 'write');
    if (db.exec('SELECT version FROM Global')[0]?.values[0]?.[0] !== 8 || !field)
      throw new PlaceHistoryError('Требуется совместимая схема ATDB версии 8.');
    const places = new Map<number, number | null>();
    for (const [id, group] of db.exec('SELECT id, group_id FROM Places')[0]?.values ?? []) {
      if (typeof id !== 'number' || (group !== null && typeof group !== 'number'))
        throw new PlaceHistoryError('Неверная структура групп.');
      places.set(id, group);
    }
    const ids = periods.map((p) => p.placeId);
    if (new Set(ids).size !== ids.length) throw new PlaceHistoryError('Период места указан дважды.');
    if ([...ids, ...groups.flat()].some((id) => !places.has(id))) throw new PlaceHistoryError('Место отсутствует.');
    const changes = await runAtdbTransaction(db, 'place-history', silentAtdbLogger, () => {
      const groupChanges = updateGroups(db, places, groups);
      const periodChanges = [];
      for (const { placeId, period } of periods) {
        const where = [field.id, table, placeId];
        const rows = db.exec(`SELECT y,m,d,calendar,y2,m2,d2,calendar2,type,sort,sort2,sort3,sort4,lconf,ltrust
          FROM ValuesDates WHERE f_id=? AND rec_table=? AND rec_id=?`, where)[0]?.values ?? [];
        if (rows.length > 1) throw new PlaceHistoryError('У места несколько записей периода.');
        const old = rows[0];
        if (old && (old[11] != null || old[12] != null || (period === null && (old[13] != null || old[14] != null))))
          throw new PlaceHistoryError('Правка может удалить дополнительные сведения даты.');
        const before = old ? {
          y: old[0], m: old[1], d: old[2], calendar: old[3], y2: old[4], m2: old[5], d2: old[6], calendar2: old[7], type: old[8],
        } : null;
        if (period === null) {
          if (!old) continue;
          db.run('DELETE FROM ValuesDates WHERE f_id=? AND rec_table=? AND rec_id=?', where);
          periodChanges.push({ placeId, before, after: null });
          continue;
        }
        if (!period.start && !period.end) throw new PlaceHistoryError('Укажите хотя бы одну границу периода.');
        const start = boundary(period.start, false, before?.type === 9 ? null : before?.calendar);
        const end = boundary(period.end, true, (before?.type === 9 ? before.calendar : before?.calendar2));
        if (Math.floor(start.sort / 10) > Math.floor(end.sort / 10))
          throw new PlaceHistoryError('Начало периода позже окончания.');
        const after = {
          y: start.y, m: start.m, d: start.d, calendar: start.calendar,
          y2: end.y, m2: end.m, d2: end.d, calendar2: end.calendar, type: 10,
        };
        const values = [...Object.values(after), start.sort, end.sort];
        if (old && values.every((value, i) => value === old[i])) continue;
        if (old) {
          db.run(`UPDATE ValuesDates SET y=?,m=?,d=?,calendar=?,y2=?,m2=?,d2=?,calendar2=?,type=?,sort=?,sort2=?
            WHERE f_id=? AND rec_table=? AND rec_id=?`, [...values, ...where]);
        } else {
          db.run(`INSERT INTO ValuesDates (y,m,d,calendar,y2,m2,d2,calendar2,type,sort,sort2,f_id,rec_table,rec_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...values, ...where]);
        }
        periodChanges.push({ placeId, before, after });
      }
      if (!groupChanges.length && !periodChanges.length) throw new PlaceHistoryError('Нет изменений.');
      if (db.exec('PRAGMA integrity_check')[0]?.values[0]?.[0] !== 'ok' || db.exec('PRAGMA foreign_key_check').length)
        throw new PlaceHistoryError('Нарушена целостность копии.');
      return { groupChanges, periodChanges };
    });
    return { ...changes, rebuilt: db.export() };
  } finally {
    db.close();
  }
}
