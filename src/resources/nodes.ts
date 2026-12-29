import { ManagedTransaction } from "neo4j-driver";
import { commitHashes } from "./commits.js";
import { badInput } from "./errors.js";
import { Catalog, Edge } from "./manifest.js";
import { parseSelector, Selector } from "./selector.js";

export type Ref = { kind: string; hash: string };
export type NodeVersion = Ref & { props: Record<string, unknown> };
export type ResourceNode = NodeVersion & {
    hasChildren: boolean;
    entryPoints: string[];
};

export type NodeRefInput = {
    kind?: string | null;
    hash?: string | null;
    commit?: string | null;
    selector?: string | null;
    ignoreCase?: boolean | null;
};
/** An existing node. `collection`: only what this entry point attaches to it. */
export type Located = Ref & { collection: string | null };

/** `A|B`, for a relationship pattern */
export const relTypes = (edges: Edge[]) =>
    [...new Set(edges.map((edge) => edge.rel))].join("|");

/** Cypher map of the fields of a ResourceNode. `kind` comes from the catalog. */
export function projection(catalog: Catalog, kind: string): string {
    const has = (rels: string) => `EXISTS { (c)-[:${rels}]->() }`;
    const inner = relTypes(catalog.inner(kind));
    const entries = catalog
        .collections(kind)
        .map(({ rel }) => `CASE WHEN ${has(rel)} THEN '${rel}' END`);
    return `{
        hash: c.hash,
        props: properties(c),
        hasChildren: ${inner ? has(inner) : "false"},
        entryPoints: [rel IN [${entries.join(", ")}] WHERE rel IS NOT NULL]
    }`;
}

export const toNode = (
    catalog: Catalog,
    kind: string,
    row: Omit<ResourceNode, "kind">,
): ResourceNode => ({ ...row, kind, props: catalog.props(kind, row.props) });

/** The nodes, in the order of `refs`. Null for the ones that do not exist. */
export async function fetchNodes(
    tx: ManagedTransaction,
    catalog: Catalog,
    refs: (Ref | null | undefined)[],
): Promise<(ResourceNode | null)[]> {
    const found = new Map<string, ResourceNode>();
    for (const kind of new Set(refs.flatMap((ref) => ref?.kind ?? []))) {
        const hashes = new Set(
            refs.flatMap((ref) => (ref?.kind === kind ? ref.hash : [])),
        );
        const { records } = await tx.run(
            `
UNWIND $hashes AS hash
MATCH (c:${kind} {hash: hash})
RETURN ${projection(catalog, kind)} AS node`,
            { hashes: [...hashes] },
        );
        for (const record of records) {
            const node = toNode(catalog, kind, record.get("node"));
            found.set(`${kind} ${node.hash}`, node);
        }
    }
    return refs.map(
        (ref) => (ref && found.get(`${ref.kind} ${ref.hash}`)) ?? null,
    );
}

/** A named edge that was followed */
type Match = Ref & { parent: string; name: string; order: number };

/**
 * The children of many nodes of one kind that have one of the wanted names, in
 * lower case with `ignoreCase`. One pass over the edges of a node, whatever the
 * number of names.
 */
export async function matchChildren(
    tx: ManagedTransaction,
    kind: string,
    edges: Edge[],
    parents: Map<string, Set<string>>,
    ignoreCase = false,
): Promise<Match[]> {
    if (edges.length === 0) return [];
    const { records } = await tx.run(
        `
UNWIND $parents AS parent
MATCH (:${kind} {hash: parent.hash})-[r:${relTypes(edges)}]->(c)
WHERE ${ignoreCase ? "toLower(r.name)" : "r.name"} IN parent.wanted
RETURN parent.hash AS parent, r.name AS name, type(r) AS rel, labels(c) AS labels, c.hash AS hash`,
        {
            parents: [...parents].map(([hash, wanted]) => ({
                hash,
                wanted: [...wanted],
            })),
        },
    );
    return records.flatMap((record) => {
        const { rel, labels, ...match } = record.toObject();
        const order = edges.findIndex(
            (edge) => edge.rel === rel && labels.includes(edge.to),
        );
        return order < 0
            ? []
            : ({ ...match, order, kind: edges[order].to } as Match);
    });
}

