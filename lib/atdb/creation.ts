import { createDbFromBuffer } from '../initSqlJs';
import { EVENT_TYPE_IDS } from './constants';
import { splitAtdbDate } from './dates';
import type { SqlJsDatabase, SqlParameter } from './dbTypes';
import { silentAtdbLogger } from './diagnostics';
import { createAtdbSchemaContext, type AtdbSchemaContext, type EventRoleDefinition } from './schemaContext';
import { getLastInsertRowId, validateSqliteHeader } from './sqlHelpers';
import { runAtdbTransaction } from './transaction';

type PersonRef = number | string;
type PlaceRef = number | string;
type PersonName = 'firstName' | 'lastName' | 'birthLastName' | 'patronymic';
const nameRules = {
  firstName: 'personFirstName',
  lastName: 'personLastName',
  birthLastName: 'personBirthLastName',
  patronymic: 'personPatronymic',
} as const satisfies Record<PersonName, string>;

interface NewPerson extends Partial<Record<PersonName, string>> {
  ref: string;
  gender: 'M' | 'F' | 'Unknown';
}

interface EventFields<PlaceId extends PlaceRef = number> {
  date?: string;
  placeId?: PlaceId;
}

interface NewPlace {
  ref: string;
  name: string;
  shortName?: string;
  comment?: string;
  parentId?: PlaceRef;
}

interface CreatedPlace extends Omit<NewPlace, 'parentId'> {
  id: number;
  parentId?: number;
}

interface NewEvent extends EventFields<PlaceRef> {
  typeId: number;
  participants: { person: PersonRef; roleId: number }[];
}

export interface AtdbCreationBatch {
  people: NewPerson[];
  places?: NewPlace[];
  events: NewEvent[];
  relationships: (
    | { kind: 'parent'; child: PersonRef; parent: PersonRef; role: 'father' | 'mother' }
    | ({ kind: 'spouses'; husband: PersonRef; wife: PersonRef } & EventFields<PlaceRef>)
  )[];
}

const errors = {
  'atdb.creation-schema': 'Создание записей для этой схемы ATDB не подтверждено.',
  'atdb.empty-creation': 'Укажите хотя бы одну запись или связь.',
  'atdb.duplicate-ref': 'Две новые персоны используют одну метку.',
  'atdb.duplicate-place-ref': 'Два новых места используют одну метку.',
  'atdb.empty-place-name': 'Укажите название нового места.',
  'atdb.place-cycle': 'Указанный родитель создаёт цикл в иерархии мест.',
  'atdb.place-depth': 'Глубина иерархии превышает диапазон маски названия.',
  'atdb.empty-name': 'Укажите хотя бы одну часть имени новой персоны.',
  'atdb.unknown-person': 'Персона с указанным ID или меткой отсутствует.',
  'atdb.unknown-place': 'Место с указанным ID или меткой отсутствует.',
  'atdb.invalid-date': 'Укажите действительную дату в формате ГГГГ-ММ-ДД. Неизвестный месяц или день обозначайте 00.',
  'atdb.unknown-event-type': 'Этот тип событий отсутствует в базе.',
  'atdb.invalid-role': 'Роль отсутствует, принадлежит другому типу события или не подходит указанной персоне.',
  'atdb.duplicate-participant': 'Персона уже участвует в этом событии.',
  'atdb.role-full': 'Роль в событии уже занята или превышен лимит участников.',
  'atdb.main-participant-required': 'Укажите обязательных основных участников события.',
  'atdb.life-event-exists': 'У персоны уже есть такое событие рождения или смерти.',
  'atdb.ambiguous-birth': 'У персоны несколько событий рождения. Добавление родителя неоднозначно.',
  'atdb.ancestry-cycle': 'Указанная связь создаёт цикл родства.',
  'atdb.creation-integrity': 'Созданная копия не прошла проверку целостности ATDB.',
} as const;

export class AtdbCreationError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
  }
}

function check(condition: unknown, code: keyof typeof errors): asserts condition {
  if (!condition) throw new AtdbCreationError(code);
}

function rows(db: SqlJsDatabase, sql: string, values: SqlParameter[] = []) {
  return db.exec(sql, values)[0]?.values ?? [];
}

