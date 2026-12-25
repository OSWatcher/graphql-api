import { describe, expect, it } from "@jest/globals";
import { get_path_entry } from "../src/filesystem.js";

// Registry key names may contain "/". Hashes are the full paths.
const CHILDREN: Record<string, string[]> = {
    root: ["ByteStreamHandlers", "http://host/"],
    ByteStreamHandlers: ["video", "video/mpeg"],
    video: ["avi", "mpeg4"],
    "video/mpeg": ["CLSID"],
};

const driver = {
    session: () => ({
        executeRead: (work: (tx: unknown) => unknown) =>
            work({
                // Stands for GET_CHILDREN_ON_PATH
                run: async (
                    _query: string,
                    { parent_hash, path }: Record<string, string>,
                ) => ({
                    records: (CHILDREN[parent_hash] ?? [])
                        .filter(
                            (name) =>
                                name === path || path?.startsWith(name + "/"),
                        )
                        .sort((a, b) => b.length - a.length)
                        .map((name) => ({
                            get: (key: string) =>
                                key === "label" ? "WinRegKey" : name,
                        })),
                }),
            }),
        close: async () => undefined,
    }),
} as any;

describe("get_path_entry", () => {
    it.each([
        ["/", "root"],
        ["/ByteStreamHandlers", "ByteStreamHandlers"],
        ["/ByteStreamHandlers/", "ByteStreamHandlers"],
        ["//ByteStreamHandlers//video", "video"],
        ["/ByteStreamHandlers/video/mpeg", "video/mpeg"],
        ["/ByteStreamHandlers/video/mpeg/CLSID", "CLSID"],
        // "video" matches first by itself: "video/mpeg" is not a prefix here
        ["/ByteStreamHandlers/video/mpeg4", "mpeg4"],
        ["/http://host/", "http://host/"],
    ])("resolves %s", async (path, hash) => {
        const entry = await get_path_entry(driver, "WinRegKey", "root", path);
        expect(entry).toEqual({ hash, label: "WinRegKey" });
    });

    it("tries the shorter name when the longer one leads nowhere", async () => {
        CHILDREN["video"].push("mpeg");
        CHILDREN["mpeg"] = ["OnlyHere"];
        const path = "/ByteStreamHandlers/video/mpeg/OnlyHere";

        const entry = await get_path_entry(driver, "WinRegKey", "root", path);
        expect(entry?.hash).toBe("OnlyHere");
    });

    it("returns null when nothing matches", async () => {
        const path = "/ByteStreamHandlers/video/nope";
        expect(
            await get_path_entry(driver, "WinRegKey", "root", path),
        ).toBeNull();
    });
});
