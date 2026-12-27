/**
 * Every query on a real graph: the tiny corpus of the oswatcher repository,
 * whose toy `ini` resource no code of this repository knows.
 *
 * Needs an EMPTY Neo4j with the oswatcher procedures: see
 * tests/resources/run-integration.sh. Skipped without TEST_NEO4J_URI.
 */
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { readFileSync } from "fs";
import { graphql, GraphQLSchema, parse, subscribe } from "graphql";
import neo4j, { Driver } from "neo4j-driver";
import { createResourceSchema } from "../../src/resources/schema.js";

const URI = process.env.TEST_NEO4J_URI;
const FIXTURE =
    process.env.TEST_FIXTURE ?? "../oswatcher/fixtures/tiny-corpus.cypher";

const APP = "/etc/app.ini";
const PORT = `${APP}::HAS_INI/ini/server/port`;

(URI ? describe : describe.skip)("on the tiny corpus", () => {
    let driver: Driver;
    let schema: GraphQLSchema;

    const cypher = async (text: string, params = {}) =>
        (await driver.executeQuery(text, params)).records.map((r) =>
            r.toObject(),
        );
    const query = async (source: string): Promise<any> => {
        const { data, errors } = await graphql({ schema, source });
        if (errors) throw errors[0];
        // Drop the null prototypes of graphql-js
        return JSON.parse(JSON.stringify(data));
    };
    /** Every page of a field, one item at a time */
    const pages = async (field: (after: string) => string) => {
        const items: any[] = [];
        let after: string | null = null;
        do {
            const source: string = `{ page: ${field(after ? `, after: "${after}"` : "")} }`;
            const { page } = await query(source);
            items.push(...page.items);
            after = page.next;
        } while (after);
        return items;
    };

    beforeAll(async () => {
        driver = neo4j.driver(URI!, undefined, {
            disableLosslessIntegers: true,
        });
        const [{ count }] = await cypher("MATCH (n) RETURN count(n) AS count");
        if (count > 0) throw new Error("The test database is not empty");
        for (const statement of readFileSync(FIXTURE, "utf-8").split(";\n")) {
            if (statement.trim()) await cypher(statement);
        }
        schema = createResourceSchema(driver);
    }, 60_000);

    afterAll(async () => {
        await cypher("MATCH (n) DETACH DELETE n");
        await driver.close();
    });

    it("manifests", async () => {
        const { manifests } = await query(
            "{ manifests { name edges { rel entryPoint display title } kinds { name props { name type } } } }",
        );
        const ini = manifests.find((m: any) => m.name === "ini");
        expect(ini.edges.filter((e: any) => e.entryPoint)).toEqual([
            { rel: "HAS_INI", entryPoint: true, display: "tree", title: "INI" },
        ]);
        expect(ini.kinds).toContainEqual({
            name: "IniKey",
            props: [{ name: "value", type: "string" }],
        });
    });

    it("resolve many selectors at many commits", async () => {
        const { resolve } = await query(`{
            resolve(targets: [
                {commit: "tiny", selector: "${PORT}"}
                {commit: "tiny-1.0", selector: "${PORT}"}
                {commit: "tiny", selector: "${APP}::HAS_INI/ini/server/nope"}
                {commit: "tiny", selector: "/nope::HAS_INI/ini"}
                {commit: "tiny", selector: "/etc/hostname::HAS_INI/ini"}
                {commit: "tiny", selector: "/usr/share/doc/Résumé 日本語.txt"}
                {commit: "tiny", selector: "${APP}", kind: "Tree"}
                {commit: "tiny", selector: "${APP}::HAS_INI"}
                {commit: "tiny", selector: "/"}
                {commit: "tiny", selector: "/ETC/app.ini"}
            ]) { state node { kind props } }
        }`);
        const ini = (value: string) => ({
            state: "FOUND",
            node: { kind: "IniKey", props: { value } },
        });
        const found = (kind: string) => ({
            state: "FOUND",
            node: { kind, props: {} },
        });
        const absent = { state: "ABSENT", node: null };
        expect(resolve).toEqual([
            ini("443"),
            ini("8080"),
            absent,
            absent,
            // No extractor looked at this file
            { state: "NOT_EXTRACTED", node: null },
            found("Blob"),
            absent,
            found("Blob"),
            found("Tree"),
            absent,
        ]);
    });

    it("resolve ignoring case", async () => {
        const target = `{commit: "tiny", selector: "${PORT.toUpperCase()}"}`;
        const { resolve } = await query(
            `{ resolve(targets: ${target.replace("::HAS_INI/INI", "::HAS_INI/ini")}, ignoreCase: true) { node { props } } }`,
        );
        expect(resolve[0].node.props).toEqual({ value: "443" });
    });

    it("node, by selector and by hash", async () => {
        const fields = "kind hash props hasChildren entryPoints";
        const { file } = await query(
            `{ file: node(of: {commit: "tiny", selector: "${APP}"}) { ${fields} } }`,
        );
        expect(file).toMatchObject({
            kind: "Blob",
            props: {},
            hasChildren: false,
            entryPoints: ["HAS_INI"],
        });
        const { same, none } = await query(`{
            same: node(of: {kind: "Blob", hash: "${file.hash}"}) { ${fields} }
            none: node(of: {kind: "Tree", hash: "${file.hash}"}) { ${fields} }
        }`);
        expect(same).toEqual(file);
        expect(none).toBeNull();
    });

    it("children, page by page: containers first, then by name", async () => {
        const names = async (of: string, more = "") =>
            (
                await pages(
                    (after) =>
                        `children(of: {commit: "tiny-1.0", selector: "${of}"}, first: 1${more}${after}) { next items { name } }`,
                )
            ).map(({ name }) => name);

        expect(await names("/etc")).toEqual([
            "plugins",
            "app.ini",
            "empty.conf",
            "hostname",
            "new-name.conf",
            "shared.ini",
        ]);
        expect(await names("/etc", ', nameContains: "INI"')).toEqual([
            "app.ini",
            "shared.ini",
        ]);
        expect(await names(APP)).toEqual([]);
        expect(await names(`${APP}::HAS_INI`)).toEqual(["ini"]);
        expect(await names(APP, ', rel: "HAS_INI"')).toEqual(["ini"]);
        expect(await names(`${APP}::HAS_INI/ini`)).toEqual(["cache", "server"]);

        const { children, nothing } = await query(`{
            children(of: {commit: "tiny", selector: "/etc"}, first: 1) { totalCount }
            nothing: children(of: {commit: "tiny", selector: "/nope"}) { totalCount }
        }`);
        expect(children.totalCount).toBe(6);
        expect(nothing).toBeNull();
    });

    it("resources: every file with something attached", async () => {
        const items = await pages(
            (after) =>
                `resources(commit: "tiny", first: 2${after}) { next items { path rel title display count root { name node { kind } } } }`,
        );
        expect(items.map(({ path }) => path)).toEqual([
            APP,
            "/etc/shared.ini",
            "/opt/new-app/config.ini",
            "/usr/share/defaults/shared.ini",
        ]);
        expect(items[0]).toEqual({
            path: APP,
            rel: "HAS_INI",
            title: "INI",
            display: "tree",
            count: 1,
            root: { name: "ini", node: { kind: "IniFile" } },
        });
    });

    describe("diff", () => {
        const diff = (base: string, target: string, more = "") =>
            pages(
                (after) =>
                    `diff(base: {commit: "tiny-1.0", selector: "${base}"}, target: {commit: "tiny", selector: "${target}"}, first: 2${more}${after}) { next items { status kind path names before { props } after { props } } }`,
            );
        const rows = (items: any[]) =>
            items.map(({ status, path }) => `${status} ${path}`);

        it("of a file system stays out of the resources", async () => {
            const items = await diff("/", "/");
            expect(new Set(items.map(({ kind }) => kind))).toEqual(
                new Set(["Blob"]),
            );
            expect(rows(items)).toEqual([
                "MODIFIED etc/app.ini",
                "MODIFIED etc/hostname",
                "REMOVED etc/new-name.conf",
                "ADDED etc/old-name.conf",
                // A directory became a file
                "REMOVED etc/plugins/a.ini",
                "REMOVED etc/plugins/b.ini",
                "ADDED etc/plugins",
                "ADDED opt/new-app/config.ini",
                "REMOVED usr/lib/patch-renamed.ini",
                "ADDED usr/share/doc/Résumé 日本語.txt",
                "REMOVED usr/share/réglages/été.ini",
            ]);
        });

        it("of a toy resource goes down to its leaves", async () => {
            const collection = `${APP}::HAS_INI`;
            const items = await diff(collection, collection);
            expect(items).toEqual([
                {
                    status: "REMOVED",
                    kind: "IniKey",
                    path: "ini/cache/size",
                    names: ["ini", "cache", "size"],
                    before: { props: { value: "64" } },
                    after: null,
                },
                expect.objectContaining({ path: "ini/log/level" }),
                expect.objectContaining({ path: "ini/log/path" }),
                expect.objectContaining({ path: "ini/server/host" }),
                {
                    status: "MODIFIED",
                    kind: "IniKey",
                    path: "ini/server/port",
                    names: ["ini", "server", "port"],
                    before: { props: { value: "8080" } },
                    after: { props: { value: "443" } },
                },
            ]);
            expect(
                rows(await diff(collection, collection, ", maxDepth: 1")),
            ).toEqual(["MODIFIED ini"]);
            expect(
                rows(await diff(collection, collection, ", status: [ADDED]")),
            ).toEqual(["ADDED ini/log/level", "ADDED ini/log/path"]);
        });

        it("of a leaf compares it", async () => {
            expect(rows(await diff(PORT, PORT))).toEqual(["MODIFIED "]);
            expect(rows(await diff(APP, APP))).toEqual(["MODIFIED "]);
            expect(rows(await diff(`${PORT}x`, PORT))).toEqual(["ADDED "]);
        });

        it("counts all the pages", async () => {
            const { diff } = await query(
                `{ diff(base: {commit: "tiny-1.0", selector: "/"}, target: {commit: "tiny", selector: "/"}, first: 1) { totalCount } }`,
            );
            expect(diff.totalCount).toBe(11);
        });
    });

    it("history, including disappearance", async () => {
        const history = async (selector: string, more = "") =>
            (
                await pages(
                    (after) =>
                        `history(selector: "${selector}", range: {startRef: "tiny-1.0"}, first: 1${more}${after}) { next items { status commit { name } before { props } after { props } } }`,
                )
            ).map(
                ({ status, commit, before, after }) =>
                    `${commit.name} ${status} ${before?.props.value}>${after?.props.value}`,
            );
        expect(await history(PORT)).toEqual([
            "KB-0001 MODIFIED 80>8080",
            "tiny-1.0 ADDED undefined>80",
        ]);
        expect(await history(`${APP}::HAS_INI/ini/log/level`)).toEqual([
            "KB-0002 REMOVED info>undefined",
            "tiny-1.0 ADDED undefined>info",
        ]);
        expect(
            await history(
                "/usr/share/doc/Résumé 日本語.txt",
                ", status: [REMOVED]",
            ),
        ).toEqual(["KB-0002 REMOVED undefined>undefined"]);
        // The directory took the name of the file
        expect(await history("/etc/plugins")).toEqual([
            "KB-0003 MODIFIED undefined>undefined",
            "KB-0002 MODIFIED undefined>undefined",
            "tiny-1.0 ADDED undefined>undefined",
        ]);
    });

    it("provenance leads back to the node, from every kind", async () => {
        const kinds = await cypher(
            "MATCH (n) WHERE n.hash IS NOT NULL AND NOT n:Commit RETURN labels(n)[0] AS kind, collect(n.hash) AS hashes",
        );
        expect(kinds.length).toBe(5);
        for (const { kind, hashes } of kinds) {
            for (const hash of hashes.slice(0, 5)) {
                const items = await pages(
                    (after) =>
                        `provenance(kind: "${kind}", hash: "${hash}", first: 3${after}) { next items { selector commit { hash } } }`,
                );
                const [{ paths }] = await cypher(
                    `MATCH p = (:Commit)-[*]->(n:${kind} {hash: $hash})
                     WHERE NONE(r IN relationships(p) WHERE type(r) = 'HAS_PREVIOUS')
                     RETURN count(p) AS paths`,
                    { hash },
                );
                expect(items).toHaveLength(paths);
                const places = new Set(items.map((i) => JSON.stringify(i)));
                expect(places.size).toBe(paths);

                const targets = items.map(
                    ({ selector, commit }) =>
                        `{commit: "${commit.hash}", selector: ${JSON.stringify(selector)}, kind: "${kind}"}`,
                );
                const { resolve } = await query(
                    `{ resolve(targets: [${targets}]) { node { hash } } }`,
                );
                expect(new Set(resolve.map((r: any) => r.node.hash))).toEqual(
                    new Set([hash]),
                );
            }
        }
    });

    it("searchNames, in files and in the toy resource", async () => {
        const search = async (input: string) => {
            const { searchNames } = await query(
                `{ searchNames(input: {range: {startRef: "tiny", endRef: "tiny"}, ${input}}) { truncated items { selector kind } } }`,
            );
            expect(searchNames.truncated).toBe(false);
            return searchNames.items.map((i: any) => i.selector).sort();
        };
        expect(await search('term: "PORT"')).toEqual([
            PORT,
            "/opt/new-app/config.ini::HAS_INI/ini/server/port",
        ]);
        expect(await search('term: "PORT", caseSensitive: true')).toEqual([]);
        expect(await search('term: "INI", kinds: ["IniFile"]')).toHaveLength(4);
        expect(await search('term: "réglages", kinds: ["Tree"]')).toEqual([]);

        const { searchNames } = await query(
            `{ searchNames(input: {range: {startRef: "tiny"}, term: "a"}, first: 3) { truncated items { name } } }`,
        );
        expect(searchNames.truncated).toBe(true);
        expect(searchNames.items).toHaveLength(3);
    });

    it("searchNamesStream", async () => {
        const results = await subscribe({
            schema,
            document: parse(
                `subscription { searchNamesStream(input: {range: {startRef: "tiny-1.0"}, term: "port"}) { selector commit { name } } }`,
            ),
        });
        const items: any[] = [];
        for await (const { data } of results as AsyncGenerator<any>) {
            items.push(data.searchNamesStream);
        }
        expect(items.map((i) => i.commit.name).sort()).toEqual([
            "KB-0001",
            "KB-0002",
            "KB-0003",
            "tiny-1.0",
        ]);
        expect(new Set(items.map((i) => i.selector))).toEqual(new Set([PORT]));
    });

    it("tells the caller what is wrong", async () => {
        await expect(
            query('{ node(of: {commit: "nope", selector: "/"}) { hash } }'),
        ).rejects.toThrow("Unknown commit or branch");
        await expect(
            query('{ node(of: {commit: "tiny"}) { hash } }'),
        ).rejects.toThrow("Give either");
        await expect(
            query(
                '{ diff(base: {commit: "tiny", selector: "/etc/hostname::HAS_INI"}, target: {commit: "tiny", selector: "/"}) { next } }',
            ),
        ).rejects.toThrow("Nothing was extracted");
    });
});
