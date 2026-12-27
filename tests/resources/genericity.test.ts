import { expect, it } from "@jest/globals";
import { readdirSync, readFileSync } from "fs";

// The point of the manifests: adding a resource kind must not touch this code.
// The time axis (Commit, Branch, their relationships) is the only fixed part.
const RESOURCE_NAMES =
    /WinReg|Struct|Symbol(?!\.asyncIterator)|HAS_(?!PREVIOUS)|(?<!oswatcher\.diff)Tree|Blob/;

it.each([
    ...readdirSync("src/resources").map((file) => `src/resources/${file}`),
    "src/lib/run-queries.ts",
    "scripts/load-manifests.mjs",
    "resources.graphql",
])("%s names no resource kind or relationship", (file) => {
    const lines = readFileSync(file, "utf-8").split("\n");
    expect(lines.filter((line) => RESOURCE_NAMES.test(line))).toEqual([]);
});
