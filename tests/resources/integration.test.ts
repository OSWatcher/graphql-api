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

const AUTH = process.env.TEST_NEO4J_PASSWORD
    ? neo4j.auth.basic("neo4j", process.env.TEST_NEO4J_PASSWORD)
    : undefined;
/** Manifests and data that only the last tests have */
const MORE = "tests/resources/census.cypher";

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

    const load = async (file: string) => {
        for (const statement of readFileSync(file, "utf-8").split(";\n")) {
            if (statement.trim()) await cypher(statement);
        }
    };

    beforeAll(async () => {
        driver = neo4j.driver(URI!, AUTH, {
            disableLosslessIntegers: true,
        });
        const [{ count }] = await cypher("MATCH (n) RETURN count(n) AS count");
        if (count > 0) throw new Error("The test database is not empty");
        await load(FIXTURE);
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

    it("entry points: what a commit has something of", async () => {
        const { entryPoints } = await query('{ entryPoints(commit: "tiny") }');
        expect(entryPoints).toEqual(["HAS_INI"]);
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

    // Last: what the tests above expect is without these resources
    describe("with resources on the root directories", () => {
        const PRIVILEGED = "/::HAS_PRIVILEGED_FILE";
        const TINY = `${PRIVILEGED}/%2Fusr%2Fbin%2Ftiny`;
        const UPDATES = `range: {startRef: "tiny-1.0"}`;
        /** Of every file system, in every way to ask for it */
        const fileSystems = () =>
            query(
                `{ ${[
                    ["all", ""],
                    ["level", ", maxDepth: 1"],
                    ["between", ", withIntermediates: true"],
                ]
                    .map(
                        ([name, more]) =>
                            `${name}: diff(base: {commit: "tiny-1.0", selector: "/"}, target: {commit: "tiny", selector: "/"}${more}) { totalCount items { status kind path before { hash } after { hash } } }`,
                    )
                    .join(" ")} }`,
            );

        beforeAll(async () => {
            const before = await fileSystems();
            expect(before.all.totalCount).toBe(11);
            await load(MORE);
            schema = createResourceSchema(driver);
            expect(await fileSystems()).toEqual(before);
        }, 60_000);

        it("snapshot: only the root has them", async () => {
            const { root, etc, children, resources } = await query(`{
                root: node(of: {commit: "tiny", selector: "/"}) { entryPoints }
                etc: node(of: {commit: "tiny", selector: "/etc"}) { entryPoints }
                children(of: {commit: "tiny", selector: "${PRIVILEGED}"}) { totalCount items { name node { kind props } } }
                resources(commit: "tiny", rel: "HAS_PRIVILEGED_FILE") { items { path title display count } }
            }`);
            expect(root.entryPoints).toEqual(["HAS_PRIVILEGED_FILE"]);
            expect(etc.entryPoints).toEqual([]);
            expect(children.totalCount).toBe(3);
            expect(children.items[1]).toEqual({
                name: "/usr/bin/tiny",
                node: {
                    kind: "PrivilegedFile",
                    props: {
                        mode: "0755",
                        uid: 0,
                        gid: 0,
                        caps: "cap_net_raw=ep",
                    },
                },
            });
            expect(resources.items).toEqual([
                {
                    path: "/",
                    title: "Privileged files",
                    display: "table",
                    count: 3,
                },
            ]);
        });

        it("diff: them, and not the directories next to them", async () => {
            for (const more of ["", ", maxDepth: 1"]) {
                const { diff } = await query(
                    `{ diff(base: {commit: "tiny-1.0", selector: "${PRIVILEGED}"}, target: {commit: "tiny", selector: "${PRIVILEGED}"}${more}) { items { status kind names } } }`,
                );
                expect(
                    diff.items.map(({ status, kind, names }: any) => [
                        status,
                        kind,
                        ...names,
                    ]),
                ).toEqual([
                    ["ADDED", "PrivilegedFile", "/opt/new-app/config.ini"],
                    ["MODIFIED", "PrivilegedFile", "/usr/bin/tiny"],
                    ["ADDED", "PrivilegedFile", "/usr/binary"],
                    ["REMOVED", "PrivilegedFile", "/usr/lib/patch-renamed.ini"],
                ]);
            }
        });

        it("diff: a file whose directory became a symlink is the same", async () => {
            const table = async (base: string, target: string, more = "") => {
                const { diff } = await query(
                    `{ diff(base: {commit: "${base}", selector: "${PRIVILEGED}"}, target: {commit: "${target}", selector: "${PRIVILEGED}"}${more}) { totalCount items { status names before { hash } after { hash } } } }`,
                );
                expect(diff.totalCount).toBe(diff.items.length);
                return diff.items.map((item: any) => [
                    item.status,
                    ...item.names,
                    item.before?.hash,
                    item.after?.hash,
                ]);
            };
            const moved = ["MODIFIED", "/usr/bin/moved", "suid", "sgid"];
            const added = ["ADDED", "/usr/bin/new", undefined, "sgid"];
            expect(await table("split", "merged")).toEqual([
                // At both paths before: it is only gone from one
                ["REMOVED", "/bin/twice", "suid", undefined],
                moved,
                added,
                ["REMOVED", "/usr/sbin/gone", "sgid", undefined],
            ]);
            expect(
                await table("split", "merged", ", status: [MODIFIED]"),
            ).toEqual([moved]);
            expect(
                await table("split", "merged", ', nameContains: "/BIN/new"'),
            ).toEqual([added]);
            expect(
                await table("split", "merged", ", status: [UNCHANGED]"),
            ).toEqual([
                ["UNCHANGED", "/usr/bin/chained", "suid", "suid"],
                ["UNCHANGED", "/usr/bin/twice", "suid", "suid"],
            ]);
            expect(
                await table("merged", "split", ", status: [MODIFIED]"),
            ).toEqual([["MODIFIED", "/bin/moved", "sgid", "suid"]]);
        });

        it("history, matrix, search and provenance", async () => {
            const { history, matrix, searchNames, provenance } = await query(`{
                history(selector: "${TINY}", ${UPDATES}) { items { status commit { name } after { props } } }
                matrix(childrenOf: "${PRIVILEGED}", ${UPDATES}) { containerIn rows { selector presentIn } }
                searchNames(input: {range: {startRef: "tiny", endRef: "tiny"}, term: "bin/tiny"}) { items { selector } }
                provenance(kind: "PrivilegedFile", hash: "caps") { items { selector commit { name } } }
            }`);
            expect(
                history.items.map((i: any) => [
                    i.status,
                    i.commit.name,
                    i.after.props.mode,
                ]),
            ).toEqual([
                ["MODIFIED", "KB-0002", "2755"],
                ["ADDED", "tiny-1.0", "4755"],
            ]);
            expect(matrix.containerIn).toBe(4);
            expect(matrix.rows[0]).toEqual({ selector: TINY, presentIn: 4 });
            expect(searchNames.items).toEqual([{ selector: TINY }]);
            expect(provenance.items).toEqual([
                { selector: TINY, commit: { name: "tiny-2.0" } },
            ]);
        });

        describe("references", () => {
            const FIELDS =
                "names prop value title targetKind commitCount current branch first { selector commit { name } } last { commit { name } }";
            const references = async (of: string) =>
                (await query(`{ references(of: {${of}}) { ${FIELDS} } }`))
                    .references;

            it("since when something refers to a node", async () => {
                expect(
                    await references(`kind: "ToyFlags", hash: "soft"`),
                ).toEqual([
                    {
                        names: [],
                        prop: "relro",
                        value: "partial",
                        title: "Advised against",
                        targetKind: "ToyAdvice",
                        commitCount: 3,
                        // The last commit of the updates has it
                        current: true,
                        branch: "tiny-1.0",
                        first: {
                            selector: "/etc/hostname::HAS_TOY_ADVICE/partial",
                            commit: { name: "KB-0001" },
                        },
                        last: { commit: { name: "KB-0003" } },
                    },
                ]);
            });

            it("or to what is below it, even when it is over", async () => {
                const [reference, ...others] = await references(
                    `commit: "tiny", selector: "/etc/hostname::HAS_TOY_CASE/case"`,
                );
                expect(others).toEqual([]);
                expect(reference).toMatchObject({
                    names: ["lid"],
                    value: "full",
                    commitCount: 1,
                    current: false,
                    first: { commit: { name: "KB-0001" } },
                    last: { commit: { name: "KB-0001" } },
                });
            });

            it("of every version of an item", async () => {
                const { matrix } = await query(
                    `{ matrix(rows: [{selector: "/etc/app.ini::HAS_TOY_FLAGS/flags"}, {selector: "/etc/nope"}], ${UPDATES}) { rows { cells { state references { title value } } } } }`,
                );
                const none = { state: "FOUND", references: [] };
                const about = (value: string) => ({
                    state: "FOUND",
                    references: [{ title: "Advised against", value }],
                });
                expect(matrix.rows[0].cells).toEqual([
                    about("partial"),
                    about("full"),
                    none,
                    none,
                ]);
                expect(matrix.rows[1].cells[0]).toEqual({
                    state: "ABSENT",
                    references: null,
                });
            });

            it("in the branches and with the values that the manifest says", async () => {
                const { references } = await query(
                    `{ references(of: {kind: "ToyCard", hash: "card"}) { title tone current branch commitCount first { commit { name } } last { commit { name } } } }`,
                );
                const at = (name: string) => ({ commit: { name } });
                expect(references).toEqual([
                    {
                        // An update had a copy before the list was published, and still has it
                        title: "Copied",
                        tone: null,
                        current: true,
                        branch: "tiny-1.0",
                        commitCount: 4,
                        first: at("KB-0001"),
                        last: at("list-1"),
                    },
                    {
                        title: "Accepted",
                        tone: "neutral",
                        current: true,
                        branch: "tiny-1.0",
                        commitCount: 3,
                        first: at("KB-0001"),
                        last: at("KB-0003"),
                    },
                    {
                        title: "Recalled",
                        tone: null,
                        current: false,
                        branch: "lists/recalls",
                        commitCount: 1,
                        first: at("list-1"),
                        last: at("list-1"),
                    },
                    {
                        title: "Refused",
                        tone: null,
                        current: true,
                        branch: "lists/recalls",
                        commitCount: 1,
                        first: at("list-2"),
                        last: at("list-2"),
                    },
                ]);
            });

            it("to nothing", async () => {
                expect(
                    await references(`kind: "ToyFlags", hash: "bare"`),
                ).toEqual([]);
                expect(
                    await references(`kind: "ToyFlags", hash: "nope"`),
                ).toBeNull();
            });
        });

        it("lifespans: every node of a kind, by branch", async () => {
            const lives = await pages(
                (after) =>
                    `lifespans(kind: "ToyFlags", first: 2${after}) { next items { branch selectors commitCount partialCount node { hash } first { name } last { name } references { title first { commit { name } } } } }`,
            );
            const { references, ...hard } = lives.find(
                ({ branch, node }: any) =>
                    branch === "tiny-1.0" && node.hash === "hard",
            );
            expect(hard).toMatchObject({
                node: { hash: "hard" },
                last: { name: "KB-0003" },
                // KB-0001 by the previous version, and KB-0003 never
                partialCount: 2,
            });
            expect(references).toEqual([
                {
                    title: "Advised against",
                    first: { commit: { name: "KB-0001" } },
                },
            ]);
            // Each node once per branch, and every page is another one
            const keys = lives.map(({ branch, node }: any) => [
                branch,
                node.hash,
            ]);
            expect(new Set(keys.map(String)).size).toBe(keys.length);
            expect(keys.map(([branch]: any) => branch)).toEqual(
                keys.map(([branch]: any) => branch).sort(),
            );
        });

        it("lifespans: only the nodes with some words", async () => {
            const { lifespans } = await query(
                `{ lifespans(kind: "ToyFlags", words: ["ARTI"]) { isComplete items { node { hash } } } }`,
            );
            expect(lifespans.isComplete).toBe(true);
            expect(
                new Set(lifespans.items.map(({ node }: any) => node.hash)),
            ).toEqual(new Set(["soft"]));
        });

        describe("an item whose file is named after its version", () => {
            const AT = "/pkgs/demo_1.10::HAS_TOY_PACKAGE/demo";
            const OLD = "/pkgs/demo_1.9::HAS_TOY_PACKAGE/demo";
            const RANGE = 'range: {startRef: "packages"}';
            const cells = async (rows: string) =>
                (
                    await query(
                        `{ matrix(${rows}, ${RANGE}) { containerIn rows { distinctHashes cells { state selector props others { props } } } } }`,
                    )
                ).matrix;
            const nothing = { selector: null, props: null, others: [] };
            const found = (props: object, more = {}) => ({
                ...nothing,
                state: "FOUND",
                props,
                ...more,
            });

            it("is followed, the highest version first", async () => {
                const demo = (version: string) => ({
                    name: "demo",
                    arch: "amd",
                    version,
                });
                const { rows } = await cells(`rows: [{selector: "${AT}"}]`);
                expect(rows).toEqual([
                    {
                        distinctHashes: 3,
                        cells: [
                            found(demo("1.9"), { selector: OLD }),
                            found(demo("1.10"), {
                                others: [{ props: demo("1.9") }],
                            }),
                            found(demo("1.10")),
                            { ...nothing, state: "NOT_EXTRACTED" },
                            { ...nothing, state: "ABSENT" },
                        ],
                    },
                ]);
            });

            it("with what is below it", async () => {
                const below = await cells(`rows: [{selector: "${AT}/item"}]`);
                expect(below.rows[0].cells.slice(0, 2)).toEqual([
                    found({ size: 9 }, { selector: `${OLD}/item` }),
                    found({ size: 10 }, { others: [{ props: { size: 9 } }] }),
                ]);
                const content = await cells(`childrenOf: "${AT}"`);
                expect(content.containerIn).toBe(3);
                expect(content.rows[0].cells.slice(0, 2)).toEqual([
                    found({ size: 9 }, { selector: `${OLD}/item` }),
                    found({ size: 10 }),
                ]);
            });

            it("in its history", async () => {
                const { history } = await query(
                    `{ history(selector: "${AT}", ${RANGE}) { items { status commit { name } before { props } after { props } } } }`,
                );
                expect(
                    history.items.map((i: any) => [
                        i.commit.name,
                        i.status,
                        i.before?.props.version,
                        i.after?.props.version,
                    ]),
                ).toEqual([
                    ["pack-5", "REMOVED", "1.10", undefined],
                    ["pack-2", "MODIFIED", "1.9", "1.10"],
                    ["pack-1", "ADDED", undefined, "1.9"],
                ]);
            });

            it("in commits that do not have the asked version", async () => {
                const { matrix } = await query(
                    `{ matrix(rows: [{selector: "${AT}"}], commits: ["pack-1", "pack-4"]) { rows { cells { state selector } } } }`,
                );
                expect(matrix.rows[0].cells).toEqual([
                    { state: "FOUND", selector: OLD },
                    { state: "NOT_EXTRACTED", selector: null },
                ]);
            });

            it("not when nothing has this name", async () => {
                const { rows } = await cells(
                    `rows: [{selector: "/pkgs/demo_7::HAS_TOY_PACKAGE/demo"}]`,
                );
                expect(rows[0].distinctHashes).toBe(0);
            });
        });

        describe("census", () => {
            const census = async (
                of: string,
                columns = `commits: ["tiny-1.0", "tiny"]`,
            ) => {
                const { census } = await query(
                    `{ census(of: {${of}}, ${columns}) { commit { name } total without values { value count } } }`,
                );
                return census.map((column: any) => [
                    column.commit.name,
                    column.total,
                    column.without,
                    Object.fromEntries(
                        column.values.map((v: any) => [v.value, v.count]),
                    ),
                ]);
            };
            const items = async (
                of: string,
                commit: string,
                value: string | null,
            ) =>
                (
                    await pages(
                        (after) =>
                            `censusItems(of: {${of}}, commit: "${commit}", value: ${JSON.stringify(value)}, first: 1${after}) { next items { selector } }`,
                    )
                ).map(({ selector }) => selector);
            const changes = async (of: string, more = "", base = "tiny-1.0") =>
                (
                    await pages(
                        (after) =>
                            `censusChanges(of: {${of}}, base: "${base}", target: "tiny"${more}, first: 1${after}) { next items { selector from to } }`,
                    )
                ).map(({ selector, from, to }) => [selector, from, to]);

            const FLAGS = `items: "/::HAS_TOY_FLAGS"`;
            const PORTS = `items: "/::HAS_INI", path: ["server", "port"], prop: "value"`;

            it("counts a property of the items, oldest commit first", async () => {
                // /etc/app.ini, /etc/shared.ini, its copy in /usr, /usr/bin/tiny
                expect(await census(`${FLAGS}, prop: "pie"`, UPDATES)).toEqual([
                    ["tiny-1.0", 4, 0, { 0: 2, 1: 2 }],
                    ["KB-0001", 4, 0, { 0: 1, 1: 3 }],
                    ["KB-0002", 4, 0, { 0: 2, 1: 2 }],
                    ["KB-0003", 4, 0, { 0: 2, 1: 2 }],
                ]);
                expect(await census(`${FLAGS}, prop: "relro"`)).toEqual([
                    ["KB-0003", 4, 1, { full: 2, partial: 1 }],
                    ["tiny-2.0", 4, 1, { full: 2, partial: 1 }],
                ]);
            });

            it("counts what is further down, or whether it is there", async () => {
                expect(await census(PORTS)).toEqual([
                    ["KB-0003", 7, 6, { 8080: 1 }],
                    ["tiny-2.0", 4, 2, { 443: 2 }],
                ]);
                expect(
                    await census(`items: "/::HAS_INI", path: ["log"]`),
                ).toEqual([
                    ["KB-0003", 7, 7, {}],
                    ["tiny-2.0", 4, 3, { present: 1 }],
                ]);
                expect(await census(`items: "/::HAS_INI"`)).toEqual([
                    ["KB-0003", 7, 0, { present: 7 }],
                    ["tiny-2.0", 4, 0, { present: 4 }],
                ]);
            });

            it("tells which commits were fully analyzed", async () => {
                const analyzed = async (of: string) => {
                    const { census } = await query(
                        `{ census(of: {items: "/::${of}"}, ${UPDATES}) { analyzed } }`,
                    );
                    return census.map((column: any) => column.analyzed);
                };
                // KB-0001 was by the previous version
                expect(await analyzed("HAS_TOY_FLAGS")).toEqual([
                    true,
                    false,
                    true,
                    false,
                ]);
                expect(await analyzed("HAS_INI")).toEqual(Array(4).fill(true));
                expect(await analyzed("HAS_PRIVILEGED_FILE")).toEqual(
                    Array(4).fill(true),
                );
            });

            it("stays below a directory", async () => {
                const below = (path: string, more = "") =>
                    census(
                        `items: "${path}::HAS_TOY_FLAGS", prop: "pie"${more}`,
                    );
                expect(await below("/etc")).toEqual([
                    ["KB-0003", 2, 0, { 0: 1, 1: 1 }],
                    ["tiny-2.0", 2, 1, { 1: 1 }],
                ]);
                expect(await below("/ETC", ", ignoreCase: true")).toEqual(
                    await below("/etc"),
                );
                // A file, and nothing
                expect(await below("/etc/shared.ini")).toEqual([
                    ["KB-0003", 1, 0, { 1: 1 }],
                    ["tiny-2.0", 1, 0, { 1: 1 }],
                ]);
                expect(await below("/nope")).toEqual([
                    ["KB-0003", 0, 0, {}],
                    ["tiny-2.0", 0, 0, {}],
                ]);
            });

            it("counts in several directories, each item once", async () => {
                const inAll = (also: string[], path = "/etc") =>
                    census(
                        `items: "${path}::HAS_TOY_FLAGS", also: ${JSON.stringify(also)}, prop: "pie"`,
                    );
                expect(await inAll(["/usr/bin", "/nope", "/etc"])).toEqual([
                    ["KB-0003", 3, 0, { 0: 2, 1: 1 }],
                    ["tiny-2.0", 3, 1, { 0: 1, 1: 1 }],
                ]);
                const all = await inAll([], "/");
                expect(await inAll(["/"])).toEqual(all);
                expect(await inAll(["/etc", "/usr/bin"], "/")).toEqual(all);
                const programs = `items: "/usr/bin::HAS_TOY_FLAGS", also: ["/etc"], prop: "pie"`;
                expect(await items(programs, "tiny-1.0", "1")).toEqual([
                    "/etc/shared.ini::HAS_TOY_FLAGS/flags",
                ]);
                expect(
                    await changes(
                        `items: "/usr/bin::HAS_TOY_FLAGS", also: ["/usr/share"], prop: "pie"`,
                    ),
                ).toEqual(
                    await changes(`items: "/usr::HAS_TOY_FLAGS", prop: "pie"`),
                );
                // By the names of the items
                expect(
                    await census(
                        `items: "/opt::HAS_PRIVILEGED_FILE", also: ["/usr/bin"], prop: "mode"`,
                    ),
                ).toEqual([
                    ["KB-0003", 1, 0, { 2755: 1 }],
                    ["tiny-2.0", 2, 0, { "0755": 1, 4755: 1 }],
                ]);
            });

            it("counts what is in a directory itself", async () => {
                const flags = (directory: string, more = "") =>
                    `items: "${directory}::HAS_TOY_FLAGS", direct: true, prop: "pie"${more}`;
                const none = [
                    ["KB-0003", 0, 0, {}],
                    ["tiny-2.0", 0, 0, {}],
                ];
                expect(await census(flags("/"))).toEqual(none);
                expect(await census(flags("/usr"))).toEqual(none);
                expect(await census(flags("/usr/bin"))).toEqual(
                    await census(
                        `items: "/usr/bin::HAS_TOY_FLAGS", prop: "pie"`,
                    ),
                );
                // A directory in another one is not a part of it
                const both = flags(
                    "/usr",
                    `, also: ["/USR/bin", "/etc", "/usr/bin"], ignoreCase: true`,
                );
                expect(await census(both)).toEqual([
                    ["KB-0003", 3, 0, { 0: 2, 1: 1 }],
                    ["tiny-2.0", 3, 1, { 0: 1, 1: 1 }],
                ]);
                expect(await items(both, "tiny-1.0", "1")).toEqual([
                    "/etc/shared.ini::HAS_TOY_FLAGS/flags",
                ]);
                expect(await items(flags("/etc"), "tiny-1.0", "1")).toEqual([
                    "/etc/shared.ini::HAS_TOY_FLAGS/flags",
                ]);
                expect(await items(flags("/usr"), "tiny-1.0", "1")).toEqual([]);
                // The directory can be a file
                expect(
                    await items(flags("/etc/shared.ini"), "tiny-1.0", "1"),
                ).toEqual(["/etc/shared.ini::HAS_TOY_FLAGS/flags"]);
                expect(await changes(flags("/etc"))).toEqual(
                    await changes(`items: "/etc::HAS_TOY_FLAGS", prop: "pie"`),
                );
                expect(await changes(flags("/"))).toEqual([]);
                // It follows a symlink, and is not about what is further down after it
                for (const directory of ["/bin", "/usr/bin"]) {
                    const { censusChanges } = await query(
                        `{ censusChanges(of: {${flags(directory)}}, base: "split", target: "merged") { items { selector } } }`,
                    );
                    expect(censusChanges.items).toHaveLength(6);
                }
                const { censusChanges } = await query(
                    `{ censusChanges(of: {${flags("/usr")}}, base: "split", target: "merged") { items { selector } } }`,
                );
                expect(censusChanges.items).toEqual([]);
            });

            it("counts what is attached to the root by the directory in its name", async () => {
                const modes = (directory: string) =>
                    `items: "${directory}::HAS_PRIVILEGED_FILE", direct: true, prop: "mode"`;
                const none = [
                    ["KB-0003", 0, 0, {}],
                    ["tiny-2.0", 0, 0, {}],
                ];
                expect(await census(modes("/"))).toEqual(none);
                // /usr/binary
                expect(await census(modes("/usr"))).toEqual([
                    none[0],
                    ["tiny-2.0", 1, 0, { 4755: 1 }],
                ]);
                expect(await items(modes("/usr"), "tiny", "4755")).toEqual([
                    "/::HAS_PRIVILEGED_FILE/%2Fusr%2Fbinary",
                ]);
                expect(await changes(modes("/usr/bin"))).toHaveLength(1);
                expect(await changes(modes("/usr"))).toEqual([]);
            });

            it("counts only the items that have some values", async () => {
                const where = (filters: string) =>
                    `${FLAGS}, where: [${filters}], prop: "relro"`;
                const full = `{prop: "pie", value: "1"}`;
                expect(await census(where(full))).toEqual([
                    ["KB-0003", 2, 0, { full: 2 }],
                    ["tiny-2.0", 2, 0, { full: 2 }],
                ]);
                expect(
                    await census(where(`${full}, {prop: "relro", value: "x"}`)),
                ).toEqual([
                    ["KB-0003", 0, 0, {}],
                    ["tiny-2.0", 0, 0, {}],
                ]);
                // Null for the ones without a value
                expect(
                    await items(
                        where(`{prop: "relro", value: null}`),
                        "tiny-1.0",
                        null,
                    ),
                ).toEqual([`${APP}::HAS_TOY_FLAGS/flags`]);
                // In both commits
                const changed = await changes(
                    `items: "/::HAS_TOY_FLAGS", prop: "pie"`,
                );
                expect(changed.length).toBeGreaterThan(0);
                expect(await changes(`${where(full)}`)).toEqual([]);
                expect(
                    await census(
                        `items: "/usr::HAS_PRIVILEGED_FILE", where: [{prop: "uid", value: "0"}, {prop: "gid", value: "42"}], prop: "mode"`,
                    ),
                ).toEqual([
                    ["KB-0003", 1, 0, { 2755: 1 }],
                    ["tiny-2.0", 0, 0, {}],
                ]);
            });

            it("reads what is attached to the root directory", async () => {
                const modes = (path: string, more = "") =>
                    census(
                        `items: "${path}::HAS_PRIVILEGED_FILE", prop: "mode"${more}`,
                    );
                expect(await modes("/")).toEqual([
                    ["KB-0003", 2, 0, { 2755: 1, 4755: 1 }],
                    ["tiny-2.0", 3, 0, { "0755": 1, 4755: 2 }],
                ]);
                // By the path that is the name of the item: /usr/binary is not in /usr/bin
                expect(await modes("/usr/bin")).toEqual([
                    ["KB-0003", 1, 0, { 2755: 1 }],
                    ["tiny-2.0", 1, 0, { "0755": 1 }],
                ]);
                expect(await modes("/USR/bin", ", ignoreCase: true")).toEqual(
                    await modes("/usr/bin"),
                );
                expect(
                    await items(
                        `items: "/usr/bin::HAS_PRIVILEGED_FILE", prop: "caps"`,
                        "tiny-1.0",
                        null,
                    ),
                ).toEqual([TINY]);
                expect(
                    await changes(
                        `items: "/::HAS_PRIVILEGED_FILE", prop: "caps"`,
                    ),
                ).toEqual([[TINY, null, "cap_net_raw=ep"]]);
            });

            it("lists the items of a value, page by page", async () => {
                expect(
                    await items(`${FLAGS}, prop: "pie"`, "tiny-1.0", "1"),
                ).toEqual([
                    "/etc/shared.ini::HAS_TOY_FLAGS/flags",
                    "/usr/share/defaults/shared.ini::HAS_TOY_FLAGS/flags",
                ]);
                expect(
                    await items(`${FLAGS}, prop: "relro"`, "tiny-1.0", null),
                ).toEqual([`${APP}::HAS_TOY_FLAGS/flags`]);
                expect(
                    await items(`${FLAGS}, prop: "relro"`, "tiny-1.0", "nope"),
                ).toEqual([]);
                expect(
                    await items(PORTS.replace("/::", "/opt::"), "tiny", "443"),
                ).toEqual(["/opt/new-app/config.ini::HAS_INI/ini"]);
            });

            it("lists what has another value in the other commit", async () => {
                const file = `${APP}::HAS_TOY_FLAGS/flags`;
                expect(await changes(`${FLAGS}, prop: "pie"`)).toEqual([
                    [file, "0", null],
                ]);
                expect(
                    await changes(
                        `${FLAGS}, prop: "pie"`,
                        ', only: {from: "1", to: "0"}',
                    ),
                ).toEqual([]);
                expect(
                    await changes(
                        `${FLAGS}, prop: "pie"`,
                        ', only: {from: "0", to: null}',
                    ),
                ).toHaveLength(1);
                expect(await changes(PORTS)).toEqual([
                    [`${APP}::HAS_INI/ini`, "8080", "443"],
                ]);
                expect(await changes(PORTS.replace("/::", "/usr::"))).toEqual(
                    [],
                );
                expect(await changes(PORTS, "", "tiny")).toEqual([]);
                // The directory can be a file
                expect(await changes(PORTS.replace("/::", `${APP}::`))).toEqual(
                    [[`${APP}::HAS_INI/ini`, "8080", "443"]],
                );

                const { censusChanges } = await query(
                    `{ censusChanges(of: {${PORTS}}, base: "tiny-1.0", target: "tiny", only: {}) { items { from } transitions { from to count } } }`,
                );
                expect(censusChanges).toEqual({
                    items: [],
                    transitions: [{ from: "8080", to: "443", count: 1 }],
                });
            });

            it("follows a directory that became a symlink", async () => {
                const pie = (path: string, more = "") =>
                    `items: "${path}::HAS_TOY_FLAGS", prop: "pie"${more}`;
                const changed = async (
                    of: string,
                    [base, target] = ["split", "merged"],
                ) =>
                    (
                        await pages(
                            (after) =>
                                `censusChanges(of: {${of}}, base: "${base}", target: "${target}", first: 2${after}) { next items { selector from to } }`,
                        )
                    ).map(({ selector, from, to }) => [
                        selector.replace("::HAS_TOY_FLAGS/flags", ""),
                        from,
                        to,
                    ]);
                // `same` has the same value, and `twice` is compared with the
                // one at the same path. The others are in one commit only
                const all = [
                    "chained",
                    "linked",
                    "moved",
                    "other",
                    "stays",
                    "twice",
                ].map((name) => [`/usr/bin/${name}`, "0", "1"]);
                expect(await changed(pie("/"))).toEqual(all);
                expect(await changed(pie("/usr/bin"))).toEqual(all);
                expect(await changed(pie("/bin"))).toEqual(all);
                expect(
                    await changed(pie("/BIN", ", ignoreCase: true")),
                ).toEqual(all);
                // The path in the second commit, whatever the direction is
                expect(await changed(pie("/"), ["merged", "split"])).toEqual([
                    ["/bin/linked", "1", "0"],
                    ["/bin/moved", "1", "0"],
                    ["/sbin/chained", "1", "0"],
                    ["/usr/bin/stays", "1", "0"],
                    ["/usr/bin/twice", "1", "0"],
                    ["/usr/sbin/other", "1", "0"],
                ]);
                // Named by its path
                expect(
                    await changed(
                        `items: "/bin::HAS_PRIVILEGED_FILE", prop: "mode"`,
                    ),
                ).toEqual([
                    [
                        "/::HAS_PRIVILEGED_FILE/%2Fusr%2Fbin%2Fmoved",
                        "4755",
                        "2755",
                    ],
                ]);
            });

            it("agrees with resolve", async () => {
                for (const value of ["8080", null]) {
                    for (const item of await items(PORTS, "tiny-1.0", value)) {
                        const { resolve } = await query(
                            `{ resolve(targets: [{commit: "tiny-1.0", selector: "${item}/server/port"}]) { node { props } } }`,
                        );
                        expect(resolve[0].node?.props.value ?? null).toBe(
                            value,
                        );
                    }
                }
            });

            it("refuses what no manifest declares", async () => {
                for (const [of, message] of [
                    [`items: "/::NOPE"`, "Unknown entry point"],
                    [`items: "/etc"`, "must be a directory and an entry point"],
                    [
                        `items: "${APP}::HAS_INI/ini"`,
                        "must be a directory and an entry point",
                    ],
                    [
                        `items: "/::HAS_INI", prop: "value"`,
                        "No manifest declares this property",
                    ],
                    [
                        `items: "/::HAS_TOY_FLAGS", prop: "hash"`,
                        "No manifest declares this property",
                    ],
                    [
                        `items: "/::HAS_TOY_FLAGS", where: [{prop: "hash", value: "hard"}]`,
                        "No manifest declares the property of a filter",
                    ],
                    [
                        `items: "/::HAS_TOY_FLAGS", also: ["/etc::HAS_INI"]`,
                        "also must be directories",
                    ],
                    [
                        `items: "/::HAS_TOY_FLAGS", path: ["x"]`,
                        "further down than the manifest",
                    ],
                ]) {
                    await expect(census(of)).rejects.toThrow(message);
                }
                await expect(
                    census(FLAGS, `commits: ["nope"]`),
                ).rejects.toThrow("Unknown commit");
            });
        });
    });
});
