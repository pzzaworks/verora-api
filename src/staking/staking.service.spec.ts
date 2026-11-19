import type { ConfigService } from '@nestjs/config';
import { decodeFunctionData, encodeFunctionResult, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stakingPoolAbi } from '../chain/abis.js';
import { ChainService } from '../chain/chain.service.js';
import type { EnvironmentVariables } from '../config/env.validation.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { StakingService } from './staking.service.js';

const RPC = 'https://rpc.example/sepolia';
const STAKING_POOL: Hex = '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0';
const STAKER = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';

const env = new Map<string, unknown>(
  Object.entries({
    CHAIN: 'sepolia',
    RPC_URL: [RPC],
    AGENT_REGISTRY_ADDRESS: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512',
    QUERY_CONSUMER_ADDRESS: '0x5FC8d32690cc91D4c39d9d3abcBD16989F875707',
    STAKING_POOL_ADDRESS: STAKING_POOL,
    REPUTATION_MANAGER_ADDRESS: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9',
    PAYMENT_ROUTER_ADDRESS: '0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9',
    START_BLOCK: 0,
    CONFIRMATIONS: 0,
    ORACLE_ENABLED: false,
  } satisfies Partial<EnvironmentVariables>),
);
const config = {
  get: (key: string) => env.get(key),
} as unknown as ConfigService<EnvironmentVariables, true>;

const agentId = (index: number): Hex => `0x${index.toString(16).padStart(64, '0')}`;

/** On-chain stake of each agent; agents missing here have an empty position */
function stakeOf(id: Hex) {
  const index = Number(BigInt(id));
  const empty = index % 3 === 0;
  return {
    amount: empty ? 0n : BigInt(index) * 10n ** 18n,
    shares: empty ? 0n : BigInt(index) * 1000n,
    stakedAt: 1n,
    pendingRewards: empty ? 0n : BigInt(index),
    unbondingAmount: 0n,
    withdrawableAmount: 0n,
    nextUnlockTime: BigInt(1_700_000_000 + index),
  };
}

interface RpcCall {
  id: number;
  method: string;
  params: [{ to: Hex; data: Hex }, string];
}

/** Stubs fetch with a JSON-RPC node that answers getStake calls, single or batched; returns the HTTP bodies */
function stubNode(): RpcCall[][] {
  const requests: RpcCall[][] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as
        RpcCall | RpcCall[];
      const calls = Array.isArray(body) ? body : [body];
      requests.push(calls);
      const answers = calls.map((call) => {
        const { args } = decodeFunctionData({ abi: stakingPoolAbi, data: call.params[0].data });
        const result = encodeFunctionResult({
          abi: stakingPoolAbi,
          functionName: 'getStake',
          result: stakeOf(args[0] as Hex),
        });
        return { jsonrpc: '2.0', id: call.id, result };
      });
      return Promise.resolve(
        new Response(JSON.stringify(Array.isArray(body) ? answers : answers[0]), {
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
  return requests;
}

function createService(agentCount: number) {
  const agents = Array.from({ length: agentCount }, (_, index) => ({
    agentId: agentId(index + 1),
  }));
  const prisma = { stakingEvent: { findMany: vi.fn().mockResolvedValue(agents) } };
  return new StakingService(prisma as unknown as PrismaService, new ChainService(config));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('StakingService.positions', () => {
  it('reads every staked agent in one batched RPC request', async () => {
    const requests = stubNode();
    const positions = await createService(12).positions(STAKER);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toHaveLength(12);
    expect(
      requests[0]?.every(
        (call) =>
          call.method === 'eth_call' &&
          call.params[0].to.toLowerCase() === STAKING_POOL.toLowerCase(),
      ),
    ).toBe(true);

    // Same shape and filtering as before: agents 3, 6, 9 and 12 hold nothing and are left out
    expect(positions.map((position) => position.agentId)).toEqual(
      [1, 2, 4, 5, 7, 8, 10, 11].map(agentId),
    );
    expect(positions[0]).toEqual({
      agentId: agentId(1),
      amount: (10n ** 18n).toString(),
      shares: '1000',
      pendingRewards: '1',
      unbondingAmount: '0',
      withdrawableAmount: '0',
      nextUnlockTime: 1_700_000_001,
    });
  });

  it('splits very large fan-outs into bounded batches', async () => {
    const requests = stubNode();
    const positions = await createService(120).positions(STAKER);

    expect(requests.map((calls) => calls.length)).toEqual([50, 50, 20]);
    expect(positions).toHaveLength(80);
  });

  it('keeps the main client unbatched', async () => {
    const requests = stubNode();
    const chain = new ChainService(config);
    await Promise.all(
      [1, 2, 3].map((index) =>
        chain.publicClient.readContract({
          address: STAKING_POOL,
          abi: stakingPoolAbi,
          functionName: 'getStake',
          args: [agentId(index), STAKER],
        }),
      ),
    );
    expect(requests.map((calls) => calls.length)).toEqual([1, 1, 1]);
  });
});
