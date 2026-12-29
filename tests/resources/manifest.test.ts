import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
    buildCatalog,
    catalogLoader,
    parseManifest,
} from "../../src/resources/manifest.js";
import { sourceEntryPoints } from "../../src/resources/children.js";
import { projection } from "../../src/resources/nodes.js";
import { searchQuery } from "../../src/resources/search.js";
import { diffParams } from "../../src/resources/diff.js";
import { FILES, TOY } from "./toy.js";

afterEach(() => {
    jest.restoreAllMocks();
});

const json = (manifest: object) => JSON.stringify(manifest);
const catalog = buildCatalog([json(FILES), json(TOY)]);
const at = (kind: string, collection: string | null = null, hash = "h") => ({
    kind,
    hash,
    collection,
});

describe("parseManifest", () => {
    const edge = TOY.edges[0];
    it.each([
        ["a version 0", { ...TOY, version: 0 }],
        ["a kind that is not an identifier", { ...TOY, kinds: { "A`": {} } }],
        [
            "Cypher in a relationship",
            { ...TOY, edges: [{ ...edge, rel: "R]->() DELETE n //" }] },
        ],
        [
            "Cypher in the source of an edge",
            { ...TOY, edges: [{ ...edge, from: "A) DELETE (n" }] },
        ],
        ["Cypher in the name", { ...TOY, name: "x' OR true" }],
        ["an unknown target", { ...TOY, edges: [{ ...edge, to: "Nope" }] }],
        [
            "an entry point with a display but no title",
            { ...TOY, edges: [{ ...edge, title: undefined }] },
        ],
        [
            "a display on another edge",
            { ...TOY, edges: [{ ...edge, from: "Box" }] },
        ],
        [
            "a property type it does not know",
            { ...TOY, kinds: { Box: { props: { a: { type: "float" } } } } },
        ],
        [
            "a kind of the time axis",
            { ...TOY, kinds: { ...TOY.kinds, Commit: { props: {} } } },
        ],
    ])("rejects %s", (_, manifest) => {
        expect(() => parseManifest(json(manifest))).toThrow();
    });
});

describe("Catalog", () => {
    it("leaves out manifests that are invalid or contradict another", () => {
        const log = jest.spyOn(console, "error").mockReturnValue(undefined);
        const { manifests } = buildCatalog([
            json(FILES),
            "not json",
            json({ ...TOY, name: "a", kinds: FILES.kinds }),
            json(TOY),
            // Same relationship as an entry point of toy
            json({
                name: "b",
                version: 1,
                kinds: { Other: { props: {} } },
                edges: [{ ...TOY.edges[0], to: "Other" }],
            }),
        ]);
        expect(manifests.map(({ name }) => name)).toEqual(["files", "toy"]);
        expect(log).toHaveBeenCalledTimes(3);
    });

    it("only accepts kinds and entry points of the manifests", () => {
        expect(catalog.kind("Ball")).toBe("Ball");
        expect(catalog.entryRel("BOX")).toBe("BOX");
        for (const kind of ["Commit", "Ball`", "constructor", "__proto__"]) {
            expect(() => catalog.kind(kind)).toThrow("Unknown kind");
        }
        for (const rel of ["IN_BOX", "ROOT", "BOX|TAG"]) {
            expect(() => catalog.entryRel(rel)).toThrow("Unknown entry point");
        }
    });

    it("does not offer the attributes of a node as something to browse", () => {
        const { from, rel, to } = TOY.edges[1];
        const withAttribute = buildCatalog([
            json(FILES),
            json({ ...TOY, edges: [TOY.edges[0], { from, rel, to }] }),
        ]);
        expect(withAttribute.manifests).toHaveLength(2);
        expect(
            sourceEntryPoints(withAttribute).map((edge) => edge.rel),
        ).toEqual(["BOX"]);
        expect(projection(withAttribute, "File")).not.toContain("TAG");
        // But a selector can lead to it
        expect(withAttribute.entryRel("TAG")).toBe("TAG");
    });

    it("leaves out the references to a kind or a property nobody describes", () => {
        const title = "Lost";
        const id = {
            type: "string",
            refs: [
                { kind: "Ball", prop: "size", title },
                { kind: "Ball", prop: "color", title },
                { kind: "Marble", prop: "size", title },
                { kind: "Ball", prop: "size", title, where: { color: "red" } },
            ],
        };
        const withRefs = buildCatalog([
            json(FILES),
            json(TOY),
            json({
                name: "lost",
                version: 1,
                kinds: { Notice: { props: { id } } },
                edges: [{ from: "File", rel: "NOTICE", to: "Notice" }],
            }),
        ]);
        expect(withRefs.refs("Notice")).toEqual([
            {
                prop: "id",
                ref: { kind: "Ball", prop: "size", title, where: {} },
            },
        ]);
        expect(withRefs.refs("Ball")).toEqual([]);
        expect(() =>
            parseManifest(
                json({
                    ...TOY,
                    kinds: {
                        Box: {
                            props: {
                                id: {
                                    type: "string",
                                    refs: [{ kind: "A)", prop: "b", title }],
                                },
                            },
                        },
                    },
                }),
            ),
        ).toThrow();
    });

    it("wants an identity made of the properties of the item", () => {
        const identified = (edge: number, identity: string[]) =>
            json({
                ...TOY,
                edges: TOY.edges.map((e, i) =>
                    i === edge ? { ...e, to: "Ball", identity } : e,
                ),
            });
        expect(
            parseManifest(identified(0, ["size"])).edges[0].identity,
        ).toEqual(["size"]);
        expect(() => parseManifest(identified(0, ["color"]))).toThrow(
            "identity",
        );
        // Not an entry point
        expect(() => parseManifest(identified(3, ["size"]))).toThrow(
            "identity",
        );
    });

    it("only shows the declared properties", () => {
        const stored = { size: 3, hash: "h", extracted_toy: 1 };
        expect(catalog.props("Ball", stored)).toEqual({ size: 3 });
    });
});

