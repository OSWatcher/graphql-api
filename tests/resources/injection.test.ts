import { describe, expect, it, jest } from "@jest/globals";
import { graphql } from "graphql";
import { createResourceSchema } from "../../src/resources/schema.js";
import { FILES, TOY } from "./toy.js";

const EVIL = "x`]-() DETACH DELETE n //";
const HASH = "a".repeat(40);

/** Answers with one row whatever the query, so that every query gets built */
function recordingSchema() {
    const queries: string[] = [];
    const run = async (query: string) => {
        if (query.includes(":Manifest")) {
            return {
                records: [FILES, TOY].map((manifest) => ({
                    get: () => JSON.stringify(manifest),
                })),
            };
        }
        queries.push(query);
        const row: Record<string, any> = {
            ref: "main",
            commit: query.includes("RETURN ref")
                ? { hash: HASH }
                : query.includes("HAS_PREVIOUS")
                  ? { properties: { hash: HASH } }
                  : HASH,
            hash: HASH,
        };
        const answered = ["RETURN ref", "HAS_PREVIOUS", "ROOT"];
        return {
            records: answered.some((text) => query.includes(text))
                ? [{ get: (key: string) => row[key] }]
                : [],
        };
    };
    const schema = createResourceSchema({
        session: () => ({
            executeRead: (work: any) => work({ run }),
            close: async () => undefined,
        }),
    } as any);
    return { schema, queries };
}

describe("what a client sends never reaches the text of a query", () => {
    const values: Record<string, string> = {
        $evil: EVIL,
        $name: `/${EVIL.replaceAll("/", "%2F")}`,
        $under: `/${EVIL.replaceAll("/", "%2F")}::BOX`,
        $item: `/f::BOX/${EVIL.replaceAll("/", "%2F")}`,
    };

    it.each([
        ["kind", "node(of: {kind: $evil, hash: $evil}) {hash}", true],
        ["hash", 'node(of: {kind: "Box", hash: $evil}) {hash}', false],
        ["commit", 'node(of: {commit: $evil, selector: "/"}) {hash}', true],
        ["path", 'node(of: {commit: "main", selector: $name}) {hash}', false],
        ["item", 'node(of: {commit: "main", selector: $item}) {hash}', false],
        [
            "selector relationship",
            'node(of: {commit: "main", selector: "/f::BOX|TAG/x"}) {hash}',
            true,
        ],
        [
            "unknown relationship",
            'node(of: {commit: "main", selector: "/f::NOPE/x"}) {hash}',
            true,
        ],
        [
            "rel",
            'children(of: {commit: "main", selector: "/"}, rel: $evil) {next}',
            true,
        ],
        [
            "nameContains",
            'children(of: {commit: "main", selector: "/"}, nameContains: $evil) {next}',
            false,
        ],
        [
            "diff nameContains",
            'diff(base: {commit: "main", selector: "/"}, target: {commit: "main", selector: "/"}, nameContains: $evil) {next}',
            false,
        ],
        ["resource rel", 'resources(commit: "main", rel: $evil) {next}', true],
        ["provenance", "provenance(kind: $evil, hash: $evil) {next}", true],
        ["lifespans", "lifespans(kind: $evil) {next}", true],
        [
            "lifespans words",
            'lifespans(kind: "Ball", words: [$evil]) {next}',
            false,
        ],
        ["entry points", "entryPoints(commit: $evil)", true],
        [
            "references",
            'references(of: {kind: "Ball", hash: $evil}) {title}',
            false,
        ],
        [
            "history kind",
            'history(selector: "/f", kind: $evil, range: {startRef: "main"}) {next}',
            true,
        ],
        [
            "matrix container",
            'matrix(childrenOf: $item, nameContains: $evil, commits: ["main"]) {next}',
            false,
        ],
        [
            "matrix kind",
            'matrix(rows: [{selector: "/f", kind: $evil}], commits: ["main"]) {next}',
            true,
        ],
        [
            "census",
            'census(of: {items: $under, path: [$evil], prop: "size"}, commits: ["main"]) {total}',
            false,
        ],
        [
            "census entry point",
            'census(of: {items: "/::BOX|TAG"}, commits: ["main"]) {total}',
            true,
        ],
        [
            "census property",
            'census(of: {items: "/::BOX", path: ["b"], prop: $evil}, commits: ["main"]) {total}',
            true,
        ],
        [
            "census inherited property",
            'census(of: {items: "/::BOX", path: ["b"], prop: "constructor"}, commits: ["main"]) {total}',
            true,
        ],
        [
            "census value",
            'censusItems(of: {items: "/::BOX", path: ["b"], prop: "size"}, commit: "main", value: $evil) {next}',
            false,
        ],
        [
            "census change",
            'censusChanges(of: {items: $under}, base: "main", target: "main", only: {from: $evil}) {next}',
            false,
        ],
        ["commit filter", "commits(where: {hash: $evil}) {hash}", false],
        [
            "searched kind",
            'searchNames(input: {term: $evil, kinds: [$evil], range: {startRef: "main"}}) {truncated}',
            true,
        ],
    ])("%s", async (_, field, refused) => {
        const { schema, queries } = recordingSchema();
        const { errors } = await graphql({
            schema,
            source: `{ ${field.replace(/\$\w+/g, (name) => JSON.stringify(values[name]))} }`,
        });
        expect(errors?.map((e) => e.extensions.code) ?? []).toEqual(
            refused ? ["BAD_USER_INPUT"] : [],
        );
        expect(queries.join("\n")).not.toContain("DETACH");
        expect(queries.join("\n")).not.toContain("BOX|TAG");
    });
});

it("refuses pages over the cap", async () => {
    jest.spyOn(console, "error").mockReturnValue(undefined);
    const { schema } = recordingSchema();
    for (const first of [0, 5001]) {
        const { errors } = await graphql({
            schema,
            source: `{ provenance(kind: "Box", hash: "h", first: ${first}) { next } }`,
        });
        expect(errors?.[0].message).toBe("first must be between 1 and 5000");
    }
});
