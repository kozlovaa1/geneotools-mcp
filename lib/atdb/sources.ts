import { createDbFromBuffer } from '../initSqlJs';
import type { SqlJsDatabase } from './dbTypes';
import { silentAtdbLogger } from './diagnostics';
import { createAtdbSchemaContext } from './schemaContext';
import { runAtdbTransaction } from './transaction';

export class SourceError extends Error {}

const fields = ['title', 'description', 'url'] as const;
type Field = typeof fields[number];
type Values = Record<Field, string | null>;
export interface SourceEdit {
  sourceId: number;
  title?: string;
  description?: string | null;
  url?: string | null;
  appendNote?: string;
  expected?: Partial<Values>;
}

function sourceAccess(db: SqlJsDatabase, scope: 'read' | 'write') {
  const context = createAtdbSchemaContext(db);
  const table = context.tableCode('sources', scope);
  const title = context.resolveFieldRule('sourceTitle', scope);
  const description = context.resolveFieldRule('sourceDescription', scope);
  const url = context.resolveFieldRule('sourceUrl', scope);
  if (!title || !description || !url || db.exec('SELECT version FROM Global')[0]?.values[0]?.[0] !== 8)
    throw new SourceError('Требуется совместимый каталог полей источников ATDB версии 8.');
  const ids = { title: title.id, description: description.id, url: url.id };

  return { table, ids, read(sourceId: number) {
    const source = db.exec('SELECT stype FROM Sources WHERE id=?', [sourceId])[0]?.values[0];
    if (!source) throw new SourceError('Источник с указанным ID отсутствует.');
    const values: Values = { title: null, description: null, url: null };
    const rows = new Map<Field, { id: number; annotated: boolean }>();
    for (const field of fields) {
      const entries = db.exec(`SELECT id,vstr,lang,lconf,ltrust FROM ValuesStr
        WHERE rec_table=? AND rec_id=? AND f_id=?`, [table, sourceId, ids[field]])[0]?.values ?? [];
      if (!entries.length) continue;
      const [id, text, lang, confidence, trust] = entries[0];
      if (entries.length !== 1 || typeof id !== 'number' || (text !== null && typeof text !== 'string'))
        throw new SourceError('У поля источника несколько значений или неподдерживаемый формат.');
      values[field] = text;
      rows.set(field, { id, annotated: lang !== null || confidence !== null || trust !== null });
    }
    return { sourceType: source[0], values, rows };
  } };
}

export async function readSource(bytes: Uint8Array, sourceId: number) {
  const db = await createDbFromBuffer(bytes);
  try {
    db.run('PRAGMA query_only = ON');
    const { sourceType, values } = sourceAccess(db, 'read').read(sourceId);
    return { sourceId, sourceType, ...values };
  } finally { db.close(); }
}

export async function previewSourceChanges(bytes: Uint8Array, changes: SourceEdit[]) {
  if (new Set(changes.map((item) => item.sourceId)).size !== changes.length)
    throw new SourceError('Объедините правки одного источника в одну запись.');
  const db = await createDbFromBuffer(new Uint8Array(bytes));
  try {
    db.run('PRAGMA foreign_keys = ON');
    const { table, ids, read } = sourceAccess(db, 'write');
    const differences = await runAtdbTransaction(db, 'sources', silentAtdbLogger, () => {
      const result = [];
      for (const edit of changes) {
        const { sourceId, expected, appendNote } = edit;
        const { values, rows } = read(sourceId);
        if (appendNote !== undefined && edit.description !== undefined)
          throw new SourceError('Выберите замену описания или добавление примечания.');
        if (appendNote === undefined && fields.every((field) => edit[field] === undefined))
          throw new SourceError('Укажите поля для изменения.');
        for (const field of fields) {
          const before = values[field];
          if (expected?.[field] !== undefined && expected[field] !== before)
            throw new SourceError('Исходное значение не совпадает. Повторно запросите карточку источника.');
          let after = edit[field];
          if (field === 'description' && appendNote !== undefined) {
            if (before?.includes(appendNote)) throw new SourceError('Примечание уже есть в описании.');
            after = before ? before + '\r\n\r\n' + appendNote : appendNote;
          }
          if (after === undefined || after === before) continue;
          const row = rows.get(field);
          if (after === null) {
            if (!row || row.annotated || field === 'title')
              throw new SourceError('Нельзя удалить название или значение с дополнительными атрибутами.');
            db.run('DELETE FROM ValuesStr WHERE id=?', [row.id]);
          } else if (row) {
            db.run('UPDATE ValuesStr SET vstr=? WHERE id=?', [after, row.id]);
          } else {
            db.run('INSERT INTO ValuesStr (rec_table, rec_id, f_id, vstr) VALUES (?,?,?,?)',
              [table, sourceId, ids[field], after]);
          }
          result.push({ sourceId, field, before, after });
        }
      }
      if (!result.length) throw new SourceError('Нет изменений.');
      if (db.exec('PRAGMA integrity_check')[0]?.values[0]?.[0] !== 'ok' || db.exec('PRAGMA foreign_key_check').length)
        throw new SourceError('Нарушена целостность копии.');
      return result;
    });
    return { changes: differences, rebuilt: db.export() };
  } finally { db.close(); }
}
