import { makeExecutableSchema } from "@graphql-tools/schema";
import { readFileSync } from "fs";
import { GraphQLSchema } from "graphql";
import { GraphQLJSON } from "graphql-type-json";
import { Driver, ManagedTransaction } from "neo4j-driver";
import { read } from "../lib/run-queries.js";
import {
    census,
    censusChanges,
    CensusInput,
    censusItems,
    censusSpec,
} from "./census.js";
import {
    childEdges,
    countChildren,
    entryPointsOf,
    listChildren,
    listResources,
} from "./children.js";
import { ColumnArgs, commitHashes } from "./commits.js";
import {
    ChangeStatus,
    countDiff,
    DiffArgs,
    diffNames,
    diffPage,
    diffParams,
    movedNames,
} from "./diff.js";
import { badInput } from "./errors.js";
import { historyPage } from "./history.js";
import { lifespansPage } from "./lifespans.js";
import { Catalog, catalogLoader } from "./manifest.js";
import { MatrixArgs, matrixPage } from "./matrix.js";
import { fetchNodes, locate, NodeRefInput, Ref, resolveAll } from "./nodes.js";
import { OffsetPage, pageSize } from "./page.js";
import { provenancePage } from "./provenance.js";
import { referencesOf } from "./references.js";
import { NameMatch, searchNames, SearchNamesInput } from "./search.js";
import { parseSelector } from "./selector.js";
import { timeAxisResolvers } from "./time-axis.js";

const MAX_TARGETS = 5000;
const SEARCH_TIMEOUT_MS = 10 * 60 * 1000;
/** Searching the whole history legitimately takes long. */
const SEARCH_STREAM_TIMEOUT_MS = 60 * 60 * 1000;

type PageArgs = { first: number; after?: string | null };

