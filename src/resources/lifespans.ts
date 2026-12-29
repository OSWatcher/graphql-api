import neo4j, { ManagedTransaction } from "neo4j-driver";
import { CommitInfo, commitGraph } from "./commits.js";
import { badInput } from "./errors.js";
import { Catalog } from "./manifest.js";
import { analyzedCommits, fetchNodes, NodeVersion } from "./nodes.js";
import { OffsetPage } from "./page.js";
import {
    compareDates,
    Reference,
    referencesOf,
    selectorOf,
    Step,
    STEPS,
    waysUp,
} from "./references.js";

/** Every place of every node of a kind is read, even for one page */
const MAX_PLACES = 200_000;
const MAX_WORDS = 20;

export type Life = {
    hash: string;
    branch: string;
    selectors: string[];
    first: CommitInfo;
    last: CommitInfo;
    commitCount: number;
};

/** One life per node and branch: by branch, then by date, then by path. */
export function livesOf(
    places: { hash: string; commit: string; selector: string }[],
    commits: Map<string, CommitInfo>,
    owners: Map<string, string>,
): Life[] {
    const lives = new Map<
        string,
        Pick<Life, "hash" | "branch"> & {
            commits: Set<string>;
            selectors: Set<string>;
        }
    >();
    for (const { hash, commit, selector } of places) {
        const branch = owners.get(commit) ?? "";
        const key = `${hash} ${branch}`;
        const life = lives.get(key) ?? {
            hash,
            branch,
            commits: new Set<string>(),
            selectors: new Set<string>(),
        };
        lives.set(key, life);
        life.commits.add(commit);
        life.selectors.add(selector);
    }
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...lives.values()]
        .map(({ hash, branch, commits: hashes, selectors }) => {
            const known = [...hashes]
                .map((commit) => commits.get(commit)!)
                .sort(compareDates);
            return {
                hash,
                branch,
                selectors: [...selectors].sort(compare),
                first: known[0],
                last: known[known.length - 1],
                commitCount: known.length,
            };
        })
        .sort(
            (a, b) =>
                compare(a.branch, b.branch) ||
                compareDates(a.first, b.first) ||
                compare(a.selectors[0], b.selectors[0]) ||
                compare(a.hash, b.hash),
        );
}

/** Cypher: only the nodes that have each of `$words` in a text. There can be 300,000 to read, with 30 numbers each */
function hasWords(catalog: Catalog, kind: string): string {
    const texts = Object.entries(
        catalog.manifestOf(kind).kinds[kind].props,
    ).flatMap(([prop, { type }]) => (type === "string" ? `n.${prop}` : []));
    return `WHERE all(word IN $words WHERE any(text IN [${texts.join(", ")}]
      WHERE toLower(text) CONTAINS toLower(word)))`;
}

/** Every node of a kind, with when and where each branch has it. */
export async function lifespansPage(
    tx: ManagedTransaction,
    catalog: Catalog,
    kind: string,
    words: string[],
    page: OffsetPage,
): Promise<{
    isComplete: boolean;
    items: (Life & {
        partialCount: number;
        node: NodeVersion;
        references: Reference[];
    })[];
    next: string | null;
}> {
    if (words.length > MAX_WORDS) throw badInput(`At most ${MAX_WORDS} words`);
    const edges = catalog.above(catalog.kind(kind));
    const tooMany = { isComplete: false, items: [], next: null };
    if (words.length === 0) {
        // Neo4j knows it without reading them, and each one is in a place
        const { records } = await tx.run(
            `MATCH (n:${kind}) RETURN count(n) AS count`,
        );
        if (records[0]?.get("count") > MAX_PLACES) return tooMany;
    }
    const found = await tx.run(
        `
MATCH (n:${kind}) ${words.length > 0 ? hasWords(catalog, kind) : ""}
${waysUp(catalog, edges)}
RETURN n.hash AS hash, c.hash AS commit, ${STEPS} AS up LIMIT $limit`,
        { words, limit: neo4j.int(MAX_PLACES + 1) },
    );
    if (found.records.length > MAX_PLACES) {
        return tooMany;
    }
    const { commits, owners } = await commitGraph(tx);
    const analyzed = await analyzedCommits(tx, catalog, kind);
    const partial = new Map<string, number>();
    for (const [commit, branch] of owners) {
        if (!analyzed.has(commit)) {
            partial.set(branch, (partial.get(branch) ?? 0) + 1);
        }
    }

    // The same few paths are in most commits
    const selectors = new Map<string, string>();
    const selector = (up: Step[]) => {
        const key = JSON.stringify(up);
        const known = selectors.get(key) ?? selectorOf(up, edges);
        selectors.set(key, known);
        return known;
    };
    const lives = livesOf(
        found.records.map((record) => ({
            hash: record.get("hash"),
            commit: record.get("commit"),
            selector: selector(record.get("up")),
        })),
        commits,
        owners,
    );
    const { items, next } = page.of(lives.slice(page.offset));
    const refs = items.map(({ hash }) => ({ kind, hash }));
    const nodes = await fetchNodes(tx, catalog, refs);
    const references = await referencesOf(tx, catalog, refs);
    return {
        isComplete: true,
        items: items.map((life, i) => ({
            ...life,
            partialCount: partial.get(life.branch) ?? 0,
            node: nodes[i] as NodeVersion,
            references: references[i],
        })),
        next,
    };
}
