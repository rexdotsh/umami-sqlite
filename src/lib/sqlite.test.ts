import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma-sqlite/client/client';
import { migrate, readMigrations } from '../../scripts/sqlite/migrate.js';
import {
  compileQuery,
  createAdapter,
  dialect,
  filterByRegex,
  getPercentileSQL,
  getRankColumnsSQL,
  likeToGlob,
  type RunQuery,
  rawQuery,
  restoreErrorCodes,
  splitReads,
} from './sqlite';

const WEBSITE_ID = '00000000-0000-4000-8000-000000000001';
const HOUR = 3_600_000;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umami-sqlite-test-'));
const url = `file:${path.join(dir, 'test.db')}`;
const db = createClient({ url });
const run: RunQuery = async (sql, params) =>
  (await db.execute({ sql, args: params })).rows.map(row => ({ ...row }));
const query = (sql: string, data: Record<string, any> = {}) => rawQuery(sql, data, run);

const events = [
  { path: '/', name: null, domain: 'www.example.com', at: '2026-03-01T10:00:00Z' },
  { path: '/Docs', name: null, domain: 'www2.example.com', at: '2026-03-01T11:00:00Z' },
  { path: '/docs/api_v1', name: null, domain: 'example.com', at: '2026-03-02T10:00:00Z' },
  { path: '/docs/apixv1', name: 'signup', domain: null, at: '2026-03-02T11:00:00Z' },
];

beforeAll(async () => {
  await migrate(db);

  for (const [index, { path, name, domain, at }] of events.entries()) {
    await db.execute({
      sql: `insert into website_event
        (event_id, website_id, session_id, visit_id, created_at, url_path, event_name, referrer_domain)
        values (?, ?, 's', 'v', ?, ?, ?, ?)`,
      args: [`e${index}`, WEBSITE_ID, Date.parse(at), path, name, domain],
    });
  }
});

afterAll(() => {
  db.close();
  fs.rmSync(dir, { recursive: true });
});

const getPaths = async (condition: string, data: Record<string, any> = {}) =>
  (
    await query(
      `select url_path from website_event
       where website_event.website_id = {{websiteId::uuid}} and ${condition} order by created_at`,
      { websiteId: WEBSITE_ID, ...data },
    )
  ).map(row => row.url_path);

