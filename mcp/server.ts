import { previewSourceChanges, readSource, SourceError } from '../lib/atdb/sources';
import { EventDateError } from '../lib/atdb/eventDates';
import { PlaceHistoryError, previewPlaceHistory } from '../lib/atdb/placeHistory';
import { auditPlacePeriods, PlaceTransferError, transferPlaceLinks } from '../lib/atdb/placeTools';
import { randomUUID } from 'node:crypto';
import { access, open, realpath } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { readAtdbChangeLog } from '../lib/atdb/changeLog';
import { AtdbCreationError, createAtdbRecords, readAtdbEventCatalog } from '../lib/atdb/creation';
import { readAtdbEvidence } from '../lib/atdb/evidence';
import { atdbEventTypeNames, createAtdbQueries, placeScopes } from '../lib/atdbQueries';
import { AtdbBuildError, parseAtdb } from '../lib/sqlProcessor';
import { creationSchema } from './atdbCreations';
import {
  AttachmentExportError, atdbDigest, attachmentStatus, changeSchema, outputNameSchema, planAttachmentCopy, previewAtdbChanges,
  saveAtdbCopy, saveAtdbCopyWithAttachments,
} from './atdbEdits';

const snapshotErrors = {
  'atdb.path-required': 'Укажите путь к снимку .atdb аргументом запуска или через GENEOTOOLS_ATDB.',
  'atdb.file-read-failed': 'Не удалось открыть снимок .atdb на чтение.',
  'atdb.invalid-snapshot': 'Файл не распознан как поддерживаемая база ATDB.',
  'atdb.active-snapshot': 'Нужна согласованная копия ATDB без журнала SQLite. Сохраните и закройте базу перед копированием.',
  'atdb.snapshot-changed': 'Снимок изменился. Повторите предпросмотр.',
  'atdb.preview-replaced': 'В сеансе появился новый предпросмотр. Запустите экспорт заново.',
} as const;

class SnapshotError extends Error {
  constructor(readonly code: keyof typeof snapshotErrors) {
    super(snapshotErrors[code]);
  }
}

async function assertNoJournal(path: string): Promise<void> {
  for (const suffix of ['-wal', '-journal', '.~lock']) {
    try {
      await access(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    throw new SnapshotError('atdb.active-snapshot');
  }
}

async function readSnapshot(path: string) {
  try {
    const resolved = await realpath(path);
    const file = await open(resolved, 'r');
    try {
      await assertNoJournal(resolved);
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || extname(path).toLowerCase() !== '.atdb') {
        throw new SnapshotError('atdb.invalid-snapshot');
      }
      const bytes = await file.readFile();
      const after = await file.stat({ bigint: true });
      await assertNoJournal(resolved);
      if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
        || bytes[18] === 2 || bytes[19] === 2) {
        throw new SnapshotError('atdb.active-snapshot');
      }
      return bytes;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    throw new SnapshotError('atdb.file-read-failed');
  }
}

async function loadSnapshot(path: string) {
  const bytes = await readSnapshot(path);
  let parseErrors = 0;
  let parseWarnings = 0;
  try {
    const data = await parseAtdb(bytes, { logger: ({ level }) => {
      if (level === 'ERROR') parseErrors++;
      if (level === 'WARN') parseWarnings++;
    } });
    if (parseErrors || typeof data.metadata.version !== 'number') throw new SnapshotError('atdb.invalid-snapshot');
    debug('atdb.loaded', { persons: data.persons.length, events: data.events.length, warnings: parseWarnings });
    return { bytes, data, queries: createAtdbQueries(data) };
  } catch {
    throw new SnapshotError('atdb.invalid-snapshot');
  }
}

function debug(code: string, counts: Record<string, number>): void {
  if (process.env.GENEOTOOLS_MCP_DEBUG === '1') console.error('[geneotools-mcp]', code, counts);
}

function toolError(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: `${code} — ${message}` }] };
}

