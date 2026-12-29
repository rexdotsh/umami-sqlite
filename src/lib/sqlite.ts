/**
 * SQLite / libSQL (Turso) dialect for the relational queries.
 *
 * Queries are written once, in PostgreSQL. This module makes them run on SQLite:
 *  - `dialect` replaces the date helpers of lib/prisma.ts.
 *  - `compileQuery` rewrites PostgreSQL syntax that has a one-to-one SQLite equivalent.
 *  - Queries that need a different shape have their own `[SQLITE]` branch in `runQuery`.
 *
 * Dates are stored as integer epoch milliseconds. SQL is limited to what a Turso server accepts:
 * no custom functions, no optional extensions and no ORDER BY inside aggregates.
 */
import { runInNewContext } from 'node:vm';
import type { Client, Config } from '@libsql/client';
import type { PrismaClient } from '@/generated/prisma-sqlite/client/client';
import nativeTypes from '@/generated/prisma-sqlite/native-types.json';

type AdapterFactory = Extract<
  ConstructorParameters<typeof PrismaClient>[0],
  { adapter: any }
>['adapter'];
type Adapter = Awaited<ReturnType<AdapterFactory['connect']>>;

export type RunQuery = (sql: string, params: any[]) => Promise<Record<string, any>[]>;

const READ_CONNECTIONS = 10;
const BUSY_TIMEOUT = 5000;
const REGEX_TIMEOUT = 1000;
// An overloaded libsql-server can pause writes for 20 seconds while it compacts its log, so an answer
// is only considered lost well after that.
const WRITE_TIMEOUT = 60_000;
// Transactions queue like other writes, instead of failing when they have not started in 2 seconds.
// Once started, they get as long as deleting a website does, because deleting a user has already
// removed the events by then.
export const TRANSACTION_OPTIONS = { maxWait: 2 ** 31 - 1, timeout: 30_000 };
// libsql-server refuses responses over 10 MB and single values over 5 MB.
const PAGE_BYTES = 4_000_000;
const DELETE_BATCH = 10_000;

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

/**
 * Prisma's libSQL adapter runs one query at a time. That is right for a local file, but against a
 * remote database every query would wait for the round trips of the ones before it, so remote
 * databases get extra connections for reading.
 */
export function createAdapter(url: string, writeTimeout = WRITE_TIMEOUT): AdapterFactory {
  const config: Config = {
    url,
    authToken: process.env.DATABASE_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN,
    timeout: BUSY_TIMEOUT,
  };

  return {
    provider: 'sqlite',
    adapterName: '@prisma/adapter-libsql',
    async connect() {
      // Loaded on demand because it includes a native module PostgreSQL installs do not need.
      const { PrismaLibSql } = await import('@prisma/adapter-libsql');

      class LibSqlFactory extends PrismaLibSql {
        createClient(config: Config): Client {
          const client = restoreErrorCodes(super.createClient(config));
          const transaction = client.transaction.bind(client);

          // Transactions here always write. Taking the write lock up front makes concurrent ones
          // wait for each other instead of failing when they upgrade from a read lock.
          client.transaction = async () => restoreErrorCodes(await transaction('write'));

          return client;
        }
      }

      const options = { timestampFormat: 'unixepoch-ms' } as const;
      const factory = new LibSqlFactory(config, options);

      if (url.startsWith('file:')) {
        return factory.connect();
      }

      return splitReads(
        await new LibSqlFactory(
          { ...config, fetch: createWriteFetch(writeTimeout) },
          options,
        ).connect(),
        await Promise.all(Array.from({ length: READ_CONNECTIONS }, () => factory.connect())),
      );
    },
  };
}

/**
 * All writes wait for the one before them, so one that never gets an answer would block the rest.
 * The deadline covers the response body as well. A late write is not sent again, because the
 * database may have saved it.
 */
function createWriteFetch(timeout: number) {
  return async (request: Request) => {
    const signal = AbortSignal.timeout(timeout);

    try {
      const response = await fetch(request, { signal });

      return new Response(await response.arrayBuffer(), response);
    } catch (e) {
      if (!signal.aborted) {
        throw e;
      }

      const error = new Error(
        `The database did not answer a write within ${timeout} ms. It may still have been saved.`,
        { cause: e },
      );

      // eslint-disable-next-line no-console
      console.error(error.message);
      throw error;
    }
  };
}

