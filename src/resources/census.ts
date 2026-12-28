import neo4j, { ManagedTransaction } from "neo4j-driver";
import { ColumnArgs, CommitInfo, commitHashes, columnsOf } from "./commits.js";
import { badInput } from "./errors.js";
import { Catalog, Edge } from "./manifest.js";
import { movedDirectories, movedPath } from "./moved.js";
import { analyzedCommits, Ref, relTypes, resolveAll } from "./nodes.js";
import { OffsetPage } from "./page.js";
import { formatSelector, parseSelector, Step } from "./selector.js";

/** Every directory of each commit is read, once for all of them: this is what takes time */
const MAX_COMMITS = 100;
/** Directories × values, all of them in memory */
const MAX_ROWS = 1_000_000;
/** Commits × values. A property that identifies its node has no histogram */
const MAX_COUNTS = 20_000;
/** Names of the path, directories, filters */
const MAX_PARTS = 20;
/** The value of an item when no property is asked for */
const PRESENT = "present";

export type CensusInput = {
    items: string;
    also: string[];
    direct: boolean;
    where: Filter[];
    path: string[];
    prop?: string | null;
    ignoreCase: boolean;
};
type Filter = { prop: string; value?: string | null };
type Change = { from?: string | null; to?: string | null };

type Spec = {
    /** The entry point, once per kind it attaches something to */
    entries: Edge[];
    /** The directories the items are below, or in with `direct`: each item is counted for one of them */
    under: Step[][];
    direct: boolean;
    /** What the items themselves must have */
    where: Filter[];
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
    { items, also, direct, where, path, prop, ignoreCase }: CensusInput,
): Spec {
    const { steps, collection } = parseSelector(items);
    if (!collection || steps.some(({ rel }) => rel)) {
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

    if ([path, also, where].some(({ length }) => length > MAX_PARTS)) {
        throw badInput(`At most ${MAX_PARTS} names, directories or filters`);
    }
    const under = separate(
        [
            steps,
            ...also.map((directory) => {
                const { steps, collection } = parseSelector(directory);
                if (collection || steps.some(({ rel }) => rel)) {
                    throw badInput("also must be directories");
                }
                return steps;
            }),
        ],
        direct,
        ignoreCase,
    );

    let kinds = entries.map(({ to }) => to);
    for (const { prop } of where) {
        if (!kinds.some((kind) => catalog.hasProp(kind, prop))) {
            throw badInput("No manifest declares the property of a filter");
        }
    }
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
        direct,
        where,
        hops,
        kinds: [...new Set(kinds)],
        path,
        prop: prop ?? null,
        ignoreCase,
    };
}

const textOf = (steps: Step[], ignoreCase: boolean) => {
    const path = steps.map(({ name }) => `/${name}`).join("");
    return ignoreCase ? path.toLowerCase() : path;
};
const isIn = (path: string, directory: string) =>
    path === directory || path.startsWith(`${directory}/`);

/** Without the directories that repeat another one, or are further down: their items count once. */
function separate(
    directories: Step[][],
    direct: boolean,
    ignoreCase: boolean,
): Step[][] {
    const texts = directories.map((steps) => textOf(steps, ignoreCase));
    return directories.filter(
        (_, i) =>
            texts.indexOf(texts[i]) === i &&
            (direct ||
                !texts.some(
                    (text) => text !== texts[i] && isIn(texts[i], text),
                )),
    );
}

const fold = ({ ignoreCase }: Spec, expression: string) =>
    ignoreCase ? `toLower(${expression})` : expression;
const isOneOf = (variable: string, kinds: string[]) =>
    `(${[...new Set(kinds)].map((kind) => `${variable}:${kind}`).join(" OR ")})`;

/** Conditions on `top`, for a WHERE. */
const filters = ({ where }: Spec): string[] =>
    where.map(({ prop, value }, i) =>
        value == null
            ? `top.${prop} IS NULL`
            : `toString(top.${prop}) = $where[${i}]`,
    );
const whereAll = (conditions: string[]) =>
    conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

