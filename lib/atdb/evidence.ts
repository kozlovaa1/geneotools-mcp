import { createDbFromBuffer } from '../initSqlJs';
import type { SqlJsDatabase } from './dbTypes';
import { getTableCode } from './mapping';
import { createAtdbSchemaContext } from './schemaContext';
import { tableExists } from './sqlHelpers';

type SubjectType = 'person' | 'event';
interface Target {
  kind: SubjectType | 'document' | 'documentLink' | 'source';
  id: number;
}

const tables = {
  person: 'persons',
  event: 'events',
  document: 'documents',
  documentLink: 'documentDetails',
  source: 'sources',
} as const;

function readDocumentLinks(db: SqlJsDatabase, target: Target) {
  const rows = db.exec(`SELECT a.id, d.id, a.ismain, d.path FROM DocumentDetails a JOIN Documents d ON d.id = a.d_id
    WHERE a.rec_table = ? AND a.rec_id = ? ORDER BY a.rec_ord, a.id`,
  [getTableCode(tables[target.kind]), target.id])[0]?.values ?? [];
  return rows.flatMap(([linkId, documentId, isMain, path]) => (
    typeof linkId === 'number' && typeof documentId === 'number'
      ? [{ linkId, documentId, isMain: isMain === 1, path: typeof path === 'string' ? path : undefined, attachedTo: target }]
      : []
  ));
}

function readSourceLinks(db: SqlJsDatabase, target: Target) {
  const rows = db.exec(`SELECT a.id, s.id, s.stype FROM SourceDetails a JOIN Sources s ON s.id = a.s_id
    WHERE a.rec_table = ? AND a.rec_id = ? ORDER BY a.rec_ord, a.id`,
  [getTableCode(tables[target.kind]), target.id])[0]?.values ?? [];
  return rows.flatMap(([linkId, sourceId, sourceType]) => (
    typeof linkId === 'number' && typeof sourceId === 'number'
      ? [{ linkId, sourceId, sourceType: typeof sourceType === 'number' ? sourceType : null, attachedTo: target }]
      : []
  ));
}

function readCitation(db: SqlJsDatabase, linkId: number, fieldId: number | undefined) {
  if (fieldId === undefined) return undefined;
  const [text, truncated] = db.exec(`SELECT substr(vstr, 1, 2000), length(vstr) > 2000 FROM ValuesStr
    WHERE rec_table = ? AND rec_id = ? AND f_id = ? AND vstr IS NOT NULL
    ORDER BY CASE WHEN lang = (SELECT mainlang FROM Global LIMIT 1) THEN 0 WHEN lang IS NULL THEN 1 ELSE 2 END, id
    LIMIT 1`, [getTableCode('sourceDetails'), linkId, fieldId])[0]?.values[0] ?? [];
  return typeof text === 'string' ? { text, truncated: truncated === 1 } : undefined;
}

export async function readAtdbEvidence(
  bytes: Uint8Array, { entityType, entityId, offset, limit }: { entityType: SubjectType; entityId: number; offset: number; limit: number },
) {
  const db = await createDbFromBuffer(bytes);
  try {
    db.run('PRAGMA query_only = ON');
    const exists = entityType === 'person'
      ? db.exec('SELECT 1 FROM Persons WHERE id = ?', [entityId])
      : db.exec('SELECT 1 FROM Events WHERE id = ?', [entityId]);
    if (!exists.length) return null;
    const subject = { kind: entityType, id: entityId };
    const hasDocuments = tableExists(db, 'Documents') && tableExists(db, 'DocumentDetails');
    const hasSources = tableExists(db, 'Sources') && tableExists(db, 'SourceDetails');
    const documents = hasDocuments ? readDocumentLinks(db, subject) : [];
    const sources = hasSources ? readSourceLinks(db, subject) : [];

    if (hasSources) {
      for (const id of new Set(documents.map(({ documentId }) => documentId))) {
        sources.push(...readSourceLinks(db, { kind: 'document', id }));
      }
      for (const { linkId } of documents) sources.push(...readSourceLinks(db, { kind: 'documentLink', id: linkId }));
    }
    if (hasDocuments) {
      for (const id of new Set(sources.map(({ sourceId }) => sourceId))) {
        documents.push(...readDocumentLinks(db, { kind: 'source', id }));
      }
    }
    const context = createAtdbSchemaContext(db);
    const positionField = context.resolveFieldRule('citationPosition', 'read')?.id;
    const quoteField = context.resolveFieldRule('citationQuote', 'read')?.id;
    return {
      subject,
      sources: {
        total: sources.length,
        items: sources.slice(offset, offset + limit).map((source) => ({
          ...source,
          position: readCitation(db, source.linkId, positionField),
          quote: readCitation(db, source.linkId, quoteField),
        })),
      },
      documents: { total: documents.length, items: documents.slice(offset, offset + limit) },
    };
  } finally {
    db.close();
  }
}