const ERROR_CODES: [RegExp, number][] = [
  [/UNIQUE constraint failed/, 2067],
  [/NOT NULL constraint failed/, 1299],
  [/FOREIGN KEY constraint failed/, 787],
  [/^SQLITE_BUSY/, 5],
];

/**
 * Remote databases report errors without SQLite's numeric code, which Prisma needs to tell them
 * apart (e.g. P2002 for a duplicate).
 */
export function restoreErrorCodes<T extends Pick<Client, 'execute'>>(target: T): T {
  const execute = target.execute.bind(target) as (...args: any[]) => Promise<any>;

  target.execute = (...args: any[]) =>
    execute(...args).catch(e => {
      e.rawCode ??= ERROR_CODES.find(([pattern]) => pattern.test(e.message))?.[1];
      throw e;
    });

  return target;
}

/**
 * Sends each read to the least busy reader and everything else to the writer.
 *
 * SQLite has a single write lock. Sending writes one at a time costs nothing on the server, while
 * concurrent ones wait for each other there and can fail with SQLITE_BUSY.
 */
export function splitReads(writer: Adapter, readers: Adapter[]): Adapter {
  const active = new Map(readers.map(reader => [reader, 0]));

  const read: Adapter['queryRaw'] = async query => {
    const reader = readers.reduce((a, b) => (active.get(b) < active.get(a) ? b : a));

    active.set(reader, active.get(reader) + 1);

    try {
      return await reader.queryRaw(query);
    } finally {
      active.set(reader, active.get(reader) - 1);
    }
  };

  return {
    provider: writer.provider,
    adapterName: writer.adapterName,
    // INSERT ... RETURNING also comes through queryRaw. No write starts with WITH.
    queryRaw: query =>
      /^\s*(select|with)\b/i.test(query.sql) ? read(query) : writer.queryRaw(query),
    executeRaw: query => writer.executeRaw(query),
    executeScript: script => writer.executeScript(script),
    startTransaction: isolationLevel => writer.startTransaction(isolationLevel),
    async dispose() {
      await Promise.all([writer, ...readers].map(adapter => adapter.dispose()));
    },
  };
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

const UUID_FIELDS = new Set(nativeTypes.uuid);
const JSON_FIELDS = new Set(nativeTypes.json);
const DECIMAL_SCALES: Record<string, number> = nativeTypes.decimal;

/** Does what the PostgreSQL column of the field does: lowercase UUIDs and round decimals. */
function normalizeValue(field: string, value: any) {
  if (typeof value === 'string' && UUID_FIELDS.has(field)) {
    return value.toLowerCase();
  }

  if (typeof value === 'number' && Object.hasOwn(DECIMAL_SCALES, field)) {
    // As in getStringValue, so that a number is shown and stored alike.
    return Number(value.toFixed(DECIMAL_SCALES[field]));
  }

  return value;
}

/** Normalizes the arguments of a Prisma operation. `{ id: { in: [...] } }` holds values of `id`. */
function normalizeArgs(args: any, field?: string): any {
  if (Array.isArray(args)) {
    return args.map(item => normalizeArgs(item, field));
  }

  if (
    args === null ||
    typeof args !== 'object' ||
    Object.getPrototypeOf(args) !== Object.prototype
  ) {
    return normalizeValue(field, args);
  }

  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      JSON_FIELDS.has(key) ? value : normalizeArgs(value, isFilter(key) ? field : key),
    ]),
  );
}

const isFilter = (key: string) => ['equals', 'in', 'notIn', 'not'].includes(key);

export function normalizeClient(client: PrismaClient) {
  return client.$extends({
    query: {
      $allModels: {
        $allOperations: ({ args, query }) => query(normalizeArgs(args)),
      },
    },
  });
}

// Children first
const WEBSITE_TABLES = [
  'session_replay_saved',
  'session_replay',
  'heatmap_event',
  'revenue',
  'error_event',
  'error_issue',
  'error_rate_limit',
  'event_data',
  'session_data',
  'session_link',
  'website_event',
  'session',
];

const IN_WEBSITES = 'website_id in (select value from json_each(?))';

