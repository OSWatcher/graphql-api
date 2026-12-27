import { Driver } from "neo4j-driver";
import {
    CommitRange,
    EntityType,
    GitLogResult,
    Commit,
    CommitHistoryDirection,
    DiffItem,
} from "../ogm-types.js";
import { buildCommitRangeQuery } from "../resources/commits.js";
import { resolveRef } from "../commits.js";
import { diffNodesAtInternal } from "../diff/diff.js";
import { get_entity_root } from "./path-resolvers.js";
import { GitLogEntry, GitLogOptions, EntityRootResult } from "./types.js";
import { mapNodeToCommit } from "./commit-mapper.js";
import { PaginationTracker } from "./pagination.js";

/**
 * Internal type for tracking commits with their resolved entity roots.
 */
type CommitWithRoot = {
    commit: Commit;
    root: NonNullable<EntityRootResult>;
};

/**
 * Fetches commits in the specified range from Neo4j.
 *
 * @param driver Neo4j driver instance
 * @param startHash Starting commit hash
 * @param endHash Ending commit hash (or null for open-ended)
 * @param commit_range Commit range parameters
 * @returns Commits in query order (newest first for BACKWARD, oldest first for FORWARD)
 */
async function fetchCommitsInRange(
    driver: Driver,
    startHash: string,
    endHash: string | null,
    commit_range: CommitRange,
): Promise<Commit[]> {
    const query = buildCommitRangeQuery(
        commit_range.direction ?? CommitHistoryDirection.Backward,
        commit_range.include_updates ?? false,
        commit_range.branch ?? null,
        endHash !== null,
    );

    const session = driver.session();
    try {
        const result = await session.executeRead((tx) =>
            tx.run(query, {
                startHash,
                endHash,
                branch: commit_range.branch,
            }),
        );

        return result.records.map((record) => mapNodeToCommit(record.get("commit")));
    } finally {
        await session.close();
    }
}

/**
 * Process a pair of commits to find differences at the specified path.
 *
 * @param driver Neo4j driver instance
 * @param prev Older commit with its entity root, or null when there is none
 * @param current Newer commit with its entity root
 * @param path Original entity path (for output)
 * @param status_filter Filter for diff statuses
 * @returns DiffItem if changes were found, null otherwise
 */
async function processCommitPair(
    driver: Driver,
    prev: CommitWithRoot | null,
    current: CommitWithRoot,
    path: string,
    status_filter: string[],
): Promise<DiffItem | null> {
    // The first time the entity appears in history there is no previous root.
    // In that case, use the current root metadata to resolve the path/label for
    // both sides because only the diffee tree exists yet.
    const rootForPath = prev?.root ?? current.root;
    const at_path = rootForPath.remaining_path
        ? "/" + rootForPath.remaining_path
        : "/";

    const diffResult = await diffNodesAtInternal(driver, {
        parent_label: rootForPath.root_label,
        // diffNodesAtInternal skips base-side path resolution when
        // base_node_hash is null, then diffTreesIterative reports the diffee
        // side as NEW entries.
        base_node_hash: prev?.root.root_hash ?? null,
        diffee_node_hash: current.root.root_hash,
        at_path,
        max_depth: 0,
        filter: [],
        with_intermediates: false,
        options: { status_filter },
    });

    if (diffResult.items.length === 0) {
        return null;
    }

    // Return the diff item with the original path
    return {
        ...diffResult.items[0],
        path,
    };
}

/**
 * Pairs each commit with the one before it, as [older, newer]. The oldest commit
 * is paired with null. Commits where nothing is known about the entity (e.g.
 * hive not extracted) are left out.
 *
 * @param commits Commits, oldest first
 * @param newestFirst Order in which the pairs are produced
 */