function result(data: Record<string, unknown>, isError = false): CallToolResult {
  return { isError, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

async function main(): Promise<void> {
  const path = process.argv[2] || process.env.GENEOTOOLS_ATDB;
  if (!path) throw new SnapshotError('atdb.path-required');

  const server = new McpServer({ name: 'geneotools', version: '0.3.0' });
  let snapshot: ReturnType<typeof loadSnapshot> | undefined;
  let preview: { id: string; digest: string; rebuilt: Uint8Array } | undefined;
  let exporting = false;
  function stagePreview(bytes: Uint8Array, rebuilt: Uint8Array): string {
    preview = { id: randomUUID(), digest: atdbDigest(bytes), rebuilt };
    return preview.id;
  }
  const withSnapshot = async (run: (loaded: Awaited<ReturnType<typeof loadSnapshot>>) => CallToolResult | Promise<CallToolResult>) => {
    const current = snapshot ??= loadSnapshot(path);
    try {
      return await run(await current);
    } catch (error) {
      if (error instanceof SnapshotError) {
        if (snapshot === current) snapshot = undefined;
        console.error('[geneotools-mcp]', error.code);
        return toolError(error.code, error.message);
      }
      if (error instanceof SourceError) return toolError('atdb.source', error.message);
      if (error instanceof EventDateError) return toolError('atdb.event-date', error.message);
      if (error instanceof PlaceHistoryError) {
        return result({ code: 'atdb.place-history', message: error.message, missingIds: error.missingIds }, true);
      }
      if (error instanceof PlaceTransferError) return toolError('atdb.place-transfer', error.message);
      if (error instanceof AtdbBuildError) {
        const issues = error.report.issues.map(({ code, entityType, field }) => ({ code, entityType, field }));
        return result({ code: error.code, message: error.message, issues }, true);
      }
      if (error instanceof AtdbCreationError) return toolError(error.code, error.message);
      console.error('[geneotools-mcp]', 'atdb.query-failed');
      return toolError('atdb.query-failed', 'Не удалось выполнить запрос к ATDB.');
    }
  };

  const id = z.number().int().positive();
  const limit = z.number().int().min(1).max(100).default(25);
  const offset = z.number().int().nonnegative().default(0);
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool('search_people', {
    description: 'Найти персон по ФИО, году рождения и месту. Для поиска по месту жительства выберите placeScope=residence.',
    inputSchema: {
      name: z.string().trim().min(1).max(200).optional().describe('Имя, отчество и фамилия в любом порядке'),
      year: z.number().int().min(1).max(9999).optional().describe('Год рождения'),
      place: z.string().trim().min(1).max(200).optional().describe('Название места или часть его иерархии'),
      placeScope: z.enum(placeScopes).default('associated').describe('Вид привязки места. associated включает рождение, смерть, места событий и жительство. origin — место отправления'),
      limit,
    },
    annotations: readOnly,
  }, (input) => withSnapshot(({ queries }) => {
    const data = queries.searchPeople(input);
    if (!data) return toolError('atdb.empty-query', 'Укажите имя, год рождения или место.');
    debug('search_people', { matches: data.total, returned: data.people.length });
    return result(data);
  }));

  server.registerTool('get_person', {
    description: 'Получить карточку персоны по её ID и одну страницу событий, в которых она участвовала.',
    inputSchema: { personId: id, offset, limit },
    annotations: readOnly,
  }, ({ personId, offset, limit }) => withSnapshot(({ queries }) => {
    const data = queries.getPerson(personId, offset, limit);
    if (!data) return toolError('atdb.person-not-found', 'Персона с таким ID отсутствует в снимке.');
    debug('get_person', { events: data.eventCount, returned: data.events.length });
    return result(data);
  }));

  server.registerTool('search_places', {
    description: 'Найти места по названию, краткому названию или иерархии. parentId ограничивает поиск непосредственными потомками. null показывает места верхнего уровня.',
    inputSchema: { query: z.string().trim().min(1).max(200).optional(), parentId: id.nullable().optional(), offset, limit },
    annotations: readOnly,
  }, (input) => withSnapshot(({ queries }) => result(queries.searchPlaces(input))));

  server.registerTool('get_place', {
    description: 'Получить карточку места, его предков, ближайших потомков и страницу привязок к персонам, событиям и документам.',
    inputSchema: { placeId: id, offset, limit },
    annotations: readOnly,
  }, ({ placeId, offset, limit }) => withSnapshot(({ queries }) => {
    const data = queries.getPlace(placeId, offset, limit);
    return data ? result(data) : toolError('atdb.place-not-found', 'Место с таким ID отсутствует в снимке.');
  }));

  server.registerTool('find_relationship', {
    description: 'Найти кратчайшую цепочку по связям родитель–ребёнок. includeSpouses добавляет связи через события свадьбы.',
    inputSchema: { fromId: id, toId: id, includeSpouses: z.boolean().default(false) },
    annotations: readOnly,
  }, ({ fromId, toId, includeSpouses }) => withSnapshot(({ queries }) => {
    const data = queries.findRelationship(fromId, toId, includeSpouses);
    if (!data) return toolError('atdb.person-not-found', 'Один из указанных ID отсутствует в снимке.');
    debug('find_relationship', { steps: data.steps.length });
    return result(data);
  }));

  server.registerTool('get_source', {
    description: 'Прочитать название, описание и ссылку источника. sourceId можно получить через get_evidence.',
    inputSchema: { sourceId: id },
    annotations: readOnly,
  }, ({ sourceId }) => withSnapshot(async ({ bytes }) => result(await readSource(bytes, sourceId))));

  const sourceText = z.string().max(100_000).regex(/\S/).refine((value) => !value.includes('\0'));
  const expectedText = z.string().nullable().optional();
  server.registerTool('preview_source_changes', {
    description: 'Проверить правки источников перед export_atdb_copy. appendNote добавляет абзац к описанию. expected сверяет прежние значения. null очищает описание или ссылку.',
    inputSchema: {
      changes: z.array(z.strictObject({
        sourceId: id,
        title: sourceText.optional(),
        description: sourceText.nullable().optional(),
        url: z.string().max(10000).url().regex(/^https?:\/\//i).nullable().optional(),
        appendNote: sourceText.optional(),
        expected: z.strictObject({ title: expectedText, description: expectedText, url: expectedText }).optional(),
      })).min(1).max(100),
    },
    annotations: { ...readOnly, idempotentHint: false },
  }, ({ changes }) => withSnapshot(async ({ bytes }) => {
    const preview = await previewSourceChanges(bytes, changes);
    return result({ previewId: stagePreview(bytes, preview.rebuilt), changes: preview.changes });
  }));

  server.registerTool('get_evidence', {
    description: 'Показать источники, цитаты и документы персоны или события. Для события можно взять ID звена из find_relationship. Возвращает также наличие оригиналов в папке .files.',
    inputSchema: { entityType: z.enum(['person', 'event']), entityId: id, offset, limit },
    annotations: readOnly,
  }, (input) => withSnapshot(async ({ bytes }) => {
    const evidence = await readAtdbEvidence(bytes, input);
    if (!evidence) return toolError('atdb.subject-not-found', 'Персона или событие с таким ID отсутствует в снимке.');
    const items = await Promise.all(evidence.documents.items.map(async ({ path: documentPath, ...document }) => ({
      ...document,
      originalStatus: await attachmentStatus(path, documentPath),
    })));
    return result({ ...evidence, documents: { ...evidence.documents, items } });
  }));

  server.registerTool('get_change_log', {
    description: 'Прочитать журнал операций Древа Жизни в порядке от новых к старым, включая записи об удалённых объектах.',
    inputSchema: {
      recordTable: z.number().int().nonnegative().optional().describe('Код rec_table. 13 — персоны, 7 — события, 14 — места, 0 — служебные операции'),
      recordId: z.number().int().nonnegative().optional().describe('Идентификатор записи, используется вместе с recordTable'),
      actionCode: z.number().int().nullable().optional().describe('Код операции. null выбирает строки, у которых Log.action равен SQL NULL'),
      offset, limit,
    },
    annotations: readOnly,
  }, (input) => withSnapshot(async ({ bytes }) => {
    if (input.recordId !== undefined && input.recordTable === undefined) {
      return toolError('atdb.record-table-required', 'Укажите код таблицы вместе с ID записи.');
    }
    return result(await readAtdbChangeLog(bytes, input));
  }));

  server.registerTool('audit_place_periods', {
    description: 'Проверить даты событий и отправлений по периодам именования всей цепочки. placeId ограничивает выборку веткой.',
    inputSchema: { placeId: id.optional(), offset, limit },
    annotations: readOnly,
  }, ({ placeId, offset, limit }) => withSnapshot(({ data }) => {
    if (placeId && !data.places.some((p) => p.id === placeId)) return toolError('atdb.place-not-found', 'Место отсутствует.');
    const { issues, ...stats } = auditPlacePeriods(data, placeId);
    return result({ ...stats, total: issues.length, items: issues.slice(offset, offset + limit) });
  }));

  const boundary = z.strictObject({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    calendar: z.enum(['gregorian', 'julian']).optional(),
  });
  server.registerTool('preview_place_history', {
    description: 'Предпросмотр истории мест в памяти. periods заменяет период целиком (start/end, ГГГГ-ММ-ДД, неизвестные части 00), null очищает. groups задаёт полный новый состав затронутых групп исторических названий, [id] отделяет место. Экспорт только через export_atdb_copy.',
    inputSchema: {
      periods: z.array(z.strictObject({
        placeId: id,
        period: z.strictObject({ start: boundary.optional(), end: boundary.optional() }).nullable(),
      })).min(1).max(100).optional(),
      groups: z.array(z.array(id).min(1).max(100)).min(1).max(100).optional(),
    },
    annotations: { ...readOnly, idempotentHint: false },
  }, (input) => withSnapshot(async ({ bytes }) => {
    const { rebuilt, ...changes } = await previewPlaceHistory(bytes, input);
    return result({ previewId: stagePreview(bytes, rebuilt), ...changes });
  }));

  server.registerTool('preview_place_merge', {
    description: 'Перенести прямые привязки между местами в памяти. Без references переносятся все. Обе карточки, их потомки и история сохраняются. Для записи новой копии нужен export_atdb_copy.',
    inputSchema: {
      sourceId: id, targetId: id,
      references: z.array(z.strictObject({ kind: z.enum(['event', 'origin', 'residence', 'document']), id })).min(1).max(1000).optional(),
    },
    annotations: { ...readOnly, idempotentHint: false },
  }, (input) => withSnapshot(async ({ bytes, queries }) => {
    const { moved, rebuilt } = await transferPlaceLinks(bytes, input);
    const source = queries.getPlace(input.sourceId, 0, 1)!;
    const target = queries.getPlace(input.targetId, 0, 1)!;
    return result({
      previewId: stagePreview(bytes, rebuilt), source: source.place, target: target.place,
      sourceRetained: true, childrenRetained: source.children.total,
      total: moved.length, counts: {
        event: moved.filter((r) => r.kind === 'event').length,
        origin: moved.filter((r) => r.kind === 'origin').length,
        residence: moved.filter((r) => r.kind === 'residence').length,
        document: moved.filter((r) => r.kind === 'document').length,
      }, sample: moved.slice(0, 100),
    });
  }));

  server.registerTool('preview_changes', {
    description: 'Проверить правки существующих персон, родов, событий и мест. Возвращает значения до и после и ID предпросмотра для экспорта копии. Поле date события принимает полную точную дату ГГГГ-ММ-ДД в исходном календаре. Старый стиль сохраняется и при правке birthDate и deathDate. Для date и дат старого стиля null недоступен.',
    inputSchema: { changes: z.array(changeSchema).min(1).max(100) },
    annotations: { ...readOnly, idempotentHint: false },
  }, ({ changes }) => withSnapshot(async ({ bytes, data }) => {
    const { rebuilt, differences } = await previewAtdbChanges(bytes, data, { changes });
    if (differences.length === 0) return toolError('atdb.no-changes', 'Значения указанных полей уже совпадают.');
    debug('preview_changes', { fields: differences.length });
    return result({ previewId: stagePreview(bytes, rebuilt), changes: differences });
  }));

  server.registerTool('get_event_types', {
    description: 'Получить типы событий из базы. Укажите typeId, чтобы посмотреть роли и ограничения участников.',
    inputSchema: { typeId: id.optional() },
    annotations: readOnly,
  }, ({ typeId }) => withSnapshot(async ({ bytes }) => {
    const types = await readAtdbEventCatalog(bytes);
    if (typeId !== undefined) {
      const type = types.find(({ id }) => id === typeId);
      if (!type) return toolError('atdb.unknown-event-type', 'Этот тип событий отсутствует в базе.');
      return result({ ...type, name: atdbEventTypeNames[typeId] });
    }
    return result({ types: types.map(({ id }) => ({ id, name: atdbEventTypeNames[id] })) });
  }));

  server.registerTool('preview_creations', {
    description: 'Собрать в памяти места, персоны, события и родственные связи. Место события и родительское место можно указать меткой ref из этого запроса. Для записи новой копии передайте выданный previewId в export_atdb_copy.',
    inputSchema: creationSchema,
    annotations: { ...readOnly, idempotentHint: false },
  }, (batch) => withSnapshot(async ({ bytes }) => {
    const { rebuilt, people, places, events, relationships } = await createAtdbRecords(bytes, batch);
    debug('preview_creations', { people: people.length, places: places.length, events: events.length, relationships: relationships.length });
    return result({ previewId: stagePreview(bytes, rebuilt), people, places, events, relationships });
  }));

  server.registerTool('export_atdb_copy', {
    description: 'Сохранить последний предпросмотр в новый файл ATDB. При copyAttachments также копирует соседнюю папку .files после подтверждения пользователем в форме MCP.',
    inputSchema: { previewId: z.uuid(), fileName: outputNameSchema, copyAttachments: z.boolean().default(false) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ previewId, fileName, copyAttachments }, extra) => {
    const selected = preview;
    if (!selected || selected.id !== previewId) {
      return toolError('atdb.preview-missing', 'Сначала выполните предпросмотр правок в текущем сеансе.');
    }
    if (fileName.toLowerCase() === basename(path).toLowerCase()) {
      return toolError('atdb.output-exists', 'Укажите имя, отличное от имени исходного снимка.');
    }
    if (exporting) return toolError('atdb.export-busy', 'Сохранение копии уже выполняется.');
    exporting = true;
    const verifySnapshot = async (): Promise<void> => {
      extra.signal.throwIfAborted();
      if (preview !== selected) throw new SnapshotError('atdb.preview-replaced');
      if (atdbDigest(await readSnapshot(path)) !== selected.digest) {
        if (preview === selected) preview = undefined;
        snapshot = undefined;
        throw new SnapshotError('atdb.snapshot-changed');
      }
      extra.signal.throwIfAborted();
      if (preview !== selected) throw new SnapshotError('atdb.preview-replaced');
    };
    try {
      const attachments = copyAttachments ? await planAttachmentCopy(path, fileName) : undefined;
      if (attachments) {
        if (!server.server.getClientCapabilities()?.elicitation?.form) {
          return toolError('atdb.confirmation-unavailable', 'Этот сеанс MCP не поддерживает форму подтверждения копирования.');
        }
        const answer = await server.server.elicitInput({
          mode: 'form',
          message: `Скопировать фотографии и документы из «${basename(attachments.source)}» в «${basename(attachments.destination)}» рядом с новой базой «${fileName}»?`,
          requestedSchema: {
            type: 'object',
            properties: { confirm: { type: 'boolean', title: 'Подтверждаю копирование вложений' } },
            required: ['confirm'],
          },
        }, { relatedRequestId: extra.requestId, signal: extra.signal });
        if (answer.action !== 'accept' || answer.content?.confirm !== true) {
          return toolError('atdb.copy-declined', 'Копирование вложений не подтверждено. Экспорт отменён.');
        }
      }
      await verifySnapshot();
      const copyPath = attachments
        ? await saveAtdbCopyWithAttachments(attachments, extra.signal, async () => {
          await verifySnapshot();
          return saveAtdbCopy(join(attachments.directory, basename(path)), fileName, selected.rebuilt);
        })
        : await saveAtdbCopy(path, fileName, selected.rebuilt);
      if (preview === selected) preview = undefined;
      debug('export_atdb_copy', { files: 1 });
      return result(attachments ? { path: copyPath, attachmentsPath: attachments.destination } : { path: copyPath });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return toolError('atdb.output-exists', 'Файл с таким именем уже существует. Укажите другое имя.');
      }
      if (error instanceof SnapshotError || error instanceof AttachmentExportError) return toolError(error.code, error.message);
      console.error('[geneotools-mcp]', 'atdb.export-failed');
      return toolError('atdb.export-failed', 'Не удалось сохранить копию ATDB.');
    } finally {
      exporting = false;
    }
  });

  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  if (error instanceof SnapshotError) console.error('[geneotools-mcp]', error.code, error.message);
  else console.error('[geneotools-mcp]', 'mcp.startup-failed');
  process.exitCode = 1;
});
