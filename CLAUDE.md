# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a GraphQL API server for OSWatcher that uses Neo4j as the database and provides filesystem analysis, diff computation, and search capabilities. The server includes:
- GraphQL API with WebSocket subscriptions
- REST API for blob downloads
- S3/MinIO integration for blob storage

## Development Commands

### Build and Run
- `npm run build` - Compile TypeScript to JavaScript in dist/
- `npm run serve` - Build and start the server (runs on port 4000)
- `npm run serve_from_build` - Start server from existing build

### Code Quality
- `npm run format` - Format code with Prettier (tabWidth: 4)
- `npm run format-check` - Check code formatting
- `npm run lint` - Run ESLint on TypeScript files
- `npm run ccode` - Run both format and lint (recommended before commits)

### Testing
- `npm test` - Run all tests with Jest
- `npm run test:watch` - Run tests in watch mode
- `tests/resources/run-integration.sh <oswatcher-procedures.jar>` - Run the queries on the tiny corpus of the oswatcher repository, in a throwaway Neo4j

### Development Tools
- `npm run profile` - Run server with Node.js profiler

## Architecture

### Core Technologies
- **Apollo Server 4** with Express 5 middleware for GraphQL API
- **GraphQL Tools** to build the schema from `resources.graphql`
- **Neo4j Driver** for direct database queries and transactions
- **TypeScript** with ES2022 target and NodeNext modules (ESM)
- **WebSocket** support via `graphql-ws` for GraphQL subscriptions
- **AWS S3 SDK** for MinIO object storage access
- **Zod** for runtime validation

### Server Architecture

#### Entry Point (`src/index.ts`)
The main server file that orchestrates all components:
- Validates environment variables with `envalid`
- Initializes Neo4j driver
- Creates dual HTTP/WebSocket server on port 4000
- Sets up three endpoints:
  - `/graphql` - GraphQL API with WebSocket subscriptions
  - `/blob/:hash` - REST API for blob downloads
- Implements security features:
  - Rate limiting (`RATE_LIMIT_PER_MINUTE`, 100 by default, and 5 WebSocket connections per IP)
  - Query complexity validation (max 100 fields)
  - Sensitive error message filtering

#### GraphQL Layer

**Schema (`resources.graphql`) and resolvers (`src/resources/`)**
- Work on any resource kind; `schema.ts` has the resolvers, and one file per query has its Cypher
- Kinds, relationship types and entry points come from the `(:Manifest)` nodes of the graph (`manifest.ts`), read again every minute
- NEVER name a resource label or relationship type there, and only interpolate into Cypher what the `Catalog` returns: `tests/resources/genericity.test.ts` and `injection.test.ts` check it
- `diff` and `censusChanges` call `oswatcher.diffTreesRecursive` with its `entry_point` argument: deploy the JAR of `oswatcher-procedures` that has it before this API
- `census.ts` counts values over whole commits: it reads each directory of the commits once (`countNodes`). Only the items attached to the root directory, filtered by the path in their name, are read path by path (`countPaths`)
- The base of a census is one or more directories (`items`, `also`), with what is further down or not (`direct`), and the items with some values (`where`)
- `moved.ts` finds the directories that are a symlink in the other commit: `censusChanges` follows them for files, and `diff` for the items attached to the root whose name is a path
- `analyzed` (census) and `partialCount` (lifespans) come from the run record on the root directory of each commit (`analyzedCommits`)
- `references.ts` looks for the nodes that have the same value as a property with `refs` in its manifest, and for the first commit that has one, in the branches and with the values that the manifest says. `lifespans.ts` does it for every node of a kind: it reads all their places, so a kind with many nodes needs `words`
- `identity.ts` follows an item from commit to commit when its file is named after its version: the manifest says which properties identify it (`identity`). `matrix` and `history` use it, and `selector` of a cell tells where the item is
- `entryPoints` tells what a commit has at a tenth of the cost of `resources`, whose every page reads the whole tree: ask it for one `rel`
- `time-axis.ts` serves `branches`, `commits` and `fetchCommitHistory`, the only part of the graph no manifest describes
- A selector (`selector.ts`) is the text form of a path from a commit: `/path/to/file::ENTRY_POINT/name/name`

