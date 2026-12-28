import { createHash } from "crypto";
import { ManagedTransaction } from "neo4j-driver";
import { posix } from "path";
import { Catalog } from "./manifest.js";
import { relTypes } from "./nodes.js";

/** A directory of one commit that is a symlink in the other one, and where this leads */
export type Moved = { from: string; to: string };
/** Of a commit, by path */
type Top = { directories: Set<string>; files: Map<string, string> };

/** The directory at a path, through symlinks: the hash of one is the SHA-1 of its target. */
function follow(top: Top, path: string, hops = 0): string | null {
    if (top.directories.has(path)) return path;
    const hash = top.files.get(path);
    if (!hash || hops === 8) return null;
    const target = [...top.directories, ...top.files.keys()].find((to) =>
        [to, posix.relative(posix.dirname(path), to) || "."].some(
            (text) => createHash("sha1").update(text).digest("hex") === hash,
        ),
    );
    return target === undefined ? null : follow(top, target, hops + 1);
}

/** Which directories are at two paths, as `/bin` before and after the merge of `/usr`? `roots` are two hashes. */
export async function movedDirectories(
    tx: ManagedTransaction,
    catalog: Catalog,
    roots: string[],
): Promise<Moved[]> {
    const { root } = catalog;
    const { kinds, edges } = catalog.below([root.to]);
    const containers = kinds.filter((kind) => catalog.inner(kind).length > 0);
    // shortcut: links and targets have at most two names, read more levels when
    // a distribution moves a deeper directory
    const { records } = await tx.run(
        `
UNWIND $roots AS hash
MATCH (root:${root.to} {hash: hash})
MATCH (root)-[up:${relTypes(edges)}*1..2]->(n)
RETURN root.hash AS root, reduce(at = '', r IN up | at + '/' + r.name) AS path,
       ${containers.map((kind) => `n:${kind}`).join(" OR ")} AS isDirectory, n.hash AS hash`,
        { roots },
    );
    const tops = roots.map((hash) => {
        const top: Top = { directories: new Set(), files: new Map() };
        for (const record of records) {
            if (record.get("root") !== hash) continue;
            const path = record.get("path");
            if (record.get("isDirectory")) top.directories.add(path);
            else top.files.set(path, record.get("hash"));
        }
        return top;
    });
    return tops.flatMap((top, i) =>
        [...tops[1 - i].directories].flatMap((from) => {
            const to = follow(top, from);
            return to === null || to === from ? [] : [{ from, to }];
        }),
    );
}

/** Cypher: a path, or where it is in the other commit when its directory moved. Reads `$moved`. */
export const movedPath = (path: string) =>
    `reduce(path = ${path}, dir IN $moved |
     CASE WHEN path STARTS WITH dir.from + '/' THEN dir.to + substring(path, size(dir.from)) ELSE path END)`;