const bindIds = (ids: string[]) => JSON.stringify(ids).toLowerCase();

/**
 * Deletes everything collected for the websites, as operations for a transaction.
 *
 * Prisma emulates relations, so `deleteMany` first reads the id of every event and session. That is
 * more than a libSQL server returns for a large website.
 */
export function deleteWebsiteData(client: any, websiteIds: string[]) {
  return WEBSITE_TABLES.map(table =>
    client.$executeRawUnsafe(`delete from ${table} where ${IN_WEBSITES}`, bindIds(websiteIds)),
  );
}

/**
 * Deletes most of it before that transaction, in batches that let other writes through in between.
 * Millions of index entries have to go, which takes a libSQL server half a minute for 200,000 events.
 * When this fails halfway the website still exists, and deleting it again continues.
 */
export async function purgeWebsiteData(client: any, websiteIds: string[]) {
  const batches = WEBSITE_TABLES.map(
    table => `select rowid from ${table} where ${IN_WEBSITES} limit ${DELETE_BATCH}`,
  );

  // Also event data whose own website_id is not that of its event.
  batches.unshift(
    `select event_data.rowid from website_event
     cross join event_data on event_data.website_event_id = website_event.event_id
     where website_event.${IN_WEBSITES} limit ${DELETE_BATCH}`,
  );

  for (const [index, batch] of batches.entries()) {
    const table = index === 0 ? 'event_data' : WEBSITE_TABLES[index - 1];
    let count = DELETE_BATCH;

    while (count === DELETE_BATCH) {
      count = await client.$executeRawUnsafe(
        `delete from ${table} where rowid in (${batch})`,
        bindIds(websiteIds),
      );
    }
  }
}

/** Splits rows into pages that a libSQL server accepts as one response. */
export function splitPages<T>(rows: T[], getSize: (row: T) => number): T[][] {
  const pages: T[][] = [];
  let size = Infinity;

  for (const row of rows) {
    size += getSize(row);

    if (size > PAGE_BYTES) {
      pages.push([]);
      size = getSize(row);
    }

    pages[pages.length - 1].push(row);
  }

  return pages;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const DAY = 86_400_000;
// Range of the timestamps that the collect endpoint accepts (32-bit seconds).
const EVENT_YEARS = Array.from({ length: 2038 - 1970 + 1 }, (_, index) => 1970 + index);
// Before standard time, offsets are constant.
const FIRST_OFFSET_YEAR = 1800;

interface OffsetPeriod {
  start: number;
  offset: number;
}

const offsetFormatters = new Map<string, (time: number) => number>();
const offsetPeriods = new Map<string, OffsetPeriod[]>();

function getOffsetFormatter(timezone: string) {
  const cached = offsetFormatters.get(timezone);

  if (cached) {
    return cached;
  }

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });

  const getOffset = (time: number) => {
    const parts: Record<string, number> = {};

    for (const { type, value } of formatter.formatToParts(time)) {
      parts[type] = Number(value);
    }

    return (
      Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
      time
    );
  };

  offsetFormatters.set(timezone, getOffset);

  return getOffset;
}

/** The UTC offsets a timezone uses in a year, the first one from the start of the year. */
function getYearPeriods(timezone: string, year: number): OffsetPeriod[] {
  const key = `${timezone} ${year}`;
  const cached = offsetPeriods.get(key);

  if (cached) {
    return cached;
  }

  const getOffset = getOffsetFormatter(timezone);
  let time = new Date(0).setUTCFullYear(year);

  if (year < FIRST_OFFSET_YEAR) {
    return [{ start: time, offset: getOffset(Date.UTC(FIRST_OFFSET_YEAR, 0, 1)) }];
  }

  const end = Date.UTC(year + 1, 0, 1);
  const periods = [{ start: time, offset: getOffset(time) }];

  // Weekly steps, because some offsets only last a few weeks (e.g. Ramadan in Morocco).
  for (; time < end; time += 7 * DAY) {
    const next = Math.min(time + 7 * DAY, end - 1000);
    let { offset } = periods[periods.length - 1];

    if (getOffset(next) !== offset) {
      let before = time;
      let after = next;

      while (after - before > 1000) {
        const middle = before + Math.floor((after - before) / 2000) * 1000;

        if (getOffset(middle) === offset) {
          before = middle;
        } else {
          after = middle;
        }
      }

      offset = getOffset(after);
      periods.push({ start: after, offset });
    }
  }

  offsetPeriods.set(key, periods);

  return periods;
}