export type Resolved = {
    state: "FOUND" | "ABSENT" | "NOT_EXTRACTED";
    /**
     * Usually one. A name can repeat, even in one kind: containers come first,
     * then the order is by hash, so that it is always the same.
     * `at` is its own selector, when it was found somewhere else than asked: see `follow`.
     */
    nodes: (Ref & { at?: string })[];
};

/** The property of a node with the version of the manifest that analyzed it, or all the files below it. */
const runRecord = (manifest: string) => `extracted_${manifest}`;

/**
 * The commits where the current version of the extractor of a kind analyzed every file. In the
 * others, something can be missing only because nothing looked at its file.
 */
export async function analyzedCommits(
    tx: ManagedTransaction,
    catalog: Catalog,
    kind: string,
): Promise<Set<string>> {
    const { root } = catalog;
    const { name, version } = catalog.manifestOf(kind);
    // The files themselves are stored with the commit, not extracted
    const isStored = name === root.manifest;
    const { records } = await tx.run(
        `
MATCH (c:Commit)-[:${root.rel}]->(n:${root.to})
WHERE $isStored OR n[$record] = $version
RETURN c.hash AS hash`,
        { isStored, record: runRecord(name), version },
    );
    return new Set(records.map((record) => record.get("hash")));
}

/** Which of these nodes have been analyzed for an entry point? */
async function extractedNodes(
    tx: ManagedTransaction,
    edges: Edge[],
    hashes: string[],
): Promise<Set<string>> {
    const [{ from, rel, manifest }] = edges;
    const { records } = await tx.run(
        `
UNWIND $hashes AS hash
MATCH (n:${from} {hash: hash})
WHERE n[$record] > 0 OR EXISTS { (n)-[:${rel}]->() }
RETURN hash`,
        { hashes, record: runRecord(manifest) },
    );
    return new Set(records.map((record) => record.get("hash")));
}

/**
 * Follow many selectors at once. One query per step and kind, whatever the
 * number of targets: commits share most of their nodes, and each node is read once.
 */
