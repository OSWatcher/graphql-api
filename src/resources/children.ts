import neo4j, { ManagedTransaction } from "neo4j-driver";
import { badInput } from "./errors.js";
import { Catalog, Edge } from "./manifest.js";
import {
    Located,
    projection,
    relTypes,
    ResourceNode,
    fetchNodes,
    toNode,
} from "./nodes.js";
import { OffsetPage, pageSize } from "./page.js";
import { formatSelector } from "./selector.js";

export type Child = { name: string; rel: string; node: ResourceNode };

/** Position of the last child of a page: index of its edge, name, hash */
type Position = [number, string, string];

const encodeCursor = (position: Position) =>
    Buffer.from(JSON.stringify(position)).toString("base64url");

function decodeCursor(cursor: string): Position {
    try {
        const position = JSON.parse(
            Buffer.from(cursor, "base64url").toString(),
        );
        const [edge, name, hash, ...rest] = position;
        if (
            Number.isInteger(edge) &&
            typeof name === "string" &&
            typeof hash === "string" &&
            rest.length === 0
        ) {
            return [edge, name, hash];
        }
    } catch {
        // Same error as below
    }
    throw badInput("Invalid cursor");
}

/** The edges to list, checked against the manifests. */
export function childEdges(
    catalog: Catalog,
    { kind, collection }: Located,
    rel?: string | null,
): Edge[] {
    const wanted = rel ?? collection;
    if (!wanted) return catalog.inner(kind);
    const edges = [...catalog.entryPoints(kind), ...catalog.inner(kind)].filter(
        (edge) => edge.rel === wanted,
    );
    if (edges.length === 0) {
        throw badInput("No such relationship from this kind of node");
    }
    return edges;
}

const childMatch = (edge: Edge, nameContains?: string | null) => `
MATCH (:${edge.from} {hash: $hash})-[r:${edge.rel}]->(c:${edge.to})
WHERE true${nameContains ? " AND toLower(r.name) CONTAINS toLower($nameContains)" : ""}`;

export async function listChildren(
    tx: ManagedTransaction,
    catalog: Catalog,
    parent: Located,
    edges: Edge[],
    args: {
        nameContains?: string | null;
        first: number;
        after?: string | null;
    },
): Promise<{ items: Child[]; next: string | null }> {
    const size = pageSize(args.first);
    const after = args.after ? decodeCursor(args.after) : null;
    const rows: { position: Position; child: Child }[] = [];

    for (let i = after?.[0] ?? 0; i < edges.length; i++) {
        const edge = edges[i];
        const resume = after?.[0] === i;
        const { records } = await tx.run(
            `${childMatch(edge, args.nameContains)}${resume ? " AND (r.name > $name OR (r.name = $name AND c.hash > $last))" : ""}
WITH r.name AS name, c ORDER BY name, c.hash LIMIT $limit
RETURN name, ${projection(catalog, edge.to)} AS node`,
            {
                hash: parent.hash,
                nameContains: args.nameContains,
                name: after?.[1],
                last: after?.[2],
                limit: neo4j.int(size + 1 - rows.length),
            },
        );
        for (const record of records) {
            const name: string = record.get("name");
            const node = toNode(catalog, edge.to, record.get("node"));
            rows.push({
                position: [i, name, node.hash],
                child: { name, rel: edge.rel, node },
            });
        }
        if (rows.length > size) break;
    }

    return {
        items: rows.slice(0, size).map(({ child }) => child),
        next: rows.length > size ? encodeCursor(rows[size - 1].position) : null,
    };
}

export async function countChildren(
    tx: ManagedTransaction,
    parent: Located,
    edges: Edge[],
    nameContains?: string | null,
): Promise<number> {
    let total = 0;
    for (const edge of edges) {
        const { records } = await tx.run(
            `${childMatch(edge, nameContains)}
RETURN count(*) AS count`,
            { hash: parent.hash, nameContains },
        );
        total += records[0].get("count");
    }
    return total;
}

/** The resources that can be attached to the tree of a commit */
export const sourceEntryPoints = (catalog: Catalog): Edge[] =>
    catalog
        .below([catalog.root.to])
        .kinds.flatMap((kind) => catalog.collections(kind));

/** Which entry points attach something to the tree of a commit, in the order of the manifests. */
export async function entryPointsOf(
    tx: ManagedTransaction,
    catalog: Catalog,
    commit: string,
): Promise<string[]> {
    const { root } = catalog;
    const rels = new Set(sourceEntryPoints(catalog).map(({ rel }) => rel));
    if (rels.size === 0) return [];
    const { records } = await tx.run(
        `
MATCH (:Commit {hash: $commit})-[:${root.rel}]->(root:${root.to})
MATCH (root)-[:${relTypes(catalog.below([root.to]).edges)}*0..]->(n)
WITH DISTINCT n
MATCH (n)-[r:${[...rels].join("|")}]->()
RETURN DISTINCT type(r) AS rel`,
        { commit },
    );
    const found = new Set(records.map((record) => record.get("rel")));
    return [...rels].filter((rel) => found.has(rel));
}

/** Where the resources of a commit are, by path. */
export async function listResources(
    tx: ManagedTransaction,
    catalog: Catalog,
    commit: string,
    rel: string | null | undefined,
    page: OffsetPage,
) {
    if (rel) catalog.entryRel(rel);
    const { root } = catalog;
    const entries = sourceEntryPoints(catalog).filter(
        (edge) => !rel || edge.rel === rel,
    );
    if (entries.length === 0) return { items: [], next: null };

    const tree = catalog.below([root.to]).edges;
    const { records } = await tx.run(
        `
MATCH (:Commit {hash: $commit})-[:${root.rel}]->(root:${root.to})
MATCH (root)-[up:${relTypes(tree)}*0..]->(n)
WHERE EXISTS { (n)-[:${relTypes(entries)}]->() }
WITH n, [r IN up | r.name] AS names
UNWIND [${entries
            .map(
                (e) =>
                    `{rel: '${e.rel}', count: COUNT { (n)-[:${e.rel}]->() }}`,
            )
            .join(", ")}] AS entry
WITH n, names, entry WHERE entry.count > 0
ORDER BY names, entry.rel SKIP $skip LIMIT $limit
OPTIONAL MATCH (n)-[r:${relTypes(entries)}]->(c)
WHERE entry.count = 1 AND type(r) = entry.rel
RETURN names, labels(n) AS labels, n.hash AS hash, entry.rel AS rel, entry.count AS count,
       r.name AS rootName, c.hash AS rootHash
ORDER BY names, rel`,
        { commit, ...page.params },
    );
    const { items, next } = page.of(records.map((r) => r.toObject()));

    const edges = items.map(
        (row) =>
            entries.find(
                (e) => e.rel === row.rel && row.labels.includes(e.from),
            )!,
    );
    const roots = await fetchNodes(
        tx,
        catalog,
        items.map((row, i) =>
            row.rootHash ? { kind: edges[i].to, hash: row.rootHash } : null,
        ),
    );
    return {
        items: items.map((row, i) => {
            const { from, title, display } = edges[i];
            const node = roots[i];
            return {
                path: formatSelector({
                    steps: row.names.map((name: string) => ({
                        rel: null,
                        name,
                    })),
                    collection: null,
                }),
                kind: from,
                hash: row.hash,
                rel: row.rel,
                title,
                display,
                count: row.count,
                root: node && { name: row.rootName, rel: row.rel, node },
            };
        }),
        next,
    };
}
