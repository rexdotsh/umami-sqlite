export const PRISMA = 'prisma';
export const POSTGRESQL = 'postgresql';
export const SQLITE = 'sqlite';
export const CLICKHOUSE = 'clickhouse';
export const KAFKA = 'kafka';
export const KAFKA_PRODUCER = 'kafka-producer';

// Local file, Turso and self-hosted libSQL servers
const SQLITE_PROTOCOLS = ['file', 'libsql', 'http', 'https'];

// Fixes issue with converting bigint values
(BigInt.prototype as unknown as { toJSON(): number }).toJSON = function () {
  return Number(this);
};

export function getDatabaseType(url = process.env.DATABASE_URL) {
  const type = url?.split(':')[0];

  if (type === 'postgres') {
    return POSTGRESQL;
  }

  if (SQLITE_PROTOCOLS.includes(type)) {
    return SQLITE;
  }

  return type;
}

export function isSqlite() {
  return getDatabaseType() === SQLITE;
}

export function isRelationalOnly() {
  return !process.env.CLICKHOUSE_URL && [POSTGRESQL, SQLITE].includes(getDatabaseType());
}

export async function runQuery(queries: any) {
  if (process.env.CLICKHOUSE_URL) {
    if (queries[KAFKA]) {
      return queries[KAFKA]();
    }

    return queries[CLICKHOUSE]();
  }

  const db = getDatabaseType();

  if (db === POSTGRESQL) {
    return queries[PRISMA]();
  }

  if (db === SQLITE) {
    return (queries[SQLITE] ?? queries[PRISMA])();
  }
}

export function notImplemented() {
  throw new Error('Not implemented.');
}
