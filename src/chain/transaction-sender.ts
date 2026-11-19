import {
  keccak256,
  TransactionReceiptNotFoundError,
  type Address,
  type Chain,
  type Hash,
  type Hex,
  type LocalAccount,
  type NonceManager,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
} from 'viem';
import { describeError } from '../common/errors.js';

export interface ReplacementPolicy {
  /** How long a broadcast transaction may stay unmined before it is replaced */
  replaceAfterMs: number;
  /** Replacements after the first broadcast; when the last one is not mined either, the send fails */
  maxReplacements: number;
  /** Fee increase per replacement in percent, applied to both EIP-1559 fees; at least 10 (mempool rule) */
  feeBumpPercent: number;
  /** Receipt polling interval while waiting */
  pollIntervalMs: number;
}

/**
 * Sepolia mines a block every 12 s, so 45 s is ~4 blocks without inclusion: the transaction was dropped or
 * priced out. Three replacements bound one send to about three minutes, as long as the receipt wait it replaces.
 */
export const DEFAULT_REPLACEMENT_POLICY: ReplacementPolicy = {
  replaceAfterMs: 45_000,
  maxReplacements: 3,
  feeBumpPercent: 15,
  pollIntervalMs: 3_000,
};

/** Geth, Nethermind, and Reth reject a same-nonce replacement that does not raise both fees by 10% */
const MIN_FEE_BUMP_PERCENT = 10;

export interface TransactionRequest {
  to: Address;
  data: Hex;
  gas: bigint;
}

interface Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

export interface SenderLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** None of the transactions sent for a nonce was mined, even after every replacement */
export class TransactionNotMinedError extends Error {
  constructor(
    readonly nonce: number,
    readonly hashes: readonly Hash[],
  ) {
    super(
      `Transaction with nonce ${nonce} was not mined after ${hashes.length} attempts (last ${hashes.at(-1)})`,
    );
  }
}

/** The nonce was mined, but by a transaction this sender did not broadcast (the key is used elsewhere) */
export class NonceTakenError extends Error {
  constructor(readonly nonce: number) {
    super(
      `Nonce ${nonce} was used by a transaction this signer did not send; is the oracle key used elsewhere?`,
    );
  }
}

/**
 * Sends EIP-1559 transactions from a local account and makes sure each one is mined.
 *
 * Nonces come from the account's viem nonce manager, so concurrent sends get distinct consecutive nonces.
 * A transaction that is not mined within `replaceAfterMs` (dropped from the mempool, or priced out by a fee
 * spike) is re-signed with the same nonce and both fees raised by at least `feeBumpPercent` (never below the
 * network's current estimate), up to `maxReplacements` times. Every hash sent for the nonce is watched, so
 * whichever version is mined is the one returned. Without this, one stuck nonce holds back every later
 * transaction of the signer.
 *
 * The nonce manager is reset whenever the sender stops tracking a nonce without it being mined (the first
 * broadcast failed, the nonce was taken, every replacement went unmined, or the RPC failed while waiting),
 * so the next send continues from the node's pending count and can fill the gap instead of queueing
 * behind it.
 */
export class TransactionSender {
  private readonly nonceManager: NonceManager;
  private readonly policy: ReplacementPolicy;

  constructor(
    private readonly client: PublicClient<Transport, Chain>,
    private readonly account: LocalAccount,
    private readonly logger: SenderLogger,
    policy: Partial<ReplacementPolicy> = {},
  ) {
    if (!account.nonceManager)
      throw new Error('TransactionSender needs an account with a nonce manager');
    this.nonceManager = account.nonceManager;
    this.policy = { ...DEFAULT_REPLACEMENT_POLICY, ...policy };
    if (this.policy.feeBumpPercent < MIN_FEE_BUMP_PERCENT) {
      throw new Error(`feeBumpPercent must be at least ${MIN_FEE_BUMP_PERCENT}`);
    }
  }

  get address(): Address {
    return this.account.address;
  }

  /** Sends `request` and resolves with the receipt of whichever version was mined (success or revert) */
  async send(request: TransactionRequest): Promise<TransactionReceipt> {
    const nonceKey = { address: this.account.address, chainId: this.client.chain.id };
    const nonce = await this.nonceManager.consume({ ...nonceKey, client: this.client });
    const hashes: Hash[] = [];
    let fees: Fees;
    try {
      fees = await this.client.estimateFeesPerGas();
      const signed = await this.sign(request, nonce, fees);
      await this.client.sendRawTransaction({ serializedTransaction: signed.serialized });
      hashes.push(signed.hash);
    } catch (error) {
      // Same as viem's sendTransaction: the nonce may be unused now, so take it from the node next time
      this.nonceManager.reset(nonceKey);
      throw error;
    }

    try {
      return await this.confirm(request, nonce, fees, hashes);
    } catch (error) {
      // The nonce is no longer tracked without being mined by us (taken, every version unmined, or the RPC
      // failed mid-way). Continue from the node's pending count, so the next send fills a dropped nonce
      // instead of queueing behind it.
      this.nonceManager.reset(nonceKey);
      throw error;
    }
  }

