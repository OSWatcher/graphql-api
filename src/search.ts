import { Driver, Session } from "neo4j-driver";
import {
    buildCommitRangeQuery,
    searchFSInCommitsQuery,
    searchRegistryInCommitsQuery,
    searchSymbolInCommitsQuery,
    searchStructInCommitsQuery,
} from "./queries.js";
import {
    CommitRange,
    EntityType,
    CommitHistoryDirection,
} from "./ogm-types.js";
import { resolveRef } from "./commits.js";

/** Rows kept in memory while the client reads slower than Neo4j produces. */
const MAX_QUEUED_RESULTS = 1000;

/**
 * Safety net for a search nobody can cancel any more. High on purpose: a search
 * over the whole history legitimately streams for minutes.
 */
const SEARCH_TIMEOUT_MS = 10 * 60 * 1000;

// Merge multiple async generators, yielding results as they arrive from any
// source. The first source to fail fails the merged generator.
async function* mergeAsyncGenerators<T>(
    ...generators: AsyncGenerator<T>[]
): AsyncGenerator<T> {
    const queue: T[] = [];
    const failures: unknown[] = [];
    let activeCount = generators.length;
    let stopped = false;
    let wakeReader = () => {};
    let wakeWriters: (() => void)[] = [];

    const releaseWriters = () => {
        wakeWriters.forEach((wake) => wake());
        wakeWriters = [];
    };

    // Consume all generators in parallel. These promises are not awaited, so
    // they must never reject: an unhandled rejection kills the process.
    for (const gen of generators) {
        void (async () => {
            try {
                for await (const value of gen) {
                    queue.push(value);
                    wakeReader();
                    while (queue.length >= MAX_QUEUED_RESULTS && !stopped) {
                        await new Promise<void>((r) => wakeWriters.push(r));
                    }
                    if (stopped) return;
                }
            } catch (error) {
                failures.push(error);
            } finally {
                activeCount--;
                wakeReader();
            }
        })();
    }

    try {
        while (activeCount > 0 || queue.length > 0) {
            if (failures.length > 0) throw failures[0];
            if (queue.length > 0) {
                const value = queue.shift()!;
                if (queue.length < MAX_QUEUED_RESULTS) releaseWriters();
                yield value;
            } else {
                await new Promise<void>((r) => {
                    wakeReader = r;
                });
            }
        }
        if (failures.length > 0) throw failures[0];
    } finally {
        stopped = true;
        releaseWriters();
        for (const gen of generators) {
            gen.return(undefined).catch(() => {});
        }
    }
}

// Unified search result type (internal)
type OmniSearchResult = {
    type: EntityType;
    commit_name: string;
    commit_hash: string;
    blob_path: string;
    blob_hash: string;
    entity_path: string | null;
    node_hash: string;
};

// Input for search (internal)
type OmniSearchInput = {
    commit_range: CommitRange;
    search_term: string;
    entity_types?: EntityType[];
    case_sensitive?: boolean;
};

async function* search_fs_fullpath(
    driver: Driver,
    openSession: () => Session,
    search_expr: string,
    commit_range: CommitRange,
    case_sensitive: boolean = false,
): AsyncGenerator<OmniSearchResult> {
    // Resolve refs to commit hashes
    const startHash = await resolveRef(driver, commit_range.startRef);
    const endHash = commit_range.endRef
        ? await resolveRef(driver, commit_range.endRef)
        : null;

    // Build commit range query
    const query = buildCommitRangeQuery(
        commit_range.direction ?? CommitHistoryDirection.Backward,
        commit_range.include_updates ?? false,
        commit_range.branch ?? null,
        endHash !== null,
    );

    const session = openSession();
    const tx = session.beginTransaction({ timeout: SEARCH_TIMEOUT_MS });

    try {
        // First, get the commits in the specified range
        const commitsResult = await tx.run(query, {
            startHash,
            endHash,
            branch: commit_range.branch,
        });

        const commit_hashes = commitsResult.records.map(
            (record) => record.get("commit").properties.hash,
        );

        // Then search within those commits - using async iteration for streaming
        const result = tx.run(searchFSInCommitsQuery, {
            commit_hashes,
            search_expr,
            case_sensitive,
        });

        // Stream results as they arrive from Neo4j
        for await (const record of result) {
            const full_path = "/" + record.get("full_path");
            const blob_hash = record.get("blob_hash");
            yield {
                type: EntityType.Filesystem,
                commit_name: record.get("commit_name"),
                commit_hash: record.get("commit_hash"),
                blob_path: full_path,
                blob_hash: blob_hash,
                entity_path: null,
                node_hash: blob_hash, // For filesystem, node_hash = blob_hash
            };
        }

        await tx.commit();
    } catch (error) {
        await tx.rollback();
        throw error;
    } finally {
        await session.close();
    }
}

