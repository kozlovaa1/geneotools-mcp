import { createDbFromBuffer } from '../initSqlJs';
import type { AtdbDateMetadata, ParsedAtdb } from '../types';
import { silentAtdbLogger } from './diagnostics';
import { createAtdbSchemaContext } from './schemaContext';
import { runAtdbTransaction } from './transaction';

function bound(y?: number | null, m?: number | null, d?: number | null, upper = false) {
  if (!y) return undefined;
  return y * 10000 + (m || (upper ? 12 : 1)) * 100 + (d || (upper ? 31 : 1));
}

// Only compare definite, disjoint ranges. Never infer the missing end of a period.
function outside(date: AtdbDateMetadata, period: AtdbDateMetadata) {
  if (date.type !== 0 || !date.y) return;
  const first = bound(date.y, date.m, date.d)!;
  const last = bound(date.y, date.m, date.d, true)!;
  const start = bound(period.y, period.m, period.d);
  const end = bound(period.y2, period.m2, period.d2, true);
  let compared = false;
  if ((period.type === 8 || period.type === 10 || period.type === 2) && start &&
      (date.calendar ?? 0) === (period.calendar ?? 0)) {
    if (last < start) return 'before';
    compared = true;
  }
  if (period.type === 10 && end && (date.calendar ?? 0) === (period.calendar2 ?? 0)) {
    if (first > end) return 'after';
    compared = true;
  }
  return compared ? null : undefined;
}

export function auditPlacePeriods(data: ParsedAtdb, placeId?: number) {
  const places = new Map(data.places.map((p) => [p.id, p]));
  const issues = [];
  let checked = 0;
  let skipped = 0;
  for (const event of data.events) {
    for (const kind of ['placeId', 'originPlaceId'] as const) {
      const id = event[kind];
      if (id == null) continue;
      const chain = new Set<number>();
      for (let i: number | undefined = id; i != null && !chain.has(i); i = places.get(i)?.parentId) chain.add(i);
      if (placeId != null && !chain.has(placeId)) continue;
      const date = event.dateInfo?.metadata;
      let compared = false;
      for (const ancestorId of chain) {
        const period = places.get(ancestorId)?.placeNamingDateInfo?.metadata;
        if (!period || date?.type !== 0 || !date.y) continue;
        const reason = outside(date, period);
        if (reason) issues.push({ eventId: event.id, kind, placeId: id, ancestorId, reason, date, period });
        if (reason !== undefined) compared = true;
      }
      if (compared) checked++;
      else skipped++;
    }
  }
  return { checked, skipped, issues };
}

const fields = {
  event: 'eventPlaceLink', origin: 'eventOriginPlaceLink',
  residence: 'personResidencePlaceLink', document: 'documentPlaceLink',
} as const;
type Kind = keyof typeof fields;
interface Transfer {
  sourceId: number;
  targetId: number;
  references?: { kind: Kind; id: number }[];
}

export class PlaceTransferError extends Error {}

export async function transferPlaceLinks(bytes: Uint8Array, { sourceId, targetId, references }: Transfer) {
  if (sourceId === targetId) throw new PlaceTransferError('Укажите разные места.');
  const db = await createDbFromBuffer(new Uint8Array(bytes));
  try {
    db.run('PRAGMA foreign_keys = ON');
    const context = createAtdbSchemaContext(db);
    const table = context.tableCode('places', 'write');
    const kinds = new Map<string, Kind>();
    for (const kind of Object.keys(fields) as Kind[]) {
      const rule = context.resolveFieldRule(fields[kind], 'read');
      if (rule?.allowPlaceRetarget === true && rule.valueTable === 'ValuesLinks' && rule.linkTarget === 'places') {
        kinds.set([context.tableCode(rule.entity), rule.id].join('/'), kind);
      }
    }
    const selected = references && new Set(references.map((r) => [r.kind, r.id].join('/')));
    if (selected && selected.size !== references?.length) throw new PlaceTransferError('Повтор привязки.');
    const moved = await runAtdbTransaction(db, 'place-transfer', silentAtdbLogger, () => {
      if (db.exec('SELECT id FROM Places WHERE id IN (?, ?)', [sourceId, targetId])[0]?.values.length !== 2)
        throw new PlaceTransferError('Место отсутствует.');
      const rows = db.exec(`SELECT s.id, s.rec_table, s.f_id, s.rec_id, EXISTS (
        SELECT 1 FROM ValuesLinks t WHERE t.vlink_table=s.vlink_table AND t.vlink_id=?
        AND t.rec_table=s.rec_table AND t.f_id=s.f_id AND t.rec_id=s.rec_id)
        FROM ValuesLinks s WHERE s.vlink_table=? AND s.vlink_id=? ORDER BY s.id`,
      [targetId, table, sourceId])[0]?.values ?? [];
      const links = [];
      const seen = new Set<string>();
      for (const [linkId, entity, field, id, conflict] of rows) {
        const kind = kinds.get([entity, field].join('/'));
        const key = [kind, id].join('/');
        if (selected && !selected.has(key)) continue;
        if (!kind || typeof id !== 'number' || typeof linkId !== 'number')
          throw new PlaceTransferError('Неизвестный тип привязки.');
        if (conflict || seen.has(key)) throw new PlaceTransferError('Перенос создаст или затронет повторную привязку.');
        seen.add(key);
        links.push({ kind, id, linkId });
      }
      if (!links.length || (selected && links.length !== selected.size))
        throw new PlaceTransferError('Не найдены запрошенные привязки.');
      for (const { linkId } of links) {
        db.run('UPDATE ValuesLinks SET vlink_id=? WHERE id=? AND vlink_table=? AND vlink_id=?',
          [targetId, linkId, table, sourceId]);
        if (db.exec('SELECT changes()')[0].values[0][0] !== 1) throw new PlaceTransferError('Перенос не выполнен.');
      }
      if (db.exec('PRAGMA integrity_check')[0]?.values[0]?.[0] !== 'ok' || db.exec('PRAGMA foreign_key_check').length)
        throw new PlaceTransferError('Нарушена целостность копии.');
      return links;
    });
    return { moved, rebuilt: db.export() };
  } finally {
    db.close();
  }
}
