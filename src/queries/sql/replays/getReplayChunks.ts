import { gunzipSync } from 'node:zlib';
import clickhouse from '@/lib/clickhouse';
import { CLICKHOUSE, PRISMA, runQuery, SQLITE } from '@/lib/db';
import prisma from '@/lib/prisma';
import { splitPages } from '@/lib/sqlite';

const FUNCTION_NAME = 'getReplayChunks';

export interface ReplayChunk {
  sessionId: string;
  visitId: string;
  events: any[];
  chunkIndex: number;
  eventCount: number;
  startedAt: Date;
  endedAt: Date;
}

interface GetReplayChunksOptions {
  endAt?: Date;
  endChunkIndex?: number;
  ids?: string[];
}

export async function getReplayChunks(
  websiteId: string,
  visitId: string,
  options: GetReplayChunksOptions = {},
): Promise<ReplayChunk[]> {
  return runQuery({
    [PRISMA]: () => relationalQuery(websiteId, visitId, options),
    [SQLITE]: () => sqliteQuery(websiteId, visitId, options),
    [CLICKHOUSE]: () => clickhouseQuery(websiteId, visitId, options),
  });
}

// A long replay does not fit in one response of a libSQL server.
async function sqliteQuery(
  websiteId: string,
  visitId: string,
  options: GetReplayChunksOptions,
): Promise<ReplayChunk[]> {
  const chunks: { id: string; size: number }[] = await prisma.rawQuery(
    `
    select replay_id as id, length(events) as size
    from session_replay
    where website_id = {{websiteId::uuid}}
      and visit_id = {{visitId::uuid}}
    order by chunk_index, replay_id
    `,
    { websiteId, visitId },
    FUNCTION_NAME,
  );
  const pages = splitPages(chunks, ({ size }) => size).map(page =>
    relationalQuery(websiteId, visitId, { ...options, ids: page.map(({ id }) => id) }),
  );

  return (await Promise.all(pages)).flat();
}

async function relationalQuery(
  websiteId: string,
  visitId: string,
  { endAt, endChunkIndex, ids }: GetReplayChunksOptions,
): Promise<ReplayChunk[]> {
  const { rawQuery } = prisma;
  const endAtFilter = endAt
    ? `
      and started_at <= {{endAt}}
    `
    : '';
  const endChunkFilter =
    endChunkIndex !== undefined
      ? `
      and chunk_index <= {{endChunkIndex}}
    `
      : '';
  const idsFilter = ids
    ? `
      and replay_id = any({{ids}}::uuid[])
    `
    : '';

  const chunks: {
    sessionId: string;
    visitId: string;
    events: Buffer;
    chunkIndex: number;
    eventCount: number;
    startedAt: Date;
    endedAt: Date;
  }[] = await rawQuery(
    `
    select
      session_id as "sessionId",
      visit_id as "visitId",
      events,
      chunk_index as "chunkIndex",
      event_count as "eventCount",
      started_at as "startedAt",
      ended_at as "endedAt"
    from session_replay
    where website_id = {{websiteId::uuid}}
      and visit_id = {{visitId::uuid}}
      ${endAtFilter}
      ${endChunkFilter}
      ${idsFilter}
    order by chunk_index, replay_id
    `,
    { websiteId, visitId, endAt, endChunkIndex, ids },
    FUNCTION_NAME,
  );

  return chunks.map(chunk => ({
    ...chunk,
    events: JSON.parse(gunzipSync(Buffer.from(chunk.events)).toString('utf-8')),
  }));
}

async function clickhouseQuery(
  websiteId: string,
  visitId: string,
  { endAt, endChunkIndex }: GetReplayChunksOptions,
): Promise<ReplayChunk[]> {
  const { rawQuery } = clickhouse;
  const endAtFilter = endAt
    ? `
      and started_at <= {endAt:DateTime64}
    `
    : '';
  const endChunkFilter =
    endChunkIndex !== undefined
      ? `
      and chunk_index <= {endChunkIndex:UInt32}
    `
      : '';

  const results = await rawQuery<
    {
      sessionId: string;
      visitId: string;
      events: string;
      chunk_index: number;
      event_count: number;
      started_at: string;
      ended_at: string;
    }[]
  >(
    `
    select
      session_id as sessionId,
      visit_id as visitId,
      events,
      chunk_index,
      event_count,
      started_at,
      ended_at
    from session_replay
    prewhere website_id = {websiteId:UUID}
      and visit_id = {visitId:UUID}
      ${endAtFilter}
      ${endChunkFilter}
    order by chunk_index asc
    `,
    { websiteId, visitId, endAt, endChunkIndex },
    FUNCTION_NAME,
  );

  return results.map(row => ({
    sessionId: row.sessionId,
    visitId: row.visitId,
    events: JSON.parse(row.events),
    chunkIndex: row.chunk_index,
    eventCount: row.event_count,
    startedAt: new Date(row.started_at),
    endedAt: new Date(row.ended_at),
  }));
}
