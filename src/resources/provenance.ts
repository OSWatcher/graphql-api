import { ManagedTransaction } from "neo4j-driver";
import { CommitInfo, toCommit } from "./commits.js";
import { Catalog } from "./manifest.js";
import { Ref, relTypes } from "./nodes.js";
import { OffsetPage } from "./page.js";
import { formatSelector } from "./selector.js";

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
    const { root } = catalog;
    const { records } = await tx.run(
        `
MATCH (n:${kind} {hash: $hash})
WITH n
${
    edges.length > 0
        ? `MATCH (n)<-[up:${relTypes(edges)}*0..]-(root:${root.to})`
        : "WITH n AS root, [] AS up"
}
MATCH (root)<-[:${root.rel}]-(c:Commit)
WITH up, c SKIP $skip LIMIT $limit
RETURN properties(c) AS commit,
       [r IN up | {from: labels(startNode(r)), rel: type(r), name: r.name}] AS up`,
        { hash, ...page.params },
    );
    return page.of(
        records.map((record) => {
            const up: { from: string[]; rel: string; name: string }[] =
                record.get("up");
            return {
                commit: toCommit(record.get("commit")),
                selector: formatSelector({
                    steps: up.reverse().map(({ from, rel, name }) => ({
                        rel: edges.some(
                            (edge) =>
                                edge.entryPoint &&
                                edge.rel === rel &&
                                from.includes(edge.from),
                        )
                            ? rel
                            : null,
                        name,
                    })),
                    collection: null,
                }),
            };
        }),
    );
}
