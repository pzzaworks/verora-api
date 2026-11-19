import {
  createNonceManager,
  createPublicClient,
  custom,
  keccak256,
  parseTransaction,
  type Hash,
  type Hex,
  type TransactionSerializedEIP1559,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { jsonRpc } from 'viem/nonce';
import { describe, expect, it, vi } from 'vitest';
import {
  NonceTakenError,
  TransactionNotMinedError,
  TransactionSender,
  type ReplacementPolicy,
} from './transaction-sender.js';

// A throwaway key per run; nothing leaves the process in these tests
const KEY = generatePrivateKey();
const TO: Hex = `0x${'2'.repeat(40)}`;
const GWEI = 1_000_000_000n;

interface SentTx {
  hash: Hash;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * Minimal JSON-RPC node: keeps a mempool and mined set per nonce, answers the calls the sender makes, and
 * lets each test decide what happens to every broadcast (mined, kept pending, dropped, or rejected).
 */
class FakeNode {
  baseFee = 10n * GWEI;
  priorityFee = 1n * GWEI;
  readonly sent: SentTx[] = [];
  private readonly pool = new Map<number, Hash>();
  private readonly mined = new Map<Hash, number>();
  private broadcasts = 0;
  /** Fate of the n-th broadcast attempt (0-based, rejected ones included); default: mined at once */
  onBroadcast: (tx: SentTx, index: number) => 'mine' | 'pending' | 'drop' | Error = () => 'mine';

  mine(hash: Hash): void {
    const tx = this.sent.find((entry) => entry.hash === hash);
    if (!tx) throw new Error('unknown hash');
    this.mined.set(hash, tx.nonce);
    this.pool.delete(tx.nonce);
  }

  /** A transaction this sender never broadcast takes `nonce` (same key used elsewhere) */
  mineForeign(nonce: number): void {
    this.mined.set(`0x${'f'.repeat(64)}`, nonce);
    this.pool.delete(nonce);
  }

  private count(tag: string): number {
    const used = new Set([...this.mined.values()]);
    let latest = 0;
    while (used.has(latest)) latest++;
    if (tag === 'latest') return latest;
    let pending = latest;
    while (this.pool.has(pending)) pending++;
    return pending;
  }

  request = ({ method, params }: { method: string; params?: unknown }): Promise<unknown> => {
    const args = (params ?? []) as unknown[];
    switch (method) {
      case 'eth_chainId':
        return Promise.resolve(`0x${foundry.id.toString(16)}`);
      case 'eth_getTransactionCount':
        return Promise.resolve(`0x${this.count(String(args[1])).toString(16)}`);
      case 'eth_maxPriorityFeePerGas':
        return Promise.resolve(`0x${this.priorityFee.toString(16)}`);
      case 'eth_getBlockByNumber':
        return Promise.resolve({
          number: '0x10',
          hash: `0x${'0'.repeat(64)}`,
          timestamp: '0x64',
          baseFeePerGas: `0x${this.baseFee.toString(16)}`,
          transactions: [],
        });
      case 'eth_sendRawTransaction': {
        const raw = args[0] as TransactionSerializedEIP1559;
        const parsed = parseTransaction(raw);
        const tx: SentTx = {
          hash: keccak256(raw),
          nonce: parsed.nonce ?? -1,
          maxFeePerGas: parsed.maxFeePerGas ?? 0n,
          maxPriorityFeePerGas: parsed.maxPriorityFeePerGas ?? 0n,
        };
        const fate = this.onBroadcast(tx, this.broadcasts++);
        if (fate instanceof Error) return Promise.reject(fate);
        this.sent.push(tx);
        if (fate === 'mine') this.mine(tx.hash);
        if (fate === 'pending') this.pool.set(tx.nonce, tx.hash);
        return Promise.resolve(tx.hash);
      }
      case 'eth_getTransactionReceipt': {
        const hash = args[0] as Hash;
        if (!this.mined.has(hash)) return Promise.resolve(null);
        return Promise.resolve({
          transactionHash: hash,
          blockHash: `0x${'b'.repeat(64)}`,
          blockNumber: '0x10',
          status: '0x1',
          logs: [],
        });
      }
      default:
        return Promise.reject(new Error(`unexpected ${method}`));
    }
  };
}

const FAST: Partial<ReplacementPolicy> = {
  replaceAfterMs: 40,
  pollIntervalMs: 5,
  maxReplacements: 2,
};

function setup(policy: Partial<ReplacementPolicy> = FAST) {
  const node = new FakeNode();
  const client = createPublicClient({
    chain: foundry,
    transport: custom(
      { request: (args: { method: string; params?: unknown }) => node.request(args) },
      { retryCount: 0 },
    ),
  });
  // A fresh nonce manager per test, like the process-wide one the oracle uses
  const account = privateKeyToAccount(KEY, {
    nonceManager: createNonceManager({ source: jsonRpc() }),
  });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sender = new TransactionSender(client, account, logger, policy);
  const send = () => sender.send({ to: TO, data: '0x1234', gas: 100_000n });
  return { node, sender, send, logger };
}

/** `next` raises `previous` by at least 10%, the EIP-1559 replacement rule */
function bumpedByTenPercent(previous: bigint, next: bigint): boolean {
  return next * 100n >= previous * 110n;
}

describe('TransactionSender', () => {
  it('returns the receipt of a transaction mined on its first broadcast', async () => {
    const { node, send, logger } = setup();
    const receipt = await send();

    expect(node.sent).toHaveLength(1);
    expect(receipt.transactionHash).toBe(node.sent[0]?.hash);
    expect(node.sent[0]?.nonce).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('replaces a dropped transaction with the same nonce and both fees raised by at least 10%', async () => {
    const { node, send, logger } = setup();
    node.onBroadcast = (_tx, index) => (index === 0 ? 'drop' : 'mine');

    const receipt = await send();

    const [original, replacement] = node.sent;
    expect(node.sent).toHaveLength(2);
    expect(replacement?.nonce).toBe(original?.nonce);
    expect(bumpedByTenPercent(original.maxFeePerGas, replacement.maxFeePerGas)).toBe(true);
    expect(
      bumpedByTenPercent(original.maxPriorityFeePerGas, replacement.maxPriorityFeePerGas),
    ).toBe(true);
    expect(receipt.transactionHash).toBe(replacement?.hash);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('replacement 1/2'));
  });

  it('returns the original when it is mined after its replacement was sent', async () => {
    const { node, send } = setup();
    node.onBroadcast = (_tx, index) => {
      // The slow original lands just as the replacement goes out; the replacement itself is then stale
      if (index === 1) node.mine(node.sent[0].hash);
      return 'pending';
    };

    const receipt = await send();
    expect(node.sent).toHaveLength(2);
    expect(receipt.transactionHash).toBe(node.sent[0]?.hash);
  });

  it('follows the network fee when it rose more than the bump', async () => {
    const { node, send } = setup();
    node.onBroadcast = (_tx, index) => {
      if (index === 0) {
        node.baseFee *= 3n;
        node.priorityFee *= 4n;
        return 'pending';
      }
      return 'mine';
    };

    await send();
    const replacement = node.sent[1];
    expect(replacement.maxPriorityFeePerGas).toBe(4n * GWEI);
    // viem's estimate: 1.2 x base fee + priority fee
    expect(replacement.maxFeePerGas).toBe((30n * GWEI * 12n) / 10n + 4n * GWEI);
  });

  it('gives up after the bounded replacements and lets the next send reuse the dropped nonce', async () => {
    const { node, send, logger } = setup();
    node.onBroadcast = () => 'drop';

    const error: unknown = await send().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TransactionNotMinedError);
    expect((error as TransactionNotMinedError).hashes).toHaveLength(3);
    expect(new Set(node.sent.map((tx) => tx.nonce))).toEqual(new Set([0]));
    const fees = node.sent.map((tx) => tx.maxFeePerGas);
    expect(bumpedByTenPercent(fees[0], fees[1]) && bumpedByTenPercent(fees[1], fees[2])).toBe(true);
    expect(logger.error).toHaveBeenCalledOnce();

    // Without the reset the nonce manager would hand out 1 and queue behind the gap forever
    node.onBroadcast = () => 'mine';
    await send();
    expect(node.sent.at(-1)?.nonce).toBe(0);
  });

  it('keeps concurrent sends on distinct nonces and replaces only the stuck one', async () => {
    const { node, send } = setup();
    let droppedOnce = false;
    node.onBroadcast = (tx) => {
      if (tx.nonce === 1 && !droppedOnce) {
        droppedOnce = true;
        return 'drop';
      }
      return 'mine';
    };

    const receipts = await Promise.all([send(), send(), send()]);

    const nonces = node.sent.map((tx) => tx.nonce);
    expect([...nonces].sort()).toEqual([0, 1, 1, 2]);
    expect(new Set(receipts.map((receipt) => receipt.transactionHash)).size).toBe(3);
    const byHash = new Map(node.sent.map((tx) => [tx.hash, tx.nonce]));
    expect(receipts.map((receipt) => byHash.get(receipt.transactionHash)).sort()).toEqual([
      0, 1, 2,
    ]);
  });

  it('resets the nonce when the first broadcast is rejected, so the nonce is not skipped', async () => {
    const { node, send } = setup();
    node.onBroadcast = (_tx, index) => (index === 0 ? new Error('insufficient funds') : 'mine');
    await expect(send()).rejects.toThrow(/insufficient funds/);

    node.onBroadcast = () => 'mine';
    await send();
    expect(node.sent.map((tx) => tx.nonce)).toEqual([0]);
  });

  it('keeps waiting when a replacement broadcast fails, and still returns a mined version', async () => {
    const { node, send, logger } = setup();
    node.onBroadcast = (_tx, index) => {
      if (index === 0) return 'pending';
      if (index === 1) return new Error('replacement transaction underpriced');
      return 'mine';
    };
    // The rejected replacement is not in `sent`; the second replacement is mined
    const receipt = await send();
    expect(receipt.transactionHash).toBe(node.sent[1]?.hash);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('was not accepted'));
  });

  it('releases the nonce when the RPC fails while a dropped transaction is being replaced', async () => {
    const { node, send } = setup();
    node.onBroadcast = () => 'drop';
    const request = node.request;
    node.request = (args) =>
      args.method === 'eth_getBlockByNumber' && node.sent.length > 0
        ? Promise.reject(new Error('rpc down'))
        : request(args);
    await expect(send()).rejects.toThrow(/rpc down/);

    node.request = request;
    node.onBroadcast = () => 'mine';
    await send();
    expect(node.sent.map((tx) => tx.nonce)).toEqual([0, 0]);
  });

  it('fails clearly when another transaction took the nonce', async () => {
    const { node, send } = setup();
    node.onBroadcast = (tx) => {
      node.mineForeign(tx.nonce);
      return 'drop';
    };
    await expect(send()).rejects.toBeInstanceOf(NonceTakenError);
    expect(node.sent).toHaveLength(1);
  });

  it('refuses a fee bump below the 10% replacement rule', () => {
    expect(() => setup({ ...FAST, feeBumpPercent: 5 })).toThrow(/at least 10/);
  });
});