async function* commitPairs(
    driver: Driver,
    commits: Commit[],
    newestFirst: boolean,
    entity_type: EntityType,
    path: string,
): AsyncGenerator<[CommitWithRoot | null, CommitWithRoot]> {
    let last: CommitWithRoot | null = null;

    for (const commit of newestFirst ? [...commits].reverse() : commits) {
        const root = await get_entity_root(driver, commit.hash, entity_type, path);
        if (!root) {
            continue;
        }

        const current: CommitWithRoot = { commit, root };
        if (!newestFirst) {
            yield [last, current];
        } else if (last) {
            yield [current, last];
        }
        last = current;
    }

    if (newestFirst && last) {
        yield [null, last];
    }
}

/**
 * Async generator that yields git log entries for an entity across commit history.
 * Tracks changes to a specific entity path across multiple commits.
 *
 * Yields results as soon as we have a valid pair, without waiting for all
 * entity root resolutions.
 *
 * @param driver Neo4j driver instance
 * @param path Entity path to track
 * @param entity_type Type of entity (FILESYSTEM, REGISTRY, etc.)
 * @param commit_range Commit range to search within
 * @param options Optional filtering and pagination options
 */
export async function* git_log_stream(
    driver: Driver,
    path: string,
    entity_type: EntityType,
    commit_range: CommitRange,
    options?: GitLogOptions | null,
): AsyncGenerator<GitLogEntry> {
    // Resolve refs to commit hashes
    const [startHash, endHash] = await Promise.all([
        resolveRef(driver, commit_range.startRef),
        commit_range.endRef
            ? resolveRef(driver, commit_range.endRef)
            : Promise.resolve(null),
    ]);

    // Fetch commits in range
    const commits = await fetchCommitsInRange(driver, startHash, endHash, commit_range);

    if (commits.length < 1) {
        // No commits in range
        return;
    }

    // The query returns the commits nearest to startRef first. Put the oldest
    // first, so that changes always read from older to newer, whatever the output order.
    if (commit_range.direction !== CommitHistoryDirection.Forward) {
        commits.reverse();
    }
    const newestFirst = (options?.order ?? "DESC") === "DESC";

    // Initialize pagination and filters
    const pagination = new PaginationTracker(
        options?.offset ?? 0,
        options?.limit ?? 50,
    );
    const status_filter = options?.status_filter?.map((s) => String(s)) ?? [];

    for await (const [older, newer] of commitPairs(
        driver,
        commits,
        newestFirst,
        entity_type,
        path,
    )) {
        const diff = await processCommitPair(
            driver,
            older,
            newer,
            path,
            status_filter,
        );

        if (diff) {
            const action = pagination.process();

            if (action === "yield" || action === "stop") {
                yield {
                    base_commit: older?.commit ?? null,
                    diffee_commit: newer.commit,
                    diff,
                };

                if (action === "stop") {
                    return;
                }
            }
            // "skip" - continue to next iteration without yielding
        }
    }
}

/**
 * Main git log function that returns all results.
 * Collects all entries from the stream and returns a GitLogResult.
 *
 * @param driver Neo4j driver instance
 * @param path Entity path to track
 * @param entity_type Type of entity (FILESYSTEM, REGISTRY, etc.)
 * @param commit_range Commit range to search within
 * @param options Optional filtering and pagination options
 */
export async function git_log(
    driver: Driver,
    path: string,
    entity_type: EntityType,
    commit_range: CommitRange,
    options?: GitLogOptions | null,
): Promise<GitLogResult> {
    const entries: GitLogEntry[] = [];
    const limit = options?.limit ?? 50;

    // Request one extra entry to determine if more results exist
    const internalOptions: GitLogOptions = {
        ...options,
        limit: limit + 1,
    };

    for await (const entry of git_log_stream(
        driver,
        path,
        entity_type,
        commit_range,
        internalOptions,
    )) {
        entries.push(entry);
    }

    // If we got more than the requested limit, there are more results
    const has_more = entries.length > limit;

    // Trim to the requested limit
    const trimmedEntries = entries.slice(0, limit);

    return {
        total_count: trimmedEntries.length,
        entries: trimmedEntries,
        has_more,
    };
}
