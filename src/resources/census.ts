import neo4j, { ManagedTransaction } from "neo4j-driver";
import { ColumnArgs, CommitInfo, commitHashes, columnsOf } from "./commits.js";
import { badInput } from "./errors.js";
import { Catalog, Edge } from "./manifest.js";
import { Ref, relTypes, resolveAll } from "./nodes.js";
import { OffsetPage } from "./page.js";
import { formatSelector, parseSelector, Step } from "./selector.js";

/** Every directory of each commit is read, once for all of them: this is what takes time */
const MAX_COMMITS = 100;
/** Directories × values, all of them in memory */
const MAX_ROWS = 1_000_000;
/** Commits × values. A property that identifies its node has no histogram */
const MAX_COUNTS = 20_000;
const MAX_PATH = 20;
/** The value of an item when no property is asked for */
const PRESENT = "present";

export type CensusInput = {
    items: string;
    path: string[];
    prop?: string | null;
    ignoreCase: boolean;
};
type Change = { from?: string | null; to?: string | null };

type Spec = {
    /** The entry point, once per kind it attaches something to */
    entries: Edge[];
    /** The directory the items are below */
    under: Step[];
    /** The edges to follow for each name of the path below an item */
    hops: Edge[][];
    /** The kinds of the node that has the value */
    kinds: string[];
    path: string[];
    /** Declared by one of `kinds` in its manifest */
    prop: string | null;
    ignoreCase: boolean;
};

/** Checks what a client asks to count. */
export function censusSpec(
    catalog: Catalog,
    { items, path, prop, ignoreCase }: CensusInput,
): Spec {
    const { steps: under, collection } = parseSelector(items);
    if (!collection || under.some(({ rel }) => rel)) {
        throw badInput(
            "items must be a directory and an entry point: /usr::RELATIONSHIP",
        );
    }
    catalog.entryRel(collection);
    const entries = catalog
        .below([catalog.root.to])
        .kinds.flatMap((kind) => catalog.entryPoints(kind, collection));
    if (entries.length === 0) {
        throw badInput("This entry point attaches nothing to a file");
    }

    if (path.length > MAX_PATH) throw badInput("path is too long");
    let kinds = entries.map(({ to }) => to);
    const hops = path.map(() => {
        const edges = [...new Set(kinds)].flatMap((kind) =>
            catalog.inner(kind),
        );
        if (edges.length === 0) {
            throw badInput("path goes further down than the manifest");
        }
        kinds = edges.map(({ to }) => to);
        return edges;
    });
    if (prop != null) {
        kinds = kinds.filter((kind) => catalog.hasProp(kind, prop));
        if (kinds.length === 0) {
            throw badInput("No manifest declares this property there");
        }
    }
    return {
        entries,
        under,
        hops,
        kinds: [...new Set(kinds)],
        path,
        prop: prop ?? null,
        ignoreCase,
    };
}

const fold = ({ ignoreCase }: Spec, expression: string) =>
    ignoreCase ? `toLower(${expression})` : expression;
const isOneOf = (variable: string, kinds: string[]) =>
    `(${[...new Set(kinds)].map((kind) => `${variable}:${kind}`).join(" OR ")})`;

/** The edges on the way from the root of a commit to what the items are attached to. */
function wayTo(catalog: Catalog, { entries }: Spec): Edge[] {
    const tree = new Set(catalog.below([catalog.root.to]).edges);
    return entries
        .flatMap(({ from }) => catalog.above(from))
        .filter((edge) => tree.has(edge));
}

/**
 * One row per item: `start`, `up` (the edges from there to the file), `n` (the
 * file), `e` (the edge to the item) and `top` (the item).
 */
function itemsQuery(catalog: Catalog, spec: Spec, startKind: string): string {
    const { entries } = spec;
    const sources = entries.map(({ from }) => from);
    return `
UNWIND $starts AS start
MATCH (root:${startKind} {hash: start})
MATCH (root)-[up:${relTypes(wayTo(catalog, spec))}*0..]->(n)
WHERE ${isOneOf("n", sources)} AND EXISTS { (n)-[:${entries[0].rel}]->() }
WITH start, up, n LIMIT ${Number.MAX_SAFE_INTEGER}
MATCH (n)-[e:${entries[0].rel}]->(top)
${
    isByName(catalog, spec)
        ? `WITH *, ${fold(spec, `reduce(at = '', r IN up | at + '/' + r.name) + CASE WHEN e.name STARTS WITH '/' THEN e.name ELSE '' END`)} AS at
WHERE at = $under OR at STARTS WITH $under + '/'`
        : ""
}`;
}

