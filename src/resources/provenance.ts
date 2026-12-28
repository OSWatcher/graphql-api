import { ManagedTransaction } from "neo4j-driver";
import { CommitInfo, toCommit } from "./commits.js";
import { Catalog } from "./manifest.js";
import { Ref } from "./nodes.js";
import { OffsetPage } from "./page.js";
import { selectorOf, STEPS, waysUp } from "./references.js";

export type Occurrence = { commit: CommitInfo; selector: string };

/**
 * Walks up from the node. Every way up ends at a commit, so a page costs what
 * it returns, plus the pages before it: some nodes are in millions of places.
 */
export async function provenancePage(
    tx: ManagedTransaction,
    catalog: Catalog,
    { kind, hash }: Ref,
    page: OffsetPage,
): Promise<{ items: Occurrence[]; next: string | null }> {
    const edges = catalog.above(catalog.kind(kind));
    const { records } = await tx.run(
        `
MATCH (n:${kind} {hash: $hash})
WITH n
${waysUp(catalog, edges)}
WITH up, c SKIP $skip LIMIT $limit
RETURN properties(c) AS commit, ${STEPS} AS up`,
        { hash, ...page.params },
    );
    return page.of(
        records.map((record) => ({
            commit: toCommit(record.get("commit")),
            selector: selectorOf(record.get("up"), edges),
        })),
    );
}
