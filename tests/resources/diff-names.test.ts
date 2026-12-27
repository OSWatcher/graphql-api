import { expect, it } from "@jest/globals";
import { diffNames, DiffRow } from "../../src/resources/diff.js";
import { buildCatalog } from "../../src/resources/manifest.js";
import { FILES, TOY } from "./toy.js";

const catalog = buildCatalog([FILES, TOY].map((m) => JSON.stringify(m)));

// Registry names are free text. The hash of a node is the list of its names
const BOXES: Record<string, string[]> = {
    root: ["video", "video/mpeg", "http://host/", ""],
    "root|video": ["mpeg"],
    "root|video/mpeg": ["CLSID"],
    "root|video|mpeg": ["CLSID"],
    "root|http://host/": ["CLSID"],
    "root|": ["x"],
};
let queries = 0;
const tx = {
    // Stands for matchChildren: the filter on names is only an optimization
    run: async (_: string, { parents }: { parents: { hash: string }[] }) => {
        queries++;
        return {
            records: parents.flatMap(({ hash }) =>
                (BOXES[hash] ?? []).map((name) => ({
                    toObject: () => ({
                        parent: hash,
                        name,
                        rel: "IN_BOX",
                        labels: ["Box"],
                        hash: `${hash}|${name}`,
                    }),
                })),
            ),
        };
    },
} as any;

it("finds the names behind an ambiguous path", async () => {
    const row = (path: string, hash: string): DiffRow => ({
        status: "ADDED",
        kind: "Box",
        path,
        before: null,
        after: { kind: "Box", hash, props: {} },
    });
    const root = { kind: "Box", hash: "root", collection: null };
    const rows = [
        // The same path twice: only the hash tells them apart
        row("video/mpeg/CLSID", "root|video/mpeg|CLSID"),
        row("video/mpeg/CLSID", "root|video|mpeg|CLSID"),
        // The procedure adds no "/" after a name that ends with one
        row("http://host/CLSID", "root|http://host/|CLSID"),
        row("", "root|"),
        row("x", "root||x"),
        row("", "root"),
    ];
    expect(await diffNames(tx, catalog, null, root, rows)).toEqual([
        ["video/mpeg", "CLSID"],
        ["video", "mpeg", "CLSID"],
        ["http://host/", "CLSID"],
        [""],
        ["", "x"],
        [],
    ]);
    expect(queries).toBeLessThan(5);
});
