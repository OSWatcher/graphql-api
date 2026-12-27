import { describe, expect, it } from "@jest/globals";
import { changes } from "../../src/resources/history.js";
import type { Resolved } from "../../src/resources/nodes.js";

/** One letter per node; "?" when the file was never analyzed */
const history = (...states: string[]) =>
    changes(
        states.map((_, i) => ({
            hash: `${i}`,
            name: `${i}`,
            description: null,
            date: "",
        })),
        states.map(
            (state): Resolved =>
                state === "?"
                    ? { state: "NOT_EXTRACTED", nodes: [] }
                    : {
                          state: state ? "FOUND" : "ABSENT",
                          nodes: [...state].map((hash) => ({
                              kind: "Ball",
                              hash,
                          })),
                      },
        ),
    ).map(
        ({ status, commit, previousCommit, before, after }) =>
            `${previousCommit?.name ?? "-"}>${commit.name} ${status} ${before?.hash ?? "-"}>${after?.hash ?? "-"}`,
    );

describe("changes", () => {
    it("reports the first appearance, changes and disappearance", () => {
        expect(history("", "a", "a", "b", "", "", "b")).toEqual([
            "0>1 ADDED ->a",
            "2>3 MODIFIED a>b",
            "3>4 REMOVED b>-",
            "5>6 ADDED ->b",
        ]);
    });

    it("skips the commits that tell nothing", () => {
        expect(history("?", "a", "?", "b", "?")).toEqual([
            "->1 ADDED ->a",
            "1>3 MODIFIED a>b",
        ]);
    });

    it("compares all the nodes a name leads to", () => {
        expect(history("ab", "bc", "bc")).toEqual([
            "->0 ADDED ->a",
            "0>1 MODIFIED a>c",
        ]);
    });
});
