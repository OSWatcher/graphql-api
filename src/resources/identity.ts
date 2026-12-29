import { ManagedTransaction } from "neo4j-driver";
import { badInput } from "./errors.js";
import { Catalog, Edge } from "./manifest.js";
import { analyzedCommits, relTypes, Resolved, resolveAll } from "./nodes.js";
import { formatSelector, Selector } from "./selector.js";

/** Item × commits × versions: what one request may follow */
const MAX_PLACES = 50_000;

type Version = {
    directory: string;
    file: string;
    name: string;
    hash: string;
    props: Record<string, unknown>;
};
/** An entry point whose manifest says what identifies its items */
type Identified = Edge & { identity: string[] };

const identifiedEntries = (catalog: Catalog, rel: string) =>
    catalog
        .entriesOf(rel)
        .filter((edge): edge is Identified => edge.identity !== undefined);

/** Cypher: from an item `n` to its file, then to the directories of this one. Each part in this order: see `waysUp` */
function waysToDirectories(catalog: Catalog, edge: Edge) {
    const { kinds, edges } = catalog.below([catalog.root.to]);
    const holders = kinds.filter((kind) => catalog.inner(kind).length > 0);
    return {
        toFile: `MATCH (n)<-[r:${edge.rel}]-(file:${edge.from})`,
        toDirectory: `MATCH (file)<-[in:${relTypes(edges.filter(({ to }) => to === edge.from))}]-(directory:${holders.join("|")})`,
    };
}

const folded = (text: string, ignoreCase: boolean) =>
    ignoreCase ? `toLower(${text})` : text;

/** The properties of an item given by its name and the one of its file. Rather in one of these directories */
async function itemNamed(
    tx: ManagedTransaction,
    catalog: Catalog,
    edge: Edge,
    [file, item]: string[],
    directories: string[],
    ignoreCase: boolean,
): Promise<Record<string, unknown> | undefined> {
    const { toFile, toDirectory } = waysToDirectories(catalog, edge);
    const isNamed = (name: string, wanted: string) =>
        `${folded(name, ignoreCase)} = ${folded(wanted, ignoreCase)}`;
    const { records } = await tx.run(
        `
MATCH (n:${edge.to})
${toFile} WHERE ${isNamed("r.name", "$item")}
WITH n, file LIMIT ${Number.MAX_SAFE_INTEGER}
${toDirectory} WHERE ${isNamed("in.name", "$file")}
RETURN properties(n) AS props ORDER BY directory.hash IN $directories DESC, n.hash LIMIT 1`,
        { file, item, directories },
    );
    return records[0]?.get("props");
}

/** The highest first, by the first property that differs: `1.10` comes before `1.9` */
export const highestFirst =
    (props: string[]) =>
    (a: Pick<Version, "props">, b: Pick<Version, "props">) => {
        for (const prop of props) {
            const [x, y] = [a, b].map((v) => String(v.props[prop] ?? ""));
            const order = y.localeCompare(x, "en", { numeric: true });
            if (order !== 0) return order;
        }
        return 0;
    };

/** The items with the identity of this one in some directories, by directory. The highest version first. */
async function versionsIn(
    tx: ManagedTransaction,
    catalog: Catalog,
    { identity, ...edge }: Identified,
    props: Record<string, unknown>,
    directories: string[],
    ignoreCase: boolean,
): Promise<Map<string, Version[]>> {
    const { toFile, toDirectory } = waysToDirectories(catalog, edge);
    const { records } = await tx.run(
        `
MATCH (n:${edge.to})
WHERE ${identity
            .map((prop) =>
                [`coalesce(toString(n.${prop}), '')`, `$identity.${prop}`]
                    .map((text) => folded(text, ignoreCase))
                    .join(" = "),
            )
            .join(" AND ")}
WITH n LIMIT ${Number.MAX_SAFE_INTEGER}
${toFile}
${toDirectory} WHERE directory.hash IN $directories
RETURN DISTINCT directory.hash AS directory, in.name AS file, r.name AS name,
       n.hash AS hash, properties(n) AS props`,
        {
            identity: Object.fromEntries(
                identity.map((prop) => [prop, String(props[prop] ?? "")]),
            ),
            directories,
        },
    );
    const versions = new Map<string, Version[]>();
    for (const record of records) {
        const version = record.toObject() as Version;
        const others = versions.get(version.directory);
        if (others) others.push(version);
        else versions.set(version.directory, [version]);
    }
    const others = Object.keys(
        catalog.manifestOf(edge.to).kinds[edge.to].props,
    ).filter((prop) => !identity.includes(prop));
    for (const list of versions.values()) list.sort(highestFirst(others));
    return versions;
}

