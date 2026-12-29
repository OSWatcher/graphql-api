import neo4j, { ManagedTransaction } from "neo4j-driver";
import { ColumnArgs, columnsOf, CommitInfo } from "./commits.js";
import { badInput } from "./errors.js";
import { follow, isIdentified } from "./identity.js";
import { Catalog, Edge } from "./manifest.js";
import { NodeVersion, Ref, relTypes, Resolved, resolveAll } from "./nodes.js";
import { OffsetPage } from "./page.js";
import { Reference } from "./references.js";
import { formatSelector, parseSelector, Selector } from "./selector.js";

/** Rows × commits: what one request may hold in memory */
const MAX_CELLS = 300_000;
/** A selector is followed step by step: it costs more than a child */
const MAX_RESOLVED_CELLS = 50_000;

export type RowSet = "STABLE" | "COMMON" | "UNIQUE";

export type MatrixArgs = ColumnArgs & {
    rows?: { selector: string; kind?: string | null }[] | null;
    childrenOf?: string | null;
    nameContains?: string | null;
    ignoreCase: boolean;
    set?: RowSet | null;
};

/** One row before it is summarized. `cells` has one item per commit. */
export type Line = {
    name: string;
    selector: string;
    kind: string | null;
    cells: Resolved[];
};

const ABSENT: Resolved = { state: "ABSENT", nodes: [] };

/**
 * Where the row is, and whether it changes.
 *
 * @param counted The commits "every commit" is about: the others tell nothing
 */
export function summarize({ cells }: Pick<Line, "cells">, counted: boolean[]) {
    // A name can lead to several nodes: they are all compared
    const present = cells.flatMap(({ nodes }, column) =>
        nodes.length > 0
            ? [
                  {
                      column,
                      hashes: nodes
                          .map(({ kind, hash }) => `${kind} ${hash}`)
                          .join(),
                  },
              ]
            : [],
    );
    const distinctHashes = new Set(present.map(({ hashes }) => hashes)).size;
    const common =
        present.length > 0 && present.length === counted.filter(Boolean).length;
    return {
        presentIn: present.length,
        distinctHashes,
        first: present[0]?.column ?? null,
        last: present[present.length - 1]?.column ?? null,
        sets: {
            STABLE: common && distinctHashes === 1,
            COMMON: common,
            UNIQUE: present.length === 1,
        } satisfies Record<RowSet, boolean>,
    };
}

type Found = Ref & { name: string; order: number; columns: number[] };

/** The children of one kind of container, each with the commits that have it. */
async function childrenIn(
    tx: ManagedTransaction,
    kind: string,
    edges: Edge[],
    containers: Map<string, number[]>,
    nameContains?: string | null,
): Promise<Found[]> {
    const { records } = await tx.run(
        `
UNWIND $containers AS container
MATCH (:${kind} {hash: container.hash})-[r:${relTypes(edges)}]->(c)
${nameContains ? "WHERE toLower(r.name) CONTAINS toLower($nameContains)" : ""}
WITH container, r, c LIMIT $limit
WITH r.name AS name, type(r) AS rel, c, collect(container.hash) AS containers
RETURN name, rel, labels(c) AS labels, c.hash AS hash, containers`,
        {
            containers: [...containers.keys()].map((hash) => ({ hash })),
            nameContains,
            limit: neo4j.int(MAX_CELLS + 1),
        },
    );
    let total = 0;
    const found = records.flatMap((record) => {
        const {
            name,
            rel,
            labels,
            hash,
            containers: parents,
        } = record.toObject();
        total += parents.length;
        const order = edges.findIndex(
            (edge) => edge.rel === rel && labels.includes(edge.to),
        );
        return order < 0
            ? []
            : {
                  name,
                  hash,
                  order,
                  kind: edges[order].to,
                  columns: parents.flatMap(
                      (parent: string) => containers.get(parent)!,
                  ),
              };
    });
    if (total > MAX_CELLS) throw tooLarge();
    return found;
}

const tooLarge = () =>
    badInput("Too many cells: use fewer commits, fewer rows or nameContains");

/** Does one commit have two different values of `by` in this group? */
function coexist(group: Found[], by: (found: Found) => string): boolean {
    const seen = new Map<number, string>();
    return group.some((found) =>
        found.columns.some((column) => {
            const value = seen.get(column) ?? by(found);
            seen.set(column, value);
            return value !== by(found);
        }),
    );
}

