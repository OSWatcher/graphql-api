import { ManagedTransaction } from "neo4j-driver";
import { z } from "zod";
import { CommitHistoryDirection } from "../ogm-types.js";
import { buildCommitRangeQuery } from "../queries.js";
import { CommitRangeSchema } from "../validation.js";
import { badInput } from "./errors.js";

export type CommitInfo = {
    hash: string;
    name: string;
    description: string | null;
    date: string;
};
export type CommitRange = z.input<typeof CommitRangeSchema>;

/** Commit hashes of refs: a commit hash or a branch name. */
export async function commitHashes(
    tx: ManagedTransaction,
    refs: string[],
): Promise<string[]> {
    const { records } = await tx.run(
        `
UNWIND $refs AS ref
OPTIONAL MATCH (c:Commit {hash: ref})
OPTIONAL MATCH (:Branch {name: ref})-[:TRACKS_COMMIT]->(head:Commit)
RETURN ref, coalesce(c.hash, head.hash) AS hash`,
        { refs: [...new Set(refs)] },
    );
    const hashes = new Map(records.map((r) => [r.get("ref"), r.get("hash")]));
    return refs.map((ref) => {
        const hash = hashes.get(ref);
        if (!hash) throw badInput("Unknown commit or branch");
        return hash;
    });
}

export const toCommit = (props: Record<string, unknown>): CommitInfo => ({
    hash: props.hash as string,
    name: props.name as string,
    description: (props.description as string | undefined) ?? null,
    date: String(props.date),
});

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
    return direction === CommitHistoryDirection.Forward
        ? commits.reverse()
        : commits;
}