/** To add after the items: what is counted, as text. Null when it is not there. */
function valueQuery(spec: Spec): string {
    const { hops, kinds, prop } = spec;
    const value = (node: string) =>
        prop === null ? `'${PRESENT}'` : `toString(${node}.${prop})`;
    if (hops.length === 0) {
        return `
WITH *, CASE WHEN ${isOneOf("top", kinds)} THEN ${value("top")} END AS value`;
    }
    const last = `d${hops.length - 1}`;
    const pattern = hops
        .map((edges, i) => `-[r${i}:${relTypes(edges)}]->(d${i})`)
        .join("");
    const names = hops.map(
        (_, i) => `${fold(spec, `r${i}.name`)} = $path[${i}]`,
    );
    // A name can lead to several nodes: always count the same one
    return `
CALL {
  WITH top
  OPTIONAL MATCH (top)${pattern}
  WHERE ${names.join(" AND ")} AND ${isOneOf(last, kinds)}${prop === null ? "" : ` AND ${last}.${prop} IS NOT NULL`}
  RETURN CASE WHEN ${last} IS NOT NULL THEN ${value(last)} END AS value
  ORDER BY ${last}.hash LIMIT 1
}`;
}

/**
 * What is attached to a directory is about all that is below it: its items are
 * read from there, and their names say where they belong.
 */
const startsAtRoot = (catalog: Catalog, { entries }: Spec) =>
    entries.some(({ from }) => catalog.inner(from).length > 0);

/** Is the wanted directory only known from the names of the items? */
const isByName = (catalog: Catalog, spec: Spec) =>
    startsAtRoot(catalog, spec) && spec.under.length > 0;

/** The nodes to start from, by kind: the wanted directory in each commit. */
async function startsOf(
    tx: ManagedTransaction,
    catalog: Catalog,
    spec: Spec,
    commits: string[],
): Promise<{ kind: string; hash: string | null }[]> {
    const steps = startsAtRoot(catalog, spec) ? [] : spec.under;
    const resolved = await resolveAll(
        tx,
        catalog,
        commits.map((commit) => ({
            commit,
            selector: { steps, collection: null },
        })),
        spec.ignoreCase,
    );
    return resolved.map(
        ({ nodes }) => nodes[0] ?? { kind: catalog.root.to, hash: null },
    );
}

const paramsOf = (spec: Spec) => {
    const text = (value: string) =>
        spec.ignoreCase ? value.toLowerCase() : value;
    return {
        path: spec.path.map(text),
        under: text(spec.under.map(({ name }) => `/${name}`).join("")),
    };
};

export async function census(
    tx: ManagedTransaction,
    catalog: Catalog,
    spec: Spec,
    args: ColumnArgs,
) {
    const commits = await columnsOf(tx, args);
    if (commits.length > MAX_COMMITS) {
        throw badInput(`At most ${MAX_COMMITS} commits`);
    }
    const starts = await startsOf(
        tx,
        catalog,
        spec,
        commits.map(({ hash }) => hash),
    );

    const refs = starts.filter((start): start is Ref => start.hash !== null);
    const counts = await (isByName(catalog, spec) ? countPaths : countNodes)(
        tx,
        catalog,
        spec,
        refs,
    );

    const columns = commits.map((commit: CommitInfo, i) => {
        const { kind, hash } = starts[i];
        const found = counts.get(`${kind} ${hash}`) ?? new Map();
        const values = [...found].map(([value, count]) => ({ value, count }));
        return {
            commit,
            total: values.reduce((sum, { count }) => sum + count, 0),
            without: found.get(null) ?? 0,
            values: values
                .filter(({ value }) => value !== null)
                .sort(
                    (a, b) => b.count - a.count || (a.value < b.value ? -1 : 1),
                ),
        };
    });
    if (columns.reduce((n, { values }) => n + values.length, 0) > MAX_COUNTS) {
        throw tooMany();
    }
    return columns;
}

const tooMany = () =>
    badInput(
        "Too many different values to count: choose another property, a smaller directory or fewer commits",
    );

/** How many items have each value, null for the ones without it. By `kind hash` of a node */
type Counts = Map<string, Map<string | null, number>>;

function add(
    counts: Map<string | null, number>,
    value: string | null,
    count: number,
) {
    counts.set(value, (counts.get(value) ?? 0) + count);
}

/** Reads every path: only for the items that have to be told apart by theirs. */
async function countPaths(
    tx: ManagedTransaction,
    catalog: Catalog,
    spec: Spec,
    starts: Ref[],
): Promise<Counts> {
    const counts: Counts = new Map();
    if (starts.length === 0) return counts;
    // The roots of the commits: they are of one kind
    const [{ kind }] = starts;
    const { records } = await tx.run(
        `${itemsQuery(catalog, spec, kind)}
WITH start, top, count(*) AS places${valueQuery(spec)}
RETURN start, value, sum(places) AS count LIMIT $limit`,
        {
            ...paramsOf(spec),
            starts: [...new Set(starts.map(({ hash }) => hash))],
            limit: neo4j.int(MAX_ROWS),
        },
    );
    if (records.length === MAX_ROWS) throw tooMany();
    for (const record of records) {
        const key = `${kind} ${record.get("start")}`;
        const found = counts.get(key) ?? new Map();
        counts.set(key, found);
        add(found, record.get("value"), record.get("count"));
    }
    return counts;
}

