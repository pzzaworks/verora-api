import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { EnvironmentVariables } from '../config/env.validation.js';
import type { MetadataService } from '../metadata/metadata.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AgentsService } from './agents.service.js';

const BASE_URL = 'https://api.verora.test';
const AGENT_ID = `0x${'a'.repeat(64)}`;
const OLD_DOCUMENT = '1'.repeat(64);
const NEW_DOCUMENT = '2'.repeat(64);

interface AgentRow {
  id: string;
  metadataUri: string;
  metadata: unknown;
  metadataFetchedAt: Date | null;
}

interface AgentWrite {
  where: { id: string; metadataUri?: string };
  data: Partial<AgentRow>;
}

/** One agent row; writes apply only when every `where` field matches, like the database */
function createService(row: AgentRow, onFetch: () => void) {
  const matches = (where: AgentWrite['where']) =>
    where.id === row.id &&
    (where.metadataUri === undefined || where.metadataUri === row.metadataUri);
  const write = ({ where, data }: AgentWrite) => {
    if (!matches(where)) return 0;
    Object.assign(row, data);
    return 1;
  };
  const prisma = {
    agent: {
      findMany: vi.fn(() =>
        Promise.resolve([{ id: row.id, metadataUri: row.metadataUri, metadataAttempts: 0 }]),
      ),
      update: vi.fn((args: AgentWrite) => Promise.resolve(write(args))),
      updateMany: vi.fn((args: AgentWrite) => Promise.resolve({ count: write(args) })),
    },
  };
  const metadata = {
    localDocumentId: (uri: string) => uri.slice(`${BASE_URL}/metadata/`.length),
    getDocument: vi.fn((id: string) => {
      onFetch();
      return Promise.resolve({ name: id === OLD_DOCUMENT ? 'Old name' : 'New name' });
    }),
  };
  const values = new Map<keyof EnvironmentVariables, string | boolean>([
    ['PUBLIC_BASE_URL', BASE_URL],
    ['WORKERS_ENABLED', false],
    ['ALLOW_PRIVATE_AGENT_ENDPOINTS', false],
  ]);
  const config = {
    get: (key: keyof EnvironmentVariables) => values.get(key),
  } as unknown as ConfigService<EnvironmentVariables, true>;
  return new AgentsService(
    prisma as unknown as PrismaService,
    metadata as unknown as MetadataService,
    config,
  );
}

describe('AgentsService.resolvePendingMetadata', () => {
  it('stores resolved metadata', async () => {
    const row: AgentRow = {
      id: AGENT_ID,
      metadataUri: `${BASE_URL}/metadata/${OLD_DOCUMENT}`,
      metadata: null,
      metadataFetchedAt: null,
    };
    await createService(row, () => undefined).resolvePendingMetadata();
    expect(row.metadata).toEqual({ name: 'Old name' });
    expect(row.metadataFetchedAt).toBeInstanceOf(Date);
  });

  it('does not overwrite a metadata URI that changed while the old one was being fetched', async () => {
    const row: AgentRow = {
      id: AGENT_ID,
      metadataUri: `${BASE_URL}/metadata/${OLD_DOCUMENT}`,
      metadata: null,
      metadataFetchedAt: null,
    };
    // The indexer syncs updateMetadataURI mid-fetch: new URI, metadata reset for the worker to resolve
    const service = createService(row, () => {
      row.metadataUri = `${BASE_URL}/metadata/${NEW_DOCUMENT}`;
      row.metadata = null;
      row.metadataFetchedAt = null;
    });
    await service.resolvePendingMetadata();

    // Writing the old document with a fetch timestamp would leave the new URI unresolved for good
    expect(row.metadata).toBeNull();
    expect(row.metadataFetchedAt).toBeNull();
  });
});
