import type { Person } from '../../types';
import { EVENT_TYPE_IDS } from '../constants';
import { readAtdbDateValue } from '../dates';
import type { SqlJsDatabase } from '../dbTypes';
import type { FieldRule } from '../mappingTypes';
import type { AtdbSchemaContext } from '../schemaContext';
import { readPlaceLinkIds, tableExists } from '../sqlHelpers';

interface PersonStringRules {
  firstName: FieldRule | null;
  lastName: FieldRule | null;
  birthLastName: FieldRule | null;
  patronymic: FieldRule | null;
  occupation: FieldRule | null;
  notes: FieldRule | null;
}

function setStringField(person: Person, rules: PersonStringRules, fieldId: number, value: string): void {
  if (fieldId === rules.firstName?.id) person.firstName ??= value;
  else if (fieldId === rules.lastName?.id) person.lastName ??= value;
  else if (fieldId === rules.birthLastName?.id) person.birthLastName ??= value;
  else if (fieldId === rules.patronymic?.id) person.patronymic ??= value;
  else if (fieldId === rules.occupation?.id) person.occupation ??= value;
  else if (fieldId === rules.notes?.id) person.notes ??= value;
}

function readLifeEvents(
  db: SqlJsDatabase,
  context: AtdbSchemaContext,
  person: Person,
  hasEventDetails: boolean,
  hasDates: boolean,
  hasLinks: boolean,
): void {
  if (!hasEventDetails) return;
  const events = db.prepare(`
    SELECT d.e_id, d.er_id, e.et_id
    FROM EventDetails d JOIN Events e ON e.id = d.e_id
    WHERE d.p_id = ? ORDER BY d.id
  `);
  const eventDateField = context.resolveFieldRule('eventDate', 'read');
  const eventPlaceField = context.resolveFieldRule('eventPlaceLink', 'read');
  const eventTable = context.tableCode('events');
  const placeTable = context.tableCode('places');
  const primaryRoleIds = new Map<number, number>();
  for (const eventTypeId of [EVENT_TYPE_IDS.birth, EVENT_TYPE_IDS.death]) {
    const role =
      eventTypeId === EVENT_TYPE_IDS.birth
        ? context.resolveMappedEventRole('bornPerson')
        : context.resolvePrimaryEventRole(eventTypeId);
    if (role) primaryRoleIds.set(eventTypeId, role.id);
  }
  events.bind([person.id]);
  while (events.step()) {
    const row = events.getAsObject();
    const eventId = row.e_id as number;
    const role = context.eventRoles.get(row.er_id as number);
    if (!role || role.eventTypeId !== row.et_id || primaryRoleIds.get(role.eventTypeId) !== role.id) continue;

    if (role.eventTypeId === EVENT_TYPE_IDS.birth) person.birthEventId ??= eventId;
    if (role.eventTypeId === EVENT_TYPE_IDS.death) person.deathEventId ??= eventId;

    if (hasDates && eventDateField) {
      const dateValue = readAtdbDateValue(db, {
        fieldId: eventDateField.id,
        recTable: eventTable,
        recId: eventId,
        logger: context.logger,
      });
      if (dateValue && role.eventTypeId === EVENT_TYPE_IDS.birth) {
        if (dateValue.value) person.birthDate ??= dateValue.value;
        person.birthDateInfo ??= dateValue;
      }
      if (dateValue && role.eventTypeId === EVENT_TYPE_IDS.death) {
        if (dateValue.value) person.deathDate ??= dateValue.value;
        person.deathDateInfo ??= dateValue;
      }
    }

    if (hasLinks && eventPlaceField) {
      const placeId = readPlaceLinkIds(db, eventPlaceField.id, eventTable, eventId, placeTable)[0];
      if (placeId !== undefined) {
        if (role.eventTypeId === EVENT_TYPE_IDS.birth) person.birthPlaceId ??= placeId;
        if (role.eventTypeId === EVENT_TYPE_IDS.death) person.deathPlaceId ??= placeId;
      }
    }
  }
  events.free();
}

function readParents(
  db: SqlJsDatabase,
  context: AtdbSchemaContext,
  person: Person,
): void {
  const eventId = person.birthEventId;
  if (eventId === undefined) return;
  const fatherRole = context.resolveMappedEventRole('father');
  const motherRole = context.resolveMappedEventRole('mother');
  if (!fatherRole || !motherRole) return;

  const parents = db.prepare('SELECT p_id, er_id FROM EventDetails WHERE e_id = ? AND er_id IN (?, ?)');
  parents.bind([eventId, fatherRole.id, motherRole.id]);
  while (parents.step()) {
    const row = parents.getAsObject();
    if (row.er_id === fatherRole.id) person.fatherId = row.p_id as number;
    if (row.er_id === motherRole.id) person.motherId = row.p_id as number;
  }
  if (person.fatherId !== undefined || person.motherId !== undefined) person.parentEventId = eventId;
  parents.free();
}

export function readPersons(db: SqlJsDatabase, context: AtdbSchemaContext): Person[] {
  const persons: Person[] = [];
  const personTable = context.tableCode('persons');
  const hasValuesStr = tableExists(db, 'ValuesStr');
  const hasEventDetails = tableExists(db, 'EventDetails') && tableExists(db, 'Events');
  const hasDates = tableExists(db, 'ValuesDates');
  const hasLinks = tableExists(db, 'ValuesLinks');
  const residence = context.resolveFieldRule('personResidencePlaceLink', 'read');
  const placeTable = context.tableCode('places');
  const stringRules: PersonStringRules = {
    firstName: context.resolveFieldRule('personFirstName', 'read'),
    lastName: context.resolveFieldRule('personLastName', 'read'),
    birthLastName: context.resolveFieldRule('personBirthLastName', 'read'),
    patronymic: context.resolveFieldRule('personPatronymic', 'read'),
    occupation: context.resolveFieldRule('personOccupation', 'read'),
    notes: context.resolveFieldRule('personNotes', 'read'),
  };
  try {
    const statement = db.prepare('SELECT id, sex FROM Persons');
    while (statement.step()) {
      const row = statement.getAsObject();
      const person: Person = {
        id: row.id as number,
        gender: row.sex === 1 ? 'M' : row.sex === 2 ? 'F' : 'Unknown',
        spouseIds: [],
      };
      if (hasValuesStr) {
        const strings = db.prepare('SELECT f_id, vstr FROM ValuesStr WHERE rec_table = ? AND rec_id = ?');
        strings.bind([personTable, person.id]);
        while (strings.step()) {
          const value = strings.getAsObject();
          if (typeof value.f_id === 'number' && typeof value.vstr === 'string') {
            setStringField(person, stringRules, value.f_id, value.vstr);
          }
        }
        strings.free();
      }
      readLifeEvents(db, context, person, hasEventDetails, hasDates, hasLinks);
      if (hasLinks && residence) {
        const ids = readPlaceLinkIds(db, residence.id, personTable, person.id, placeTable);
        if (ids.length > 0) person.residences = [...new Set(ids)].map((placeId) => ({ placeId }));
      }
      readParents(db, context, person);
      persons.push(person);
    }
    statement.free();
    context.logger({ level: 'DEBUG', code: 'persons.read', details: { count: persons.length, recTable: personTable } });
  } catch {
    context.logger({ level: 'ERROR', code: 'persons.read.failed' });
  }
  return persons;
}