  /** Waits for `hashes` (one so far) and replaces the transaction until a version is mined */
  private async confirm(
    request: TransactionRequest,
    nonce: number,
    initialFees: Fees,
    hashes: Hash[],
  ): Promise<TransactionReceipt> {
    let fees = initialFees;
    for (let replacement = 1; ; replacement++) {
      const receipt = await this.waitForAny(hashes, this.policy.replaceAfterMs);
      if (receipt) {
        if (hashes.length > 1) {
          this.logger.log(
            `Nonce ${nonce} mined as ${receipt.transactionHash} after ${hashes.length - 1} replacement(s)`,
          );
        }
        return receipt;
      }

      if (await this.nonceMined(nonce)) {
        // The nonce is final; a receipt of ours can lag behind on a load-balanced RPC, so look once more
        const late = await this.findReceipt(hashes);
        if (late) return late;
        throw new NonceTakenError(nonce);
      }

      if (replacement > this.policy.maxReplacements) {
        const error = new TransactionNotMinedError(nonce, hashes);
        this.logger.error(error.message);
        throw error;
      }

      fees = await this.bumpedFees(fees);
      const signed = await this.sign(request, nonce, fees);
      this.logger.warn(
        `Transaction ${hashes.at(-1)} (nonce ${nonce}) not mined after ${this.policy.replaceAfterMs} ms; ` +
          `replacing it as ${signed.hash} with maxFeePerGas ${fees.maxFeePerGas}, maxPriorityFeePerGas ` +
          `${fees.maxPriorityFeePerGas} (replacement ${replacement}/${this.policy.maxReplacements})`,
      );
      // Watched before it is sent: a broadcast that fails ambiguously may still have reached the mempool
      hashes.push(signed.hash);
      try {
        await this.client.sendRawTransaction({ serializedTransaction: signed.serialized });
      } catch (error) {
        // Typically "nonce too low" (an earlier version was just mined) or a node that already knows it;
        // the next wait finds the receipt or replaces again
        this.logger.warn(
          `Replacement ${signed.hash} (nonce ${nonce}) was not accepted: ${describeError(error)}`,
        );
      }
    }
  }

  private async sign(
    request: TransactionRequest,
    nonce: number,
    fees: Fees,
  ): Promise<{ serialized: Hex; hash: Hash }> {
    const serialized = await this.account.signTransaction({
      type: 'eip1559',
      chainId: this.client.chain.id,
      nonce,
      to: request.to,
      data: request.data,
      gas: request.gas,
      value: 0n,
      ...fees,
    });
    return { serialized, hash: keccak256(serialized) };
  }

  /** Both fees raised by `feeBumpPercent` (rounded up), and never below the network's current estimate */
  private async bumpedFees(previous: Fees): Promise<Fees> {
    const current = await this.client.estimateFeesPerGas();
    const bump = (value: bigint) => {
      const increase = (value * BigInt(this.policy.feeBumpPercent) + 99n) / 100n;
      return value + (increase > 0n ? increase : 1n);
    };
    const maxPriorityFeePerGas = max(
      bump(previous.maxPriorityFeePerGas),
      current.maxPriorityFeePerGas,
    );
    const maxFeePerGas = max(
      max(bump(previous.maxFeePerGas), current.maxFeePerGas),
      maxPriorityFeePerGas,
    );
    return { maxFeePerGas, maxPriorityFeePerGas };
  }

  /** Polls until one of `hashes` has a receipt or `timeoutMs` passes */
  private async waitForAny(
    hashes: readonly Hash[],
    timeoutMs: number,
  ): Promise<TransactionReceipt | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const receipt = await this.findReceipt(hashes);
      if (receipt) return receipt;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      await sleep(Math.min(this.policy.pollIntervalMs, remaining));
    }
  }

  private async findReceipt(hashes: readonly Hash[]): Promise<TransactionReceipt | null> {
    for (const hash of hashes) {
      try {
        return await this.client.getTransactionReceipt({ hash });
      } catch (error) {
        // Not mined yet, or a transient RPC failure: either way this round has no receipt for it
        if (!(error instanceof TransactionReceiptNotFoundError)) {
          this.logger.warn(`Receipt lookup for ${hash} failed: ${describeError(error)}`);
        }
      }
    }
    return null;
  }

  private async nonceMined(nonce: number): Promise<boolean> {
    const mined = await this.client.getTransactionCount({
      address: this.account.address,
      blockTag: 'latest',
    });
    return mined > nonce;
  }
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
