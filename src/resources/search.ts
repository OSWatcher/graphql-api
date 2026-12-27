import { Driver } from "neo4j-driver";
import { OpenTransaction, read, runQueries } from "../lib/run-queries.js";
import { sourceEntryPoints } from "./children.js";
import { CommitInfo, CommitRange, commitsInRange } from "./commits.js";
import { badInput } from "./errors.js";
import { Catalog, Edge } from "./manifest.js";
import { relTypes } from "./nodes.js";
import { formatSelector } from "./selector.js";

const MAX_TERM_LENGTH = 500;

export type SearchNamesInput = {
    term: string;
    range: CommitRange;
    kinds?: string[] | null;
    caseSensitive: boolean;
};

export type NameMatch = {
    commit: CommitInfo;
    selector: string;
    name: string;
    kind: string;
    hash: string;
};

/**
 * One query for the tree of the commits, and one per entry point for what is
 * attached to it. Null when no wanted kind is there.
 */
export function searchQuery(
    catalog: Catalog,
    entry: Edge | null,
    kinds: string[] | null,
    caseSensitive: boolean,
): { query: string; kinds: string[] } | null {
    const { root } = catalog;
    const tree = catalog.below([root.to]).edges;
    const { kinds: reachable, edges } = catalog.below([entry?.to ?? root.to]);
    const wanted = kinds
        ? reachable.filter((kind) => kinds.includes(kind))
        : reachable;
    if (wanted.length === 0) return null;

    const matches = (name: string) =>
        caseSensitive
            ? `${name} CONTAINS $term`
            : `toLower(${name}) CONTAINS toLower($term)`;
    const commit = `
UNWIND $commits AS commit
MATCH (:Commit {hash: commit})-[:${root.rel}]->(root:${root.to})`;

    const query = !entry
        ? `${commit}
MATCH (root)-[up:${relTypes(edges)}*1..]->(n)
WHERE ${matches("last(up).name")} AND any(label IN labels(n) WHERE label IN $kinds)
RETURN commit, [r IN up | r.name] AS up, null AS entry, [] AS down, labels(n) AS labels, n.hash AS hash`
        : // Without LIMIT the planner may start from every node of the kind, and
          // CALL keeps the two traversals apart: docs/explanation/query-optimization.md
          `${commit}
MATCH (root)-[up:${relTypes(tree)}*0..]->(source:${entry.from})
WHERE EXISTS { (source)-[:${entry.rel}]->() }
WITH commit, up, source LIMIT ${Number.MAX_SAFE_INTEGER}
MATCH (source)-[entry:${entry.rel}]->(top:${entry.to})
CALL {
  WITH entry, top
  WITH entry, top WHERE ${matches("entry.name")}
  RETURN [] AS down, top AS n${
      edges.length > 0
          ? `
  UNION ALL
  WITH top
  MATCH (top)-[down:${relTypes(edges)}*1..]->(n)
  WHERE ${matches("last(down).name")}
  RETURN down, n`
          : ""
  }
}
WITH * WHERE any(label IN labels(n) WHERE label IN $kinds)
RETURN commit, [r IN up | r.name] AS up, entry.name AS entry, [r IN down | r.name] AS down,
       labels(n) AS labels, n.hash AS hash`;
    return { query, kinds: wanted };
}

async function* searchIn(
    openTransaction: OpenTransaction,
    commits: Promise<Map<string, CommitInfo>>,
    entry: Edge | null,
    { query, kinds }: { query: string; kinds: string[] },
    term: string,
): AsyncGenerator<NameMatch> {
    const byHash = await commits;
    const { session, tx } = openTransaction();
    try {
        const result = tx.run(query, {
            commits: [...byHash.keys()],
            kinds,
            term,
        });
        for await (const record of result) {
            const row = record.toObject();
            const steps = row.up.map((name: string) => ({ rel: null, name }));
            if (entry) {
                steps.push({ rel: entry.rel, name: row.entry });
                for (const name of row.down) steps.push({ rel: null, name });
            }
            yield {
                commit: byHash.get(row.commit)!,
                selector: formatSelector({ steps, collection: null }),
                name: steps[steps.length - 1].name,
                kind: kinds.find((kind) => row.labels.includes(kind))!,
                hash: row.hash,
            };
        }
    } finally {
        await session.close();
    }
}

/** Names of nodes that contain the term. `return()` stops the search at once. */
export function searchNames(
    driver: Driver,
    catalog: Catalog,
    input: SearchNamesInput,
    timeoutMs: number,
): AsyncIterableIterator<NameMatch> {
    const { term, range, kinds, caseSensitive } = input;
    if (term === "" || term.length > MAX_TERM_LENGTH) {
        throw badInput(`The term must have 1 to ${MAX_TERM_LENGTH} characters`);
    }
    kinds?.forEach((kind) => catalog.kind(kind));

    return runQueries(driver, timeoutMs, (openTransaction) => {
        const commits = read(driver, async (tx) => {
            const list = await commitsInRange(tx, range);
            return new Map(list.map((commit) => [commit.hash, commit]));
        });
        // Every search awaits it, but there may be none
        commits.catch(() => {});
        return [null, ...sourceEntryPoints(catalog)].flatMap((entry) => {
            const search = searchQuery(
                catalog,
                entry,
                kinds ?? null,
                caseSensitive,
            );
            return search
                ? [searchIn(openTransaction, commits, entry, search, term)]
                : [];
        });
    });
}