/** The UTC offsets a timezone uses in the given years, in ascending order. */
export function getOffsetPeriods(timezone: string, years: number[]): OffsetPeriod[] {
  return years
    .flatMap(year => getYearPeriods(timezone, year))
    .filter(({ offset }, index, periods) => offset !== periods[index - 1]?.offset);
}

/**
 * Shifts an epoch-milliseconds column to the local time of a timezone.
 *
 * SQLite has no timezone database, so the offsets come from the runtime's (Intl) and are inlined as
 * a CASE. Each row gets the offset in effect at its own instant, which keeps buckets correct across
 * DST changes. The current period is tested first, so recent rows match right away.
 *
 * Dates in event and session data can be of any year, so those are looked up before the query runs
 * (see `resolveDateValues`).
 */
export function getLocalTimeSQL(
  field: string,
  timezone?: string,
  years?: number[],
  now = Date.now(),
): string {
  if (!timezone || timezone.toLowerCase() === 'utc') {
    return field;
  }

  if (!years && /\bdate_value$/.test(field)) {
    getOffsetFormatter(timezone); // Throws if the timezone does not exist.

    return `local_time(${field}, '${timezone}')`;
  }

  const periods = getOffsetPeriods(timezone, years ?? EVENT_YEARS);

  if (periods.length === 1) {
    return `(${field} + ${periods[0].offset})`;
  }

  const current = Math.max(
    periods.findLastIndex(({ start }) => start <= now),
    0,
  );
  const past = periods.slice(1, current + 1).reverse();
  const future = periods.slice(current + 1);
  const whens = past.map(({ start, offset }) => `when ${field} >= ${start} then ${offset}`);

  if (future.length) {
    const later = future
      .slice(1)
      .reverse()
      .map(({ start, offset }) => `when ${field} >= ${start} then ${offset}`);

    whens.unshift(
      `when ${field} >= ${future[0].start} then ${
        later.length ? `case ${later.join(' ')} else ${future[0].offset} end` : future[0].offset
      }`,
    );
  }

  return `(${field} + case ${whens.join(' ')} else ${periods[0].offset} end)`;
}

export function getFormattedDateSQL(field: string, format: string, timezone?: string) {
  return `strftime('${format}', ${getLocalTimeSQL(field, timezone)} / 1000.0, 'unixepoch')`;
}

const DATE_FORMATS = {
  minute: '%Y-%m-%dT%H:%M:00Z',
  hour: '%Y-%m-%dT%H:00:00Z',
  day: '%Y-%m-%dT00:00:00Z',
  month: '%Y-%m-01T00:00:00Z',
  year: '%Y-01-01T00:00:00Z',
};

const INTERVALS = { second: 1000, minute: 60_000, hour: 3_600_000, day: DAY };

/** SQLite versions of the lib/prisma.ts helpers with the same name. */
export const dialect = {
  getAddIntervalQuery(field: string, interval: string) {
    const [amount, unit] = interval.split(' ');

    return `(${field} + ${Number(amount) * INTERVALS[unit.replace(/s$/, '')]})`;
  },

  // Both fields are results of getDateSQL.
  getDayDiffQuery(field1: string, field2: string) {
    return `cast(julianday(${field1}) - julianday(${field2}) as integer)`;
  },

  getCastColumnQuery(field: string, type: string) {
    return `cast(${field} as ${type === 'float' ? 'real' : type})`;
  },

  getDateSQL(field: string, unit: string, timezone?: string) {
    return getFormattedDateSQL(field, DATE_FORMATS[unit], timezone);
  },

  getDateStringSQL(field: string, _unit?: string, timezone?: string) {
    return getFormattedDateSQL(field, '%Y-%m-%dT%H:%M:%SZ', timezone);
  },

  getDateWeeklySQL(field: string, timezone?: string) {
    return getFormattedDateSQL(field, '%w:%H', timezone);
  },
};

// ---------------------------------------------------------------------------
// Percentiles
// ---------------------------------------------------------------------------

