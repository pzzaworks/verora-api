import type { ConfigService } from '@nestjs/config';
import {
  BaseError,
  decodeFunctionData,
  encodeErrorResult,
  verifyTypedData,
  type Hex,
  type TransactionRequest,
  type VerifyTypedDataParameters,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryConsumerAbi } from '../chain/abis.js';
import type { ChainService } from '../chain/chain.service.js';
import { safeFetch, type SafeFetchResult } from '../common/safe-fetch.js';
import type { EnvironmentVariables } from '../config/env.validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { responseDomain, responseMessage, responseTypes } from './agent-protocol.js';
import { OracleService } from './oracle.service.js';

vi.mock('../common/safe-fetch.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../common/safe-fetch.js')>();
  return { ...original, safeFetch: vi.fn() };
});

const WALL_NOW = new Date('2026-10-13T12:00:00Z');
// The latest block trails the wall clock (Sepolia: up to a block interval and its propagation)
const CHAIN_NOW = new Date(WALL_NOW.getTime() - 15_000);
const CHAIN_ID = 11155111;
const QUERY_CONSUMER: Hex = `0x${'2'.repeat(40)}`;
const AGENT_REGISTRY: Hex = `0x${'6'.repeat(40)}`;
const QUERY_ID: Hex = `0x${'1'.repeat(64)}`;
const AGENT_ID: Hex = `0x${'a'.repeat(64)}`;
const ENDPOINT = 'https://agent.example.com/query';
// Public Anvil development key, only used to sign test responses
const owner = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
);

const query = {
  id: QUERY_ID,
  requester: `0x${'3'.repeat(40)}`,
  queryType: 'plaintext',
  queryData: '0x68656c6c6f' as Hex,
  deadline: new Date(WALL_NOW.getTime() + 600_000),
};

interface DispatchUpdate {
  where: { queryId_agentId: { queryId: string; agentId: string } };
  data: { status?: string; lastError?: string | null };
}

async function signedAnswer(responseData: Hex): Promise<SafeFetchResult> {
  const signature = await owner.signTypedData({
    domain: responseDomain(CHAIN_ID, QUERY_CONSUMER),
    types: responseTypes,
    primaryType: 'Response',
    message: responseMessage(
      { queryId: query.id, queryType: query.queryType, queryData: query.queryData },
      AGENT_ID,
      responseData,
    ),
  });
  return {
    status: 200,
    contentType: 'application/json',
    body: Buffer.from(JSON.stringify({ responseData, signature })),
  };
}

function createService(options: {
  indexedAgent: { endpoint: string; owner: string } | null;
  callError?: Error;
}) {
  const findMany = vi
    .fn()
    .mockResolvedValue([{ queryId: QUERY_ID, agentId: AGENT_ID, attempts: 0, query }]);
  const update = vi.fn((_args: DispatchUpdate) => Promise.resolve({}));
  const readContract = vi.fn(({ functionName }: { functionName: string }) =>
    functionName === 'getAgent'
      ? Promise.resolve({ owner: owner.address, endpoint: ENDPOINT })
      : Promise.reject(new Error(`unexpected read ${functionName}`)),
  );
  const sendTransaction = vi.fn((_tx: TransactionRequest) =>
    Promise.resolve(`0x${'4'.repeat(64)}`),
  );
  const chain = {
    chain: { id: CHAIN_ID },
    addresses: { queryConsumer: QUERY_CONSUMER, agentRegistry: AGENT_REGISTRY },
    publicClient: {
      getBlock: () => Promise.resolve({ timestamp: BigInt(CHAIN_NOW.getTime() / 1000) }),
      readContract,
      verifyTypedData: (parameters: VerifyTypedDataParameters) => verifyTypedData(parameters),
      call: options.callError
        ? vi.fn().mockRejectedValue(options.callError)
        : vi.fn().mockResolvedValue({}),
      estimateGas: vi.fn().mockResolvedValue(100_000n),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: 'success' }),
    },
    oracleWallet: { account: { address: `0x${'5'.repeat(40)}` }, sendTransaction },
  };
  const prisma = {
    queryDispatch: { findMany, update },
    agent: { findUnique: vi.fn().mockResolvedValue(options.indexedAgent) },
  };
  const config = { get: () => false } as unknown as ConfigService<EnvironmentVariables, true>;
  const service = new OracleService(
    prisma as unknown as PrismaService,
    chain as unknown as ChainService,
    config,
  );
  return { service, findMany, update, readContract, sendTransaction };
}