/**
 * Commits share most of their directories: reads each node once, level by level,
 * then adds them up. A directory at two paths counts twice, as its parents do.
 */
async function countNodes(
    tx: ManagedTransaction,
    catalog: Catalog,
    spec: Spec,
    starts: Ref[],
): Promise<Counts> {
    const isContainer = (kind: string) => catalog.inner(kind).length > 0;
    const sources = spec.entries.map(({ from }) => from);
    const way = wayTo(catalog, spec);
    const [{ rel }] = spec.entries;

    const counts: Counts = new Map();
    const children = new Map<string, string[]>();
    let level = new Map<string, Ref>();
    const visit = (ref: Ref) => {
        const key = `${ref.kind} ${ref.hash}`;
        if (!counts.has(key)) {
            counts.set(key, new Map());
            level.set(key, ref);
        }
        return key;
    };
    starts.forEach(visit);

    let rows = 0;
    while (level.size > 0) {
        const refs = [...level.values()];
        level = new Map();
        for (const kind of new Set(refs.map((ref) => ref.kind))) {
            const hashes = refs.flatMap((ref) =>
                ref.kind === kind ? ref.hash : [],
            );
            const start = `
UNWIND $hashes AS hash
MATCH (n:${kind} {hash: hash})`;
            const edges = way.filter(({ from }) => from === kind);
            const files = edges.filter(
                ({ to }) => sources.includes(to) && !isContainer(to),
            );
            const patterns = [
                ...(sources.includes(kind) ? [`(n)-[:${rel}]->(top)`] : []),
                ...(files.length > 0
                    ? [
                          `(n)-[:${relTypes(files)}]->(file)-[:${rel}]->(top) WHERE ${isOneOf(
                              "file",
                              files.map(({ to }) => to),
                          )}`,
                      ]
                    : []),
            ];
            for (const pattern of patterns) {
                const { records } = await tx.run(
                    `${start}
MATCH ${pattern}
WITH hash, top, count(*) AS places${valueQuery(spec)}
RETURN hash, value, sum(places) AS count LIMIT $limit`,
                    {
                        ...paramsOf(spec),
                        hashes,
                        limit: neo4j.int(MAX_ROWS - rows),
                    },
                );
                rows += records.length;
                if (rows >= MAX_ROWS) throw tooMany();
                for (const record of records) {
                    add(
                        counts.get(`${kind} ${record.get("hash")}`)!,
                        record.get("value"),
                        record.get("count"),
                    );
                }
            }

            const inside = edges.filter(({ to }) => isContainer(to));
            for (const to of new Set(inside.map((edge) => edge.to))) {
                const { records } = await tx.run(
                    `${start}
MATCH (n)-[:${relTypes(inside)}]->(child:${to})
RETURN hash, collect(child.hash) AS children`,
                    { hashes },
                );
                for (const record of records) {
                    const key = `${kind} ${record.get("hash")}`;
                    const found = record
                        .get("children")
                        .map((hash: string) => visit({ kind: to, hash }));
                    children.set(key, [...(children.get(key) ?? []), ...found]);
                }
            }
        }
    }

    const sum = (key: string): Map<string | null, number> => {
        const own = counts.get(key)!;
        for (const child of children.get(key) ?? []) {
            sum(child).forEach((count, value) => add(own, value, count));
        }
        children.delete(key);
        return own;
    };
    starts.forEach(({ kind, hash }) => sum(`${kind} ${hash}`));
    return counts;
}

/** The selector of an item, from the names above it. */
function itemSelector(
    catalog: Catalog,
    spec: Spec,
    names: string[],
    name: string,
): string {
    const above = startsAtRoot(catalog, spec) ? [] : spec.under;
    return formatSelector({
        steps: [
            ...above,
            ...names.map((name) => ({ rel: null, name })),
            { rel: spec.entries[0].rel, name },
        ],
        collection: null,
    });
}