async function* search_registry(
    driver: Driver,
    openSession: () => Session,
    search_expr: string,
    commit_range: CommitRange,
    case_sensitive: boolean = false,
): AsyncGenerator<OmniSearchResult> {
    // Resolve refs to commit hashes
    const startHash = await resolveRef(driver, commit_range.startRef);
    const endHash = commit_range.endRef
        ? await resolveRef(driver, commit_range.endRef)
        : null;

    // Build commit range query
    const query = buildCommitRangeQuery(
        commit_range.direction ?? CommitHistoryDirection.Backward,
        commit_range.include_updates ?? false,
        commit_range.branch ?? null,
        endHash !== null,
    );

    const session = openSession();
    const tx = session.beginTransaction({ timeout: SEARCH_TIMEOUT_MS });

    try {
        // First, get the commits in the specified range
        const commitsResult = await tx.run(query, {
            startHash,
            endHash,
            branch: commit_range.branch,
        });

        const commit_hashes = commitsResult.records.map(
            (record) => record.get("commit").properties.hash,
        );

        // Then search within those commits - using async iteration for streaming
        const result = tx.run(searchRegistryInCommitsQuery, {
            commit_hashes,
            search_expr,
            case_sensitive,
        });

        // Stream results as they arrive from Neo4j
        for await (const record of result) {
            yield {
                type: EntityType.Registry,
                commit_name: record.get("commit_name"),
                commit_hash: record.get("commit_hash"),
                blob_path: record.get("blob_path"),
                blob_hash: record.get("blob_hash"),
                entity_path: record.get("entity_path"),
                node_hash: record.get("node_hash"),
            };
        }

        await tx.commit();
    } catch (error) {
        await tx.rollback();
        throw error;
    } finally {
        await session.close();
    }
}

async function* search_symbol(
    driver: Driver,
    openSession: () => Session,
    search_expr: string,
    commit_range: CommitRange,
    case_sensitive: boolean = false,
): AsyncGenerator<OmniSearchResult> {
    // Resolve refs to commit hashes
    const startHash = await resolveRef(driver, commit_range.startRef);
    const endHash = commit_range.endRef
        ? await resolveRef(driver, commit_range.endRef)
        : null;

    // Build commit range query
    const query = buildCommitRangeQuery(
        commit_range.direction ?? CommitHistoryDirection.Backward,
        commit_range.include_updates ?? false,
        commit_range.branch ?? null,
        endHash !== null,
    );

    const session = openSession();
    const tx = session.beginTransaction({ timeout: SEARCH_TIMEOUT_MS });

    try {
        // First, get the commits in the specified range
        const commitsResult = await tx.run(query, {
            startHash,
            endHash,
            branch: commit_range.branch,
        });

        const commit_hashes = commitsResult.records.map(
            (record) => record.get("commit").properties.hash,
        );

        // Then search symbols within those commits - using async iteration for streaming
        const result = tx.run(searchSymbolInCommitsQuery, {
            commit_hashes,
            search_expr,
            case_sensitive,
        });

        // Stream results as they arrive from Neo4j
        for await (const record of result) {
            yield {
                type: EntityType.Symbol,
                commit_name: record.get("commit_name"),
                commit_hash: record.get("commit_hash"),
                blob_path: record.get("blob_path"),
                blob_hash: record.get("blob_hash"),
                entity_path: record.get("symbol_name"),
                node_hash: record.get("node_hash"),
            };
        }

        await tx.commit();
    } catch (error) {
        await tx.rollback();
        throw error;
    } finally {
        await session.close();
    }
}