#### Blob Storage

**REST Routes (`src/rest-routes.ts`)**
- Express router for blob downloads at `/blob/:hash`
- Uses S3 SDK to fetch blobs from MinIO with authenticated requests
- No per-blob access control: every stored blob is downloadable by hash
- Winbindex fast path (`src/winbindex.ts`): when `?filename=` names a Windows PE
  file (`.exe`/`.dll`/`.sys`), the blob is resolved on Winbindex, downloaded from
  Microsoft's symbol server and SHA-1-verified before a single byte is sent;
  every miss or failure (including a hash mismatch) falls back to MinIO unchanged. See `docs/reference/winbindex-source.md`.

### Database Integration
- The constraints, which are the indexes on `hash`, are created by neogit when it stores a manifest: the API only reads
- Session-per-transaction pattern with `executeRead`/`executeWrite` for safe concurrent operations
- `src/lib/run-queries.ts` has the helpers: one read transaction, or parallel queries that can be cancelled

### Configuration
See README.md for complete `.env` setup. Key variables:
- **Neo4j**: `NEO4J_URI`, `NEO4J_USER`, `NEO4J_PASSWORD`
- **Storage**: `OBJECT_STORAGE_URI`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_OBJECTS_BUCKET_NAME`
- **Optional**: `NODE_ENV`, `RATE_LIMIT_PER_MINUTE`
- **Winbindex fast path** (optional, all defaulted): `WINBINDEX_ENABLED`, `WINBINDEX_DATA_URL`, `WINBINDEX_SYMBOL_SERVER_URL`, `WINBINDEX_FETCH_TIMEOUT_MS` — see `docs/reference/winbindex-source.md`

## Testing Strategy
- Jest 30 with ts-jest for TypeScript support
- ESM module support configured via `jest.config.ts`:
  - `extensionsToTreatAsEsm: ['.ts']`
  - `moduleNameMapper` for `.js` imports (TypeScript ESM pattern)
- Test files in `tests/` directory
- Ignores `dist/` folder

## Documentation

The project includes comprehensive documentation in the `docs/` directory following the [Divio documentation framework](https://documentation.divio.com/):

- **Reference** (`docs/reference/`) - API specifications
  - [Data Model](docs/reference/data-model.md) - **Core graph structure, merkle tree architecture, CRITICAL for Cypher queries**
  - [Blob Download API](docs/reference/blob-api.md) - Complete REST API spec with error codes, rate limits, examples
  - [Winbindex Blob Source](docs/reference/winbindex-source.md) - Winbindex + symbol-server fast path for Windows PE blob downloads
  - [Access Restrictions](docs/reference/access-restrictions.md) - Limits and access control
- **How-To Guides** (`docs/how-to/`) - Step-by-step task instructions
  - [Integrate Blob API](docs/how-to/integrate-blob-api.md) - Frontend integration guide
- **Explanation** (`docs/explanation/`) - Conceptual deep dives
  - [Query Optimization](docs/explanation/query-optimization.md) - CALL {} subquery pattern for variable-length path queries

**When working on Cypher queries or the graph data model, ALWAYS consult [docs/reference/data-model.md](docs/reference/data-model.md) first.**

## Important Patterns

### Module System
- Project uses ESM (`"type": "module"` in package.json)
- All imports must use `.js` extensions, even for `.ts` files (TypeScript ESM requirement)
- Example: `import { foo } from "./bar.js"` when importing from `bar.ts`

### Neo4j Patterns
- Session-per-transaction: always create new session for each operation
- Use `executeRead` for read operations, `executeWrite` for write operations
- Always close sessions in `finally` blocks

### Security Patterns
- No per-user authentication. Auth0 was removed when the project went fully
  open source; the access restrictions it guarded are disabled or removed.

### GraphQL Patterns
- Schema-first development with `resources.graphql`
- Async generators for streaming large result sets (name search)
