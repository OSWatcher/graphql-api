import { Driver } from "neo4j-driver";
import { z } from "zod";
import { badInput } from "./errors.js";

// Labels and relationship types are interpolated into Cypher: nothing else than
// an identifier may enter the catalog, and nothing outside of it is interpolated
const Identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

const ManifestSchema = z.object({
    name: Identifier,
    version: z.number().int().positive(),
    kinds: z.record(
        Identifier,
        z.object({
            props: z.record(
                Identifier,
                z.object({
                    type: z.enum(["string", "int"]),
                    format: z
                        .enum(["hex", "json", "flag", "path", "sibling"])
                        .optional(),
                    refs: z
                        .array(
                            z.object({
                                kind: Identifier,
                                prop: Identifier,
                                title: z.string().min(1),
                                tone: z.enum(["neutral"]).optional(),
                                branches: z.string().min(1).optional(),
                                where: z
                                    .record(
                                        Identifier,
                                        z.union([z.string(), z.number().int()]),
                                    )
                                    .default({}),
                            }),
                        )
                        .default([]),
                }),
            ),
        }),
    ),
    edges: z.array(
        z.object({
            from: Identifier,
            rel: Identifier,
            to: Identifier,
            display: z.string().min(1).optional(),
            title: z.string().min(1).optional(),
            identity: z.array(Identifier).min(1).optional(),
        }),
    ),
});

export type Edge = z.infer<typeof ManifestSchema>["edges"][number] & {
    manifest: string;
    entryPoint: boolean;
};
/** What the value of a property refers to: the nodes of a kind that have it in a property */
export type PropRef = z.infer<
    typeof ManifestSchema
>["kinds"][string]["props"][string]["refs"][number];
export type Manifest = Omit<z.infer<typeof ManifestSchema>, "edges"> & {
    edges: Edge[];
};

const COMMIT = "Commit";
/** Not resources: the time axis is not described by manifests. */
const RESERVED_KINDS = [COMMIT, "Branch", "Manifest"];

/** Throws when the document breaks the contract. */
export function parseManifest(json: string): Manifest {
    const manifest = ManifestSchema.parse(JSON.parse(json));
    const { name, kinds } = manifest;
    const edges = manifest.edges.map((edge) => ({
        ...edge,
        manifest: name,
        entryPoint: !Object.hasOwn(kinds, edge.from),
    }));

    for (const kind of RESERVED_KINDS) {
        if (Object.hasOwn(kinds, kind)) {
            throw new Error(`${name}: ${kind} is not a resource kind`);
        }
    }
    for (const edge of edges) {
        const { from, rel, to, entryPoint, display, title, identity } = edge;
        const text = `${name}: ${from} -[${rel}]-> ${to}`;
        if (!Object.hasOwn(kinds, to)) {
            throw new Error(`${text}: unknown kind ${to}`);
        }
        // An entry point without them is an attribute of the node (a MIME type)
        if (!!display !== !!title || (display && !entryPoint)) {
            throw new Error(
                `${text}: only an entry point has a display and a title, and it has both or none`,
            );
        }
        if (
            identity &&
            !(
                entryPoint &&
                identity.every((prop) => Object.hasOwn(kinds[to].props, prop))
            )
        ) {
            throw new Error(
                `${text}: the identity of an entry point is made of properties of ${to}`,
            );
        }
    }
    return { ...manifest, edges };
}

/** Everything the manifests allow: the only source of labels and relationship types. */
export class Catalog {
    readonly manifests: Manifest[] = [];
    private readonly owners = new Map<string, Manifest>();
    private readonly entries: Edge[] = [];
    private rootEdge: Edge | undefined;

    /** Throws when the manifest contradicts the ones already there. */
    add(manifest: Manifest) {
        const conflict = (what: string) =>
            new Error(`${manifest.name}: ${what} belongs to another manifest`);
        for (const kind of Object.keys(manifest.kinds)) {
            if (this.owners.has(kind)) throw conflict(kind);
        }
        const entries = manifest.edges.filter((edge) => edge.entryPoint);
        for (const { from, rel } of entries) {
            // Selectors tell entry points apart by their relationship only
            if (this.entries.some((entry) => entry.rel === rel)) {
                throw conflict(rel);
            }
            if (from === COMMIT && this.rootEdge) {
                throw conflict("the content of a commit");
            }
        }

        this.manifests.push(manifest);
        for (const kind of Object.keys(manifest.kinds)) {
            this.owners.set(kind, manifest);
        }
        this.entries.push(...entries);
        this.rootEdge ??= entries.find((edge) => edge.from === COMMIT);
    }

    /** The edge from a commit to its content. */
    get root(): Edge {
        if (!this.rootEdge) {
            throw new Error("No manifest describes the content of a commit");
        }
        return this.rootEdge;
    }

