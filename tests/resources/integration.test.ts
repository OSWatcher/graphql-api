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

        it("filters on the names, before the pages", async () => {
            const collection = `${APP}::HAS_INI`;
            // Not on the path: every row is below "server" or "log"
            expect(
                rows(await diff(collection, collection, ', nameContains: "L"')),
            ).toEqual(["ADDED ini/log/level"]);
            expect(
                rows(
                    await diff("/", "/", ', nameContains: "APP", maxDepth: 1'),
                ),
            ).toEqual([]);
            expect(rows(await diff("/", "/", ', nameContains: "APP"'))).toEqual(
                ["MODIFIED etc/app.ini"],
            );
            const { filtered } = await query(
                `{ filtered: diff(base: {commit: "tiny-1.0", selector: "/"}, target: {commit: "tiny", selector: "/"}, nameContains: ".INI", first: 1) { totalCount next } }`,
            );
            expect(filtered).toEqual({ totalCount: 6, next: "1" });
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

    describe("matrix", () => {
        const matrix = async (args: string, first = 100) => {
            const fields =
                "commits { name } containerIn rowCount stableCount commonCount uniqueCount rows { name selector kind presentIn distinctHashes firstCommit { name } lastCommit { name } constant cells { state hash props } } next";
            const result = await query(
                `{ matrix(${args}, first: ${first}) { ${fields} } }`,
            );
            return result.matrix;
        };
        const UPDATES = `range: {startRef: "tiny-1.0"}`;
        const values = (row: any) =>
            row.cells.map((c: any) => c.props?.value ?? c.state);

        it("of given selectors", async () => {
            const { commits, rows } = await matrix(
                `rows: [{selector: "${PORT}"}, {selector: "${APP}::HAS_INI/ini/log/level"}, {selector: "/etc/hostname::HAS_INI/ini"}], commits: ["tiny-1.0", "tiny"]`,
            );
            expect(commits.map((c: any) => c.name)).toEqual([
                "KB-0003",
                "tiny-2.0",
            ]);
            expect(rows.map(values)).toEqual([
                ["8080", "443"],
                ["ABSENT", "warning"],
                ["NOT_EXTRACTED", "NOT_EXTRACTED"],
            ]);
            expect(rows[1]).toMatchObject({
                selector: `${APP}::HAS_INI/ini/log/level`,
                presentIn: 1,
                firstCommit: { name: "tiny-2.0" },
                lastCommit: { name: "tiny-2.0" },
            });
            expect(rows[2].firstCommit).toBeNull();
        });

        it("of the children of a container of a toy resource", async () => {
            const { commits, rows, ...counts } = await matrix(
                `childrenOf: "${APP}::HAS_INI/ini/server", ${UPDATES}`,
            );
            expect(commits.map((c: any) => c.name)).toEqual([
                "tiny-1.0",
                "KB-0001",
                "KB-0002",
                "KB-0003",
            ]);
            expect(rows.map((row: any) => [row.name, ...values(row)])).toEqual([
                ["host", "localhost", "localhost", "0.0.0.0", "0.0.0.0"],
                ["port", "80", "8080", "8080", "8080"],
                ["tls", "ABSENT", "on", "on", "on"],
            ]);
            expect(counts).toEqual({
                containerIn: 4,
                rowCount: 3,
                stableCount: 0,
                commonCount: 2,
                uniqueCount: 0,
                next: null,
            });
        });

        it("agrees with resolve on a directory", async () => {
            const { commits, rows, rowCount } = await matrix(
                `childrenOf: "/etc", ${UPDATES}`,
            );
            expect(rows).toHaveLength(rowCount);
            const targets = rows.flatMap((row: any) =>
                commits.map(
                    (_: any, i: number) =>
                        `{commit: "${["3977b43c49945b480631e67b1bc060e50c7a3497", "6a1398396024408d266461e22ef39676bf693d89", "f172f75247b08f614ccf9772962ec8d180cfe3a2", "125247257cb55ab3fa761964dba1c5dd5775a8d7"][i]}", selector: ${JSON.stringify(row.selector)}}`,
                ),
            );
            const { resolve } = await query(
                `{ resolve(targets: [${targets}]) { state node { hash } } }`,
            );
            expect(
                rows.flatMap((row: any) =>
                    row.cells.map((c: any) => [c.state, c.hash]),
                ),
            ).toEqual(resolve.map((r: any) => [r.state, r.node?.hash ?? null]));
            // The file that became a directory
            const plugins = rows.find((row: any) => row.name === "plugins");
            expect(plugins).toMatchObject({ kind: null, distinctHashes: 3 });
        });

        it("lists the rows of a set, page by page", async () => {
            const names = async (set: string) => {
                const all: string[] = [];
                let after: string | null = null;
                do {
                    const page: any = await matrix(
                        `childrenOf: "/etc", ${UPDATES}, set: ${set}${after ? `, after: "${after}"` : ""}`,
                        2,
                    );
                    all.push(...page.rows.map((row: any) => row.name));
                    after = page.next;
                } while (after);
                return all;
            };
            expect(await names("STABLE")).toEqual(["empty.conf", "shared.ini"]);
            expect(await names("COMMON")).toEqual([
                "plugins",
                "app.ini",
                "empty.conf",
                "hostname",
                "shared.ini",
            ]);
            expect(await names("UNIQUE")).toEqual(["new-name.conf"]);
        });

        it("compares only the commits that have the container", async () => {
            // A file in the first two commits, then a directory
            const { containerIn, stableCount, commonCount, rows } =
                await matrix(`childrenOf: "/etc/plugins", ${UPDATES}`);
            expect([containerIn, stableCount, commonCount]).toEqual([2, 1, 2]);
            expect(
                rows.map((row: any) => [row.name, row.presentIn, row.constant]),
            ).toEqual([
                ["a.ini", 2, true],
                ["b.ini", 2, false],
            ]);
        });

        it("refuses contradictory arguments", async () => {
            for (const args of [
                `${UPDATES}`,
                `childrenOf: "/etc"`,
                `childrenOf: "/etc", rows: [{selector: "/etc"}], ${UPDATES}`,
                `rows: [{selector: "${APP}::HAS_INI"}], ${UPDATES}`,
            ]) {
                await expect(matrix(args)).rejects.toThrow();
            }
        });
    });

    it("branches, commits and their history", async () => {
        const { branches, one, commits, none } = await query(`{
            branches { name tracks { name hash } }
            one: branches(where: {name: "tiny"}) { tracks { date previous { name } next { name } } }
            commits(where: {hash: "3977b43c49945b480631e67b1bc060e50c7a3497"}) { name description date previous { name } next { name } }
            none: commits(where: {hash: "nope"}) { name }
        }`);
        expect(branches.map((b: any) => [b.name, b.tracks.name])).toEqual([
            ["tiny", "tiny-2.0"],
            ["tiny-1.0", "KB-0003"],
        ]);
        expect(one[0].tracks).toEqual({
            date: "2025-01-01T00:00:00.000Z",
            previous: { name: "tiny-1.0" },
            next: [],
        });
        expect(commits[0]).toMatchObject({
            name: "tiny-1.0",
            description: "Tiny OS 1.0",
            previous: null,
        });
        expect(commits[0].next.map((c: any) => c.name).sort()).toEqual([
            "KB-0001",
            "tiny-2.0",
        ]);
        expect(none).toEqual([]);

        const history = async (args: string) =>
            (
                await query(`{ fetchCommitHistory(${args}) { name } }`)
            ).fetchCommitHistory.map((c: any) => c.name);
        expect(
            await history(
                `commit_hash: "125247257cb55ab3fa761964dba1c5dd5775a8d7"`,
            ),
        ).toEqual(["KB-0003", "KB-0002", "KB-0001", "tiny-1.0"]);
        expect(
            await history(
                `commit_hash: "6a1398396024408d266461e22ef39676bf693d89", direction: FORWARD`,
            ),
        ).toEqual(["KB-0001", "KB-0002", "KB-0003"]);
        await expect(
            query("{ commits { previous { previous { name } } } }"),
        ).rejects.toThrow("only be followed once");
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