/** The items behind one number of the census. */
export async function censusItems(
    tx: ManagedTransaction,
    catalog: Catalog,
    spec: Spec,
    commit: string,
    value: string | null,
    page: OffsetPage,
) {
    const hashes = await commitHashes(tx, [commit]);
    const [start] = await startsOf(tx, catalog, spec, hashes);
    if (!start.hash) return { items: [], next: null };
    const { records } = await tx.run(
        `${itemsQuery(catalog, spec, start.kind)}${valueQuery(spec)}
WITH * WHERE ${value === null ? "value IS NULL" : "value = $value"}
RETURN [r IN up | r.name] AS names, e.name AS name
ORDER BY names, name, top.hash SKIP $skip LIMIT $limit`,
        { ...paramsOf(spec), starts: [start.hash], value, ...page.params },
    );
    return page.of(
        records.map((record) => ({
            selector: itemSelector(
                catalog,
                spec,
                record.get("names"),
                record.get("name"),
            ),
        })),
    );
}

/**
 * The items of what differs: `names` (above it), `name`, `side` (0 in the first
 * commit, 1 in the second) and `value`.
 */
function changedQuery(catalog: Catalog, spec: Spec, kind: string): string {
    if (startsAtRoot(catalog, spec)) {
        return `${itemsQuery(catalog, spec, kind)}${valueQuery(spec)}
WITH [r IN up | r.name] AS names, e.name AS name, CASE start WHEN $starts[0] THEN 0 ELSE 1 END AS side, value`;
    }
    const files = [...new Set(spec.entries.map(({ from }) => from))].join("|");
    // The same file has the same items: only read the ones that changed
    // shortcut: a file name that contains "/" gives a wrong selector, see
    // diffNames when a manifest allows one
    return `
UNWIND CASE WHEN size($starts) = 2 THEN [1] ELSE [] END AS _
CALL oswatcher.diffTreesRecursive('${kind}', $starts[0], $starts[1], '', $kinds, $depth, false, ['MOD'])
YIELD path, old_props, new_props
UNWIND [[0, old_props.hash], [1, new_props.hash]] AS version
MATCH (n:${files} {hash: version[1]})-[e:${spec.entries[0].rel}]->(top)${valueQuery(spec)}
WITH CASE path WHEN '' THEN [] ELSE split(substring(path, 1), '/') END AS names, e.name AS name, version[0] AS side, value`;
}

/** The items of both commits that do not have the same value in each. */
export async function censusChanges(
    tx: ManagedTransaction,
    catalog: Catalog,
    spec: Spec,
    [base, target]: [string, string],
    only: Change | null,
    page: OffsetPage,
) {
    const starts = await startsOf(
        tx,
        catalog,
        spec,
        await commitHashes(tx, [base, target]),
    );
    const [before, after] = starts;
    const compared =
        before.hash && after.hash && before.kind === after.kind
            ? before.hash === after.hash
                ? []
                : [before.hash, after.hash]
            : [];
    // `=` before a value tells an empty one from none, which lists cannot hold.
    // A name can lead to several items: the ones on both sides did not change
    const changes = `${changedQuery(catalog, spec, before.kind)}
WITH names, name, side, coalesce('=' + value, '') AS value
ORDER BY value
WITH names, name,
     collect(CASE side WHEN 0 THEN value END) AS olds,
     collect(CASE side WHEN 1 THEN value END) AS news
WITH names, name, [v IN olds WHERE NOT v IN news][0] AS old, [v IN news WHERE NOT v IN olds][0] AS new
WHERE old IS NOT NULL AND new IS NOT NULL`;
    const params = {
        ...paramsOf(spec),
        starts: compared,
        kinds: catalog.below([before.kind]).kinds,
        depth: neo4j.int(catalog.inner(before.kind).length > 0 ? -1 : 0),
    };
    const key = (value?: string | null) => (value == null ? "" : `=${value}`);
    const valueOf = (key: string) => (key === "" ? null : key.slice(1));

    const { records } = await tx.run(
        `${changes}${only ? " AND old = $old AND new = $new" : ""}
RETURN names, name, old, new ORDER BY names, name SKIP $skip LIMIT $limit`,
        {
            ...params,
            old: key(only?.from),
            new: key(only?.to),
            ...page.params,
        },
    );
    return {
        ...page.of(
            records.map((record) => ({
                selector: itemSelector(
                    catalog,
                    spec,
                    record.get("names"),
                    record.get("name"),
                ),
                from: valueOf(record.get("old")),
                to: valueOf(record.get("new")),
            })),
        ),
        /** Of all the pages, whatever `only` is */
        transitions: async (tx: ManagedTransaction) =>
            (
                await tx.run(
                    `${changes}
RETURN old, new, count(*) AS count ORDER BY count DESC, old, new LIMIT $limit`,
                    { ...params, limit: neo4j.int(MAX_COUNTS) },
                )
            ).records.map((record) => ({
                from: valueOf(record.get("old")),
                to: valueOf(record.get("new")),
                count: record.get("count"),
            })),
    };
}