    /** Checks a kind given by a client. */
    kind(kind: string): string {
        if (!this.owners.has(kind)) throw badInput("Unknown kind");
        return kind;
    }

    /** The manifest that describes a kind of the catalog. */
    manifestOf(kind: string): Manifest {
        return this.owners.get(kind)!;
    }

    /** Checks an entry point relationship given by a client. */
    entryRel(rel: string): string {
        if (!this.entries.some((e) => e.rel === rel && e.from !== COMMIT)) {
            throw badInput("Unknown entry point");
        }
        return rel;
    }

    /** Edges from a kind to the kinds of the same manifest, in its order. */
    inner(kind: string): Edge[] {
        return (
            this.owners
                .get(kind)
                ?.edges.filter((e) => e.from === kind && !e.entryPoint) ?? []
        );
    }

    entryPoints(kind: string, rel?: string | null): Edge[] {
        return this.entries.filter(
            (e) => e.from === kind && (!rel || e.rel === rel),
        );
    }

    /** Every edge of an entry point, by its relationship. */
    entriesOf(rel: string): Edge[] {
        return this.entries.filter((edge) => edge.rel === rel);
    }

    /** The entry points to browse. The others are attributes of the node. */
    collections(kind: string): Edge[] {
        return this.entryPoints(kind).filter((edge) => edge.display);
    }

    /** The given kinds, and all that is below them in their manifest. */
    below(kinds: string[]): { kinds: string[]; edges: Edge[] } {
        const seen = new Set(kinds);
        const edges = new Set<Edge>();
        for (const kind of seen) {
            for (const edge of this.inner(kind)) {
                edges.add(edge);
                seen.add(edge.to);
            }
        }
        return { kinds: [...seen], edges: [...edges] };
    }

    /** Every edge on a way from the content of a commit to this kind. */
    above(kind: string): Edge[] {
        const seen = new Set([kind]);
        const edges = new Set<Edge>();
        const all = this.manifests.flatMap((manifest) => manifest.edges);
        for (const to of seen) {
            for (const edge of all) {
                if (edge.to === to && edge.from !== COMMIT) {
                    edges.add(edge);
                    seen.add(edge.from);
                }
            }
        }
        return [...edges];
    }

    /** Checks a property given by a client. */
    hasProp(kind: string, name: string): boolean {
        const declared = this.owners.get(kind)?.kinds[kind].props ?? {};
        return Object.hasOwn(declared, name);
    }

    /** What the properties of a kind refer to, when a manifest describes it. */
    refs(kind: string): { prop: string; ref: PropRef }[] {
        const declared = this.owners.get(kind)?.kinds[kind].props ?? {};
        return Object.entries(declared).flatMap(([prop, { refs }]) =>
            refs
                .filter(({ kind, prop, where }) =>
                    [prop, ...Object.keys(where)].every((name) =>
                        this.hasProp(kind, name),
                    ),
                )
                .map((ref) => ({ prop, ref })),
        );
    }

    /** What the API shows of the stored properties: the declared ones. */
    props(kind: string, stored: Record<string, unknown>) {
        const declared = this.owners.get(kind)?.kinds[kind].props ?? {};
        return Object.fromEntries(
            Object.keys(declared)
                .filter((name) => stored[name] !== undefined)
                .map((name) => [name, stored[name]]),
        );
    }
}

/** A manifest that breaks the contract is left out: the others still work. */
export function buildCatalog(documents: string[]): Catalog {
    const catalog = new Catalog();
    for (const json of documents) {
        try {
            catalog.add(parseManifest(json));
        } catch (error) {
            console.error("Manifest ignored:", error);
        }
    }
    return catalog;
}

/** The catalog of the graph, read again when it is older than `maxAgeMs`. */
export function catalogLoader(
    driver: Driver,
    maxAgeMs = 60_000,
): () => Promise<Catalog> {
    let current: Catalog | undefined;
    let loadedAt = 0;
    let loading: Promise<Catalog> | undefined;

    const load = async () => {
        const session = driver.session();
        try {
            const result = await session.executeRead((tx) =>
                tx.run(
                    "MATCH (m:Manifest) RETURN m.json AS json ORDER BY m.name",
                ),
            );
            current = buildCatalog(result.records.map((r) => r.get("json")));
        } catch (error) {
            if (!current) throw error;
            console.error("Keeping the manifests already loaded:", error);
        } finally {
            await session.close();
        }
        loadedAt = Date.now();
        return current;
    };

    return async () => {
        if (current && Date.now() - loadedAt < maxAgeMs) return current;
        loading ??= load().finally(() => (loading = undefined));
        return loading;
    };
}
