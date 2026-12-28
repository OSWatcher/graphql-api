import neo4j, { ManagedTransaction } from "neo4j-driver";
import { badInput } from "./errors.js";
import { Catalog } from "./manifest.js";
import { Moved, movedDirectories, movedPath } from "./moved.js";
import { Located, matchChildren, NodeVersion, Ref } from "./nodes.js";
import { OffsetPage } from "./page.js";

export type ChangeStatus = "ADDED" | "MODIFIED" | "REMOVED" | "UNCHANGED";

const FROM_PROCEDURE: Record<string, ChangeStatus> = {
    NEW: "ADDED",
    MOD: "MODIFIED",
    DEL: "REMOVED",
    UNCHANGED: "UNCHANGED",
};

export type DiffArgs = {
    maxDepth?: number | null;
    withIntermediates: boolean;
    status?: ChangeStatus[] | null;
    nameContains?: string | null;
};

export type DiffRow = {
    status: ChangeStatus;
    kind: string;
    path: string;
    before: NodeVersion | null;
    after: NodeVersion | null;
};

const MAX_DEPTH = 100;

/**
 * To add after the rows of a table: an item that is removed at a path and added at
 * another one, because its directory moved, is the same. The name is the new one.
 */
const JOIN_MOVED = `
WITH type, ${movedPath("substring(path, 1)")} AS place,
     collect({status: status, path: path, old_props: old_props, new_props: new_props}) AS rows
WITH type, rows, [r IN rows WHERE r.status = 'DEL'] AS olds, [r IN rows WHERE r.status = 'NEW'] AS news
UNWIND CASE WHEN size(olds) = 1 AND size(news) = 1
    THEN [r IN rows WHERE NOT r.status IN ['DEL', 'NEW']] + {
        status: CASE olds[0].old_props.hash WHEN news[0].new_props.hash THEN 'UNCHANGED' ELSE 'MOD' END,
        path: news[0].path, old_props: olds[0].old_props, new_props: news[0].new_props}
    ELSE rows END AS row
WITH type, row.status AS status, row.path AS path, row.old_props AS old_props, row.new_props AS new_props
ORDER BY path, type
WHERE status IN $wanted`;

const diffQuery = ({ sides, nameContains, moved }: Params) => `
UNWIND $sides AS side
CALL oswatcher.diffTreesRecursive(
    side.kind, side.base, side.target, '', side.kinds, side.depth, $withIntermediates,
    ${moved.length > 0 ? "$wanted + ['DEL', 'NEW']" : "$status"}, side.entryPoint)
YIELD status, type, path, old_props, new_props
${moved.length > 0 ? JOIN_MOVED : ""}
${
    nameContains
        ? `${moved.length > 0 ? "AND" : "WHERE"} toLower(${
              sides.every(({ flat }) => flat)
                  ? "substring(path, 1)"
                  : "last(split(path, '/'))"
          }) CONTAINS toLower($nameContains)`
        : ""
}`;

/** The directories that moved, for a table attached to a directory: the names of its items can be paths. */
export async function movedNames(
    tx: ManagedTransaction,
    catalog: Catalog,
    base: Located | null,
    target: Located | null,
): Promise<Moved[]> {
    if (!base?.collection || !target || base.kind !== catalog.root.to) {
        return [];
    }
    const kinds = catalog
        .entryPoints(base.kind, base.collection)
        .map((edge) => edge.to);
    return catalog.below(kinds).edges.length > 0
        ? []
        : movedDirectories(tx, catalog, [base.hash, target.hash]);
}

/** Parameters of DIFF. Exported for the tests. */
export function diffParams(
    catalog: Catalog,
    base: Located | null,
    target: Located | null,
    { maxDepth, withIntermediates, status, nameContains }: DiffArgs,
    moved: Moved[] = [],
) {
    if (maxDepth != null && (maxDepth < 0 || maxDepth > MAX_DEPTH)) {
        throw badInput(`maxDepth must be between 0 and ${MAX_DEPTH}`);
    }
    if (base && target && base.collection !== target.collection) {
        throw badInput("The two selectors must end with the same entry point");
    }

    const side = (
        kind: string,
        collection: string | null,
        baseHash: string | null,
        targetHash: string | null,
    ) => {
        const { kinds, edges } = catalog.below(
            collection
                ? catalog.entryPoints(kind, collection).map((edge) => edge.to)
                : [kind],
        );
        const isLeaf = !collection && edges.length === 0;
        return {
            kind,
            kinds,
            entryPoint: collection ?? "",
            base: baseHash,
            target: targetHash,
            depth: neo4j.int(isLeaf ? 0 : (maxDepth ?? -1)),
            // Every path is a single name, even when it contains "/"
            flat: maxDepth === 1 || (!!collection && edges.length === 0),
        };
    };

    const either = base ?? target;
    const names = Object.keys(FROM_PROCEDURE).filter((name) =>
        status?.includes(FROM_PROCEDURE[name]),
    );
    return {
        sides: !either
            ? []
            : base && target && base.kind !== target.kind
              ? // The procedure compares one kind: report each side alone
                [
                    side(base.kind, base.collection, base.hash, null),
                    side(target.kind, target.collection, null, target.hash),
                ]
              : [
                    side(
                        either.kind,
                        either.collection,
                        base?.hash ?? null,
                        target?.hash ?? null,
                    ),
                ],
        withIntermediates,
        nameContains,
        moved,
        status: names,
        /** The same, when they are not left to the procedure */
        wanted: names.length > 0 ? names : ["NEW", "MOD", "DEL"],
    };
}