/** Columns that `getPercentileSQL` needs: the value, its rank and the number of ranked values. */
export function getRankColumnsSQL(field: string, partitionBy?: string) {
  const partition = partitionBy ? `partition by ${partitionBy}` : '';

  return `${field} as value,
        row_number() over (${partition} order by ${field} nulls last) - 1 as value_rank,
        count(${field}) over (${partition}) as value_count`;
}

/** `percentile_cont`: interpolates between the two values closest to the percentile. */
export function getPercentileSQL(percentile: number) {
  return `sum(value * max(0, 1 - abs(value_rank - ${percentile} * (value_count - 1))))`;
}

// ---------------------------------------------------------------------------
// Query compiler
// ---------------------------------------------------------------------------

interface CompiledQuery {
  sql: string;
  params: any[];
  /** Result columns holding JSON, with how to turn the parsed value into the PostgreSQL result. */
  decoders: Record<string, (value: any) => any>;
}

const PLACEHOLDER = String.raw`\{\{\s*\w+(?:::\w+)?\s*\}\}`;
const STRING = "'(?:[^']|'')*'";

/** Finds `prefix ... )` with balanced parentheses and replaces it, given the text in between. */
function replaceCall(sql: string, prefix: RegExp, replacer: (body: string) => string): string {
  const match = prefix.exec(sql);

  if (!match) {
    return sql;
  }

  const start = match.index + match[0].length;
  let end = start;

  for (let depth = 1, quoted = false; end < sql.length; end++) {
    const char = sql[end];

    if (char === "'") quoted = !quoted;
    else if (!quoted && char === '(') depth++;
    else if (!quoted && char === ')' && --depth === 0) break;
  }

  return (
    sql.slice(0, match.index) +
    replacer(sql.slice(start, end)) +
    replaceCall(sql.slice(end + 1), prefix, replacer)
  );
}

/** SQLite's LIKE ignores case, so case-sensitive patterns have to use GLOB. */
export function likeToGlob(pattern: string) {
  return pattern.replace(/\\(.)|([\s\S])/g, (_, escaped, char) => {
    if (char === '%') return '*';
    if (char === '_') return '?';

    const literal = escaped ?? char;

    return '*?['.includes(literal) ? `[${literal}]` : literal;
  });
}

const withType = (placeholder: string, type: string) =>
  placeholder.replace(/(?:::\w+)?\s*\}\}$/, `::${type}}}`);

const inList = (placeholder: string, type = 'json') =>
  `in (select value from json_each(${withType(placeholder, type)}))`;

