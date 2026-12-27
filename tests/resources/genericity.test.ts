import { expect, it } from "@jest/globals";
import { readdirSync, readFileSync } from "fs";

// The point of the manifests: adding a resource kind must not touch this code.
// The time axis (Commit, Branch, their relationships) is the only fixed part.
const RESOURCE_NAMES =
    /WinReg|Struct|Symbol(?!\.asyncIterator)|HAS_(?!PREVIOUS)|(?<!oswatcher\.diff)Tree|Blob/;

const files = (directory: string) =>
    (readdirSync(directory, { recursive: true }) as string[])
        .filter((file) => file.endsWith(".ts"))
        .map((file) => `${directory}/${file}`);

it.each([
    ...files("src/resources"),
    "src/lib/run-queries.ts",
    "scripts/load-manifests.mjs",
    "resources.graphql",
])("%s names no resource kind or relationship", (file) => {
    const lines = readFileSync(file, "utf-8").split("\n");
    expect(lines.filter((line) => RESOURCE_NAMES.test(line))).toEqual([]);
});

// The rest of the code speaks of the blobs of the object storage and of
// Microsoft's symbol server: look for labels, not for words
const LABEL = "(WinReg\\w*|Struct\\w*|Symbol|Tree|Blob|MimeType)";
const LABELS = new RegExp(
    `(["'\`])${LABEL}\\1|[:|]${LABEL}\\b|HAS_(?!PREVIOUS)|OWNS_`,
);

it.each(files("src"))("%s uses no resource label", (file) => {
    const lines = readFileSync(file, "utf-8").split("\n");
    expect(lines.filter((line) => LABELS.test(line))).toEqual([]);
});

it("would notice a label", () => {
    for (const line of [
        'const label_array = ["Blob", "Tree"];',
        "MATCH (b:Blob {hash: $hash})",
        "FOR (n:Tree)",
        "-[:HAS_SYMBOL]->()",
    ]) {
        expect(line).toMatch(LABELS);
    }
});
