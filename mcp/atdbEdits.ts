import { createHash, randomUUID } from 'node:crypto';
import { cp, link, lstat, mkdir, open, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ATDB_EDITABLE_FIELDS, getOriginalField } from '../lib/atdbEditDraft';
import { applyAtdbChanges, type AtdbChangeSet, type ParsedAtdb } from '../lib/sqlProcessor';
import { editEventDates, EventDateError, type EventDateEdit } from '../lib/atdb/eventDates';

export const changeSchema = z.strictObject({
  entityType: z.enum(['person', 'family', 'event', 'place']),
  id: z.number().int().positive(),
  fields: z.array(z.strictObject({
    field: z.enum([...Object.values(ATDB_EDITABLE_FIELDS).flat(), 'date'] as const),
    value: z.union([z.string().max(10_000), z.number().int(), z.null()]),
  })).min(1).max(9),
});

export const outputNameSchema = z.string().max(128).refine((name) => (
  name.trim() === name
  && /^[^<>:"/\\|?*]+\.atdb$/i.test(name)
  && ![...name].some((character) => character.charCodeAt(0) < 32)
  && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\s*\.)/i.test(name)
), 'Укажите имя нового файла .atdb без пути.');

export function atdbDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function previewAtdbChanges(bytes: Uint8Array, data: ParsedAtdb, input: { changes: z.infer<typeof changeSchema>[] }) {
  const changeSet: AtdbChangeSet = { changes: [] };
  const dates: EventDateEdit[] = [];
  const seen = new Set<number>();
  for (const { entityType, id, fields } of input.changes) {
    const ordinary: AtdbChangeSet['changes'][number]['fields'] = [];
    for (const { field, value } of fields) {
      if (field === 'date' && entityType !== 'event') throw new EventDateError('Поле date относится к событию.');
      if (field === 'date' || (entityType === 'person' && (field === 'birthDate' || field === 'deathDate'))) {
        const person = entityType === 'person' ? data.persons.find((p) => p.id === id) : undefined;
        const eventId = field === 'date' ? id : field === 'birthDate' ? person?.birthEventId : person?.deathEventId;
        if (eventId !== undefined) {
          if (seen.has(eventId)) throw new EventDateError('Дата события указана повторно.');
          seen.add(eventId);
          const info = data.events.find((e) => e.id === eventId)?.dateInfo;
          if (field === 'date' || info?.metadata.calendar === 1) {
            if (typeof value !== 'string') throw new EventDateError('Требуется полная дата ГГГГ-ММ-ДД.');
            dates.push({ entityType: field === 'date' ? 'event' : 'person', id, eventId, field, value });
            continue;
          }
        }
      }
      if (field !== 'date') ordinary.push({ field, value });
    }
    if (ordinary.length) changeSet.changes.push({ entityType, id, fields: ordinary });
  }
  const rebuilt = changeSet.changes.length ? await applyAtdbChanges(bytes, changeSet, { strict: true }) : bytes;
  const differences = changeSet.changes.flatMap(({ entityType, id, fields }) => fields.flatMap(({ field, value }) => {
    const original = getOriginalField(data, { entityType, id, field });
    if (!original.found) return [];
    const before = original.value ?? null;
    const after = value ?? (field === 'gender' ? 'Unknown' : null);
    return before === after ? [] : [{ entityType, id, field, before, after }];
  }));
  if (!dates.length) return { rebuilt, differences };
  const dated = await editEventDates(rebuilt, dates);
  return { rebuilt: dated.rebuilt, differences: [...differences, ...dated.differences] };
}