export async function resolveAll(
    tx: ManagedTransaction,
    catalog: Catalog,
    targets: { commit: string; selector: Selector; kind?: string | null }[],
    ignoreCase = false,
): Promise<Resolved[]> {
    for (const { selector, kind } of targets) {
        selector.steps.forEach(({ rel }) => rel && catalog.entryRel(rel));
        if (selector.collection) catalog.entryRel(selector.collection);
        if (kind) catalog.kind(kind);
    }

    const { root } = catalog;
    const roots = await tx.run(
        `
UNWIND $commits AS commit
MATCH (:Commit {hash: commit})-[:${root.rel}]->(n:${root.to})
RETURN commit, n.hash AS hash`,
        { commits: [...new Set(targets.map((target) => target.commit))] },
    );
    const rootOf = new Map<string, Ref>(
        roots.records.map((r) => [
            r.get("commit"),
            { kind: root.to, hash: r.get("hash") },
        ]),
    );
    const at = targets.map(({ commit }) => {
        const ref = rootOf.get(commit);
        return ref ? [ref] : [];
    });
    /** Nodes an entry point was looked for on, for the targets it stopped */
    const stopped = new Map<number, { rel: string; sources: Ref[] }>();

    const fold = (name: string) => (ignoreCase ? name.toLowerCase() : name);

    for (let i = 0; ; i++) {
        const lookups = new Map<
            string,
            { kind: string; edges: Edge[]; parents: Map<string, Set<string>> }
        >();
        targets.forEach(({ selector }, t) => {
            const step = selector.steps[i];
            if (!step) return;
            for (const { kind, hash } of at[t]) {
                const group = `${kind} ${step.rel ?? ""}`;
                const lookup = lookups.get(group) ?? {
                    kind,
                    edges: step.rel
                        ? catalog.entryPoints(kind, step.rel)
                        : catalog.inner(kind),
                    parents: new Map<string, Set<string>>(),
                };
                lookups.set(group, lookup);
                const names = lookup.parents.get(hash) ?? new Set();
                lookup.parents.set(hash, names.add(fold(step.name)));
            }
        });
        if (lookups.size === 0) break;

        const children = new Map<string, Match[]>();
        for (const [group, { kind, edges, parents }] of lookups) {
            for (const match of await matchChildren(
                tx,
                kind,
                edges,
                parents,
                ignoreCase,
            )) {
                const key = `${group} ${match.parent} ${fold(match.name)}`;
                const matches = children.get(key);
                if (matches) matches.push(match);
                else children.set(key, [match]);
            }
        }

        targets.forEach(({ selector }, t) => {
            const step = selector.steps[i];
            if (!step || at[t].length === 0) return;
            const matches = at[t].flatMap(
                ({ kind, hash }) =>
                    children.get(
                        `${kind} ${step.rel ?? ""} ${hash} ${fold(step.name)}`,
                    ) ?? [],
            );
            const exact = matches.filter(({ name }) => name === step.name);
            if (matches.length === 0 && step.rel) {
                stopped.set(t, { rel: step.rel, sources: at[t] });
            }
            at[t] = (exact.length > 0 ? exact : matches).sort(
                (a, b) => a.order - b.order || (a.hash < b.hash ? -1 : 1),
            );
        });
    }

    targets.forEach(({ selector: { collection } }, t) => {
        if (!collection) return;
        at[t] = at[t].filter(
            ({ kind }) => catalog.entryPoints(kind, collection).length > 0,
        );
        stopped.set(t, { rel: collection, sources: at[t] });
    });

    // An item that is not there: is it known to be absent?
    const sources = new Map<string, { edges: Edge[]; hashes: Set<string> }>();
    for (const { rel, sources: refs } of stopped.values()) {
        for (const { kind, hash } of refs) {
            const edges = catalog.entryPoints(kind, rel);
            if (edges.length === 0) continue;
            const group = sources.get(`${kind} ${rel}`) ?? {
                edges,
                hashes: new Set<string>(),
            };
            sources.set(`${kind} ${rel}`, group);
            group.hashes.add(hash);
        }
    }
    const extracted = new Map<string, Set<string>>();
    for (const [group, { edges, hashes }] of sources) {
        extracted.set(group, await extractedNodes(tx, edges, [...hashes]));
    }

    return targets.map(({ commit, kind }, t) => {
        const { rel, sources: refs } = stopped.get(t) ?? { sources: [] };
        const analyzed = refs.filter((ref) => {
            const group = extracted.get(`${ref.kind} ${rel}`);
            return !group || group.has(ref.hash);
        });
        if (!rootOf.has(commit) || (refs.length > 0 && analyzed.length === 0)) {
            return { state: "NOT_EXTRACTED", nodes: [] };
        }
        const nodes = at[t]
            .filter((ref) => !kind || ref.kind === kind)
            .map((ref) => ({ kind: ref.kind, hash: ref.hash }));
        return { state: nodes.length > 0 ? "FOUND" : "ABSENT", nodes };
    });
}

/** The node an input designates, and why when there is none. */
export async function locate(
    tx: ManagedTransaction,
    catalog: Catalog,
    { kind, hash, commit, selector, ignoreCase }: NodeRefInput,
): Promise<{ state: Resolved["state"]; node: Located | null }> {
    if (commit && selector && !hash) {
        const parsed = parseSelector(selector);
        const [target] = await commitHashes(tx, [commit]);
        const [{ state, nodes }] = await resolveAll(
            tx,
            catalog,
            [{ commit: target, selector: parsed, kind }],
            ignoreCase ?? false,
        );
        const { collection } = parsed;
        return { state, node: nodes[0] ? { ...nodes[0], collection } : null };
    }
    if (kind && hash && !commit && !selector) {
        const { records } = await tx.run(
            `MATCH (n:${catalog.kind(kind)} {hash: $hash}) RETURN n.hash`,
            { hash },
        );
        return records.length > 0
            ? { state: "FOUND", node: { kind, hash, collection: null } }
            : { state: "ABSENT", node: null };
    }
    throw badInput("Give either a kind and a hash, or a commit and a selector");
}