function revert(errorName: 'QueryNotPending' | 'AlreadyResponded'): BaseError {
  const data =
    errorName === 'QueryNotPending'
      ? encodeErrorResult({ abi: queryConsumerAbi, errorName, args: [QUERY_ID] })
      : encodeErrorResult({ abi: queryConsumerAbi, errorName, args: [QUERY_ID, AGENT_ID] });
  return new BaseError('Execution reverted', {
    cause: Object.assign(new Error('revert'), { data }),
  });
}

describe('OracleService.dispatchPending', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(WALL_NOW);
    vi.mocked(safeFetch).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('schedules retries on the wall clock and checks deadlines against chain time', async () => {
    const { service, findMany } = createService({ indexedAgent: null });
    vi.mocked(safeFetch).mockResolvedValue(await signedAnswer('0x2a'));
    await service.dispatchPending();

    // nextAttemptAt is written from the wall clock (and defaults to the database's now()), so comparing
    // it with the latest block's timestamp held every first attempt back by up to a block interval
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { nextAttemptAt: { lte: WALL_NOW }, query: { deadline: { gt: CHAIN_NOW } } },
    });
  });

  it('delivers to an agent the indexer has not reached yet, using its on-chain registration', async () => {
    // Queries are mirrored from unsafe blocks but agents only from the safe head, so an agent registered
    // right before its first query is not indexed yet
    const { service, update, readContract, sendTransaction } = createService({
      indexedAgent: null,
    });
    vi.mocked(safeFetch).mockResolvedValue(await signedAnswer('0x2a'));
    await service.dispatchPending();

    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: AGENT_REGISTRY,
        functionName: 'getAgent',
        args: [AGENT_ID],
      }),
    );
    expect(vi.mocked(safeFetch).mock.calls[0]?.[0]).toBe(ENDPOINT);
    const sent = sendTransaction.mock.calls[0]?.[0].data;
    expect(sent).toBeDefined();
    expect(decodeFunctionData({ abi: queryConsumerAbi, data: sent as Hex }).functionName).toBe(
      'submitResponseFor',
    );
    expect(update.mock.calls[0]?.[0].data.status).toBe('relayed');
  });

  it('prefers the indexed agent and does not read the registry', async () => {
    const { service, readContract } = createService({
      indexedAgent: { endpoint: ENDPOINT, owner: owner.address.toLowerCase() },
    });
    vi.mocked(safeFetch).mockResolvedValue(await signedAnswer('0x2a'));
    await service.dispatchPending();
    expect(readContract).not.toHaveBeenCalled();
  });

  it('fails a relay that finds the query already closed instead of reporting it relayed', async () => {
    // A requester can cancel while the oracle is still dispatching (the indexer only sees the
    // cancellation at the safe head): the answer is not recorded, so the dispatch did not succeed
    const { service, update, sendTransaction } = createService({
      indexedAgent: { endpoint: ENDPOINT, owner: owner.address },
      callError: revert('QueryNotPending'),
    });
    vi.mocked(safeFetch).mockResolvedValue(await signedAnswer('0x2a'));
    await service.dispatchPending();

    expect(sendTransaction).not.toHaveBeenCalled();
    expect(update.mock.calls[0]?.[0].data).toMatchObject({
      status: 'failed',
      lastError: 'reverted with QueryNotPending',
    });
  });

  it('still counts an answer that is already on-chain as relayed', async () => {
    const { service, update } = createService({
      indexedAgent: { endpoint: ENDPOINT, owner: owner.address },
      callError: revert('AlreadyResponded'),
    });
    vi.mocked(safeFetch).mockResolvedValue(await signedAnswer('0x2a'));
    await service.dispatchPending();
    expect(update.mock.calls[0]?.[0].data.status).toBe('relayed');
  });
});
