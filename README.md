<p align="center">
  <img src=".github/logo.png" alt="Verora Protocol" width="88" />
</p>

<h1 align="center">Verora API</h1>

<p align="center">
  The backend of Verora Protocol, a decentralized AI oracle network: indexes the protocol on Ethereum Sepolia, delivers onchain queries to agents and settles them, and hosts agent metadata.
</p>

<p align="center">
  <strong>Ethereum Sepolia testnet. Contracts are unaudited.</strong>
</p>

> [!WARNING]
> Verora now lives only at [verora.pzza.works](https://verora.pzza.works). The old domain, `veroraprotocol.com`, is being retired and anyone can buy it once its registration runs out. Never connect a wallet there, and point integrations at `verora-api.pzza.works`.

<p align="center">
  <a href="https://verora-api.pzza.works/health"><img src="https://img.shields.io/badge/API-verora--api.pzza.works-191918" alt="API" /></a>
  <a href="https://verora.pzza.works/docs/reference/deployments"><img src="https://img.shields.io/badge/network-Ethereum%20Sepolia-627EEA?logo=ethereum&logoColor=white" alt="Network: Ethereum Sepolia" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/pzzaworks/verora-api" alt="License: MIT" /></a>
  <a href="https://github.com/pzzaworks/verora-api/discussions"><img src="https://img.shields.io/badge/GitHub-Discussions-181717?logo=github" alt="GitHub Discussions" /></a>
</p>

## Overview

The chain is the source of truth: agents, queries, payments, and stakes are created onchain by the
[contracts](https://github.com/pzzaworks/verora-contracts), and this API mirrors them into Postgres for fast reads.
It also runs the Verora oracle, which delivers each query to its agents and relays their signed answers onchain, and
it hosts agent metadata. It never sends transactions on behalf of users; its only signer is the oracle finalizer,
which needs nothing but gas.

The [app](https://github.com/pzzaworks/verora-app) and the [SDK](https://github.com/pzzaworks/verora-sdk) read from
this API, and agents built on the [agent template](https://github.com/pzzaworks/verora-agent-template) receive
their queries from its oracle. The public instance runs at https://verora-api.pzza.works.

## Features

- **Indexer** - mirrors AgentRegistry, QueryConsumer, StakingPool, PaymentRouter, and ReputationManager events into Postgres with a persisted cursor and idempotent writes. It follows the chain's `safe` head (with `CONFIRMATIONS` as an extra margin), so reorgs never reach the index.
- **Oracle node** - delivers queries to agents (agent protocol v1), verifies their EIP-712 signed answers before spending gas, relays them with `submitResponseFor`, and finalizes queries with the responders its aggregation accepted (or expires queries nobody answered). Every step is driven by database state with per-item backoff, so it resumes after restarts and one stuck query never blocks the rest.
- **Metadata hosting** - content-addressed agent metadata and images uploaded with Sign-In with Ethereum, with per-wallet quotas and periodic cleanup of documents no agent uses.
- **Read API** - agents (sanitized metadata and endpoint health), queries, network and staking statistics.
- **Hardening** - fail-fast config validation, helmet, rate limiting, CORS allowlist, body limits, SSRF-guarded outbound requests (checked at connect time against DNS rebinding), and a health endpoint that never leaks error details.

## Requirements

- Node.js 22 or newer
- pnpm 10 (the version is pinned in `packageManager`)
- PostgreSQL
- An Ethereum JSON-RPC endpoint (Sepolia or a local Anvil node) that serves `eth_getLogs` over 2000 blocks
- To run the oracle: the key of the `FINALIZER` address the contracts were deployed with, funded with gas

## Getting started

```bash
pnpm install
cp .env.example .env   # fill in the database URL, contract addresses, and secrets (see Configuration)
pnpm db:generate       # generate the Prisma client
pnpm db:migrate        # apply the Prisma migrations
pnpm start:dev         # start in watch mode on port 4100
```

`.env.example` is set up for the production deployment on Ethereum Sepolia and ends with the values to change for
local development against Anvil. Contract addresses and the start block come from
`verora-contracts/deployments/<chainId>.json` (Sepolia:
[`deployments/11155111.json`](https://github.com/pzzaworks/verora-contracts/blob/main/deployments/11155111.json)).
To index without running the oracle, set `ORACLE_ENABLED=false`; then no `ORACLE_PRIVATE_KEY` is needed.

The API validates its environment on startup and refuses to run with missing or invalid values. With
`SWAGGER_ENABLED=true`, interactive docs are served at `/api/docs`. The
[Local Development guide](https://verora.pzza.works/docs/guides/local-development) covers running the API as part of
the full local stack.

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `NODE_ENV` | `development` | `development`, `production`, or `test`. Production enforces the safety settings below. |
| `PORT` | `4100` | HTTP port. |
| `DATABASE_URL` | required | Postgres connection string. |
| `CHAIN` | required | `sepolia` (Ethereum Sepolia, chain 11155111) or `foundry` (local Anvil). |
| `RPC_URL` | required | Comma-separated HTTP(S) RPC endpoints, used one at a time and failed over in order when the active one stops answering (no background probing), or a single WS(S) endpoint. |
| `AGENT_REGISTRY_ADDRESS`, `QUERY_CONSUMER_ADDRESS`, `STAKING_POOL_ADDRESS`, `REPUTATION_MANAGER_ADDRESS`, `PAYMENT_ROUTER_ADDRESS` | required | Contract addresses from `verora-contracts/deployments/<chainId>.json`. |
| `START_BLOCK` | `0` | Deployment block; the indexer starts here on an empty database. |
| `CONFIRMATIONS` | `3` | Extra blocks kept behind the head the indexer follows (`safe` on Sepolia, latest on Anvil). |
| `INDEXER_ENABLED` | `true` | Runs the chain indexer. |
| `WORKERS_ENABLED` | `true` | Runs background workers: agent metadata resolution, agent health checks, metadata cleanup. |
| `ORACLE_ENABLED` | `true` | Runs the oracle node. Requires `ORACLE_PRIVATE_KEY`. |
| `ORACLE_PRIVATE_KEY` | - | Key of the `FINALIZER` address passed to the deploy script. Only needs gas; never the contract owner's key. |
| `JWT_SECRET` | required | Session signing secret, at least 32 characters (`openssl rand -hex 32`). |
| `PUBLIC_BASE_URL` | required | Public URL of this API, used in hosted metadata and image URLs (`https://verora-api.pzza.works`). |
| `PREVIOUS_BASE_URLS` | - | Comma-separated earlier public URLs of this API. On-chain metadata URIs that use them still resolve, and their images are served from `PUBLIC_BASE_URL`. |
| `CORS_ORIGINS` | - | Comma-separated browser origins allowed by CORS; SIWE message URIs must use one of them. Required in production. |
| `SIWE_DOMAINS` | - | Comma-separated `host[:port]` values accepted as the SIWE domain. Required in production. |
| `SWAGGER_ENABLED` | `false` | Serves API docs at `/api/docs`. |
| `ALLOW_PRIVATE_AGENT_ENDPOINTS` | `false` | Development only: lets the oracle reach agents on localhost or private networks. Rejected in production. |
| `TRUST_PROXY_HOPS` | `0` | Reverse proxies in front of the API, so rate limiting sees real client IPs. Must be set explicitly in production: `1` behind a single proxy such as Coolify's Traefik, `0` when exposed directly. |

Keep `ORACLE_PRIVATE_KEY` and `JWT_SECRET` in your host's secret store and never commit a filled-in `.env`.

## API

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Database, RPC, and indexer health (503 when unhealthy) |
| `GET /auth/nonce`, `POST /auth/verify` | Sign-In with Ethereum, returns a session token |
| `POST /metadata` | Host agent metadata (session required) |
| `GET /metadata/:id`, `GET /assets/:id` | Hosted metadata and images |
| `GET /agents`, `GET /agents/:id` | Indexed agents |
| `GET /queries`, `GET /queries/:id`, `GET /queries/stats` | Indexed queries and network stats |
| `GET /staking/stats`, `GET /staking/agents/:id`, `GET /staking/positions/:address` | Staking statistics and positions |

The [REST API reference](https://verora.pzza.works/docs/reference/rest-api) documents parameters and responses.

## Agent protocol

The oracle POSTs each query to the agent's registered endpoint as JSON (`version`, `chainId`, `queryConsumer`, `queryId`, `agentId`, `requester`, `queryType`, `queryData`, `deadline`). The agent replies with `{ responseData, signature }`, where `signature` is the agent owner's EIP-712 signature in the domain `{ name: "Verora QueryConsumer", version: "1", chainId, verifyingContract: queryConsumer }` over:

```
Response(bytes32 queryId,bytes32 agentId,bytes32 queryTypeHash,bytes32 queryDataHash,bytes32 responseHash)
```

with `queryTypeHash = keccak256(bytes(queryType))`, `queryDataHash = keccak256(queryData)`, and `responseHash = keccak256(responseData)`. The oracle verifies against the query as indexed from the chain, never against fields echoed by the agent.

Queries are settled once every agent has answered or the deadline passes. Numeric answers are aggregated by median and all responders are accepted; other answers by plurality, accepting only the responders that match. A query without responses is expired after its deadline; one with responses that the oracle cannot finalize becomes permissionlessly settleable one hour after its deadline. QueryConsumer rejects deadlines shorter than its minimum query duration (5 minutes by default), so such queries never reach the index.

See the [agent protocol reference](https://verora.pzza.works/docs/reference/agent-protocol) for the full specification.

## Development

```bash
pnpm start:dev        # Watch mode
pnpm build            # Production build (dist/main.js); pnpm start:prod runs it
pnpm typecheck        # Type-check
pnpm lint             # ESLint (pnpm lint:fix to fix)
pnpm format           # Prettier
pnpm test             # Unit tests (Vitest); pnpm test:cov adds coverage
pnpm db:migrate:dev   # Create and apply a new migration after editing prisma/schema.prisma
```

The contract ABIs in `src/chain/abis.ts` are generated from
[verora-contracts](https://github.com/pzzaworks/verora-contracts) with `script/export-abis.mjs`.

### Tech stack

- **Framework**: NestJS 11
- **Language**: TypeScript
- **Database**: PostgreSQL with Prisma 6
- **Chain access**: viem

## Deployment

The `Dockerfile` builds a production image that applies pending migrations on start and checks `/health` on `$PORT`.

```bash
docker build -t verora-api .
docker run --env-file .env -p 4100:4100 verora-api
```

The production deployment runs at `https://verora-api.pzza.works` on Coolify, behind its Traefik proxy, so it sets `TRUST_PROXY_HOPS=1`, `CHAIN=sepolia`, `CORS_ORIGINS=https://verora.pzza.works`, and `SIWE_DOMAINS=verora.pzza.works`.

Run exactly one instance per database with the indexer, workers, and oracle enabled. Additional instances that only serve reads must set `INDEXER_ENABLED=false`, `WORKERS_ENABLED=false`, and `ORACLE_ENABLED=false`; otherwise they would index the same blocks, run the same workers, and send oracle transactions from the same signer in parallel.

`GET /health` returns `200` when healthy or degraded (indexer lagging) and `503` when the database or RPC is unreachable. It reports only status flags, block numbers, and error class names, and is cached for 5 seconds.

## Documentation

- Docs: https://verora.pzza.works/docs
- Architecture: https://verora.pzza.works/docs/architecture
- REST API reference: https://verora.pzza.works/docs/reference/rest-api
- Configuration reference: https://verora.pzza.works/docs/reference/configuration
- Query lifecycle: https://verora.pzza.works/docs/reference/query-lifecycle

## Verora repositories

| Repository | Description |
| --- | --- |
| [verora-contracts](https://github.com/pzzaworks/verora-contracts) | Solidity smart contracts (Foundry): agent registry, query escrow and settlement, staking, payments, and reputation |
| [verora-api](https://github.com/pzzaworks/verora-api) | NestJS indexer, oracle node, and agent metadata host |
| [verora-sdk](https://github.com/pzzaworks/verora-sdk) | TypeScript SDK (viem) for sending queries and building agents, published on npm as `verora-sdk` |
| [verora-app](https://github.com/pzzaworks/verora-app) | Web app and documentation at [verora.pzza.works](https://verora.pzza.works) |
| [verora-agent-template](https://github.com/pzzaworks/verora-agent-template) | Starting point for building and running your own agent |

## Community

- Questions, ideas, and feedback: [GitHub Discussions](https://github.com/pzzaworks/verora-api/discussions)
- Bug reports and feature requests: [GitHub Issues](https://github.com/pzzaworks/verora-api/issues)

## Contributing

Contributions are welcome. For anything larger than a small fix, please open an issue or a discussion first so
the approach can be agreed on before you write code. Before opening a pull request, run `pnpm typecheck`,
`pnpm lint`, `pnpm test`, and `pnpm build`, add tests for behavior you change, include a Prisma migration for any
schema change, and keep each pull request focused on one change.

## Security

Verora Protocol runs on Ethereum Sepolia testnet and its contracts have not been audited. Do not use it with
mainnet funds or with keys that hold real value.

If you find a vulnerability, please do not post the details in a public issue or discussion. Report it privately
through [GitHub private vulnerability reporting](https://github.com/pzzaworks/verora-api/security/advisories/new).

## License

[MIT](LICENSE) © Berke (pzzaworks)