describe("generated Cypher", () => {
    it("looks for children and entry points of the kind only", () => {
        expect(projection(catalog, "Box")).toContain("[:IN_BOX]");
        expect(projection(catalog, "Ball")).toContain("hasChildren: false");
        const file = projection(catalog, "File");
        expect(file).toContain("hasChildren: false");
        expect(file).toContain("EXISTS { (c)-[:BOX]->() } THEN 'BOX'");
    });

    it("searches only where a wanted kind can be", () => {
        const box = catalog.entryPoints("File", "BOX")[0];
        const tag = catalog.entryPoints("File", "TAG")[0];
        expect(searchQuery(catalog, null, ["Ball"], false)).toBeNull();
        expect(searchQuery(catalog, tag, ["Ball"], false)).toBeNull();
        const search = searchQuery(catalog, box, ["Ball", "File"], false);
        expect(search!.kinds).toEqual(["Ball"]);
        expect(search!.query).toContain("[down:IN_BOX*1..]");
        // Nothing below a leaf
        expect(searchQuery(catalog, tag, null, true)!.query).not.toContain(
            "down:",
        );
    });
});

describe("diffParams", () => {
    const args = { withIntermediates: false };
    const depth = (side: { depth: { toNumber(): number } }) =>
        side.depth.toNumber();

    it("stays out of the resources attached to the files", () => {
        const { sides } = diffParams(catalog, at("Dir"), at("Dir"), args);
        expect(sides).toHaveLength(1);
        expect(sides[0].kinds).toEqual(["Dir", "File"]);
        expect(depth(sides[0])).toBe(-1);
    });

    it("compares nodes without children themselves", () => {
        const { sides } = diffParams(catalog, at("File"), at("File"), args);
        expect(depth(sides[0])).toBe(0);
    });

    it("compares only what the wanted entry point attaches", () => {
        const { sides } = diffParams(catalog, at("File", "BOX"), null, args);
        expect(sides[0]).toMatchObject({
            kind: "File",
            kinds: ["Box", "Ball"],
            base: "h",
            target: null,
        });
        expect(depth(sides[0])).toBe(-1);
    });

    it("reports each side alone when the kind changed", () => {
        const { sides } = diffParams(
            catalog,
            at("Dir", null, "d"),
            at("File", null, "f"),
            args,
        );
        expect(sides).toMatchObject([
            { kind: "Dir", base: "d", target: null },
            { kind: "File", base: null, target: "f" },
        ]);
    });

    it("rejects two different entry points", () => {
        expect(() =>
            diffParams(catalog, at("File", "BOX"), at("File"), args),
        ).toThrow("same entry point");
    });
});

describe("catalogLoader", () => {
    const driverOf = (read: () => object[]) => {
        const run = jest.fn(async () => ({
            records: read().map((m) => ({ get: () => json(m) })),
        }));
        const session = () => ({
            executeRead: (work: any) => work({ run }),
            close: async () => undefined,
        });
        return { driver: { session } as any, run };
    };
    const names = (c: { manifests: { name: string }[] }) =>
        c.manifests.map(({ name }) => name);

    it("reads once for concurrent callers, and again when too old", async () => {
        const now = jest.spyOn(Date, "now").mockReturnValue(0);
        let stored: object[] = [FILES];
        const { driver, run } = driverOf(() => stored);
        const load = catalogLoader(driver, 1000);
        await Promise.all([load(), load()]);
        expect(run).toHaveBeenCalledTimes(1);

        stored = [FILES, TOY];
        now.mockReturnValue(999);
        expect(names(await load())).toEqual(["files"]);
        now.mockReturnValue(1000);
        expect(names(await load())).toEqual(["files", "toy"]);
    });

    it("keeps what it has when a refresh fails, and retries a first failure", async () => {
        jest.spyOn(console, "error").mockReturnValue(undefined);
        let down = true;
        const { driver } = driverOf(() => {
            if (down) throw new Error("down");
            return [FILES];
        });
        const load = catalogLoader(driver, 0);
        await expect(load()).rejects.toThrow("down");
        down = false;
        expect(names(await load())).toEqual(["files"]);
        down = true;
        expect(names(await load())).toEqual(["files"]);
    });
});
