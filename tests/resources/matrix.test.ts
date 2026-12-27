import { describe, expect, it } from "@jest/globals";
import { childLines, summarize } from "../../src/resources/matrix.js";
import type { Resolved } from "../../src/resources/nodes.js";

const cell = (text: string): Resolved =>
    text === "-"
        ? { state: "ABSENT", nodes: [] }
        : text === "?"
          ? { state: "NOT_EXTRACTED", nodes: [] }
          : {
                state: text ? "FOUND" : "ABSENT",
                nodes: [...text].map((hash) => ({ kind: "Ball", hash })),
            };
const sets = (...cells: string[]) => {
    const summary = summarize(
        { cells: cells.map(cell) },
        // "-": the container is not in this commit
        cells.map((text) => text !== "?" && text !== "-"),
    );
    return Object.entries(summary.sets)
        .filter(([, member]) => member)
        .map(([set]) => set);
};

describe("summarize", () => {
    it("tells the sets of a row", () => {
        expect(sets("a", "a", "a")).toEqual(["STABLE", "COMMON"]);
        expect(sets("a", "b", "a")).toEqual(["COMMON"]);
        expect(sets("", "a", "a")).toEqual([]);
        expect(sets("", "a", "")).toEqual(["UNIQUE"]);
        expect(sets("", "", "")).toEqual([]);
        // Several nodes under one name: all of them count
        expect(sets("ab", "ac")).toEqual(["COMMON"]);
    });

    it("does not count the commits that tell nothing", () => {
        expect(sets("?", "a", "a")).toEqual(["STABLE", "COMMON"]);
        expect(sets("-", "a", "b")).toEqual(["COMMON"]);
        expect(sets("?", "?")).toEqual([]);
    });

    it("tells an empty file from an empty directory", () => {
        const cells = ["Ball", "Box"].map(
            (kind): Resolved => ({
                state: "FOUND",
                nodes: [{ kind, hash: "da39" }],
            }),
        );
        expect(summarize({ cells }, [true, true]).distinctHashes).toBe(2);
    });

    it("tells where the row starts and ends", () => {
        expect(
            summarize({ cells: ["", "a", "?", "b", ""].map(cell) }, []),
        ).toMatchObject({ presentIn: 2, distinctHashes: 2, first: 1, last: 3 });
        expect(summarize({ cells: [cell("")] }, [true])).toMatchObject({
            first: null,
            last: null,
        });
    });
});

describe("childLines", () => {
    const found = (
        name: string,
        hash: string,
        columns: number[],
        order = 1,
    ) => ({
        name,
        hash,
        columns,
        order,
        kind: order ? "Ball" : "Box",
    });
    const container = {
        steps: [{ rel: null, name: "a/b" }],
        collection: "BOX",
    };
    const lines = (items: ReturnType<typeof found>[], ignoreCase = false) =>
        childLines(
            items,
            container,
            ["FOUND", "FOUND", "NOT_EXTRACTED"],
            ignoreCase,
        ).map(({ name, kind, cells }) => [
            name,
            kind,
            ...cells.map(({ state, nodes }) =>
                state === "NOT_EXTRACTED"
                    ? "?"
                    : nodes.map(({ hash }) => hash).join(),
            ),
        ]);

    it("puts containers first, then sorts by name", () => {
        expect(
            lines([
                found("b", "1", [0, 1]),
                found("a", "2", [1]),
                found("z", "3", [0], 0),
            ]),
        ).toEqual([
            ["z", "Box", "3", "", "?"],
            ["a", "Ball", "", "2", "?"],
            ["b", "Ball", "1", "1", "?"],
        ]);
    });

    it("splits a name only when one commit has two kinds under it", () => {
        // A file that became a directory
        expect(lines([found("x", "1", [0]), found("x", "2", [1], 0)])).toEqual([
            ["x", null, "1", "2", "?"],
        ]);
        // A registry key and a value side by side
        expect(
            lines([found("x", "1", [0, 1]), found("x", "2", [1], 0)]),
        ).toEqual([
            ["x", "Box", "", "2", "?"],
            ["x", "Ball", "1", "1", "?"],
        ]);
    });

    it("ignores case, unless one commit has both spellings", () => {
        const renamed = [found("ABC", "1", [0]), found("abc", "1", [1])];
        expect(lines(renamed, true)).toEqual([["abc", "Ball", "1", "1", "?"]]);
        expect(lines(renamed)).toHaveLength(2);
        const both = [...renamed, found("Abc", "2", [1])];
        expect(lines(both, true)).toHaveLength(3);
    });

    it("gives a selector that leads to the row", () => {
        const [line] = childLines(
            [found("c:/d", "1", [0])],
            container,
            ["FOUND"],
            false,
        );
        expect(line.selector).toBe("/a%2Fb::BOX/c%3A%2Fd");
    });
});
