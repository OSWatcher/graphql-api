import { describe, expect, it } from "@jest/globals";
import { diffNodesAtInternal } from "../src/diff/diff.js";

type Params = Record<string, any>;

// /bin is a Tree under root-old and a Blob (symlink) under root-new.
const BIN: Record<string, { hash: string; label: string }> = {
    "root-old": { hash: "bin-tree", label: "Tree" },
    "root-new": { hash: "bin-link", label: "Blob" },
};

function createMockDriver() {
    const calls: Params[] = [];
    const run = async (query: string, params: Params) => {
        if (!query.includes("diffTreesRecursive")) {
            const child = BIN[params.parent_hash];
            const row: Params = {
                c: { properties: { hash: child.hash } },
                child_labels: [child.label],
                // Same row as returned by the path lookup of #82
                hash: child.hash,
                label: child.label,
                name: "bin",
            };
            return { records: [{ get: (key: string) => row[key] }] };
        }
        calls.push(params);
        const rows = [
            params.base && {
                status: "DEL",
                type: params.parentLabel,
                path: "/bin",
                old_props: { hash: params.base },
                new_props: null,
            },
            params.diffee && {
                status: "NEW",
                type: params.parentLabel,
                path: "/bin",
                old_props: null,
                new_props: { hash: params.diffee },
            },
        ].filter(Boolean);
        return { records: rows.map((row) => ({ toObject: () => row })) };
    };
    const driver = {
        session: () => ({
            executeRead: (work: (tx: unknown) => unknown) => work({ run }),
            close: async () => undefined,
        }),
    } as any;
    return { driver, calls };
}

describe("diffNodesAtInternal", () => {
    const params = {
        parent_label: "Tree",
        base_node_hash: "root-old",
        diffee_node_hash: "root-new",
        at_path: "/bin",
        max_depth: 1,
        filter: [],
        with_intermediates: false,
    };

    it("diffs each side with its own label when the path changed type", async () => {
        const { driver, calls } = createMockDriver();

        const result = await diffNodesAtInternal(driver, params);

        expect(
            calls.map(({ parentLabel, base, diffee }) => ({
                parentLabel,
                base,
                diffee,
            })),
        ).toEqual([
            { parentLabel: "Tree", base: "bin-tree", diffee: null },
            { parentLabel: "Blob", base: null, diffee: "bin-link" },
        ]);
        expect(result.total_count).toBe(2);
        expect(result.items.map(({ status, type }) => [status, type])).toEqual([
            ["DEL", "Tree"],
            ["NEW", "Blob"],
        ]);
    });

    it("applies limit and offset across both sides", async () => {
        const { driver } = createMockDriver();

        const result = await diffNodesAtInternal(driver, {
            ...params,
            options: { limit: 1, offset: 1 },
        });

        expect(result.total_count).toBe(2);
        expect(result.items.map(({ status }) => status)).toEqual(["NEW"]);
    });
});