/** The step of a selector to an item whose manifest says what identifies it: its file can have another name */
const identifiedStep = (catalog: Catalog, { steps }: Selector) =>
    steps.findIndex(
        ({ rel }, i) =>
            i > 0 && rel && identifiedEntries(catalog, rel).length > 0,
    );
export const isIdentified = (catalog: Catalog, selector: Selector) =>
    identifiedStep(catalog, selector) > 0;

/**
 * What a selector leads to in each commit. When the manifest says what identifies the item, its file can have
 * another name in the other commits: it is looked for in the same directory, and `at` tells where it is. A
 * commit can have several versions, the highest first. One that was partly analyzed tells nothing.
 */
export async function follow(
    tx: ManagedTransaction,
    catalog: Catalog,
    commits: string[],
    { selector, kind }: { selector: Selector; kind?: string | null },
    ignoreCase: boolean,
): Promise<Resolved[]> {
    const { steps, collection } = selector;
    const resolve = (selector: Selector, kind?: string | null) =>
        resolveAll(
            tx,
            catalog,
            commits.map((commit) => ({ commit, selector, kind })),
            ignoreCase,
        );
    const i = identifiedStep(catalog, selector);
    if (i < 0) return resolve(selector, kind);

    if (kind) catalog.kind(kind);
    const directories = await resolve({
        steps: steps.slice(0, i - 1),
        collection: null,
    });
    const hashes = directories.flatMap(({ nodes }) => nodes[0]?.hash ?? []);
    const names = [steps[i - 1].name, steps[i].name];
    for (const edge of identifiedEntries(catalog, steps[i].rel!)) {
        const where = [...new Set(hashes)];
        const props = await itemNamed(
            tx,
            catalog,
            edge,
            names,
            where,
            ignoreCase,
        );
        if (!props) continue;
        const versions = await versionsIn(
            tx,
            catalog,
            edge,
            props,
            where,
            ignoreCase,
        );
        const targets = commits.flatMap((commit, column) =>
            (versions.get(directories[column].nodes[0]?.hash) ?? []).map(
                ({ file, name, hash }) => ({
                    column,
                    hash,
                    commit,
                    kind,
                    selector: {
                        steps: [
                            ...steps.slice(0, i - 1),
                            { rel: null, name: file },
                            { rel: steps[i].rel, name },
                            ...steps.slice(i + 1),
                        ],
                        collection,
                    },
                }),
            ),
        );
        if (targets.length > MAX_PLACES) {
            throw badInput("Too many versions of this item: use fewer commits");
        }
        const isItem = i === steps.length - 1 && !collection;
        const found: Resolved[] = isItem
            ? targets.map(({ hash }) => ({
                  state: "FOUND",
                  nodes:
                      !kind || kind === edge.to
                          ? [{ kind: edge.to, hash }]
                          : [],
              }))
            : await resolveAll(tx, catalog, targets, ignoreCase);
        const analyzed = await analyzedCommits(tx, catalog, edge.to);

        return commits.map((commit, column) => {
            // Without a directory, nothing is there. Else a newer version may be in a file nobody read
            if (directories[column].nodes.length > 0 && !analyzed.has(commit)) {
                return { state: "NOT_EXTRACTED", nodes: [] };
            }
            const places = targets.flatMap((target, t) =>
                target.column === column
                    ? { at: formatSelector(target.selector), ...found[t] }
                    : [],
            );
            const nodes = places.flatMap(({ at, nodes }) =>
                nodes.map((ref) => ({ ...ref, at })),
            );
            return { state: nodes.length > 0 ? "FOUND" : "ABSENT", nodes };
        });
    }
    return resolve(selector, kind);
}
