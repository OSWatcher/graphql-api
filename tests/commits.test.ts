import { describe, expect, it } from "@jest/globals";
import { fetch_commit_history } from "../src/commits.js";

const node = (hash: string) => ({ properties: { hash } });

function createMockDriver(rows: Record<string, unknown>[]) {
    return {
        session: () => ({
            beginTransaction: () => ({
                run: () =>
                    rows.map((row) => ({ get: (key: string) => row[key] })),
                commit: async () => undefined,
            }),
            close: async () => undefined,
        }),
    } as any;
}

describe("fetch_commit_history", () => {
    it("returns the filesystem of each commit that has one", async () => {
        const row = { previous: null, nextCommits: [] };
        const driver = createMockDriver([
            { ...row, c: node("captured"), filesystem: node("root") },
            { ...row, c: node("empty"), filesystem: null },
        ]);

        const commits = [];
        for await (const commit of fetch_commit_history(driver, "captured")) {
            commits.push(commit);
        }

        expect(
            commits.map(({ hash, filesystem, filesystemConnection }) => ({
                hash,
                filesystem,
                nodes: filesystemConnection.edges.map((edge) => edge.node),
                totalCount: filesystemConnection.totalCount,
            })),
        ).toEqual([
            {
                hash: "captured",
                filesystem: { hash: "root" },
                nodes: [{ hash: "root" }],
                totalCount: 1,
            },
            { hash: "empty", filesystem: null, nodes: [], totalCount: 0 },
        ]);
    });
});
