import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createClient } from '@libsql/client';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { purgeWebsiteData } from '@/lib/sqlite';
import { migrate } from '../../scripts/sqlite/migrate.js';

// The queries themselves, run against a SQLite file.

const { dir, url } = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR || '/tmp'}/umami-sqlite-queries-${process.pid}`;

  process.env.DATABASE_URL = `file:${dir}/test.db`;
  delete process.env.CLICKHOUSE_URL;

  return { dir, url: process.env.DATABASE_URL };
});

const WEBSITE_ID = '5f0c2a1e-0000-4000-8000-00000000000a';
const OTHER_ID = '5f0c2a1e-0000-4000-8000-00000000000b';
const SESSION_ID = '5f0c2a1e-0000-4000-8000-0000000000aa';
const VISIT_ID = '5f0c2a1e-0000-4000-8000-0000000000bb';
const EVENT_TABLES = [
  'session',
  'session_link',
  'website_event',
  'event_data',
  'session_data',
  'revenue',
  'session_replay',
  'session_replay_saved',
  'heatmap_event',
  'error_issue',
  'error_event',
  'error_rate_limit',
];

fs.mkdirSync(dir, { recursive: true });

const db = createClient({ url });
const select = async (sql: string, ...args: any[]) =>
  (await db.execute({ sql, args })).rows.map(row => ({ ...row }));
const count = async (table: string, websiteId = WEBSITE_ID) =>
  (await select(`select count(*) as n from ${table} where website_id = ?`, websiteId))[0].n;

let prisma: typeof import('@/lib/prisma')['default'];
let queries: Awaited<ReturnType<typeof loadQueries>>;

// Loaded after DATABASE_URL is set
async function loadQueries() {
  const { deleteTeam, deleteUser, deleteWebsite, getWebsite, resetWebsite } = await import(
    '@/queries/prisma'
  );
  const { createSession, getReplayChunks, saveEvent, saveSessionData } = await import(
    '@/queries/sql'
  );
  const { saveError } = await import('@/queries/sql/errors/store');

  return {
    createSession,
    deleteTeam,
    deleteUser,
    deleteWebsite,
    getReplayChunks,
    getWebsite,
    resetWebsite,
    saveError,
    saveEvent,
    saveSessionData,
  };
}

beforeAll(async () => {
  await migrate(db);
  prisma = (await import('@/lib/prisma')).default;
  queries = await loadQueries();
}, 60_000);

beforeEach(async () => {
  for (const table of [...EVENT_TABLES, 'website']) {
    await db.execute(`delete from ${table}`);
  }
  for (const id of [WEBSITE_ID, OTHER_ID]) {
    await db.execute({
      sql: 'insert into website (website_id, name) values (?, ?)',
      args: [id, id],
    });
  }
});

afterAll(async () => {
  await prisma.client.$disconnect();
  db.close();
  fs.rmSync(dir, { recursive: true });
});

const saveEvent = (data: Record<string, any> = {}, websiteId = WEBSITE_ID) =>
  queries.saveEvent({
    websiteId,
    sessionId: SESSION_ID,
    visitId: VISIT_ID,
    eventType: 2,
    urlPath: '/',
    eventName: 'purchase',
    createdAt: new Date('2026-03-01T10:00:00Z'),
    ...data,
  } as any);

const saveError = (eventId: string, website = WEBSITE_ID) =>
  queries.saveError(
    {
      version: 1,
      website,
      eventId,
      timestamp: Date.now(),
      name: 'Error',
      message: 'oops',
      stack: '',
      handled: false,
      url: 'https://example.com/',
      release: '',
      environment: '',
      tags: { id: 'KEEP' },
    },
    { sessionId: SESSION_ID, visitId: VISIT_ID },
  );

describe('values are stored as PostgreSQL stores them', () => {
  test('decimals are rounded to the scale of their column', async () => {
    await saveEvent({
      lcp: 1234.56,
      cls: 0.12345,
      eventData: { price: 1.23456, half: 1.00005, revenue: 0.00001, currency: 'USD' },
    });
    await queries.saveSessionData({
      websiteId: WEBSITE_ID,
      sessionId: SESSION_ID,
      sessionData: { score: -2.34567 },
      createdAt: new Date(),
    });

    expect(await select('select lcp, cls from website_event')).toEqual([
      { lcp: 1234.6, cls: 0.1235 },
    ]);
    expect(
      await select('select data_key, number_value from event_data where data_type = 2 order by 1'),
    ).toEqual([
      { data_key: 'half', number_value: 1.0001 },
      { data_key: 'price', number_value: 1.2346 },
      { data_key: 'revenue', number_value: 0 },
    ]);
    expect(await select('select number_value from session_data')).toEqual([
      { number_value: -2.3457 },
    ]);
    expect(await select('select revenue from revenue where revenue > 0')).toEqual([]);
  });

  test('a decimal is shown as it is stored, also when it is almost halfway', async () => {
    const values = [1.23495, 1.00005, -1.23495, 98.03705, 0.00005, 1234567.89015, 19.99];

    await saveEvent({
      eventData: Object.fromEntries(values.map((value, index) => [`k${index}`, value])),
    });

    const rows = await select('select string_value, number_value from event_data');

    expect(rows).toHaveLength(values.length);
    for (const { string_value, number_value } of rows) {
      expect(Number(string_value)).toBe(number_value);
    }
  });

  test('UUIDs are the same in any case, and other values keep theirs', async () => {
    const eventId = '5f0c2a1e-0000-4000-8000-0000000000cc';

    await saveError(eventId, WEBSITE_ID.toUpperCase());
    await saveError(eventId.toUpperCase(), WEBSITE_ID.toUpperCase());

    expect(await select('select event_id, website_id, tags from error_event')).toEqual([
      { event_id: eventId, website_id: WEBSITE_ID, tags: '{"id":"KEEP"}' },
    ]);
    expect(await queries.getWebsite(WEBSITE_ID.toUpperCase())).toMatchObject({ id: WEBSITE_ID });

    // An identifier chosen by the site, even when it looks like a UUID.
    await queries.createSession({
      id: SESSION_ID.toUpperCase(),
      websiteId: WEBSITE_ID,
      distinctId: eventId.toUpperCase(),
    } as any);

    expect(await select('select session_id, distinct_id from session')).toEqual([
      { session_id: SESSION_ID, distinct_id: eventId.toUpperCase() },
    ]);
    expect(
      await prisma.rawQuery('select 1 as n from session where session_id = any({{ids}}::uuid[])', {
        ids: [SESSION_ID.toUpperCase()],
      }),
    ).toHaveLength(1);
  });
});

test('an error is added to the issue it belongs to, whatever id that has', async () => {
  // Issue ids used to be derived from the website id as it was sent, e.g. in uppercase.
  const issueId = '5f0c2a1e-0000-4000-8000-0000000000ff';

  await saveError('5f0c2a1e-0000-4000-8000-0000000000c1');
  await db.execute({
    sql: `update error_issue set issue_id = ?, status = 'ignored'`,
    args: [issueId],
  });

  expect(await saveError('5f0c2a1e-0000-4000-8000-0000000000c2')).toMatchObject({ issueId });
  expect(await select('select issue_id, status from error_issue')).toEqual([
    { issue_id: issueId, status: 'ignored' },
  ]);
  expect(await select('select event_id from error_event where issue_id = ?', issueId)).toEqual([
    { event_id: '5f0c2a1e-0000-4000-8000-0000000000c2' },
  ]);
});

test('transactions wait for their turn however long the queue is', async () => {
  const order: string[] = [];
  const run = (name: string, ms: number) =>
    prisma.transaction(
      async (tx: any) => {
        await tx.website.count();
        await new Promise(resolve => setTimeout(resolve, ms));
        order.push(name);
      },
      { timeout: 10_000 },
    );

  // Prisma gives up on a transaction that has not started within 2 seconds by default.
  await Promise.all([run('first', 2500), run('second', 0)]);

  expect(order).toEqual(['first', 'second']);
}, 15_000);

describe('deleting a website', () => {
  // Largest number of rows read by a statement of a transaction.
  async function getRowsRead(callback: () => Promise<any>) {
    const transaction = await db.transaction('read');
    const execute = vi.spyOn(Object.getPrototypeOf(transaction), 'execute');

    transaction.close();
    await callback();

    const results = await Promise.all(execute.mock.results.map(({ value }) => value));

    execute.mockRestore();
    expect(results.length).toBeGreaterThan(0);

    return Math.max(...results.map(({ rows }) => rows.length));
  }

  // Fills in whatever columns a table requires.
  async function insert(table: string, id: string, values: Record<string, any>) {
    const columns = await select(
      'select name, type, "notnull", dflt_value from pragma_table_info(?)',
      table,
    );
    const row = Object.fromEntries(
      columns
        .filter(
          ({ name, notnull, dflt_value }) =>
            (name as string) in values || (notnull && dflt_value === null),
        )
        .map(({ name, type }) => [
          name,
          values[name as string] ?? (type === 'TEXT' ? id : id.length),
        ]),
    );

    await db.execute({
      sql: `insert into "${table}" (${Object.keys(row)}) values (${Object.keys(row).map(() => '?')})`,
      args: Object.values(row),
    });
  }

  // From the schema, so that a new table fails these tests until it is deleted as well.
  const getTables = async (column: string) =>
    (
      await select(
        `select t.name from sqlite_schema t join pragma_table_info(t.name) c
         where t.type = 'table' and c.name = ? and t.name not in ('website', 'user', 'team')`,
        column,
      )
    ).map(({ name }) => name as string);

  let websiteTables: string[];

  beforeEach(async () => {
    websiteTables = await getTables('website_id');

    for (const table of [
      ...new Set([...websiteTables, ...(await getTables('user_id'))]),
      'team',
      'user',
    ]) {
      await db.execute(`delete from "${table}"`);
    }

    for (const websiteId of [WEBSITE_ID, OTHER_ID]) {
      for (const table of websiteTables) {
        await insert(table, `${table}-${websiteId}`, { website_id: websiteId });
      }
    }
    // Belongs to an event of the website, but its own website_id is wrong.
    await db.execute({
      sql: `insert into event_data (event_data_id, website_id, website_event_id, data_key, data_type)
        select 'drifted', 'x', event_id, 'k', 1 from website_event where website_id = ? limit 1`,
      args: [WEBSITE_ID],
    });
  });

  test.each(['resetWebsite', 'deleteWebsite'] as const)(
    '%s removes its data without reading it',
    async name => {
      const rows = await getRowsRead(() => queries[name](WEBSITE_ID));

      for (const table of name === 'resetWebsite' ? EVENT_TABLES : websiteTables) {
        expect(await count(table), table).toBe(0);
        expect(await count(table, OTHER_ID), table).toBe(1);
      }

      expect(await count('event_data', 'x')).toBe(0);
      expect(await count('website')).toBe(name === 'resetWebsite' ? 1 : 0);
      expect(rows).toBeLessThanOrEqual(1);
    },
  );

  test('a large website is deleted in batches', async () => {
    await db.execute({
      sql: `with recursive n(i) as (select 1 union all select i + 1 from n where i < 25000)
        insert into website_event (event_id, website_id, session_id, visit_id, url_path)
        select 'large' || i, ?, 's', 'v', '/' from n`,
      args: [WEBSITE_ID],
    });

    const counts: number[] = [];

    await purgeWebsiteData(
      {
        $executeRawUnsafe: async (sql: string, ...params: any[]) => {
          counts.push(await prisma.client.$executeRawUnsafe(sql, ...params));

          return counts[counts.length - 1];
        },
      },
      [WEBSITE_ID],
    );

    for (const table of EVENT_TABLES) {
      expect(await count(table), table).toBe(0);
      expect(await count(table, OTHER_ID), table).toBeGreaterThan(0);
    }
    expect(await count('event_data', 'x')).toBe(0);
    expect(Math.max(...counts)).toBe(10_000);
  });

  test('deleteUser and deleteTeam remove everything that belongs to them', async () => {
    const userId = '5f0c2a1e-0000-4000-8000-0000000000dd';
    const teamId = '5f0c2a1e-0000-4000-8000-0000000000ee';

    await insert('user', userId, { user_id: userId, username: 'bob' });
    await insert('team', teamId, { team_id: teamId });
    for (const table of await getTables('user_id')) {
      const websiteId = websiteTables.includes(table) ? { website_id: WEBSITE_ID } : {};

      await insert(table, `${table}-user`, { ...websiteId, user_id: userId });
    }
    for (const table of await getTables('team_id')) {
      await insert(table, `${table}-team`, {
        team_id: teamId,
        user_id: userId,
        role: 'team-owner',
      });
    }
    await db.execute({
      sql: 'update website set user_id = ?, created_by = ? where website_id = ?',
      args: [userId, userId, WEBSITE_ID],
    });
    await db.execute({
      sql: 'update website set team_id = ?, created_by = ? where website_id = ?',
      args: [teamId, userId, OTHER_ID],
    });

    await queries.deleteTeam(teamId);

    expect(await select('select website_id from website')).toEqual([{ website_id: WEBSITE_ID }]);
    for (const table of websiteTables) {
      expect(await count(table, OTHER_ID), table).toBe(0);
      expect(await count(table), table).toBeGreaterThan(0);
    }
    for (const table of await getTables('team_id')) {
      expect(await select(`select * from ${table} where team_id = ?`, teamId), table).toEqual([]);
    }

    const rows = await getRowsRead(() => queries.deleteUser(userId));

    expect(await select('select * from "user"')).toEqual([]);
    for (const table of await getTables('user_id')) {
      expect(await select(`select * from ${table} where user_id = ?`, userId), table).toEqual([]);
    }
    for (const table of [...websiteTables, 'website']) {
      expect(await count(table), table).toBe(0);
    }
    expect(rows).toBeLessThanOrEqual(2);
  });
});

test('deleteUser completes on a slow database, because events are gone by then', async () => {
  const userId = '5f0c2a1e-0000-4000-8000-0000000000dd';

  await db.execute({
    sql: `insert into "user" (user_id, username, password, role) values (?, 'slow', '', 'user')`,
    args: [userId],
  });

  const transaction = await db.transaction('read');
  const prototype = Object.getPrototypeOf(transaction);
  const { execute } = prototype;

  transaction.close();
  // Prisma stops a transaction after 5 seconds by default.
  vi.spyOn(prototype, 'execute').mockImplementationOnce(async function (this: any, ...args: any[]) {
    await new Promise(resolve => setTimeout(resolve, 5500));

    return execute.apply(this, args);
  });

  await queries.deleteUser(userId);
  vi.restoreAllMocks();

  expect(await select(`select * from "user" where username = 'slow'`)).toEqual([]);
}, 15_000);

test('a long replay is read in pages', async () => {
  // Prisma checks for the ArrayBuffer of Node.js, which jsdom replaces.
  const [{ buffer }] = await select(`select x'00' as buffer`);

  vi.stubGlobal('ArrayBuffer', buffer.constructor);

  // Two chunks of the same second share an index.
  const getIndex = (row: number) => Math.floor((11 - row) / 2);
  const events = (row: number) => [{ type: 3, timestamp: row }];
  const padding = Buffer.alloc(900_000); // Trailing zeros are ignored by gunzip.

  for (let row = 0; row < 12; row++) {
    await db.execute({
      sql: `insert into session_replay (replay_id, website_id, session_id, visit_id, chunk_index,
          events, event_count, started_at, ended_at)
        values (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      args: [
        `replay${String.fromCharCode(97 + ((row * 5) % 12))}`,
        WEBSITE_ID,
        SESSION_ID,
        VISIT_ID,
        getIndex(row),
        Buffer.concat([gzipSync(JSON.stringify(events(row))), padding]),
        row,
        row,
      ],
    });
  }

  const execute = vi.spyOn(Object.getPrototypeOf(db), 'execute');
  const chunks = await queries.getReplayChunks(WEBSITE_ID, VISIT_ID, { endChunkIndex: 4 });
  const results = await Promise.all(execute.mock.results.map(({ value }) => value));

  execute.mockRestore();
  vi.unstubAllGlobals();

  const ordered = await select(
    'select started_at as row from session_replay where chunk_index <= 4 order by chunk_index, replay_id',
  );

  expect(chunks.map(({ events: [{ timestamp }] }) => timestamp)).toEqual(
    ordered.map(({ row }) => row),
  );
  expect(chunks[3]).toMatchObject({ chunkIndex: 1, sessionId: SESSION_ID });
  expect(chunks[3].startedAt).toBeInstanceOf(Date);

  const sizes = results.map(({ rows }) =>
    rows.reduce((size: number, row: any) => size + (row.events?.byteLength ?? 0), 0),
  );

  expect(Math.max(...sizes)).toBeLessThan(5_000_000);
});