function translate(sql: string, data: Record<string, any>, decoders: CompiledQuery['decoders']) {
  const regex = (pattern: string) => new RegExp(pattern, 'gi');

  // First row per key
  sql = replaceCall(sql, /\(\s*select distinct on /i, body => `(${getFirstRowSQL(body)})`);

  // Aggregates
  sql = sql.replace(
    /array_agg\(\s*([\s\S]*?)\s*order by ([\w.]+) asc\s*\) as "(\w+)"/gi,
    (_, value, key, alias) => {
      // Aggregates cannot be ordered, so each value carries its sort key.
      decoders[alias] = (rows: [string, any][]) =>
        rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, item]) => item);

      return `json_group_array(json_array(${key}, ${value})) as "${alias}"`;
    },
  );
  sql = replaceCall(
    sql,
    /mode\(\) within group \(order by /i,
    field => `(
      select value from json_each(json_group_array(${field}))
      where value is not null
      group by value
      order by count(*) desc, value
      limit 1
    )`,
  );
  sql = sql.replace(/\bbool_or\(/gi, 'max(');

  // JSON arrays
  sql = replaceCall(
    sql,
    /cross join lateral jsonb_array_elements_text\(/i,
    body => `cross join ${getJsonEachSQL(body)}`,
  );
  sql = replaceCall(sql, /jsonb_array_elements_text\(/i, getJsonEachSQL);
  sql = sql.replace(/\barray_item\(value\)/g, 'array_item').replace(
    /\barray_item\.value\b/g,
    // Booleans become 0 and 1, but their type is the text PostgreSQL returns.
    `(case when array_item.type in ('true', 'false') then array_item.type else cast(array_item.value as text) end)`,
  );

  // Lists
  sql = sql
    .replace(regex(String.raw`= any\(string_to_array\((${PLACEHOLDER}), ','\)\)`), (_, param) =>
      inList(param, 'split'),
    )
    .replace(regex(String.raw`!= all\((${PLACEHOLDER})\)`), (_, param) => `not ${inList(param)}`)
    .replace(regex(String.raw`= any\((${PLACEHOLDER})(::uuid\[\])?\)`), (_, param, uuids) =>
      inList(param, uuids ? 'uuids' : 'json'),
    );

  // Pattern matching
  sql = sql
    .replace(regex(String.raw`\blike\s+(${PLACEHOLDER}|${STRING})`), (_, pattern) =>
      pattern.startsWith('{{')
        ? `glob ${withType(pattern, 'glob')}`
        : `glob '${likeToGlob(pattern.slice(1, -1))}'`,
    )
    .replace(
      regex(String.raw`\bilike\s+(${PLACEHOLDER}|${STRING})`),
      String.raw`like $1 escape '\'`,
    )
    .replace(
      /regexp_replace\(([\w.]+), '\^www\.', ''\)/gi,
      `(case when $1 glob 'www?*' then substr($1, 5) else $1 end)`,
    );

  // Dates
  sql = sql
    .replace(
      /\(([\w.]+) at time zone (?:'([^']+)'|\{\{timezone\}\})\)::date/gi,
      (_, field, timezone) =>
        getFormattedDateSQL(field, '%Y-%m-%d', timezone ?? String(data.timezone)),
    )
    .replace(/to_char\(([\w.]+) at time zone 'UTC', 'YYYY-MM-DD'\)/gi, (_, field) =>
      getFormattedDateSQL(field, '%Y-%m-%d'),
    )
    .replace(/date_trunc\('minute', now\(\)\)/gi, '(unixepoch() / 60 * 60000)')
    .replace(/\bnow\(\)/gi, `cast(unixepoch('subsec') * 1000 as integer)`);
  sql = replaceCall(sql, /extract\(epoch from /i, body => `((${body}) / 1000.0)`);

  // Query plans
  sql = replaceJoinedSubqueries(sql);
  for (const [, name] of [...sql.matchAll(/\b(\w+) as \(\s*select\b/gi)]) {
    if (new RegExp(`\\bjoin ${name}\\b`, 'i').test(sql)) {
      sql = replaceCall(
        sql,
        new RegExp(`\\b${name} as \\((?=\\s*select\\b)`, 'i'),
        body => `${name} as (${isComputed(body) ? getIndexedSubquerySQL(body) : body})`,
      );
    }
  }
  // Without statistics website_id looks selective, and its index wins over looking up a single
  // event. The unary plus excludes the column from index selection.
  sql = sql.replace(
    /(\b\w+\.)(website_event_id = \w+\.event_id\s+and )\1website_id\b/gi,
    '$1$2+$1website_id',
  );

  // Functions and casts
  sql = replaceCall(sql, /\bposition\(/i, body => {
    const [, search, field] = /^(.+?) in ([\s\S]+)$/i.exec(body);

    return `instr(${field}, ${search})`;
  });

  return sql
    .replace(/\bjson_build_object\(/gi, 'json_object(')
    .replace(/\bleast\(/gi, 'min(')
    .replace(/\bleft\((\w+), (\d+)\)/gi, 'substr($1, 1, $2)')
    .replace(/(?<!\{\{\s*\w+)::(?:uuid|text|bigint|int)\b/gi, '');
}

/** Other subqueries are merged into the outer query and use the indexes of their table. */
const isComputed = (body: string) => /\bselect distinct\b|\bgroup by\b|\bover \(/i.test(body);

/**
 * The planner has no statistics (libSQL servers refuse ANALYZE) and expects a subquery filtered by
 * website to return a row or two. It then rescans the result for every row it is joined to, which is
 * quadratic, instead of building an automatic index. Each json_each here returns one row but counts
 * as 25, which outweighs what the filters take off the estimate. LIMIT keeps the subquery from being
 * merged into the outer query.
 */
function getIndexedSubquerySQL(body: string) {
  return `select computed.* from (${body}) computed${" cross join json_each('[0]')".repeat(5)} limit -1`;
}

/** CROSS JOIN keeps the written order, so the subquery is the side that gets looked up. */
function replaceJoinedSubqueries(sql: string): string {
  return replaceCall(sql, /(?<!left\s+)\b(?:inner\s+)?join\s*\((?=\s*select\b)/i, body => {
    const subquery = replaceJoinedSubqueries(body);

    return `cross join (${isComputed(body) ? getIndexedSubquerySQL(subquery) : subquery})`;
  });
}

// `(key) columns from ... order by key, order`
function getFirstRowSQL(body: string) {
  const [, key, columns, source, orderBy] =
    /^\((\w+)\)\s*([\s\S]+?)\s*\b(from\b[\s\S]+)\border by \w+, ([\s\S]+)$/i.exec(body);

  return `
    select ${columns}
    from (
      select ${columns}, row_number() over (partition by ${key} order by ${orderBy}) as row_num
      ${source}
    ) ranked
    where row_num = 1`;
}

// Invalid JSON has no elements. PostgreSQL never evaluates it because of the data type condition.
function getJsonEachSQL(body: string) {
  const field = body.replace(/::jsonb$/i, '');

  return `json_each(case when json_valid(${field}) then ${field} else '[]' end)`;
}

const BINDINGS: Record<string, (value: any) => any> = {
  json: value => JSON.stringify(value ?? []),
  uuid: value => value?.toLowerCase() ?? null,
  uuids: value => JSON.stringify(value ?? []).toLowerCase(),
  split: value => JSON.stringify(String(value ?? '').split(',')),
  glob: value => likeToGlob(String(value)),
  date: value => String(value).slice(0, 10),
};

function bindValue(name: string, value: any, type?: string) {
  if (type in BINDINGS) {
    return BINDINGS[type](value);
  }

  if (value instanceof Date) {
    return value.getTime();
  }

  return normalizeValue(name, value) ?? null;
}

/** Turns a `{{param}}` query for PostgreSQL into SQL and positional parameters for SQLite. */
export function compileQuery(sql: string, data: Record<string, any>): CompiledQuery {
  const decoders: CompiledQuery['decoders'] = {};
  const params: any[] = [];

  const query = translate(sql, data, decoders).replace(
    /\{\{\s*(\w+)(?:::(\w+))?\s*\}\}/g,
    (_, name, type) => {
      params.push(bindValue(name, data[name], type));

      return '?';
    },
  );

  return { sql: query, params, decoders };
}

// ---------------------------------------------------------------------------
// Regular expressions
// ---------------------------------------------------------------------------

const REGEX_FILTER = /(coalesce\(([\w.]+), ''\)|[\w.]+) (!?)~\* \{\{\s*(\w+)\s*\}\}/g;

const REGEX_TABLES = { website_event: 'website_event', session: 'session', h: 'heatmap_event' };

/** Case-insensitive match, stopped if the pattern backtracks for too long. */
export function filterByRegex(values: string[], pattern: string): string[] {
  return JSON.parse(
    runInNewContext(
      `const regex = new RegExp(pattern, 'i');
       JSON.stringify(JSON.parse(values).filter(value => regex.test(value)));`,
      { values: JSON.stringify(values), pattern },
      { timeout: REGEX_TIMEOUT },
    ),
  );
}

/**
 * Turso has no regular expressions on every plan and no custom functions, so regex filters are
 * resolved first: the distinct values of the column are matched here, and the query then filters on
 * the matching ones. Values are read in pages, and the matches of each page are one parameter.
 */
async function resolveRegexFilters(sql: string, data: Record<string, any>, run: RunQuery) {
  const pages: Record<string, string[][]> = {};

  for (const [, field, column = field, , name] of sql.matchAll(REGEX_FILTER)) {
    pages[name] ??= await getRegexMatches(column, name, data, run);
  }

  const matches = Object.entries(pages).flatMap(([name, values]) =>
    values.map((page, index) => [`${name}_matches_${index}`, page]),
  );

  return {
    sql: sql.replace(REGEX_FILTER, (_, field, _column, negated, name) => {
      const lists = pages[name].map(
        (_, index) => `select value from json_each({{${name}_matches_${index}::json}})`,
      );

      return `${field} ${negated ? 'not ' : ''}in (${lists.join(' union all ')})`;
    }),
    data: { ...data, ...Object.fromEntries(matches) },
  };
}

async function getRegexMatches(
  field: string,
  name: string,
  data: Record<string, any>,
  run: RunQuery,
) {
  const [column, alias] = field.split('.').reverse();
  const cohort = name.startsWith('cohort_') ? 'cohort_' : '';
  const range =
    data[`${cohort}startDate`] && data[`${cohort}endDate`]
      ? `and created_at between {{${cohort}startDate}} and {{${cohort}endDate}}`
      : '';
  const keyName = name.replace('_val_', '_key_');

  const query = alias
    ? `select distinct ${column} as value from ${REGEX_TABLES[alias]}
       where website_id = {{websiteId}} and ${column} > {{after}}
         ${alias === 'session' ? '' : range}`
    : ['event_data', 'session_data']
        .map(
          table => `select ${column} as value from ${table}
            where website_id = {{websiteId}} and data_key = {{${keyName}}} and ${column} > {{after}}`,
        )
        .join(' union ');

  // As many values as fit in a page, counting 50 bytes for what the response adds to each.
  const pageQuery = `
    select value, total from (
      select value,
        count(*) over () as total,
        sum(length(cast(value as blob)) + 50) over (order by value) as size
      from (${query})
    )
    where size <= ${PAGE_BYTES}
    order by value`;

  const matches = [filterByRegex([''], data[name])];

  for (let after = '', more = true; more; ) {
    const { sql, params } = compileQuery(pageQuery, { ...data, after });
    const rows = await run(sql, params);
    const values = rows.map(({ value }) => value);

    matches.push(filterByRegex(values, data[name]));
    after = values[values.length - 1];
    more = rows.length > 0 && rows[0].total > rows.length;
  }

  return matches.filter((page, index) => index === 0 || page.length);
}

/** Inlines the timezone offsets for the years that occur in the event or session data. */
async function resolveDateValues(sql: string, data: Record<string, any>, run: RunQuery) {
  if (!LOCAL_TIME.test(sql)) {
    return sql;
  }

  // Every query limits event data to its date range, and session data to nothing.
  const ranges = {
    event_data:
      data.startDate && data.endDate ? 'and created_at between {{startDate}} and {{endDate}}' : '',
    session_data: '',
  };
  const { sql: yearQuery, params } = compileQuery(
    [...new Set(sql.match(/\b(?:event|session)_data\b/g))]
      .map(
        table => `select distinct
            cast(strftime('%Y', date_value / 1000.0, 'unixepoch') as integer) as year
          from ${table}
          where website_id = {{websiteId::uuid}} and date_value is not null ${ranges[table]}`,
      )
      .join(' union ')
      .concat(' order by year'),
    data,
  );
  const years = (await run(yearQuery, params)).map(({ year }) => Number(year));

  return sql.replace(new RegExp(LOCAL_TIME, 'g'), (_, field, timezone) =>
    years.length ? getLocalTimeSQL(field, timezone, years) : field,
  );
}

const LOCAL_TIME = /\blocal_time\(([\w.]+), '([^']+)'\)/;

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

const DATE_COLUMN = /(At|Date|Seen)$/;
const BOOLEAN_COLUMN = /^has[A-Z]/;

/** Expressions have no column type in SQLite, so dates and booleans are recognized by name. */
function decodeRow(row: Record<string, any>, decoders: CompiledQuery['decoders']) {
  for (const key of Object.keys(row)) {
    const value = row[key];

    if (key in decoders && typeof value === 'string') {
      row[key] = decoders[key](JSON.parse(value));
    } else if (typeof value === 'number' && DATE_COLUMN.test(key)) {
      row[key] = new Date(value);
    } else if (typeof value === 'number' && BOOLEAN_COLUMN.test(key)) {
      row[key] = value !== 0;
    }
  }

  return row;
}

export async function rawQuery(sql: string, data: Record<string, any>, run: RunQuery) {
  const resolved = await resolveRegexFilters(sql, data, run);
  const { sql: query, params, decoders } = compileQuery(resolved.sql, resolved.data);
  const rows = await run(await resolveDateValues(query, data, run), params);

  return rows.map(row => decodeRow(row, decoders));
}
