import neo4j, { ManagedTransaction } from "neo4j-driver";
import {
    CommitGraph,
    commitGraph,
    CommitInfo,
    commitsOfBranches,
    toCommit,
} from "./commits.js";
import { Catalog, Edge, PropRef } from "./manifest.js";
import { Ref, relTypes } from "./nodes.js";
import type { Occurrence } from "./provenance.js";
import { formatSelector } from "./selector.js";

/** Hashes per occurrence of a value: what one request may hold in memory */
const MAX_PLACES = 200_000;

export type Reference = {
    names: string[];
    kind: string;
    prop: string;
    value: string;
    title: string;
    tone?: string;
    targetKind: string;
    first: Occurrence;
    last: Occurrence;
    commitCount: number;
    current: boolean;
    branch: string;
};

/** A property with a value that something may refer to */
type Mention = Pick<Reference, "names" | "kind" | "prop" | "value"> & {
    ref: PropRef;
};

export type Step = { from: string[]; rel: string; name: string };

/** The selector of a way down to a node, from the relationships read on the way up. */
export const selectorOf = (up: Step[], edges: Edge[]) =>
    formatSelector({
        steps: [...up].reverse().map(({ from, rel, name }) => ({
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
    });

/**
 * `MATCH` of every way from a node `n` up to the commits `c`, and its steps. Without LIMIT the planner may
 * start from every commit instead: docs/explanation/query-optimization.md
 */
export const waysUp = (catalog: Catalog, edges: Edge[]) => `
WITH * LIMIT ${Number.MAX_SAFE_INTEGER}
${
    edges.length > 0
        ? `MATCH (n)<-[up:${relTypes(edges)}*0..]-(root:${catalog.root.to})`
        : "WITH *, n AS root, [] AS up"
}
MATCH (root)<-[:${catalog.root.rel}]-(c:Commit)`;
export const STEPS =
    "[r IN up | {from: labels(startNode(r)), rel: type(r), name: r.name}]";

/** What these nodes of one kind mention, and the nodes below them. By hash. */
async function mentionsOf(
    tx: ManagedTransaction,
    catalog: Catalog,
    kind: string,
    hashes: string[],
): Promise<Map<string, Mention[]>> {
    const { kinds, edges } = catalog.below([kind]);
    const mentioning = kinds.filter((k) => catalog.refs(k).length > 0);
    const mentions = new Map<string, Mention[]>();
    if (mentioning.length === 0) return mentions;
    const { records } = await tx.run(
        `
UNWIND $hashes AS hash
MATCH (top:${kind} {hash: hash})
${
    edges.length > 0
        ? `MATCH (top)-[down:${relTypes(edges)}*0..]->(n)`
        : "WITH hash, top AS n, [] AS down"
}
WHERE any(label IN labels(n) WHERE label IN $kinds)
RETURN hash, [r IN down | r.name] AS names, labels(n) AS labels, properties(n) AS props`,
        { hashes, kinds: mentioning },
    );
    for (const record of records) {
        const { hash, names, labels, props } = record.toObject();
        const kind = mentioning.find((k) => labels.includes(k))!;
        const found = catalog.refs(kind).flatMap(({ prop, ref }) =>
            props[prop] === undefined
                ? []
                : {
                      names,
                      kind,
                      prop,
                      value: String(props[prop]),
                      ref,
                  },
        );
        mentions.set(hash, [...(mentions.get(hash) ?? []), ...found]);
    }
    return mentions;
}

type Life = Pick<Reference, "first" | "last" | "commitCount" | "current">;

/** In which commits something has each value, where the reference looks for it. The values nothing has are left out. */
async function livesOf(
    tx: ManagedTransaction,
    catalog: Catalog,
    graph: CommitGraph,
    { kind, prop, branches = "", where }: PropRef,
    values: string[],
): Promise<Map<string, Life>> {
    const edges = catalog.above(kind);
    const { all, heads } = commitsOfBranches(graph, branches);
    const { records } = await tx.run(
        `
MATCH (n:${kind}) WHERE toString(n.${prop}) IN $values
${Object.keys(where)
    .map((name) => `AND toString(n.${name}) = $where.${name}`)
    .join("\n")}
${waysUp(catalog, edges)}
${branches ? "WHERE c.hash IN $commits" : ""}
WITH toString(n.${prop}) AS value, c, head(collect(${STEPS})) AS up
RETURN value, properties(c) AS commit, up
ORDER BY c.date, c.name LIMIT $limit`,
        {
            values,
            where: Object.fromEntries(
                Object.entries(where).map(([name, value]) => [
                    name,
                    String(value),
                ]),
            ),
            commits: branches ? [...all] : [],
            limit: neo4j.int(MAX_PLACES),
        },
    );
    const lives = new Map<string, Life>();
    for (const record of records) {
        const place = {
            commit: toCommit(record.get("commit")),
            selector: selectorOf(record.get("up"), edges),
        };
        const life = lives.get(record.get("value"));
        lives.set(record.get("value"), {
            first: life?.first ?? place,
            last: place,
            commitCount: (life?.commitCount ?? 0) + 1,
            current: heads.has(place.commit.hash) || (life?.current ?? false),
        });
    }
    return lives;
}

/** Where a reference looks: many properties have the same one */
const targetOf = ({ kind, prop, branches, where }: PropRef) =>
    JSON.stringify([kind, prop, branches, where]);

/** What refers to each node, or to something below it, the oldest first. In the order of `refs`. */
export async function referencesOf(
    tx: ManagedTransaction,
    catalog: Catalog,
    refs: Ref[],
): Promise<Reference[][]> {
    const byKind = new Map<string, Map<string, Mention[]>>();
    for (const kind of new Set(refs.map((ref) => ref.kind))) {
        const hashes = refs.flatMap((r) => (r.kind === kind ? r.hash : []));
        byKind.set(
            kind,
            await mentionsOf(tx, catalog, kind, [...new Set(hashes)]),
        );
    }
    const wanted = new Map<string, { ref: PropRef; values: Set<string> }>();
    for (const mentions of byKind.values()) {
        for (const { ref, value } of [...mentions.values()].flat()) {
            const target = targetOf(ref);
            const known = wanted.get(target);
            if (known) known.values.add(value);
            else wanted.set(target, { ref, values: new Set([value]) });
        }
    }
    if (wanted.size === 0) return refs.map(() => []);
    const graph = await commitGraph(tx);
    const lives = new Map<string, Map<string, Life>>();
    for (const [target, { ref, values }] of wanted) {
        lives.set(target, await livesOf(tx, catalog, graph, ref, [...values]));
    }
    return refs.map(({ kind, hash }) =>
        (byKind.get(kind)!.get(hash) ?? [])
            .flatMap(({ ref, ...mention }) => {
                const life = lives.get(targetOf(ref))!.get(mention.value);
                if (!life) return [];
                const branch = graph.owners.get(life.first.commit.hash) ?? "";
                const { title, tone, kind: targetKind } = ref;
                return {
                    ...mention,
                    title,
                    tone,
                    targetKind,
                    ...life,
                    branch,
                };
            })
            .sort((a, b) => compareDates(a.first.commit, b.first.commit)),
    );
}

export const compareDates = (a: CommitInfo, b: CommitInfo) =>
    Date.parse(a.date) - Date.parse(b.date);