describe('date buckets', () => {
  // Every half hour of a year, compared with what Intl says the local time is.
  test.each([
    'UTC',
    'America/New_York',
    'Europe/Paris',
    'Asia/Kolkata',
    'Australia/Lord_Howe', // half-hour DST
    'Africa/Casablanca', // offset changes for a few weeks
    'America/Sao_Paulo', // DST abolished
  ])('match the local time in %s', async timezone => {
    const start = Date.UTC(2018, 0, 1);
    const rows = await query(
      `with recursive times(t) as (
        select ${start} union all select t + ${HOUR / 2} from times where t < ${start + 366 * 24 * HOUR}
      )
      select t, ${dialect.getDateSQL('t', 'hour', timezone)} as hour,
        ${dialect.getDateSQL('t', 'day', timezone)} as day,
        ${dialect.getDateWeeklySQL('t', timezone)} as weekly
      from times`,
    );
    const formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      dateStyle: 'short',
      timeStyle: 'medium',
    });
    const wrong = rows.filter(({ t, hour, day, weekly }) => {
      const [date, time] = formatter.format(t).split(' ');
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();

      return (
        hour !== `${date}T${time.slice(0, 2)}:00:00Z` ||
        day !== `${date}T00:00:00Z` ||
        weekly !== `${weekday}:${time.slice(0, 2)}`
      );
    });

    expect(rows.length).toBeGreaterThan(17_000);
    expect(wrong).toEqual([]);
  });

  test('keep both hours of a DST change in the right day', async () => {
    const bucket = async (time: string) =>
      (
        await query(
          `select ${dialect.getDateSQL('{{time}}', 'hour', 'America/New_York')} as t`.replace(
            /\{\{time\}\}/g,
            String(Date.parse(time)),
          ),
        )
      )[0].t;

    // Clocks go from 1:59 EDT back to 1:00 EST.
    expect(await bucket('2026-11-01T05:30:00Z')).toBe('2026-11-01T01:00:00Z');
    expect(await bucket('2026-11-01T06:30:00Z')).toBe('2026-11-01T01:00:00Z');
    expect(await bucket('2026-11-01T04:30:00Z')).toBe('2026-11-01T00:00:00Z');
    // Clocks go from 1:59 EST to 3:00 EDT.
    expect(await bucket('2026-03-08T06:59:59Z')).toBe('2026-03-08T01:00:00Z');
    expect(await bucket('2026-03-08T07:00:00Z')).toBe('2026-03-08T03:00:00Z');
  });

  test('dates in event and session data can be of any year', async () => {
    const dates = [
      '0001-01-01T00:00:00Z',
      '1850-06-01T12:00:00Z',
      '1944-07-01T12:00:00Z', // war time, UTC-4
      '1965-01-15T03:00:00Z',
      '1965-07-15T03:00:00Z',
      '2037-07-15T03:00:00Z',
      '2061-07-15T03:00:00Z',
      '9999-12-31T23:59:59Z',
    ];
    const websiteId = '00000000-0000-4000-8000-0000000000aa';

    for (const [index, date] of dates.entries()) {
      await db.execute({
        sql: `insert into event_data
          (event_data_id, website_id, website_event_id, data_key, data_type, date_value)
          values (?, ?, 'e', 'k', 4, ?)`,
        args: [`date${index}`, websiteId, Date.parse(date)],
      });
    }

    const rows = await query(
      `select ${dialect.getDateStringSQL('event_data.date_value', 'second', 'America/New_York')} as t
       from event_data where website_id = {{websiteId::uuid}} order by date_value`,
      { websiteId },
    );

    expect(rows.map(({ t }) => t)).toEqual([
      '0000-12-31T19:03:58Z', // local mean time, as in PostgreSQL
      '1850-06-01T07:03:58Z',
      '1944-07-01T08:00:00Z',
      '1965-01-14T22:00:00Z',
      '1965-07-14T23:00:00Z',
      '2037-07-14T23:00:00Z',
      '2061-07-14T23:00:00Z',
      '9999-12-31T18:59:59Z',
    ]);

    const filtered = await query(
      `select date_value from event_data where website_id = {{websiteId::uuid}}
       and (date_value at time zone {{timezone}})::date = {{day::date}}`,
      { websiteId, timezone: 'America/New_York', day: '1965-07-14' },
    );

    expect(filtered).toHaveLength(1);
  });

  test('looking up the years reads each one once, and only in the requested range', async () => {
    const websiteId = '00000000-0000-4000-8000-0000000000cc';
    const time = Date.parse('2026-03-01T10:00:00Z');

    await db.execute({
      sql: `with recursive n(i) as (select 1 union all select i + 1 from n where i < 5000)
        insert into event_data
          (event_data_id, website_id, website_event_id, data_key, data_type, created_at, date_value)
        select 'year' || i, ?, 'e', 'k', 4, ${time} + i, ${time} + (i % 3) * ${366 * 24 * HOUR} from n`,
      args: [websiteId],
    });

    const lookups: any[][] = [];
    const getDates = (startDate: Date, endDate: Date) =>
      rawQuery(
        `select count(*) as n from event_data where website_id = {{websiteId::uuid}}
         and created_at between {{startDate}} and {{endDate}}
         and ${dialect.getDateStringSQL('event_data.date_value', 'second', 'America/New_York')} > ''`,
        { websiteId, startDate, endDate },
        async (sql, params) => {
          const rows = await run(sql, params);

          if ('year' in (rows[0] ?? { year: null })) {
            lookups.push(rows);
          }

          return rows;
        },
      );

    expect(await getDates(new Date(time), new Date(time + 10_000))).toEqual([{ n: 5000 }]);
    expect(await getDates(new Date(time + 3), new Date(time + 3))).toEqual([{ n: 1 }]);
    expect(lookups.map(rows => rows.map(({ year }) => year))).toEqual([[2026, 2027, 2028], [2026]]);
  });

  test('every timestamp the collect endpoint accepts is covered', async () => {
    const time = Date.parse('2037-07-15T03:00:00Z');
    const [{ t }] = await query(
      `select ${dialect.getDateStringSQL('created_at', 'second', 'America/New_York')} as t
       from (select ${time} as created_at)`,
    );

    expect(t).toBe('2037-07-14T23:00:00Z');
  });

  test('reject an unknown timezone', () => {
    expect(() => dialect.getDateSQL('t', 'day', "UTC'; drop table user; --")).toThrow(RangeError);
  });
});