async function* search_struct(
    driver: Driver,
    openSession: () => Session,
    search_expr: string,
    commit_range: CommitRange,
    case_sensitive: boolean = false,
): AsyncGenerator<OmniSearchResult> {
    // Resolve refs to commit hashes
    const startHash = await resolveRef(driver, commit_range.startRef);
    const endHash = commit_range.endRef
        ? await resolveRef(driver, commit_range.endRef)
        : null;

    // Build commit range query
    const query = buildCommitRangeQuery(
        commit_range.direction ?? CommitHistoryDirection.Backward,
        commit_range.include_updates ?? false,
        commit_range.branch ?? null,
        endHash !== null,
    );

    const session = openSession();
    const tx = session.beginTransaction({ timeout: SEARCH_TIMEOUT_MS });

    try {
        // First, get the commits in the specified range
        const commitsResult = await tx.run(query, {
            startHash,
            endHash,
            branch: commit_range.branch,
        });

        const commit_hashes = commitsResult.records.map(
            (record) => record.get("commit").properties.hash,
        );

        // Then search structs within those commits - using async iteration for streaming
        const result = tx.run(searchStructInCommitsQuery, {
            commit_hashes,
            search_expr,
            case_sensitive,
        });

        // Stream results as they arrive from Neo4j
        for await (const record of result) {
            yield {
                type: EntityType.Struct,
                commit_name: record.get("commit_name"),
                commit_hash: record.get("commit_hash"),
                blob_path: record.get("blob_path"),
                blob_hash: record.get("blob_hash"),
                entity_path: record.get("entity_path"),
                node_hash: record.get("node_hash"),
            };
        }

        await tx.commit();
    } catch (error) {
        await tx.rollback();
        throw error;
    } finally {
        await session.close();
    }
}

/**
 * Search the commits in range. `return()` cancels the search at once by closing
 * its sessions: a plain async generator would only see it at the next row,
 * which may never come.
 */
function search(
    driver: Driver,
    input: OmniSearchInput,
): AsyncIterableIterator<OmniSearchResult> {
    const sessions: Session[] = [];
    let cancelled = false;
    const openSession = () => {
        if (cancelled) {
            throw new Error("Search cancelled");
        }
        const session = driver.session();
        sessions.push(session);
        return session;
    };

    const entityTypes = input.entity_types ?? [
        EntityType.Filesystem,
        EntityType.Registry,
        EntityType.Symbol,
        EntityType.Struct,
    ];
    const caseSensitive = input.case_sensitive ?? false;

    // Build array of generators to run in parallel
    const generators: AsyncGenerator<OmniSearchResult>[] = [];

    for (const entityType of entityTypes) {
        if (entityType === EntityType.Filesystem) {
            generators.push(
                search_fs_fullpath(
                    driver,
                    openSession,
                    input.search_term,
                    input.commit_range,
                    caseSensitive,
                ),
            );
        } else if (entityType === EntityType.Registry) {
            generators.push(
                search_registry(
                    driver,
                    openSession,
                    input.search_term,
                    input.commit_range,
                    caseSensitive,
                ),
            );
        } else if (entityType === EntityType.Symbol) {
            generators.push(
                search_symbol(
                    driver,
                    openSession,
                    input.search_term,
                    input.commit_range,
                    caseSensitive,
                ),
            );
        } else if (entityType === EntityType.Struct) {
            generators.push(
                search_struct(
                    driver,
                    openSession,
                    input.search_term,
                    input.commit_range,
                    caseSensitive,
                ),
            );
        }
    }

    // Merge and yield results as they arrive from any source
    const results = mergeAsyncGenerators(...generators);

    const cancel = async () => {
        cancelled = true;
        results.return(undefined).catch(() => {});
        await Promise.allSettled(sessions.map((session) => session.close()));
    };

    return {
        async next() {
            try {
                return await results.next();
            } catch (error) {
                // Closing the sessions makes the running queries fail
                if (cancelled) return { done: true, value: undefined };
                console.error("Search failed:", error);
                // The other entity types are still searching
                await cancel();
                throw error;
            }
        },
        async return() {
            await cancel();
            return { done: true, value: undefined };
        },
        [Symbol.asyncIterator]() {
            return this;
        },
    };
}

export { search };
