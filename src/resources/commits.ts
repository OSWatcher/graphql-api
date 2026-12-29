import { ManagedTransaction } from "neo4j-driver";
import { z } from "zod";
import { badInput } from "./errors.js";

export type CommitInfo = {
    hash: string;
    name: string;
    description: string | null;
    date: string;
};
export type Direction = "FORWARD" | "BACKWARD";

const RefSchema = z.string().min(1).max(255);
export const CommitRangeSchema = z.object({
    startRef: RefSchema,
    direction: z.enum(["FORWARD", "BACKWARD"]).default("BACKWARD"),
    include_updates: z.boolean().default(false),
    branch: RefSchema.optional().nullable(),
    endRef: RefSchema.optional().nullable(),
});
export type CommitRange = z.input<typeof CommitRangeSchema>;

/**
 * Build Cypher query for fetching commits based on CommitRange parameters
 *
 * @param direction - FORWARD or BACKWARD traversal
 * @param include_updates - Whether to include update/patch branches
 * @param branch - Optional branch name to filter commits
 * @param hasEndRef - Whether an endRef was provided (for range queries)
 */
export function buildCommitRangeQuery(
    direction: Direction,
    include_updates: boolean,
    branch: string | null,
    hasEndRef: boolean,
): string {
    // Determine relationship pattern
    let relationshipPattern: string;

    if (direction === "BACKWARD") {
        // BACKWARD: follow HAS_PREVIOUS forward
        relationshipPattern = include_updates
            ? "-[:HAS_PREVIOUS*0..]-(c)" // Undirected (includes update branches)
            : "-[:HAS_PREVIOUS*0..]->(c)"; // Directed (releases only)
    } else {
        // FORWARD: follow HAS_PREVIOUS backward
        relationshipPattern = include_updates
            ? "-[:HAS_PREVIOUS*0..]-(c)" // Undirected
            : "<-[:HAS_PREVIOUS*0..]-(c)"; // Reverse directed
    }

    // Build query
    let query = `
MATCH (start:Commit {hash: $startHash})`;

    // Add branch filter if specified - must aggregate before traversal
    // Get all commits reachable from the branch, not just the HEAD commit
    if (branch) {
        query += `
MATCH (branch:Branch {name: $branch})-[:TRACKS_COMMIT]->(branchHead:Commit)
MATCH (branchHead)-[:HAS_PREVIOUS*0..]->(tracked:Commit)
WITH start, COLLECT(tracked) as trackedCommits`;
    }
    // Add end ref for range queries
    if (hasEndRef) {
        query += `
MATCH (end:Commit {hash: $endHash})`;
        // Preserve trackedCommits in WITH clause if branch filter exists
        if (branch) {
            query += `
WITH start, end, trackedCommits`;
        }
    }

    // Add traversal pattern
    query += `
MATCH path = (start)${relationshipPattern}`;

    // Add WHERE clauses
    const whereClauses: string[] = [];

    if (branch) {
        whereClauses.push("c IN trackedCommits");
    }

    if (hasEndRef) {
        // Range query: ensure c is between start and end
        if (direction === "BACKWARD") {
            whereClauses.push("(c = end OR (c)-[:HAS_PREVIOUS*0..]->(end))");
        } else {
            whereClauses.push("(c = end OR (end)-[:HAS_PREVIOUS*0..]->(c))");
        }
    }

    if (whereClauses.length > 0) {
        query += `
WHERE ${whereClauses.join(" AND ")}`;
    }

    // Nearest first: git log relies on this order to pair commits
    query += `
RETURN c as commit
ORDER BY length(path)`;

    return query;
}

export const toCommit = (props: Record<string, unknown>): CommitInfo => ({
    hash: props.hash as string,
    name: props.name as string,
    description: (props.description as string | undefined) ?? null,
    date: String(props.date),
});

/** The commits of refs: a commit hash or a branch name. */
export async function commitsOf(
    tx: ManagedTransaction,
    refs: string[],
): Promise<CommitInfo[]> {
    const { records } = await tx.run(
        `
UNWIND $refs AS ref
OPTIONAL MATCH (c:Commit {hash: ref})
OPTIONAL MATCH (:Branch {name: ref})-[:TRACKS_COMMIT]->(head:Commit)
RETURN ref, properties(coalesce(c, head)) AS commit`,
        { refs: [...new Set(refs)] },
    );
    const commits = new Map(
        records.map((r) => [r.get("ref"), r.get("commit")]),
    );
    return refs.map((ref) => {
        const commit = commits.get(ref);
        if (!commit) throw badInput("Unknown commit or branch");
        return toCommit(commit);
    });
}