describe('filters', () => {
  test('LIKE is case-sensitive and ILIKE is not', async () => {
    expect(await getPaths('url_path like {{value}}', { value: '/docs%' })).toEqual([
      '/docs/api_v1',
      '/docs/apixv1',
    ]);
    expect(await getPaths('url_path ilike {{value}}', { value: '/docs%' })).toHaveLength(3);
    expect(await getPaths('url_path not ilike {{value}}', { value: '%DOCS%' })).toEqual(['/']);
  });

  test('wildcards can be escaped', async () => {
    const value = '%api\\_v%';

    expect(await getPaths('url_path like {{value}}', { value })).toEqual(['/docs/api_v1']);
    expect(await getPaths('url_path ilike {{value}}', { value })).toEqual(['/docs/api_v1']);
    expect(likeToGlob('a*b?[c]\\%_%')).toBe('a[*]b[?][[]c]%?*');
  });

  test('lists', async () => {
    const value = ['/', "/it's", '/Docs'];

    expect(await getPaths('url_path = ANY({{value}})', { value })).toEqual(['/', '/Docs']);
    expect(await getPaths('url_path != ALL({{value}})', { value })).toHaveLength(2);
    expect(await getPaths('url_path = any({{value}})', { value: [] })).toEqual([]);
  });

  test('regular expressions', async () => {
    const data = {
      value: '^/docs/api.v\\d$',
      startDate: new Date('2026-03-01T00:00:00Z'),
      endDate: new Date('2026-03-03T00:00:00Z'),
    };

    expect(await getPaths('website_event.url_path ~* {{value}}', data)).toHaveLength(2);
    expect(await getPaths('website_event.url_path !~* {{value}}', data)).toEqual(['/', '/Docs']);
    expect(
      await getPaths(`coalesce(website_event.event_name, '') !~* {{value}}`, {
        ...data,
        value: 'SIGN',
      }),
    ).toHaveLength(3);
  });

  test('regular expression candidates are read in pages', async () => {
    const websiteId = '00000000-0000-4000-8000-0000000000bb';
    const paths = Array.from(
      { length: 30 },
      (_, i) => `/${String(i).padStart(2, '0')}${'x'.repeat(400_000)}`,
    );

    for (const [index, path] of paths.entries()) {
      await db.execute({
        sql: `insert into website_event
          (event_id, website_id, session_id, visit_id, created_at, url_path)
          values (?, ?, 's', 'v', 1, ?)`,
        args: [`page${index}`, websiteId, path],
      });
    }

    const responses: number[] = [];
    const bound: number[] = [];
    const rows = await rawQuery(
      `select url_path from website_event
       where website_event.website_id = {{websiteId::uuid}} and website_event.url_path ~* {{value}}`,
      { websiteId, value: '^/[012]' },
      async (sql, params) => {
        const result = await run(sql, params);

        responses.push(result.reduce((size, row) => size + (row.value?.length ?? 0), 0));
        bound.push(...params.map(param => String(param).length));

        return result;
      },
    );

    expect(rows).toHaveLength(30);
    // libsql-server refuses responses over 10 MB and values over 5 MB.
    expect(Math.max(...responses)).toBeLessThan(5_000_000);
    expect(Math.max(...bound)).toBeLessThan(5_000_000);
    expect(responses.length).toBeGreaterThan(3);
  });

  test('a regular expression that backtracks forever is stopped', () => {
    expect(() => filterByRegex([`${'a'.repeat(50)}!`], '^(a+)+$')).toThrow(/timed out/);
  });

  test('values are bound, never inlined', () => {
    const { sql, params } = compileQuery(
      'select 1 where a = {{a}} and b = {{b::uuid}} and c = any({{c}}) and d = {{a}}',
      { a: "'; drop table user; --", b: undefined, c: ['x'] },
    );

    expect(sql).toBe(
      'select 1 where a = ? and b = ? and c in (select value from json_each(?)) and d = ?',
    );
    expect(params).toEqual(["'; drop table user; --", null, '["x"]', "'; drop table user; --"]);
  });
});

