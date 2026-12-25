import { Driver, ManagedTransaction } from "neo4j-driver";
import { GET_CHILDREN_ON_PATH } from "./queries.js";

export type PathEntryResult = {
    hash: string;
    label: string;
} | null;

// Follow the longest matching name first, and try the next one when it leads
// nowhere: names may contain "/", so the path alone does not tell where to split
async function walk(
    tx: ManagedTransaction,
    parent: NonNullable<PathEntryResult>,
    path: string,
): Promise<PathEntryResult> {
    if (/^\/*$/.test(path)) {
        return parent;
    }

    const result = await tx.run(GET_CHILDREN_ON_PATH(parent.label), {
        parent_hash: parent.hash,
        path,
    });
    for (const record of result.records) {
        const name: string = record.get("name");
        const found = await walk(
            tx,
            { hash: record.get("hash"), label: record.get("label") },
            path.slice(name.length + 1),
        );
        if (found) {
            return found;
        }
    }

    // Not part of a name: accept "//" as a single separator
    return path.startsWith("/")
        ? walk(tx, parent, path.replace(/^\/+/, ""))
        : null;
}

export async function get_path_entry(
    driver: Driver,
    parent_label: string,
    root_fs_hash: string,
    path: string,
): Promise<PathEntryResult> {
    // path should be absolute
    if (!path.startsWith("/")) {
        throw new Error("Path should be absolute");
    }

    const session = driver.session();
    try {
        // Use a transaction to ensure consistency
        return await session.executeRead((tx) =>
            walk(
                tx,
                { hash: root_fs_hash, label: parent_label },
                path.slice(1),
            ),
        );
    } catch (error) {
        console.error("Error fetching path entry:", error);
        throw error;
    } finally {
        await session.close();
    }
}
