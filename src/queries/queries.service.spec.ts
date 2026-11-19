import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { ListQueriesDto } from './dto/list-queries.dto.js';
import { QueriesService } from './queries.service.js';

describe('QueriesService.list', () => {
  it('pages in a total order, so queries sharing a block timestamp are never repeated or skipped', async () => {
    // createdAt is the block timestamp, shared by every query of a block. Postgres returns ties in
    // any order and may pick a different one per LIMIT/OFFSET, so the ID breaks them
    const findMany = vi.fn().mockResolvedValue([]);
    const service = new QueriesService({
      query: { findMany, count: vi.fn().mockResolvedValue(0) },
    } as unknown as PrismaService);

    const page = Object.assign(new ListQueriesDto(), { page: 3, limit: 10 });
    await service.list(page);

    expect(findMany.mock.calls[0]?.[0]).toMatchObject({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: 20,
      take: 10,
    });
  });
});