describe('PostgreSQL syntax', () => {
  test('aggregates', async () => {
    const [row] = await query(
      `select
        min(created_at) as "firstAt",
        bool_or(event_name is not null) as "hasEvents",
        mode() within group (order by event_name) as "name",
        array_agg(url_path order by url_path asc) as "paths",
        extract(epoch from (max(created_at) - min(created_at))) as "seconds"
      from website_event where website_id = {{websiteId::uuid}}`,
      { websiteId: WEBSITE_ID },
    );

    expect(row).toEqual({
      firstAt: new Date(events[0].at),
      hasEvents: true,
      name: 'signup',
      paths: ['/', '/Docs', '/docs/api_v1', '/docs/apixv1'],
      seconds: 25 * 3600,
    });
  });

  test("regexp_replace strips a www prefix like '^www.' does", async () => {
    const rows = await query(
      `select regexp_replace(referrer_domain, '^www.', '') as domain
       from website_event where referrer_domain is not null order by created_at`,
    );

    // The dot matches any character, so www2 loses its digit as well.
    expect(rows.map(({ domain }) => domain)).toEqual([
      'example.com',
      '.example.com',
      'example.com',
    ]);
  });

  test('select distinct on returns the first row of each group', async () => {
    const rows = await query(
      `select x.url_path from (
        select distinct on (visit_id) visit_id, url_path
        from website_event
        order by visit_id, created_at desc
      ) x`,
    );

    expect(rows).toEqual([{ url_path: '/docs/apixv1' }]);
  });

  test('array elements are text, and invalid JSON has none', async () => {
    const rows = await query(
      `select array_item.value from (select {{list}} as list union all select 'oops') t
       cross join lateral jsonb_array_elements_text(t.list::jsonb) as array_item(value)`,
      { list: '["a", 2, true]' },
    );

    expect(rows.map(row => Object.values(row)[0])).toEqual(['a', '2', 'true']);
  });
});

test('percentiles interpolate like percentile_cont', async () => {
  const [row] = await query(
    `select ${getPercentileSQL(0.5)} as p50, ${getPercentileSQL(0.75)} as p75, ${getPercentileSQL(0.95)} as p95
     from (
       select ${getRankColumnsSQL('v')}
       from (select 10 as v union all select 20 union all select 40 union all select 80 union all select null)
     )`,
  );

  expect(row.p50).toBeCloseTo(30);
  expect(row.p75).toBeCloseTo(50);
  expect(row.p95).toBeCloseTo(74);
});