/** The generic queries: see resources.graphql. No resource kind is named here. */
export function createResourceSchema(driver: Driver): GraphQLSchema {
    const loadCatalog = catalogLoader(driver);
    // Read them now, not at the first query, which tries again if this fails
    loadCatalog().catch((error) =>
        console.error("Cannot read the manifests:", error),
    );
    const inGraph = async <T>(
        work: (tx: ManagedTransaction, catalog: Catalog) => Promise<T>,
    ) => {
        const catalog = await loadCatalog();
        return read(driver, (tx) => work(tx, catalog));
    };

    const timeAxis = timeAxisResolvers(driver);

    return makeExecutableSchema({
        typeDefs: readFileSync("./resources.graphql", "utf-8"),
        resolvers: {
            JSON: GraphQLJSON,
            DateTime: timeAxis.DateTime,
            Commit: timeAxis.Commit,
            Manifest: {
                kinds: ({ kinds }: Catalog["manifests"][number]) =>
                    Object.entries(kinds).map(([name, { props }]) => ({
                        name,
                        props: Object.entries(props).map(([prop, spec]) => ({
                            name: prop,
                            ...spec,
                        })),
                    })),
            },
            Query: {
                ...timeAxis.Query,

                manifests: async () => (await loadCatalog()).manifests,

                node: (_: unknown, { of }: { of: NodeRefInput }) =>
                    inGraph(async (tx, catalog) => {
                        const { node } = await locate(tx, catalog, of);
                        return (await fetchNodes(tx, catalog, [node]))[0];
                    }),

                resolve: (
                    _: unknown,
                    args: {
                        targets: {
                            commit: string;
                            selector: string;
                            kind?: string | null;
                        }[];
                        ignoreCase: boolean;
                    },
                ) => {
                    if (args.targets.length > MAX_TARGETS) {
                        throw badInput(`At most ${MAX_TARGETS} targets`);
                    }
                    const selectors = args.targets.map(({ selector }) =>
                        parseSelector(selector),
                    );
                    return inGraph(async (tx, catalog) => {
                        const commits = await commitHashes(
                            tx,
                            args.targets.map(({ commit }) => commit),
                        );
                        const resolved = await resolveAll(
                            tx,
                            catalog,
                            args.targets.map(({ kind }, i) => ({
                                commit: commits[i],
                                selector: selectors[i],
                                kind,
                            })),
                            args.ignoreCase,
                        );
                        const nodes = await fetchNodes(
                            tx,
                            catalog,
                            resolved.map((r) => r.nodes[0]),
                        );
                        return resolved.map(({ state }, i) => ({
                            state,
                            node: nodes[i],
                        }));
                    });
                },

                children: (
                    _: unknown,
                    args: PageArgs & {
                        of: NodeRefInput;
                        rel?: string | null;
                        nameContains?: string | null;
                    },
                ) =>
                    inGraph(async (tx, catalog) => {
                        const { node } = await locate(tx, catalog, args.of);
                        if (!node) return null;
                        const edges = childEdges(catalog, node, args.rel);
                        return {
                            ...(await listChildren(
                                tx,
                                catalog,
                                node,
                                edges,
                                args,
                            )),
                            totalCount: () =>
                                read(driver, (tx) =>
                                    countChildren(
                                        tx,
                                        node,
                                        edges,
                                        args.nameContains,
                                    ),
                                ),
                        };
                    }),

                entryPoints: (_: unknown, args: { commit: string }) =>
                    inGraph(async (tx, catalog) => {
                        const [commit] = await commitHashes(tx, [args.commit]);
                        return entryPointsOf(tx, catalog, commit);
                    }),

                resources: (
                    _: unknown,
                    args: PageArgs & { commit: string; rel?: string | null },
                ) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph(async (tx, catalog) => {
                        const [commit] = await commitHashes(tx, [args.commit]);
                        return listResources(
                            tx,
                            catalog,
                            commit,
                            args.rel,
                            page,
                        );
                    });
                },

                diff: (
                    _: unknown,
                    args: PageArgs &
                        DiffArgs & { base: NodeRefInput; target: NodeRefInput },
                ) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph(async (tx, catalog) => {
                        const side = async (ref: NodeRefInput) => {
                            const { state, node } = await locate(
                                tx,
                                catalog,
                                ref,
                            );
                            if (!node && ref.hash) {
                                throw badInput("No node has this hash");
                            }
                            if (state === "NOT_EXTRACTED") {
                                throw badInput(
                                    "Nothing was extracted from one of the files",
                                );
                            }
                            return node;
                        };
                        const base = await side(args.base);
                        const target = await side(args.target);
                        const params = diffParams(
                            catalog,
                            base,
                            target,
                            args,
                            await movedNames(tx, catalog, base, target),
                        );
                        const { items, next } = await diffPage(
                            tx,
                            catalog,
                            params,
                            page,
                        );
                        // Only when a client asks for them
                        let names: Promise<string[][]> | undefined;
                        return {
                            items: items.map((item, i) => ({
                                ...item,
                                names: async () => {
                                    names ??= read(driver, (tx) =>
                                        diffNames(
                                            tx,
                                            catalog,
                                            base,
                                            target,
                                            items,
                                        ),
                                    );
                                    return (await names)[i];
                                },
                            })),
                            next,
                            totalCount: () =>
                                read(driver, (tx) => countDiff(tx, params)),
                        };
                    });
                },

                history: (
                    _: unknown,
                    args: PageArgs &
                        Parameters<typeof historyPage>[2] & {
                            status?: ChangeStatus[] | null;
                        },
                ) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph((tx, catalog) =>
                        historyPage(tx, catalog, args, page),
                    );
                },

                matrix: (_: unknown, args: PageArgs & MatrixArgs) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph((tx, catalog) =>
                        matrixPage(
                            tx,
                            catalog,
                            args,
                            page,
                            (refs) =>
                                inGraph((tx) => fetchNodes(tx, catalog, refs)),
                            (refs) =>
                                inGraph((tx) =>
                                    referencesOf(tx, catalog, refs),
                                ),
                        ),
                    );
                },

                census: (
                    _: unknown,
                    { of, ...columns }: ColumnArgs & { of: CensusInput },
                ) =>
                    inGraph((tx, catalog) =>
                        census(tx, catalog, censusSpec(catalog, of), columns),
                    ),

                censusItems: (
                    _: unknown,
                    args: PageArgs & {
                        of: CensusInput;
                        commit: string;
                        value?: string | null;
                    },
                ) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph((tx, catalog) =>
                        censusItems(
                            tx,
                            catalog,
                            censusSpec(catalog, args.of),
                            args.commit,
                            args.value ?? null,
                            page,
                        ),
                    );
                },

                censusChanges: (
                    _: unknown,
                    args: PageArgs & {
                        of: CensusInput;
                        base: string;
                        target: string;
                        only?: {
                            from?: string | null;
                            to?: string | null;
                        } | null;
                    },
                ) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph(async (tx, catalog) => {
                        const { transitions, ...changes } = await censusChanges(
                            tx,
                            catalog,
                            censusSpec(catalog, args.of),
                            [args.base, args.target],
                            args.only ?? null,
                            page,
                        );
                        return {
                            ...changes,
                            transitions: () => read(driver, transitions),
                        };
                    });
                },

                provenance: (_: unknown, args: PageArgs & Ref) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph((tx, catalog) =>
                        provenancePage(tx, catalog, args, page),
                    );
                },

                references: (_: unknown, { of }: { of: NodeRefInput }) =>
                    inGraph(async (tx, catalog) => {
                        const { node } = await locate(tx, catalog, of);
                        if (!node) return null;
                        return (await referencesOf(tx, catalog, [node]))[0];
                    }),

                lifespans: (
                    _: unknown,
                    args: PageArgs & { kind: string; words: string[] },
                ) => {
                    const page = new OffsetPage(args.first, args.after);
                    return inGraph((tx, catalog) =>
                        lifespansPage(tx, catalog, args.kind, args.words, page),
                    );
                },

                searchNames: async (
                    _: unknown,
                    args: { input: SearchNamesInput; first: number },
                    context: any,
                ) => {
                    const size = pageSize(args.first);
                    const matches = searchNames(
                        driver,
                        await loadCatalog(),
                        args.input,
                        SEARCH_TIMEOUT_MS,
                    );
                    // Client gone: stop. Over WebSocket there is no `req`.
                    context?.req?.res?.once("close", () => matches.return?.());

                    const items: NameMatch[] = [];
                    for await (const match of matches) {
                        // Leaving the loop cancels the search
                        if (items.length === size) {
                            return { items, truncated: true };
                        }
                        items.push(match);
                    }
                    return { items, truncated: false };
                },
            },
            Subscription: {
                searchNamesStream: {
                    // Returns the search itself, not a generator around it, so that
                    // a client leaving reaches its return() and cancels it
                    subscribe: async (
                        _: unknown,
                        { input }: { input: SearchNamesInput },
                    ) =>
                        searchNames(
                            driver,
                            await loadCatalog(),
                            input,
                            SEARCH_STREAM_TIMEOUT_MS,
                        ),
                    resolve: (match: NameMatch) => match,
                },
            },
        },
    });
}
