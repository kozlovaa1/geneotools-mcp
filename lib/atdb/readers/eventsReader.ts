import type { AtdbEventParticipant, Event } from '../../types';
import { EVENT_TYPE_IDS } from '../constants';
import { readAtdbDateValue } from '../dates';
import type { SqlJsDatabase } from '../dbTypes';
import type { AtdbSchemaContext } from '../schemaContext';
import { readPlaceLinkIds, tableExists } from '../sqlHelpers';

export function readEvents(db: SqlJsDatabase, context: AtdbSchemaContext): Event[] {
  const events: Event[] = [];
  const eventTable = context.tableCode('events');
  const placeTable = context.tableCode('places');
  const eventDateField = context.resolveFieldRule('eventDate', 'read');
  const eventPlaceField = context.resolveFieldRule('eventPlaceLink', 'read');
  const originPlaceField = context.resolveFieldRule('eventOriginPlaceLink', 'read');
  const hasEventDetails = tableExists(db, 'EventDetails');
  const hasDates = tableExists(db, 'ValuesDates');
  const hasLinks = tableExists(db, 'ValuesLinks');
  let mismatchedRoles = 0;

  try {
    const eventStmt = db.prepare('SELECT id, et_id FROM Events');
    while (eventStmt.step()) {
      const row = eventStmt.getAsObject();
      const eventId = row.id as number;
      const event: Event = { id: eventId, eventType: `EventType${row.et_id as number}` };

      if (hasEventDetails) {
        const details = db.prepare('SELECT p_id, er_id FROM EventDetails WHERE e_id = ? ORDER BY p_ord');
        details.bind([eventId]);
        const participants: AtdbEventParticipant[] = [];
        while (details.step()) {
          const { p_id: personId, er_id: roleId } = details.getAsObject();
          if (typeof personId !== 'number') continue;
          const role = typeof roleId === 'number' ? context.eventRoles.get(roleId) : undefined;
          if (role && role.eventTypeId !== row.et_id) {
            mismatchedRoles++;
            continue;
          }
          participants.push({
            personId,
            roleId: typeof roleId === 'number' ? roleId : undefined,
            isMain: role?.isMain != null ? role.isMain === 1 : undefined,
            roleType: role?.roleType,
            roleOrder: role?.order,
          });
        }
        details.free();
        if (participants.length > 0) {
          event.participants = participants;
          event.personIds = participants.map(({ personId }) => personId);
        }
      }

      if (hasDates && eventDateField) {
        const dateValue = readAtdbDateValue(db, {
          fieldId: eventDateField.id,
          recTable: eventTable,
          recId: eventId,
          logger: context.logger,
        });
        event.date = dateValue?.value;
        event.dateInfo = dateValue ?? undefined;
      }

      if (hasLinks && eventPlaceField) {
        event.placeId = readPlaceLinkIds(db, eventPlaceField.id, eventTable, eventId, placeTable)[0];
      }
      if (hasLinks && originPlaceField && row.et_id === EVENT_TYPE_IDS.immigration) {
        event.originPlaceId = readPlaceLinkIds(db, originPlaceField.id, eventTable, eventId, placeTable)[0];
      }

      events.push(event);
    }
    eventStmt.free();
    if (mismatchedRoles > 0) {
      context.logger({ level: 'WARN', code: 'events.roles.type-mismatch', details: { count: mismatchedRoles } });
    }
    context.logger({ level: 'DEBUG', code: 'events.read', details: { count: events.length, recTable: eventTable } });
  } catch {
    context.logger({ level: 'ERROR', code: 'events.read.failed' });
  }
  return events;
}