const groupBy = (found: Found[], by: (found: Found) => string): Found[][] => {
    const groups = new Map<string, Found[]>();
    for (const item of found) {
        const key = by(item);
        const group = groups.get(key);
        if (group) group.push(item);
        else groups.set(key, [item]);
    }
    return [...groups.values()];
};

/**
 * One row per name. What one commit has side by side must not share a row: the
 * spellings that differ by case, then the kinds (a registry key and a value).
 */
export function childLines(
    found: Found[],
    container: Selector,
    states: Resolved["state"][],
    ignoreCase: boolean,
): Line[] {
    const byName = (item: Found) => item.name;
    const byKind = (item: Found) => item.kind;
    const split = (groups: Found[][], by: (item: Found) => string) =>
        groups.flatMap((group) =>
            coexist(group, by) ? groupBy(group, by) : [group],
        );
    const names = groupBy(
        found,
        ignoreCase ? (item) => item.name.toLowerCase() : byName,
    );

    return split(split(names, byName), byKind)
        .map((group) => {
            const cells: Resolved[] = states.map((state) =>
                state === "NOT_EXTRACTED" ? { state, nodes: [] } : ABSENT,
            );
            let latest = group[0];
            group.sort(
                (a, b) => a.order - b.order || (a.hash < b.hash ? -1 : 1),
            );
            for (const item of group) {
                if (item.columns.some((c) => c > Math.max(...latest.columns))) {
                    latest = item;
                }
                for (const column of item.columns) {
                    const nodes = [
                        ...cells[column].nodes,
                        { kind: item.kind, hash: item.hash },
                    ];
                    cells[column] = { state: "FOUND", nodes };
                }
            }
            // The spelling of the last commit that has it
            const { name } = latest;
            const kinds = new Set(group.map(byKind));
            return {
                order: Math.min(...group.map(({ order }) => order)),
                name,
                selector: formatSelector({
                    steps: [
                        ...container.steps,
                        { rel: container.collection, name },
                    ],
                    collection: null,
                }),
                kind: kinds.size === 1 ? group[0].kind : null,
                cells,
            };
        })
        .sort(
            (a, b) =>
                a.order - b.order ||
                (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        );
}

/** Every row, even for one page: the sets are about all of them. */
async function buildMatrix(
    tx: ManagedTransaction,
    catalog: Catalog,
    args: MatrixArgs,
): Promise<{
    commits: CommitInfo[];
    lines: Line[];
    /** For a container, the commits that have it */
    counted: boolean[] | null;
}> {
    const { rows, childrenOf, ignoreCase } = args;
    if (!rows === !childrenOf) throw badInput("Give either rows or childrenOf");
    if (args.nameContains && !childrenOf) {
        throw badInput("nameContains only filters childrenOf");
    }
    const commits = await columnsOf(tx, args);

    if (rows) {
        if (rows.length * commits.length > MAX_RESOLVED_CELLS) throw tooLarge();
        const targets = rows.map(({ selector, kind }) => {
            const parsed = parseSelector(selector);
            if (parsed.collection) {
                throw badInput("The selector of a row must end with a name");
            }
            return { selector: parsed, kind };
        });
        const hashes = commits.map(({ hash }) => hash);
        const isFixed = ({ selector }: (typeof targets)[number]) =>
            !isIdentified(catalog, selector);
        const fixed = await resolveAll(
            tx,
            catalog,
            targets
                .filter(isFixed)
                .flatMap((target) =>
                    hashes.map((commit) => ({ ...target, commit })),
                ),
            ignoreCase,
        );
        const cells: Resolved[][] = [];
        for (const target of targets) {
            cells.push(
                isFixed(target)
                    ? fixed.splice(0, hashes.length)
                    : await follow(tx, catalog, hashes, target, ignoreCase),
            );
        }
        return {
            commits,
            counted: null,
            lines: targets.map(({ selector, kind }, i) => ({
                name: selector.steps[selector.steps.length - 1]?.name ?? "/",
                selector: formatSelector(selector),
                kind: kind ?? null,
                cells: cells[i],
            })),
        };
    }

    const container = parseSelector(childrenOf!);
    const resolved = await follow(
        tx,
        catalog,
        commits.map(({ hash }) => hash),
        { selector: container },
        ignoreCase,
    );
    // Commits share most of their nodes: read each container once
    const byKind = new Map<string, Map<string, number[]>>();
    resolved.forEach(({ nodes: [node] }, column) => {
        if (!node) return;
        const containers = byKind.get(node.kind) ?? new Map<string, number[]>();
        byKind.set(node.kind, containers);
        const columns = containers.get(node.hash) ?? [];
        containers.set(node.hash, [...columns, column]);
    });
    let found: Found[] = [];
    const counted = commits.map(() => false);
    for (const [kind, containers] of byKind) {
        const edges = container.collection
            ? catalog.entryPoints(kind, container.collection)
            : catalog.inner(kind);
        if (edges.length > 0) {
            [...containers.values()].flat().forEach((c) => (counted[c] = true));
            found = found.concat(
                await childrenIn(
                    tx,
                    kind,
                    edges,
                    containers,
                    args.nameContains,
                ),
            );
        }
    }
    const lines = childLines(
        found,
        container,
        resolved.map(({ state }) => state),
        ignoreCase,
    );
    resolved.forEach(({ nodes: [node] }, column) => {
        if (!node?.at) return;
        const { steps, collection } = parseSelector(node.at);
        for (const { name, cells } of lines) {
            const at = formatSelector({
                steps: [...steps, { rel: collection, name }],
                collection: null,
            });
            const { state, nodes } = cells[column];
            cells[column] = { state, nodes: nodes.map((n) => ({ ...n, at })) };
        }
    });
    return { commits, counted, lines };
}

/** The references of a node are looked for in many commits */
const MAX_REFERRED_NODES = 1000;

/**
 * @param load Reads the props of the page, when a client asks for them
 * @param refer Finds the references of its nodes, likewise
 */
export async function matrixPage(
    tx: ManagedTransaction,
    catalog: Catalog,
    args: MatrixArgs,
    page: OffsetPage,
    load: (refs: Ref[]) => Promise<(NodeVersion | null)[]>,
    refer: (refs: Ref[]) => Promise<Reference[][]>,
) {
    const { commits, lines, counted } = await buildMatrix(tx, catalog, args);
    const rows = lines.map((line) => ({
        ...line,
        ...summarize(
            line,
            counted ?? line.cells.map(({ state }) => state !== "NOT_EXTRACTED"),
        ),
    }));
    const sizeOf = (set: RowSet) => rows.filter(({ sets }) => sets[set]).length;
    const { items, next } = page.of(
        (args.set ? rows.filter(({ sets }) => sets[args.set!]) : rows).slice(
            page.offset,
        ),
    );

    const shown = items.map(({ cells }) => cells.map(({ nodes }) => nodes[0]));
    let loaded: Promise<Map<string, NodeVersion>> | undefined;
    const propsOf = async ({ kind, hash }: Ref) => {
        loaded ??= load(
            items.flatMap(({ cells }) => cells.flatMap(({ nodes }) => nodes)),
        ).then(
            (nodes) => new Map(nodes.map((n) => [`${n!.kind} ${n!.hash}`, n!])),
        );
        return (await loaded).get(`${kind} ${hash}`)!.props;
    };
    let referred: Promise<Map<string, Reference[]>> | undefined;
    const referencesOf = async ({ kind, hash }: Ref) => {
        const nodes = new Map(
            shown.flat().map((ref) => [`${ref?.kind} ${ref?.hash}`, ref]),
        );
        const keys = [...nodes.keys()].filter((key) => nodes.get(key));
        if (keys.length > MAX_REFERRED_NODES) {
            throw badInput("Too many nodes to ask for their references");
        }
        referred ??= refer(keys.map((key) => nodes.get(key)!)).then(
            (found) => new Map(found.map((list, i) => [keys[i], list])),
        );
        return (await referred).get(`${kind} ${hash}`)!;
    };
    const at = (column: number | null) =>
        column === null ? null : commits[column];

    return {
        commits,
        containerIn: counted && counted.filter(Boolean).length,
        rowCount: rows.length,
        stableCount: sizeOf("STABLE"),
        commonCount: sizeOf("COMMON"),
        uniqueCount: sizeOf("UNIQUE"),
        rows: items.map((row, i) => ({
            ...row,
            firstCommit: at(row.first),
            lastCommit: at(row.last),
            constant: row.sets.STABLE,
            cells: row.cells.map(({ state, nodes }, column) => {
                const node = shown[i][column];
                return {
                    state,
                    kind: node?.kind,
                    hash: node?.hash,
                    selector: node?.at === row.selector ? null : node?.at,
                    props: node && (() => propsOf(node)),
                    references: node && (() => referencesOf(node)),
                    others: () =>
                        nodes.slice(1).map((other) => ({
                            kind: other.kind,
                            hash: other.hash,
                            props: () => propsOf(other),
                        })),
                };
            }),
        })),
        next,
    };
}
