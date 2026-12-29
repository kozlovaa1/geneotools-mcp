import { EVENT_TYPE_IDS } from './atdb/constants';
import { formatAtdbPlaceLabel } from './atdbPlaceLabels';
import type { Event, ParsedAtdb, Person } from './types';

export const placeScopes = ['associated', 'birth', 'death', 'event', 'origin', 'residence'] as const;
type PlaceScope = typeof placeScopes[number];

interface PersonSearch {
  name?: string;
  year?: number;
  place?: string;
  placeScope?: PlaceScope;
  limit: number;
}

interface RelationshipStep {
  fromId: number;
  toId: number;
  relationship: 'father' | 'mother' | 'child' | 'spouse';
  eventId?: number;
}

function words(value: string): string[] {
  return value.normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g, 'е').split(/[\s.,'’()-]+/).filter(Boolean);
}

function matchesWords(query: string[], label: string[]): boolean {
  return query.every((term) => label.some((word) => word.startsWith(term)));
}

function placeWords(labels: (string | undefined)[]): string[][] {
  return [...new Set(labels)].flatMap((label) => label ? [words(label)] : []);
}

function personSummary(person: Person) {
  return {
    id: person.id,
    firstName: person.firstName,
    patronymic: person.patronymic,
    lastName: person.lastName,
    birthLastName: person.birthLastName,
    birthDate: person.birthDateInfo?.display || person.birthDate,
    birthPlace: person.birthPlace,
    deathDate: person.deathDateInfo?.display || person.deathDate,
    deathPlace: person.deathPlace,
    residences: person.residences,
  };
}

function matchesBirthYear(person: Person, year: number): boolean {
  const { y, y2, type } = person.birthDateInfo?.metadata ?? {};
  if (y === year) return true;
  return (type === 4 || type === 5) && y != null && y2 != null && y > 0 && y2 > 0 && year >= y && year <= y2;
}

function compareEvents(left: Event, right: Event): number {
  const a = left.dateInfo?.metadata;
  const b = right.dateInfo?.metadata;
  return ((a?.sortY || a?.y || Number.MAX_SAFE_INTEGER) - (b?.sortY || b?.y || Number.MAX_SAFE_INTEGER))
    || ((a?.sortM || a?.m || 0) - (b?.sortM || b?.m || 0))
    || ((a?.sortD || a?.d || 0) - (b?.sortD || b?.d || 0))
    || left.id - right.id;
}

export const atdbEventTypeNames: Readonly<Record<number, string>> = {
  [EVENT_TYPE_IDS.birth]: 'Рождение',
  [EVENT_TYPE_IDS.death]: 'Смерть',
  [EVENT_TYPE_IDS.marriage]: 'Свадьба',
  [EVENT_TYPE_IDS.immigration]: 'Иммиграция',
};

function createPlaceQueries(data: ParsedAtdb) {
  const places = data.places.map((
    { id, name, shortName, comment, parentId, parentPath, groupId, placeNamingDate, placeNamingDateInfo },
  ) => ({
    id, name, shortName, comment, parentId, parentPath,
    fullName: formatAtdbPlaceLabel(data, id),
    groupId, namingDateInfo: placeNamingDateInfo,
    namingDate: placeNamingDateInfo?.display || placeNamingDate,
  })).sort((a, b) => a.id - b.id);
  const placeById = new Map(places.map((place) => [place.id, place]));
  const index = places.map((place) => ({ place, label: words([place.fullName, place.shortName].join(' ')) }));
  type ReferenceKind = 'birth' | 'death' | 'residence' | 'event' | 'origin' | 'document';
  const eventById = new Map(data.events.map((event) => [event.id, event]));
  const links = new Map<number, { kind: ReferenceKind; id: number }[]>();

  function addLink(placeId: number | undefined, kind: ReferenceKind, id: number) {
    if (placeId === undefined) return;
    const records = links.get(placeId) ?? [];
    records.push({ kind, id });
    links.set(placeId, records);
  }
  for (const person of data.persons) {
    addLink(person.birthPlaceId, 'birth', person.id);
    addLink(person.deathPlaceId, 'death', person.id);
    for (const residence of person.residences ?? []) addLink(residence.placeId, 'residence', person.id);
  }
  for (const event of data.events) {
    addLink(event.placeId, 'event', event.id);
    addLink(event.originPlaceId, 'origin', event.id);
  }
  for (const { documentId, placeId } of data.documentPlaceLinks ?? []) addLink(placeId, 'document', documentId);

  function searchPlaces({ query, parentId, offset, limit }: { query?: string; parentId?: number | null; offset: number; limit: number }) {
    const terms = words(query ?? '');
    const matches = index.filter(({ place, label }) => (
      (parentId === undefined || (place.parentId ?? null) === parentId) && matchesWords(terms, label)
    ));
    return { total: matches.length, places: matches.slice(offset, offset + limit).map(({ place }) => place) };
  }

  function getPlace(placeId: number, offset: number, limit: number) {
    const place = placeById.get(placeId);
    if (!place) return null;
    const ancestors: typeof places = [];
    const visited = new Set([placeId]);
    for (let parentId = place.parentId; parentId !== undefined && !visited.has(parentId);) {
      const parent = placeById.get(parentId);
      if (!parent) break;
      ancestors.push(parent);
      visited.add(parentId);
      parentId = parent.parentId;
    }
    const references = links.get(placeId) ?? [];
    return {
      place, ancestors,
      historicalNames: place.groupId == null ? [] : places.filter(
        (other) => other.id !== place.id && other.groupId === place.groupId,
      ),
      children: searchPlaces({ parentId: placeId, offset: 0, limit }),
      references: { total: references.length, items: references.slice(offset, offset + limit).map((link) => {
        if (link.kind !== 'event' && link.kind !== 'origin') return link;
        const event = eventById.get(link.id);
        return { ...link, dateInfo: event?.dateInfo, typeCode: event?.eventType };
      }) },
    };
  }
  return { searchPlaces, getPlace };
}

export function createAtdbQueries(data: ParsedAtdb) {
  const people = new Map(data.persons.map((person) => [person.id, person]));
  const eventsByPerson = new Map<number, Event[]>();
  for (const event of data.events) {
    for (const id of new Set(event.personIds)) {
      const events = eventsByPerson.get(id) ?? [];
      events.push(event);
      eventsByPerson.set(id, events);
    }
  }
  for (const events of eventsByPerson.values()) events.sort(compareEvents);

  const relationships = new Map<number, RelationshipStep[]>();
  function addStep(step: RelationshipStep): void {
    const neighbors = relationships.get(step.fromId) ?? [];
    neighbors.push(step);
    relationships.set(step.fromId, neighbors);
  }

  function addSpouseSteps(): void {
    for (const event of data.events) {
      if (event.eventType !== `EventType${EVENT_TYPE_IDS.marriage}`) continue;
      const spouses = event.participants?.filter(({ isMain, roleType }) => isMain && roleType === 2) ?? [];
      const husband = spouses.find(({ roleOrder }) => roleOrder === 1)?.personId;
      const wife = spouses.find(({ roleOrder }) => roleOrder === 2)?.personId;
      if (spouses.length !== 2 || husband === undefined || wife === undefined || husband === wife
        || !people.has(husband) || !people.has(wife)) continue;
      addStep({ fromId: husband, toId: wife, relationship: 'spouse', eventId: event.id });
      addStep({ fromId: wife, toId: husband, relationship: 'spouse', eventId: event.id });
    }
  }

  const searchIndex = data.persons.map((person) => {
    const { id, firstName, lastName, birthLastName, patronymic, birthPlace, deathPlace, parentEventId } = person;
    const parents = [['father', person.fatherId], ['mother', person.motherId]] as const;
    for (const [relationship, parentId] of parents) {
      if (parentId === undefined || parentId === id || !people.has(parentId)) continue;
      addStep({ fromId: id, toId: parentId, relationship, eventId: parentEventId });
      addStep({ fromId: parentId, toId: id, relationship: 'child', eventId: parentEventId });
    }

    const events = eventsByPerson.get(id) ?? [];
    const eventPlaces = events.map((event) => event.place);
    const residences = (person.residences ?? []).map(({ place }) => place);
    return {
      person,
      names: words([firstName, patronymic, lastName, birthLastName].join(' ')),
      places: {
        associated: placeWords([birthPlace, deathPlace, ...eventPlaces, ...residences]),
        birth: placeWords([birthPlace]),
        death: placeWords([deathPlace]),
        event: placeWords(eventPlaces),
        origin: placeWords(events.map((event) => event.originPlace)),
        residence: placeWords(residences),
      },
    };
  });

  function searchPeople({ name, year, place, placeScope = 'associated', limit }: PersonSearch) {
    const nameQuery = words(name ?? '');
    const placeQuery = words(place ?? '');
    if (!nameQuery.length && !placeQuery.length && year === undefined) return null;

    const matches = searchIndex.filter((entry) => (
      matchesWords(nameQuery, entry.names)
      && (year === undefined || matchesBirthYear(entry.person, year))
      && (!placeQuery.length || entry.places[placeScope].some((label) => matchesWords(placeQuery, label)))
    ));
    return { total: matches.length, people: matches.slice(0, limit).map(({ person }) => personSummary(person)) };
  }

  function getPerson(personId: number, offset: number, limit: number) {
    const person = people.get(personId);
    if (!person) return null;

    const events = eventsByPerson.get(personId) ?? [];
    return {
      person: {
        ...personSummary(person),
        gender: person.gender,
        fatherId: person.fatherId,
        motherId: person.motherId,
        birthEventId: person.birthEventId,
        deathEventId: person.deathEventId,
      },
      eventCount: events.length,
      events: events.slice(offset, offset + limit).map((event) => ({
        id: event.id,
        typeCode: event.eventType,
        typeName: atdbEventTypeNames[Number(event.eventType.slice('EventType'.length))],
        date: event.dateInfo?.display || event.date,
        dateInfo: event.dateInfo,
        place: event.place,
        placeId: event.placeId,
        originPlace: event.originPlace,
        originPlaceId: event.originPlaceId,
        roles: event.participants?.filter((participant) => participant.personId === personId)
          .map(({ roleId, isMain }) => ({ roleId, isMain })),
      })),
    };
  }

  addSpouseSteps();

  function findRelationship(fromId: number, toId: number, includeSpouses = false) {
    const from = people.get(fromId);
    const to = people.get(toId);
    if (!from || !to) return null;

    const previous = new Map<number, RelationshipStep | null>([[fromId, null]]);
    const queue = [fromId];
    for (let index = 0; index < queue.length && !previous.has(toId); index++) {
      for (const step of relationships.get(queue[index]) ?? []) {
        if (step.relationship === 'spouse' && !includeSpouses) continue;
        if (previous.has(step.toId)) continue;
        previous.set(step.toId, step);
        queue.push(step.toId);
      }
    }
    if (!previous.has(toId)) return { found: false, people: [], steps: [] };

    const steps: RelationshipStep[] = [];
    const chain = [personSummary(to)];
    for (let step = previous.get(toId); step; step = previous.get(step.fromId)) {
      steps.push(step);
      chain.push(personSummary(people.get(step.fromId)!));
    }
    return { found: true, people: chain.reverse(), steps: steps.reverse() };
  }

  return { searchPeople, getPerson, findRelationship, ...createPlaceQueries(data) };
}
