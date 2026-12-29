import { createDbFromBuffer } from '../initSqlJs';
import { calendarDateKey, formatAtdbDate, splitAtdbDate } from './dates';
import { silentAtdbLogger } from './diagnostics';
import { resolveLifeEventId } from './rebuildValidation';
import { createAtdbSchemaContext } from './schemaContext';
import { runAtdbTransaction } from './transaction';

export class EventDateError extends Error {}

export interface EventDateEdit {
  eventId: number;
  id: number;
  entityType: 'event' | 'person';
  field: 'date' | 'birthDate' | 'deathDate';
  value: string;
}

export async function editEventDates(bytes: Uint8Array, edits: EventDateEdit[]) {
  const db = await createDbFromBuffer(new Uint8Array(bytes));
  try {
    db.run('PRAGMA foreign_keys = ON');
    const context = createAtdbSchemaContext(db);
    const table = context.tableCode('events', 'write');
    const rule = context.resolveFieldRule('eventDate', 'write');
    if (!rule || db.exec('SELECT version FROM Global')[0]?.values[0]?.[0] !== 8)
      throw new EventDateError('Для правки дат требуется совместимая схема ATDB версии 8.');
    const differences = await runAtdbTransaction(db, 'event-dates', silentAtdbLogger, () => {
      const changes = [];
      for (const { eventId, id, entityType, field, value } of edits) {
        if (field !== 'date' && resolveLifeEventId(db, context, id, field) !== eventId)
          throw new EventDateError('Не удалось однозначно определить событие. Укажите его ID.');
        const rows = db.exec(`SELECT v.id,y,m,d,calendar,calendar2,type,y2,m2,d2,sort3,sort4
          FROM ValuesDates v JOIN Events e ON e.id=v.rec_id
          WHERE v.rec_table=? AND v.f_id=? AND v.rec_id=?`, [table, rule.id, eventId])[0]?.values ?? [];
        if (rows.length !== 1) throw new EventDateError('У события должна быть одна запись даты.');
        const [rowId, y, m, d, calendar, second, type, ...extra] = rows[0];
        if (typeof rowId !== 'number' || typeof y !== 'number' || typeof m !== 'number' || typeof d !== 'number'
          || !m || !d || (type !== 0 && type !== null) || extra.some((part) => part !== null)
          || (calendar !== 1 && calendar !== 0 && calendar !== null)
          || (second !== null && second !== 0 && second !== calendar))
          throw new EventDateError('Поддерживается только полная точная дата с известным календарём.');
        const before = formatAtdbDate(y, m, d);
        const parts = splitAtdbDate(value);
        if (!before || !parts || !parts[1] || !parts[2])
          throw new EventDateError('Требуется полная дата ГГГГ-ММ-ДД.');
        const key = calendarDateKey(...parts, calendar);
        if (key === null) throw new EventDateError('Дата не существует в календаре события.');
        if (before === value) continue;
        const sort = key * 10 + 1;
        db.run('UPDATE ValuesDates SET y=?,m=?,d=?,sort=?,sort2=? WHERE id=?', [...parts, sort, sort, rowId]);
        changes.push({ entityType, id, eventId, field, before, after: value, calendar: calendar === 1 ? 'julian' : 'gregorian' });
      }
      if (db.exec('PRAGMA integrity_check')[0]?.values[0]?.[0] !== 'ok' || db.exec('PRAGMA foreign_key_check').length)
        throw new EventDateError('Нарушена целостность копии.');
      return changes;
    });
    return { differences, rebuilt: db.export() };
  } finally {
    db.close();
  }
}