describe('connection', () => {
  test('a joined subquery is looked up through an index', async () => {
    const { sql, params } = compileQuery(
      `select count(*) from website_event
       join (select distinct session_id from website_event where website_id = {{websiteId}}) cohort
         on cohort.session_id = website_event.session_id
       where website_event.website_id = {{websiteId}}`,
      { websiteId: WEBSITE_ID },
    );
    const plan = await run(`explain query plan ${sql}`, params);

    expect(plan.map(({ detail }) => detail).join('\n')).toMatch(/SEARCH cohort USING AUTOMATIC/);
  });

  test('transactions wait for each other and duplicates are P2002', async () => {
    const client = new PrismaClient({ adapter: createAdapter(url) });
    const key = 'counter';

    await client.appSetting.create({ data: { key, value: '0' } });
    await Promise.all(
      Array.from({ length: 20 }, () =>
        client.$transaction(async tx => {
          const { value } = await tx.appSetting.findUnique({ where: { key } });
          await tx.appSetting.update({ where: { key }, data: { value: String(+value + 1) } });
        }),
      ),
    );

    expect((await client.appSetting.findUnique({ where: { key } })).value).toBe('20');
    await expect(client.appSetting.create({ data: { key, value: '' } })).rejects.toMatchObject({
      code: 'P2002',
    });
    await client.$disconnect();
  });

  test('error codes missing from remote errors are restored', async () => {
    const error: any = new Error('SQLITE_CONSTRAINT: SQLite error: UNIQUE constraint failed: a.b');
    const client = restoreErrorCodes({ execute: vi.fn().mockRejectedValue(error) });

    await expect(client.execute('')).rejects.toMatchObject({ rawCode: 2067 });
  });

  test('a stalled write fails, is logged and lets the next one through', async () => {
    const received: string[] = [];
    const result = {
      cols: [],
      rows: [],
      affected_row_count: 1,
      last_insert_rowid: null,
    };
    const server = http.createServer((request, response) => {
      let body = '';

      request.on('data', chunk => {
        body += chunk;
      });
      request.on('end', () => {
        const { requests } = JSON.parse(body);
        const reply = JSON.stringify({
          baton: null,
          base_url: null,
          results: requests.map(({ type }: any) => ({ type: 'ok', response: { type, result } })),
        });

        received.push(requests[0].stmt.args[0].value);

        // The first write gets no answer, and the second one half of it.
        if (received.length === 1) return;

        response.writeHead(200, { 'content-type': 'application/json' });

        if (received.length === 2) response.write(reply.slice(0, 20));
        else response.end(reply);
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    const { port } = server.address() as AddressInfo;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = await createAdapter(`http://127.0.0.1:${port}`, 200).connect();
    const write = (value: string) =>
      adapter.executeRaw({
        sql: 'insert into a values (?)',
        args: [value],
        argTypes: [{ scalarType: 'string', arity: 'scalar' }],
      });
    const results = await Promise.race([
      Promise.allSettled(['a', 'b', 'c'].map(write)),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('The write queue is stuck')), 3000);
      }),
    ]).finally(() => {
      server.closeAllConnections();
      server.close();
    });

    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'fulfilled']);
    expect((results[0] as PromiseRejectedResult).reason.message).toMatch(
      /may still have been saved/,
    );
    expect(log).toHaveBeenCalledTimes(2);
    // Neither was sent again, because it is unknown whether they were saved.
    expect(received).toEqual(['a', 'b', 'c']);
    log.mockRestore();
    await adapter.dispose();
  });

  test('only reads are spread over the readers', async () => {
    const adapter = () => ({ queryRaw: vi.fn(async () => ({})), executeRaw: vi.fn() }) as any;
    const writer = adapter();
    const readers = [adapter(), adapter()];
    const { queryRaw } = splitReads(writer, readers);
    const send = (sql: string) => queryRaw({ sql, args: [], argTypes: [] });

    await Promise.all([send('SELECT 1'), send(' with a as (select 1) select * from a')]);
    await send('INSERT INTO a VALUES (1) RETURNING id');

    expect(readers.map(({ queryRaw }) => queryRaw.mock.calls.length)).toEqual([1, 1]);
    expect(writer.queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe('migrations', () => {
  test('are applied once', async () => {
    expect(await migrate(db)).toEqual([]);
    expect(await query(`select username, role from "user"`)).toEqual([
      { username: 'admin', role: 'admin' },
    ]);
  });

  test('a failing migration leaves nothing behind', async () => {
    const broken = {
      name: '99_broken',
      sql: 'CREATE TABLE a (b TEXT);\nINSERT INTO nope VALUES (1);',
    };

    await expect(migrate(db, [...readMigrations(), broken])).rejects.toThrow('99_broken');
    expect(await query(`select name from sqlite_master where name = 'a'`)).toEqual([]);
  });

  // The comparison with the schema below cannot see this, because it has to ignore the defaults.
  test('dates default to integer epoch milliseconds', async () => {
    const columns = await query(
      `select m.name || '.' || c.name as name, c.dflt_value as value
       from sqlite_master m join pragma_table_info(m.name) c
       where m.type = 'table' and m.name != '_prisma_migrations'
         and c.type = 'DATETIME' and c.dflt_value is not null`,
    );

    expect(columns.length).toBeGreaterThan(15);

    for (const { name, value } of columns) {
      const [row] = await query(`select typeof(v) as type, v from (select ${value} as v)`);

      expect(row, name).toEqual({ type: 'integer', v: expect.any(Number) });
      expect(Math.abs(row.v - Date.now()), name).toBeLessThan(10_000);
    }
  });

  test('match prisma/schema.prisma', () => {
    // Exits with an error and prints the missing SQL when they differ.
    execFileSync(process.execPath, ['scripts/sqlite/diff.js'], { stdio: 'pipe' });
  }, 60_000);
});
