import { z } from 'zod';
import { ATDB_GENDER_VALUES } from '../lib/atdbEditDraft';

const id = z.number().int().positive();
const ref = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/);
const personRef = z.union([id, ref]).describe('ID существующей персоны или ref новой персоны в этом запросе');
const placeRef = z.union([id, ref]).describe('ID существующего места или ref нового места в этом запросе');
const name = z.string().trim().min(1).max(200).optional();
const eventFields = {
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Дата ГГГГ-ММ-ДД. Неизвестный месяц или день — 00'),
  placeId: placeRef.optional(),
};

export const creationSchema = {
  places: z.array(z.strictObject({
    ref,
    name: z.string().trim().min(1).max(200),
    shortName: name,
    comment: z.string().max(10_000).optional(),
    parentId: placeRef.optional(),
  })).max(100).default([]),
  people: z.array(z.strictObject({
    ref,
    firstName: name,
    lastName: name,
    birthLastName: name,
    patronymic: name,
    gender: z.enum(ATDB_GENDER_VALUES).default('Unknown'),
  })).max(100).default([]),
  events: z.array(z.strictObject({
    typeId: id,
    participants: z.array(z.strictObject({ person: personRef, roleId: id })).min(1).max(100),
    ...eventFields,
  })).max(100).default([]),
  relationships: z.array(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('parent'), child: personRef, parent: personRef, role: z.enum(['father', 'mother']) }),
    z.strictObject({ kind: z.literal('spouses'), husband: personRef, wife: personRef, ...eventFields }),
  ])).max(100).default([]),
};