export const commitHashes = async (tx: ManagedTransaction, refs: string[]) =>
    (await commitsOf(tx, refs)).map(({ hash }) => hash);

/** The commits of a range, newest first. */
export async function commitsInRange(
    tx: ManagedTransaction,
    input: CommitRange,
): Promise<CommitInfo[]> {
    const parsed = CommitRangeSchema.safeParse(input);
    if (!parsed.success) throw badInput("Invalid commit range");
    const { startRef, endRef, direction, include_updates, branch } =
        parsed.data;

    const [startHash, endHash = null] = await commitHashes(
        tx,
        endRef ? [startRef, endRef] : [startRef],
    );
    const { records } = await tx.run(
        buildCommitRangeQuery(
            direction,
            include_updates,
            branch ?? null,
            endHash !== null,
        ),
        { startHash, endHash, branch },
    );
    // The nearest to startRef come first
    const commits = records.map((r) => toCommit(r.get("commit").properties));
    return direction === "FORWARD" ? commits.reverse() : commits;
}

export type ColumnArgs = {
    commits?: string[] | null;
    range?: CommitRange | null;
};

/** The commits of a view over many: the given ones, or a range with the oldest first. */
export async function columnsOf(
    tx: ManagedTransaction,
    { commits, range }: ColumnArgs,
): Promise<CommitInfo[]> {
    if (!commits === !range) {
        throw badInput("Give either commits or a range");
    }
    const listed = commits
        ? await commitsOf(tx, commits)
        : (await commitsInRange(tx, range!)).reverse();
    // Two refs can be the same commit
    return [...new Map(listed.map((c) => [c.hash, c])).values()];
}

/**
 * The branch of each commit. Most commits are in several, as a branch of updates continues the
 * main one: they belong to the branch with the fewest commits of its own, which is the main one.
 */
export function branchOfCommits(
    branches: { name: string; head: string }[],
    previous: Map<string, string | null>,
): Map<string, string> {
    const uses = new Map<string, number>();
    const paths = branches.map(({ name, head }) => {
        const path: string[] = [];
        for (
            let hash: string | null | undefined = head;
            hash;
            hash = previous.get(hash)
        ) {
            path.push(hash);
            uses.set(hash, (uses.get(hash) ?? 0) + 1);
        }
        return { name, path };
    });
    const own = new Map(
        paths.map(({ name, path }) => [
            name,
            path.filter((hash) => uses.get(hash) === 1).length,
        ]),
    );
    paths.sort(
        (a, b) =>
            own.get(a.name)! - own.get(b.name)! ||
            b.path.length - a.path.length,
    );
    const owners = new Map<string, string>();
    for (const { name, path } of paths) {
        for (const hash of path) {
            if (!owners.has(hash)) owners.set(hash, name);
        }
    }
    return owners;
}

export type CommitGraph = {
    commits: Map<string, CommitInfo>;
    /** The branch each commit belongs to */
    owners: Map<string, string>;
    branches: { name: string; head: string }[];
    previous: Map<string, string | null>;
};

/** Every commit, and the branch it belongs to. */
export async function commitGraph(
    tx: ManagedTransaction,
): Promise<CommitGraph> {
    const { records } = await tx.run(`
MATCH (c:Commit)
OPTIONAL MATCH (c)-[:HAS_PREVIOUS]->(p:Commit)
RETURN properties(c) AS commit, p.hash AS previous,
       [(b:Branch)-[:TRACKS_COMMIT]->(c) | b.name] AS branches`);
    const commits = new Map<string, CommitInfo>();
    const previous = new Map<string, string | null>();
    const branches: { name: string; head: string }[] = [];
    for (const record of records) {
        const commit = toCommit(record.get("commit"));
        commits.set(commit.hash, commit);
        previous.set(commit.hash, record.get("previous"));
        for (const name of record.get("branches")) {
            branches.push({ name, head: commit.hash });
        }
    }
    const owners = branchOfCommits(branches, previous);
    return { commits, owners, branches, previous };
}

/** The commits of the branches whose name starts with this, and the last one of each. */
export function commitsOfBranches(
    { branches, previous }: Pick<CommitGraph, "branches" | "previous">,
    prefix: string,
): { all: Set<string>; heads: Set<string> } {
    const heads = new Set(
        branches.flatMap(({ name, head }) =>
            name.startsWith(prefix) ? head : [],
        ),
    );
    const all = new Set(heads);
    for (const hash of all) {
        const before = previous.get(hash);
        if (before) all.add(before);
    }
    return { all, heads };
}