const isInOneOf = ({ direct }: Spec, path: string, directories: string) =>
    `any(dir IN ${directories} WHERE ${path} = dir OR ${path} STARTS WITH dir + '/'${
        direct ? ` AND NOT substring(${path}, size(dir) + 1) CONTAINS '/'` : ""
    })`;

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
    const isOneLevel = spec.direct && listedFrom(catalog, spec) !== ROOT;
    return `
UNWIND $starts AS start
MATCH (root:${startKind} {hash: start})
MATCH (root)-[up:${relTypes(wayTo(catalog, spec))}*0..${isOneLevel ? 1 : ""}]->(n)
WHERE ${isOneOf("n", sources)} AND EXISTS { (n)-[:${entries[0].rel}]->() }
WITH start, up, n LIMIT ${Number.MAX_SAFE_INTEGER}
MATCH (n)-[e:${entries[0].rel}]->(top)${whereAll(filters(spec))}
${
    isByPath(catalog, spec)
        ? `WITH *, ${fold(spec, `reduce(at = '', r IN up | at + '/' + r.name) + CASE WHEN e.name STARTS WITH '/' THEN e.name ELSE '' END`)} AS at
WHERE ${isInOneOf(spec, "at", "$under")}`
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

const ROOT: Step[] = [];

/** The only directory that a list of items is read from: it has every path in one order. */
const listedFrom = (catalog: Catalog, spec: Spec) =>
    startsAtRoot(catalog, spec) || spec.under.length > 1 ? ROOT : spec.under[0];

/** Is a list, or a count of what is attached to the root, about a part of what is read? */
const isByPath = (catalog: Catalog, spec: Spec) =>
    listedFrom(catalog, spec) === ROOT &&
    (spec.direct || spec.under.every((steps) => steps.length > 0));

/** The nodes to start from: a directory in each commit. */
async function startsOf(
    tx: ManagedTransaction,
    catalog: Catalog,
    spec: Spec,
    steps: Step[],
    commits: string[],
): Promise<{ kind: string; hash: string | null }[]> {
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

const paramsOf = ({ path, under, where, ignoreCase }: Spec) => ({
    path: path.map((name) => (ignoreCase ? name.toLowerCase() : name)),
    under: under.map((steps) => textOf(steps, ignoreCase)),
    where: where.map(({ value }) => value ?? null),
});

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
    const hashes = commits.map(({ hash }) => hash);
    // By directory, then by commit
    const starts: Awaited<ReturnType<typeof startsOf>>[] = [];
    for (const steps of startsAtRoot(catalog, spec) ? [ROOT] : spec.under) {
        starts.push(await startsOf(tx, catalog, spec, steps, hashes));
    }

    const refs = starts
        .flat()
        .filter((start): start is Ref => start.hash !== null);
    const isPart = startsAtRoot(catalog, spec) && isByPath(catalog, spec);
    const counts = await (isPart ? countPaths : countNodes)(
        tx,
        catalog,
        spec,
        refs,
    );

    const analyzed = await analyzedCommits(tx, catalog, spec.entries[0].to);

    const columns = commits.map((commit: CommitInfo, i) => {
        const found = new Map<string | null, number>();
        for (const { kind, hash } of starts.map((ofCommit) => ofCommit[i])) {
            counts
                .get(`${kind} ${hash}`)
                ?.forEach((count, value) => add(found, value, count));
        }
        const values = [...found].flatMap(([value, count]) =>
            value === null ? [] : [{ value, count }],
        );
        const without = found.get(null) ?? 0;
        return {
            commit,
            analyzed: analyzed.has(commit.hash),
            total: values.reduce((sum, { count }) => sum + count, without),
            without,
            values: values.sort(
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
                ...(sources.includes(kind)
                    ? [`(n)-[:${rel}]->(top)${whereAll(filters(spec))}`]
                    : []),
                ...(files.length > 0
                    ? [
                          `(n)-[:${relTypes(files)}]->(file)-[:${rel}]->(top)${whereAll(
                              [
                                  isOneOf(
                                      "file",
                                      files.map(({ to }) => to),
                                  ),
                                  ...filters(spec),
                              ],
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

            const inside = spec.direct
                ? []
                : edges.filter(({ to }) => isContainer(to));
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
    return formatSelector({
        steps: [
            ...listedFrom(catalog, spec),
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
    const from = listedFrom(catalog, spec);
    const [start] = await startsOf(tx, catalog, spec, from, hashes);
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
CALL oswatcher.diffTreesRecursive('${kind}', $starts[0], $starts[1], '', $kinds, $depth, false,
    CASE $moved WHEN [] THEN ['MOD'] ELSE ['MOD', 'NEW', 'DEL'] END)
YIELD status, path, old_props, new_props
WHERE status = 'MOD' OR any(dir IN $moved WHERE path STARTS WITH dir.from + '/' OR path STARTS WITH dir.to + '/')
UNWIND [[0, old_props.hash], [1, new_props.hash]] AS version
MATCH (n:${files} {hash: version[1]})-[e:${spec.entries[0].rel}]->(top)${whereAll(filters(spec))}${valueQuery(spec)}
WITH CASE path WHEN '' THEN [] ELSE split(substring(path, 1), '/') END AS names, e.name AS name, version[0] AS side, value`;
}

/**
 * To add after `olds` and `news`, the values at each path: puts together those of
 * an item that is at two paths because its directory moved. One that is at the
 * same path in both has its counterpart. The names are the ones in the second commit.
 */
const joinMoved = (spec: Spec) => `
WITH *, reduce(path = '', n IN names | path + '/' + n) + CASE WHEN name STARTS WITH '/' THEN name ELSE '' END AS at,
     size(olds) > 0 AND size(news) > 0 AS isPaired
WITH *, CASE WHEN isPaired THEN at ELSE ${movedPath("at")} END AS place
WHERE ${isInOneOf(spec, fold(spec, "place"), "$within")}
WITH * ORDER BY names, name
WITH place, isPaired, CASE WHEN name STARTS WITH '/' THEN '' ELSE name END AS item,
     reduce(all = [], some IN collect(olds) | all + some) AS olds,
     reduce(all = [], some IN collect(news) | all + some) AS news,
     collect(CASE WHEN size(news) > 0 THEN {names: names, name: name} END)[0] AS shown
WITH shown.names AS names, shown.name AS name, olds, news`;

/** The items of both commits that do not have the same value in each. */
export async function censusChanges(
    tx: ManagedTransaction,
    catalog: Catalog,
    asked: Spec,
    [base, target]: [string, string],
    only: Change | null,
    page: OffsetPage,
) {
    const commits = await commitHashes(tx, [base, target]);
    const { under } = paramsOf(asked);
    const text = (path: string) =>
        asked.ignoreCase ? path.toLowerCase() : path;
    const roots = await startsOf(tx, catalog, asked, ROOT, commits);
    const allMoved = await movedDirectories(
        tx,
        catalog,
        roots.flatMap(({ hash }) => hash ?? []),
    );
    const within = under.map((directory) =>
        allMoved.reduce(
            (path, { from, to }) =>
                isIn(path, text(from))
                    ? text(to) + path.slice(from.length)
                    : path,
            directory,
        ),
    );
    const moved = allMoved.filter(({ to }) =>
        within.some((path) => isIn(text(to), path) || isIn(path, text(to))),
    );
    // What was elsewhere is not below the wanted directories: read all, then filter
    const isJoined = moved.length > 0 || under.length > 1 || asked.direct;
    const spec = isJoined ? { ...asked, under: [ROOT], direct: false } : asked;
    const from = listedFrom(catalog, spec);
    const starts = await startsOf(tx, catalog, spec, from, commits);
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
     collect(CASE side WHEN 1 THEN value END) AS news${isJoined ? joinMoved(asked) : ""}
WITH names, name, [v IN olds WHERE NOT v IN news][0] AS old, [v IN news WHERE NOT v IN olds][0] AS new
WHERE old IS NOT NULL AND new IS NOT NULL`;
    const params = {
        ...paramsOf(spec),
        moved,
        within,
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