const recordTables = [
  { name: 'persons', code: 13 },
  { name: 'events', code: 7 },
  { name: 'eventdetails', code: 5 },
  { name: 'places', code: 14 },
] as const;

function assertNativeInsertTriggers(db: SqlJsDatabase, addingPlaces: boolean): void {
  check(rows(db, 'SELECT version FROM Global')[0]?.[0] === 8, 'atdb.creation-schema');
  const triggers = rows(db, `SELECT lower(tbl_name), sql FROM sqlite_schema WHERE type = 'trigger'
    AND (lower(tbl_name) IN ('persons','events','eventdetails','recs','valuesstr','valuesdates','valueslinks')
      OR (? AND lower(tbl_name) = 'places'))`, [addingPlaces ? 1 : 0]);
  const inserts = new Set<string>();
  for (const [table, sql] of triggers) {
    const record = recordTables.find(({ name }) => name === table);
    check(record && typeof sql === 'string', 'atdb.creation-schema');
    const compact = sql.toLowerCase().replace(/[\s\[\]"`]/g, '');
    if (new RegExp(`^createtrigger\\w+afterdeleteon${record.name}begin`).test(compact)) continue;
    check(!inserts.has(record.name) && new RegExp(
      `^createtrigger\\w+afterinserton${record.name}begininsertintorecs\\(rec_table,rec_id\\)values\\(${record.code},new\\.id\\);end;?$`,
    ).test(compact), 'atdb.creation-schema');
    inserts.add(record.name);
  }
  check(inserts.size === (addingPlaces ? recordTables.length : recordTables.length - 1), 'atdb.creation-schema');
}

function insertRecord(db: SqlJsDatabase, table: typeof recordTables[number], sql: string, values: SqlParameter[]): number {
  db.run(sql, values);
  const id = getLastInsertRowId(db);
  check(id !== null && Number.isSafeInteger(id) && id > 0, 'atdb.creation-integrity');
  check(rows(db, 'SELECT 1 FROM Recs WHERE rec_table = ? AND rec_id = ? AND length(guid) = 16 AND di IS NOT NULL',
    [table.code, id]).length === 1, 'atdb.creation-integrity');
  return id;
}

function readLimits(db: SqlJsDatabase): Map<number, number> {
  const limits = new Map<number, number>();
  for (const [id, limit] of rows(db, 'SELECT id, maxcount FROM EventRoles WHERE maxcount > 0')) {
    if (typeof id === 'number' && typeof limit === 'number') limits.set(id, limit);
  }
  return limits;
}

export async function readAtdbEventCatalog(bytes: Uint8Array) {
  validateSqliteHeader(bytes);
  const db = await createDbFromBuffer(bytes);
  try {
    const context = createAtdbSchemaContext(db);
    const limits = readLimits(db);
    const rolesByType = new Map<number, ReturnType<typeof publicRole>[]>();
    function publicRole(role: EventRoleDefinition) {
      return { id: role.id, order: role.order, isMain: role.isMain === 1, maxCount: limits.get(role.id) ?? null };
    }
    for (const role of context.eventRoles.values()) {
      const byType = rolesByType.get(role.eventTypeId) ?? [];
      byType.push(publicRole(role));
      rolesByType.set(role.eventTypeId, byType);
    }
    return [...context.eventTypeIds].sort((a, b) => a - b).map((id) => ({
      id, roles: (rolesByType.get(id) ?? []).sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.id - b.id),
    }));
  } finally {
    db.close();
  }
}

function insertPeople(db: SqlJsDatabase, context: AtdbSchemaContext, people: NewPerson[]) {
  const refs = new Set<string>();
  const personTable = context.tableCode('persons', 'write');
  return people.map((person) => {
    check(!refs.has(person.ref), 'atdb.duplicate-ref');
    refs.add(person.ref);
    const fields = (Object.keys(nameRules) as PersonName[]).filter((field) => person[field]?.trim());
    check(fields.length > 0, 'atdb.empty-name');
    const id = insertRecord(db, recordTables[0], 'INSERT INTO Persons (sex) VALUES (?)',
      [person.gender === 'M' ? 1 : person.gender === 'F' ? 2 : 0]);
    for (const field of fields) {
      const rule = context.resolveFieldRule(nameRules[field], 'write');
      check(rule, 'atdb.creation-schema');
      db.run('INSERT INTO ValuesStr (f_id, rec_table, rec_id, vstr) VALUES (?, ?, ?, ?)',
        [rule.id, personTable, id, person[field]!]);
    }
    return { ...person, id };
  });
}

function insertPlaces(
  db: SqlJsDatabase, context: AtdbSchemaContext, places: NewPlace[], parents: Map<number, number | null>,
): Map<string, CreatedPlace> {
  const pending = new Map(places.map((place) => [place.ref, place]));
  check(pending.size === places.length, 'atdb.duplicate-place-ref');
  const existing = new Set(parents.keys());
  const created = new Map<string, CreatedPlace>();
  const visiting = new Set<string>();

  function create(ref: string): CreatedPlace {
    const saved = created.get(ref);
    if (saved) return saved;
    const place = pending.get(ref);
    check(place, 'atdb.unknown-place');
    check(!visiting.has(ref), 'atdb.place-cycle');
    check(place.name.trim(), 'atdb.empty-place-name');
    visiting.add(ref);
    const parentRef = place.parentId;
    if (typeof parentRef === 'number') check(existing.has(parentRef), 'atdb.unknown-place');
    const parentId = typeof parentRef === 'string' ? create(parentRef).id : parentRef;
    const id = insertPlace(db, context, place, parentId, parents);
    const result = { ...place, id, parentId };
    parents.set(id, parentId ?? null);
    created.set(ref, result);
    visiting.delete(ref);
    return result;
  }
  for (const place of places) create(place.ref);
  return created;
}

function insertPlace(
  db: SqlJsDatabase, context: AtdbSchemaContext, place: NewPlace, parentId: number | undefined, parents: Map<number, number | null>,
): number {
  const ancestors = new Set<number>();
  for (let current = parentId ?? null; current !== null;) {
    check(!ancestors.has(current), 'atdb.place-cycle');
    ancestors.add(current);
    const parent = parents.get(current);
    check(parent !== undefined, 'atdb.unknown-place');
    current = parent;
  }
  const fullNameMask = 2 ** (ancestors.size + 1) - 1;
  check(Number.isSafeInteger(fullNameMask), 'atdb.place-depth');
  const id = insertRecord(db, recordTables[3],
    'INSERT INTO Places (parent_id, maskfull, maskshort) VALUES (?, ?, 1)', [parentId ?? null, fullNameMask]);
  const tableCode = context.tableCode('places', 'write');
  for (const [ruleName, value] of [['placeName', place.name], ['placeShortName', place.shortName], ['placeComment', place.comment]] as const) {
    if (value === undefined) continue;
    const rule = context.resolveFieldRule(ruleName, 'write');
    check(rule, 'atdb.creation-schema');
    db.run('INSERT INTO ValuesStr (f_id, rec_table, rec_id, vstr) VALUES (?, ?, ?, ?)', [rule.id, tableCode, id, value]);
  }
  return id;
}

function insertEventFields(db: SqlJsDatabase, context: AtdbSchemaContext, id: number, fields: EventFields): void {
  const eventTable = context.tableCode('events', 'write');
  if (fields.date !== undefined) {
    const date = splitAtdbDate(fields.date);
    check(date, 'atdb.invalid-date');
    const [year, month, day] = date;
    const checkDate = new Date(0);
    checkDate.setUTCFullYear(year, month - 1, day);
    check(!day || checkDate.getUTCDate() === day, 'atdb.invalid-date');
    const rule = context.resolveFieldRule('eventDate', 'write');
    check(rule, 'atdb.creation-schema');
    // ATDB v8 uses year, month and day followed by one digit for a simple date.
    const sort = year * 100_000 + month * 1000 + day * 10 + 1;
    db.run('INSERT INTO ValuesDates (f_id, rec_table, rec_id, y, m, d, type, sort, sort2) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
      [rule.id, eventTable, id, year, month || null, day || null, sort, sort]);
  }
  if (fields.placeId !== undefined) {
    check(rows(db, 'SELECT 1 FROM Places WHERE id = ?', [fields.placeId]).length, 'atdb.unknown-place');
    const rule = context.resolveFieldRule('eventPlaceLink', 'write');
    check(rule, 'atdb.creation-schema');
    db.run('INSERT INTO ValuesLinks (f_id, rec_table, rec_id, vlink_table, vlink_id) VALUES (?, ?, ?, ?, ?)',
      [rule.id, eventTable, id, context.tableCode('places', 'write'), fields.placeId]);
  }
}

class EventCreation {
  readonly events: { id: number; typeId: number; participants: { personId: number; roleId: number }[]; date?: string; placeId?: number }[] = [];
  readonly relationships: { eventId: number; fromId: number; toId: number; kind: 'father' | 'mother' | 'spouse' }[] = [];
  private ancestors?: Map<number, Set<number>>;
  private readonly limits: Map<number, number>;

  constructor(private readonly db: SqlJsDatabase, private readonly context: AtdbSchemaContext) {
    this.limits = readLimits(db);
  }

  private birthRoles() {
    const born = this.context.resolveEventRole(EVENT_TYPE_IDS.birth, 1, 1);
    const father = this.context.resolveEventRole(EVENT_TYPE_IDS.birth, 2, 2);
    const mother = this.context.resolveEventRole(EVENT_TYPE_IDS.birth, 2, 3);
    check(born?.isMain === 1 && father?.isMain === 0 && mother?.isMain === 0
      && this.limits.get(father.id) === 1 && this.limits.get(mother.id) === 1, 'atdb.creation-schema');
    return { born, father, mother };
  }

  private marriageRoles() {
    const husband = this.context.resolveEventRole(EVENT_TYPE_IDS.marriage, 2, 1);
    const wife = this.context.resolveEventRole(EVENT_TYPE_IDS.marriage, 2, 2);
    check(husband?.isMain === 1 && wife?.isMain === 1
      && this.limits.get(husband.id) === 1 && this.limits.get(wife.id) === 1, 'atdb.creation-schema');
    return { husband, wife };
  }

  private readAncestors(): Map<number, Set<number>> {
    const ancestors = new Map<number, Set<number>>();
    const { born, father, mother } = this.birthRoles();
    for (const [child, parent] of rows(this.db, `SELECT child.p_id, parent.p_id FROM Events e
      JOIN EventDetails child ON child.e_id = e.id AND child.er_id = ?
      JOIN EventDetails parent ON parent.e_id = e.id AND parent.er_id IN (?, ?)
      WHERE e.et_id = ?`, [born.id, father.id, mother.id, EVENT_TYPE_IDS.birth])) {
      if (typeof child !== 'number' || typeof parent !== 'number') continue;
      const parents = ancestors.get(child) ?? new Set<number>();
      parents.add(parent);
      ancestors.set(child, parents);
    }
    return ancestors;
  }

  private addParentEdge(child: number, parent: number, role: 'father' | 'mother', eventId: number): void {
    const ancestors = this.ancestors ??= this.readAncestors();
    const seen = new Set<number>();
    const pending = [parent];
    while (pending.length) {
      const current = pending.pop()!;
      check(current !== child, 'atdb.ancestry-cycle');
      if (seen.has(current)) continue;
      seen.add(current);
      for (const ancestor of ancestors.get(current) ?? []) pending.push(ancestor);
    }
    const parents = ancestors.get(child) ?? new Set<number>();
    parents.add(parent);
    ancestors.set(child, parents);
    this.relationships.push({ eventId, fromId: child, toId: parent, kind: role });
  }

  private checkSex(personId: number, expected: 1 | 2): void {
    const [sex] = rows(this.db, 'SELECT sex FROM Persons WHERE id = ?', [personId])[0] ?? [];
    check(sex !== (3 - expected), 'atdb.invalid-role');
  }

  private lifeEvents(typeId: number, roleId: number, personId: number) {
    return rows(this.db, `SELECT e.id FROM Events e JOIN EventDetails d ON d.e_id = e.id
      WHERE e.et_id = ? AND d.er_id = ? AND d.p_id = ?`, [typeId, roleId, personId]);
  }

  private insertParticipant(eventId: number, personId: number, roleId: number): void {
    insertRecord(this.db, recordTables[2], `INSERT INTO EventDetails (p_id, e_id, er_id, e_ord, p_ord)
      VALUES (?, ?, ?, (SELECT coalesce(max(e_ord), 0) + 1 FROM EventDetails WHERE p_id = ?),
        (SELECT coalesce(max(p_ord), 0) + 1 FROM EventDetails WHERE e_id = ?))`,
    [personId, eventId, roleId, personId, eventId]);
  }

  private applyEventRelations(typeId: number, eventId: number, participants: Map<number, number[]>): void {
    const sole = (role: EventRoleDefinition): number => {
      const matches = participants.get(role.id);
      check(matches?.length === 1, 'atdb.main-participant-required');
      return matches[0];
    };
    if (typeId === EVENT_TYPE_IDS.birth) {
      const { born, father, mother } = this.birthRoles();
      const child = sole(born);
      check(this.lifeEvents(typeId, born.id, child).length === 0, 'atdb.life-event-exists');
      for (const [kind, role, sex] of [['father', father, 1], ['mother', mother, 2]] as const) {
        const [parent] = participants.get(role.id) ?? [];
        if (parent === undefined) continue;
        this.checkSex(parent, sex);
        this.addParentEdge(child, parent, kind, eventId);
      }
    }
    if (typeId === EVENT_TYPE_IDS.death) {
      const deceased = this.context.resolvePrimaryEventRole(typeId);
      check(deceased, 'atdb.creation-schema');
      check(this.lifeEvents(typeId, deceased.id, sole(deceased)).length === 0, 'atdb.life-event-exists');
    }
    if (typeId === EVENT_TYPE_IDS.marriage) {
      const { husband, wife } = this.marriageRoles();
      const fromId = sole(husband);
      const toId = sole(wife);
      this.checkSex(fromId, 1);
      this.checkSex(toId, 2);
      this.relationships.push({ eventId, fromId, toId, kind: 'spouse' });
    }
  }

  createEvent(typeId: number, participants: { personId: number; roleId: number }[], fields: EventFields): number {
    check(this.context.eventTypeIds.has(typeId), 'atdb.unknown-event-type');
    check(participants.length, 'atdb.main-participant-required');
    const roles = new Map<number, number[]>();
    const people = new Set<number>();
    for (const { roleId, personId } of participants) {
      check(this.context.eventRoles.get(roleId)?.eventTypeId === typeId, 'atdb.invalid-role');
      check(!people.has(personId), 'atdb.duplicate-participant');
      people.add(personId);
      const occupants = roles.get(roleId) ?? [];
      check(occupants.length < (this.limits.get(roleId) ?? Infinity), 'atdb.role-full');
      occupants.push(personId);
      roles.set(roleId, occupants);
    }
    const mainRoles = [...this.context.eventRoles.values()].filter((role) => role.eventTypeId === typeId && role.isMain === 1);
    check(!mainRoles.length || mainRoles.some(({ id }) => roles.has(id)), 'atdb.main-participant-required');
    const id = insertRecord(this.db, recordTables[1], 'INSERT INTO Events (et_id) VALUES (?)', [typeId]);
    this.applyEventRelations(typeId, id, roles);
    const ordered = [...participants].sort((a, b) => (this.context.eventRoles.get(a.roleId)?.order ?? Infinity)
      - (this.context.eventRoles.get(b.roleId)?.order ?? Infinity));
    for (const { personId, roleId } of ordered) this.insertParticipant(id, personId, roleId);
    insertEventFields(this.db, this.context, id, fields);
    this.events.push({ id, typeId, participants: ordered, date: fields.date, placeId: fields.placeId });
    return id;
  }

  addParent(child: number, parent: number, kind: 'father' | 'mother'): void {
    check(child !== parent, 'atdb.ancestry-cycle');
    const birth = this.birthRoles();
    const births = this.lifeEvents(EVENT_TYPE_IDS.birth, birth.born.id, child);
    check(births.length <= 1, 'atdb.ambiguous-birth');
    const eventId = births[0]?.[0];
    if (typeof eventId !== 'number') {
      this.createEvent(EVENT_TYPE_IDS.birth, [{ personId: child, roleId: birth.born.id },
        { personId: parent, roleId: birth[kind].id }], {});
      return;
    }
    check(!rows(this.db, 'SELECT 1 FROM EventDetails WHERE e_id = ? AND p_id = ?', [eventId, parent]).length,
      'atdb.duplicate-participant');
    check(!rows(this.db, 'SELECT 1 FROM EventDetails WHERE e_id = ? AND er_id = ?', [eventId, birth[kind].id]).length,
      'atdb.role-full');
    this.checkSex(parent, kind === 'father' ? 1 : 2);
    this.addParentEdge(child, parent, kind, eventId);
    this.insertParticipant(eventId, parent, birth[kind].id);
    this.events.find(({ id }) => id === eventId)?.participants.push({ personId: parent, roleId: birth[kind].id });
  }

  addMarriage(husband: number, wife: number, fields: EventFields): void {
    const roles = this.marriageRoles();
    this.createEvent(EVENT_TYPE_IDS.marriage, [
      { personId: husband, roleId: roles.husband.id },
      { personId: wife, roleId: roles.wife.id },
    ], fields);
  }
}

export async function createAtdbRecords(bytes: Uint8Array, batch: AtdbCreationBatch) {
  const newPlaces = batch.places ?? [];
  check(batch.people.length || newPlaces.length || batch.events.length || batch.relationships.length, 'atdb.empty-creation');
  validateSqliteHeader(bytes);
  const db = await createDbFromBuffer(new Uint8Array(bytes));
  try {
    assertNativeInsertTriggers(db, newPlaces.length > 0);
    db.run('PRAGMA foreign_keys = ON');
    const context = createAtdbSchemaContext(db);
    const report = await runAtdbTransaction(db, 'create-records', silentAtdbLogger, () => {
      const existing = new Set(rows(db, 'SELECT id FROM Persons').map(([id]) => id));
      const people = insertPeople(db, context, batch.people);
      const refs = new Map(people.map(({ ref, id }) => [ref, id]));
      const resolve = (ref: PersonRef): number => {
        const id = typeof ref === 'number' ? (existing.has(ref) ? ref : undefined) : refs.get(ref);
        check(id !== undefined, 'atdb.unknown-person');
        return id;
      };
      const parents = new Map<number, number | null>();
      if (newPlaces.length || batch.events.some(({ placeId }) => placeId !== undefined)
        || batch.relationships.some((relation) => relation.kind === 'spouses' && relation.placeId !== undefined)) {
        for (const [id, parent] of rows(db, 'SELECT id, parent_id FROM Places')) {
          if (typeof id === 'number') parents.set(id, typeof parent === 'number' ? parent : null);
        }
      }
      const existingPlaces = new Set(parents.keys());
      const placeRefs = insertPlaces(db, context, newPlaces, parents);
      const resolveEventFields = ({ date, placeId }: EventFields<PlaceRef>): EventFields => {
        if (placeId === undefined) return { date };
        const id = typeof placeId === 'number' ? (existingPlaces.has(placeId) ? placeId : undefined) : placeRefs.get(placeId)?.id;
        check(id !== undefined, 'atdb.unknown-place');
        return { date, placeId: id };
      };
      const creator = new EventCreation(db, context);
      for (const event of batch.events) {
        creator.createEvent(event.typeId, event.participants.map(({ person, roleId }) => ({ personId: resolve(person), roleId })),
          resolveEventFields(event));
      }
      for (const relation of batch.relationships) {
        if (relation.kind === 'parent') creator.addParent(resolve(relation.child), resolve(relation.parent), relation.role);
        else creator.addMarriage(resolve(relation.husband), resolve(relation.wife), resolveEventFields(relation));
      }
      check(rows(db, 'PRAGMA integrity_check')[0]?.[0] === 'ok' && rows(db, 'PRAGMA foreign_key_check').length === 0,
        'atdb.creation-integrity');
      return { people, places: newPlaces.map(({ ref }) => placeRefs.get(ref)!), events: creator.events, relationships: creator.relationships };
    });
    return { ...report, rebuilt: db.export() };
  } finally {
    db.close();
  }
}