export async function saveAtdbCopy(sourcePath: string, fileName: string, bytes: Uint8Array): Promise<string> {
  const directory = dirname(resolve(sourcePath));
  const destination = join(directory, fileName);
  const temporary = join(directory, `.geneotools-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    // Publishing a hard link makes the complete file visible without replacing an existing name.
    await link(temporary, destination);
    return destination;
  } finally {
    await unlink(temporary).catch(() => console.error('[geneotools-mcp]', 'atdb.export-cleanup-failed'));
  }
}

const attachmentErrors = {
  'atdb.attachments-missing': 'Рядом с исходным снимком нет папки вложений с тем же именем и расширением .files.',
  'atdb.attachments-unsupported': 'Папка вложений должна содержать обычные файлы и папки. Ссылки и специальные файлы не поддерживаются.',
  'atdb.attachments-exist': 'Папка вложений для новой базы уже существует. Укажите другое имя базы.',
  'atdb.output-exists': 'Файл с таким именем уже существует. Укажите другое имя.',
} as const;

export class AttachmentExportError extends Error {
  constructor(readonly code: keyof typeof attachmentErrors) {
    super(attachmentErrors[code]);
  }
}

async function statIfExists(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function attachmentName(path: string): string {
  return basename(path).replace(/\.atdb$/i, '.files');
}

export async function attachmentStatus(sourcePath: string, documentPath?: string) {
  if (!documentPath) return 'no-path';
  const parts = documentPath.split(/[\\/]+/);
  if (!parts[0] || parts.includes('..') || documentPath.includes(':')) return 'outside-folder';

  try {
    const root = await realpath(join(dirname(resolve(sourcePath)), attachmentName(sourcePath)));
    const file = await realpath(join(root, ...parts));
    const withinRoot = relative(root, file);
    if (isAbsolute(withinRoot) || withinRoot === '..' || withinRoot.startsWith('..' + sep)) return 'outside-folder';
    const stat = await lstat(file);
    return stat.isFile() ? 'available' : 'unavailable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
  }
}

export async function planAttachmentCopy(sourcePath: string, fileName: string) {
  const directory = await realpath(dirname(resolve(sourcePath)));
  const source = join(directory, attachmentName(sourcePath));
  const destination = join(directory, attachmentName(fileName));
  const sourceStat = await statIfExists(source);
  if (!sourceStat) throw new AttachmentExportError('atdb.attachments-missing');
  if (!sourceStat.isDirectory()) throw new AttachmentExportError('atdb.attachments-unsupported');
  if (await statIfExists(join(directory, fileName))) throw new AttachmentExportError('atdb.output-exists');
  if (await statIfExists(destination)) throw new AttachmentExportError('atdb.attachments-exist');
  return { source, destination, directory, sourceStat };
}

export async function saveAtdbCopyWithAttachments(
  attachments: Awaited<ReturnType<typeof planAttachmentCopy>>,
  signal: AbortSignal,
  saveCopy: () => Promise<string>,
): Promise<string> {
  const { directory, source, sourceStat, destination } = attachments;
  const currentSource = await statIfExists(source);
  if (!currentSource?.isDirectory() || currentSource.ino !== sourceStat.ino || currentSource.dev !== sourceStat.dev) {
    throw new AttachmentExportError('atdb.attachments-unsupported');
  }
  signal.throwIfAborted();
  try {
    await mkdir(destination, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new AttachmentExportError('atdb.attachments-exist');
  }
  const created = await lstat(destination, { bigint: true });
  try {
    for (const name of await readdir(source)) {
      await cp(join(source, name), join(destination, name), {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: async (entry) => {
          signal.throwIfAborted();
          const stat = await lstat(entry);
          if (!stat.isFile() && !stat.isDirectory()) throw new AttachmentExportError('atdb.attachments-unsupported');
          return true;
        },
      });
    }
    signal.throwIfAborted();
    return await saveCopy();
  } catch (error) {
    try {
      const current = await statIfExists(destination);
      if (current?.isDirectory() && current.ino === created.ino && current.dev === created.dev
        && dirname(await realpath(destination)) === directory) {
        await rm(destination, { recursive: true });
      }
    } catch {
      console.error('[geneotools-mcp]', 'atdb.attachments-cleanup-failed');
    }
    throw error;
  }
}
