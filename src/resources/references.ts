import neo4j, { ManagedTransaction } from "neo4j-driver";
import { commitGraph, CommitInfo, toCommit } from "./commits.js";
import { Catalog, Edge } from "./manifest.js";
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
    targetKind: string;
    first: Occurrence;
    last: Occurrence;
    commitCount: number;
    current: boolean;
    branch: string;
};

/** A property with a value that something may refer to */
type Mention = Pick<
    Reference,
    "names" | "kind" | "prop" | "value" | "title" | "targetKind"
> & {
    targetProp: string;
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

/** `MATCH` of every way from a node `n` up to the commits `c`, and its steps */
export const waysUp = (catalog: Catalog, edges: Edge[]) => `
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
                      title: ref.title,
                      targetKind: ref.kind,
                      targetProp: ref.prop,
                  },
        );
        mentions.set(hash, [...(mentions.get(hash) ?? []), ...found]);
    }
    return mentions;
}

type Life = Pick<Reference, "first" | "last" | "commitCount" | "current">;

/** In which commits a kind has a node with each value. The values nothing has are left out. */
async function livesOf(
    tx: ManagedTransaction,
    catalog: Catalog,
    kind: string,
    prop: string,
    values: string[],
): Promise<Map<string, Life>> {
    const edges = catalog.above(kind);
    const { records } = await tx.run(
        `
MATCH (n:${kind}) WHERE toString(n.${prop}) IN $values
${waysUp(catalog, edges)}
WITH toString(n.${prop}) AS value, c, head(collect(${STEPS})) AS up
RETURN value, properties(c) AS commit, up, EXISTS { (:Branch)-[:TRACKS_COMMIT]->(c) } AS isHead
ORDER BY c.date, c.name LIMIT $limit`,
        { values, limit: neo4j.int(MAX_PLACES) },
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
            current: record.get("isHead") || (life?.current ?? false),
        });
    }
    return lives;
}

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
    const wanted = new Map<string, Mention[]>();
    for (const mentions of byKind.values()) {
        for (const mention of [...mentions.values()].flat()) {
            const target = `${mention.targetKind} ${mention.targetProp}`;
            const others = wanted.get(target);
            if (others) others.push(mention);
            else wanted.set(target, [mention]);
        }
    }
    const lives = new Map<string, Map<string, Life>>();
    for (const [target, mentions] of wanted) {
        const { targetKind, targetProp } = mentions[0];
        const values = [...new Set(mentions.map(({ value }) => value))];
        lives.set(
            target,
            await livesOf(tx, catalog, targetKind, targetProp, values),
        );
    }
    if (wanted.size === 0) return refs.map(() => []);
    const { owners } = await commitGraph(tx);
    return refs.map(({ kind, hash }) =>
        (byKind.get(kind)!.get(hash) ?? [])
            .flatMap(({ targetProp, ...mention }) => {
                const life = lives
                    .get(`${mention.targetKind} ${targetProp}`)!
                    .get(mention.value);
                if (!life) return [];
                const branch = owners.get(life.first.commit.hash) ?? "";
                return { ...mention, ...life, branch };
            })
            .sort((a, b) => compareDates(a.first.commit, b.first.commit)),
    );
}

export const compareDates = (a: CommitInfo, b: CommitInfo) =>
    Date.parse(a.date) - Date.parse(b.date);