type Params = ReturnType<typeof diffParams>;

/** The procedure computes one row at a time: it stops at the end of the page. */
export async function diffPage(
    tx: ManagedTransaction,
    catalog: Catalog,
    params: Params,
    page: OffsetPage,
): Promise<{ items: DiffRow[]; next: string | null }> {
    const { records } = await tx.run(
        `${diffQuery(params)}
RETURN status, type AS kind, path, old_props, new_props
SKIP $skip LIMIT $limit`,
        { ...params, ...page.params },
    );
    return page.of(
        records.map((record) => {
            const row = record.toObject();
            const version = (props: Record<string, unknown> | null) =>
                props && {
                    kind: row.kind,
                    hash: props.hash as string,
                    props: catalog.props(row.kind, props),
                };
            return {
                status: FROM_PROCEDURE[row.status],
                kind: row.kind,
                path: row.path.slice(1),
                before: version(row.old_props),
                after: version(row.new_props),
            };
        }),
    );
}

export async function countDiff(
    tx: ManagedTransaction,
    params: Params,
): Promise<number> {
    const { records } = await tx.run(
        `${diffQuery(params)}
RETURN count(*) AS count`,
        params,
    );
    return records[0].get("count");
}

/** How the procedure joins names: no second `/` after a name that ends with one. */
const prefix = (name: string) =>
    name === "" || name.endsWith("/") ? name : `${name}/`;

/** Every name that this path can start with. */
const firstNames = (path: string) => [
    "",
    path,
    ...[...path.matchAll(/\//g)].flatMap(({ index }) => [
        path.slice(0, index),
        path.slice(0, index + 1),
    ]),
];

/** Is this row the compared node itself, not a child with an empty name? */
const isRoot = ({ path, kind, before, after }: DiffRow, root: Located) =>
    path === "" &&
    !root.collection &&
    kind === root.kind &&
    (after ?? before)!.hash === root.hash;

/**
 * The names that make the path of each row, which `/` alone cannot tell: they
 * may contain it. Follows every way to read the path, down to the known node.
 */
export async function diffNames(
    tx: ManagedTransaction,
    catalog: Catalog,
    base: Located | null,
    target: Located | null,
    rows: DiffRow[],
): Promise<string[][]> {
    const names: string[][] = rows.map(() => []);
    type Trail = Ref & { row: number; rest: string; names: string[] };
    let trails: Trail[] = rows.flatMap(({ path, after }, row) => {
        const root = after ? target : base;
        return !root || isRoot(rows[row], root)
            ? []
            : [
                  {
                      kind: root.kind,
                      hash: root.hash,
                      row,
                      rest: path,
                      names: [],
                  },
              ];
    });

    for (let depth = 0; trails.length > 0; depth++) {
        const matches = new Map<
            string,
            Awaited<ReturnType<typeof matchChildren>>
        >();
        for (const kind of new Set(trails.map((trail) => trail.kind))) {
            const parents = new Map<string, Set<string>>();
            for (const { hash, rest } of trails.filter(
                (trail) => trail.kind === kind,
            )) {
                const names = parents.get(hash) ?? new Set();
                parents.set(hash, names);
                firstNames(rest).forEach((name) => names.add(name));
            }
            const collection = (base ?? target)?.collection;
            const edges =
                depth === 0 && collection
                    ? catalog.entryPoints(kind, collection)
                    : catalog.inner(kind);
            for (const match of await matchChildren(tx, kind, edges, parents)) {
                const key = `${kind} ${match.parent}`;
                const siblings = matches.get(key);
                if (siblings) siblings.push(match);
                else matches.set(key, [match]);
            }
        }

        const next = new Map<string, Trail>();
        for (const trail of trails) {
            const { row, rest } = trail;
            const { kind, before, after } = rows[row];
            for (const child of matches.get(`${trail.kind} ${trail.hash}`) ??
                []) {
                if (
                    child.name === rest &&
                    child.kind === kind &&
                    child.hash === (after ?? before)!.hash
                ) {
                    names[row] = [...trail.names, child.name];
                } else if (rest.startsWith(prefix(child.name))) {
                    const left = rest.slice(prefix(child.name).length);
                    next.set(
                        `${row} ${left.length} ${child.kind} ${child.hash}`,
                        {
                            kind: child.kind,
                            hash: child.hash,
                            row,
                            rest: left,
                            names: [...trail.names, child.name],
                        },
                    );
                }
            }
        }
        trails = [...next.values()].filter(
            ({ row }) => names[row].length === 0,
        );
    }
    return names;
}
