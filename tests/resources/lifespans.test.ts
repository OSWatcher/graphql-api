import { expect, it } from "@jest/globals";
import {
    branchOfCommits,
    CommitInfo,
    commitsOfBranches,
} from "../../src/resources/commits.js";
import { livesOf } from "../../src/resources/lifespans.js";

it("gives a commit to the main branch, not to the updates that continue it", () => {
    // main: a <- b <- c. updates: a <- x <- y
    const previous = new Map([
        ["a", null],
        ["b", "a"],
        ["c", "b"],
        ["x", "a"],
        ["y", "x"],
        ["z", "y"],
    ]);
    const owners = branchOfCommits(
        [
            { name: "updates", head: "z" },
            { name: "main", head: "c" },
        ],
        previous,
    );
    expect(Object.fromEntries(owners)).toEqual({
        a: "main",
        b: "main",
        c: "main",
        x: "updates",
        y: "updates",
        z: "updates",
    });
});

it("tells the commits of some branches, and the last ones", () => {
    const graph = {
        branches: [
            { name: "lists/a", head: "b" },
            { name: "lists/b", head: "x" },
            { name: "main", head: "c" },
        ],
        previous: new Map([
            ["a", null],
            ["b", "a"],
            ["c", "b"],
            ["x", "a"],
        ]),
    };
    const { all, heads } = commitsOfBranches(graph, "lists/");
    expect([...all].sort()).toEqual(["a", "b", "x"]);
    expect([...heads]).toEqual(["b", "x"]);
    expect(commitsOfBranches(graph, "").all.size).toBe(4);
});

it("finds the first and last commit by date, in each branch", () => {
    const commit = (hash: string, date: string): [string, CommitInfo] => [
        hash,
        { hash, name: hash, description: null, date },
    ];
    const commits = new Map([
        // The order of the versions is not the one of the dates
        commit("a", "2021-05-01T00:00:00Z"),
        commit("b", "2020-01-01T00:00:00Z"),
        commit("c", "2021-05-01T01:00:00+02:00"),
        commit("d", "2022-01-01T00:00:00Z"),
    ]);
    const owners = new Map([
        ["a", "one"],
        ["b", "one"],
        ["c", "one"],
        ["d", "two"],
    ]);
    const place = (hash: string, commit: string, selector: string) => ({
        hash,
        commit,
        selector,
    });
    const lives = livesOf(
        [
            place("ball", "d", "/z"),
            place("ball", "a", "/z"),
            place("ball", "a", "/copy"),
            place("ball", "b", "/z"),
            place("cube", "c", "/z"),
            place("cube", "a", "/z"),
        ],
        commits,
        owners,
    );
    expect(
        lives.map(({ first, last, ...life }) => ({
            ...life,
            first: first.name,
            last: last.name,
        })),
    ).toEqual([
        {
            hash: "ball",
            branch: "one",
            selectors: ["/copy", "/z"],
            first: "b",
            last: "a",
            commitCount: 2,
        },
        {
            hash: "cube",
            branch: "one",
            selectors: ["/z"],
            // 23:00 the day before, in UTC
            first: "c",
            last: "a",
            commitCount: 2,
        },
        {
            hash: "ball",
            branch: "two",
            selectors: ["/z"],
            first: "d",
            last: "d",
            commitCount: 1,
        },
    ]);
});
