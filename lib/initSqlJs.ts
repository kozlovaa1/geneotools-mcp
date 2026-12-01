import initSqlJs, { type Database } from 'sql.js';

let sqlModule: ReturnType<typeof initSqlJs> | undefined;

export function getSqlModule(): ReturnType<typeof initSqlJs> {
  return sqlModule ??= initSqlJs();
}

export async function createDbFromBuffer(buffer: Uint8Array): Promise<Database> {
  const SQL = await getSqlModule();
  return new SQL.Database(buffer);
}

export async function createNewDb(): Promise<Database> {
  const SQL = await getSqlModule();
  return new SQL.Database();
}
