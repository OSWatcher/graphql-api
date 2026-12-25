import { Driver, Session, ManagedTransaction } from "neo4j-driver";
import { EntityType } from "../ogm-types.js";
import { EntityRootResult } from "./types.js";
import {
    GET_FILESYSTEM_ROOT_QUERY,
    GET_REGISTRY_ROOT_QUERY,
    GET_STRUCT_ROOT_QUERY,
    GET_SYMBOL_ROOT_QUERY,
    HAS_ANY_STRUCT_QUERY,
    HAS_ANY_SYMBOL_QUERY,
} from "../queries.js";
import { get_path_entry } from "../filesystem.js";
import { parseStructPath, parseSymbolPath } from "./path-parser.js";

/**
 * Resolves the entity root for a given commit, entity type, and path.
 * Returns the root node to start traversal from and the remaining path.
 *
 * @param driver Neo4j driver instance
 * @param commit_hash The commit hash to resolve within
 * @param entity_type The type of entity (FILESYSTEM, REGISTRY, STRUCT, SYMBOL)
 * @param path The full entity path
 * @returns EntityRootResult with root node info and remaining path
 */
export async function get_entity_root(
    driver: Driver,
    commit_hash: string,
    entity_type: EntityType,
    path: string,
): Promise<EntityRootResult> {
    const session = driver.session();

    try {
        switch (entity_type) {
            case EntityType.Filesystem:
                return await get_filesystem_root(session, commit_hash, path);

            case EntityType.Registry:
                return await get_registry_root(session, commit_hash, path);

            case EntityType.Struct:
                return await get_struct_root(driver, session, commit_hash, path);

            case EntityType.Symbol:
                return await get_symbol_root(driver, session, commit_hash, path);

            default:
                throw new Error(`Unknown entity type: ${entity_type}`);
        }
    } finally {
        await session.close();
    }
}

/**
 * Get filesystem root for a commit.
 * Returns the root Tree node and the full path (minus leading slash) as remaining path.
 */
async function get_filesystem_root(
    session: Session,
    commit_hash: string,
    path: string,
): Promise<EntityRootResult> {
    const result = await session.executeRead((tx: ManagedTransaction) =>
        tx.run(GET_FILESYSTEM_ROOT_QUERY, { commit_hash }),
    );

    if (result.records.length === 0) {
        // Filesystem doesn't exist in this commit
        return null;
    }

    const root_hash = result.records[0].get("root_hash");

    // Remove leading slash from path for traversal
    const remaining_path = path.startsWith("/") ? path.slice(1) : path;

    return {
        root_hash,
        root_label: "Tree",
        remaining_path,
    };
}

/**
 * Get registry root for a commit.
 * Finds the registry hive blob and returns the WinRegKey root node.
 * Path format: /SYSTEM/CurrentControlSet/Services/... where SYSTEM is the hive name.
 */
async function get_registry_root(
    session: Session,
    commit_hash: string,
    path: string,
): Promise<EntityRootResult> {
    // Parse hive name from first path component, e.g., "SYSTEM", "SOFTWARE"
    const [, hiveName, remainingPath] =
        /^\/*([^/]+)\/?(.*)$/s.exec(path) ?? [];
    if (!hiveName) {
        throw new Error("Registry path cannot be empty");
    }

    const result = await session.executeRead((tx: ManagedTransaction) =>
        tx.run(GET_REGISTRY_ROOT_QUERY, { commit_hash, hiveName }),
    );

    if (result.records.length === 0) {
        // Hive doesn't exist in this commit - return null to indicate absence
        // This allows git log to properly show NEW/DEL status across commits
        return null;
    }

    const root_hash = result.records[0].get("root_hash");

    return {
        root_hash,
        root_label: "WinRegKey",
        remaining_path: remainingPath,
    };
}

/**
 * Tells "this struct or symbol is not in this commit" from "we don't know":
 * a file that is there but was never analyzed says nothing about its content.
 */
async function is_extracted(
    driver: Driver,
    session: Session,
    commit_hash: string,
    blob_path: string,
    has_any_query: string,
): Promise<boolean> {
    const fs_root = await get_filesystem_root(session, commit_hash, blob_path);
    if (!fs_root?.root_hash) {
        return false;
    }

    const file = await get_path_entry(driver, "Tree", fs_root.root_hash, blob_path);
    if (file?.label !== "Blob") {
        // No such file, so nothing inside it either
        return true;
    }

    const result = await session.executeRead((tx: ManagedTransaction) =>
        tx.run(has_any_query, { blob_hash: file.hash }),
    );
    return result.records.length > 0;
}

/**
 * Get struct root for a commit.
 * Finds the PE blob and returns the Struct node.
 * Path format: /Windows/System32/ntoskrnl.exe::_KPROCESS
 *   or /Windows/System32/ntoskrnl.exe::_PEB_LDR_DATA/InMemoryOrderModuleList
 */
async function get_struct_root(
    driver: Driver,
    session: Session,
    commit_hash: string,
    path: string,
): Promise<EntityRootResult> {
    const parsed = parseStructPath(path);

    const result = await session.executeRead((tx: ManagedTransaction) =>
        tx.run(GET_STRUCT_ROOT_QUERY, {
            commit_hash,
            blob_path: parsed.blob_path,
            struct_name: parsed.entity_name,
        }),
    );

    if (result.records.length === 0) {
        const known = await is_extracted(
            driver,
            session,
            commit_hash,
            parsed.blob_path,
            HAS_ANY_STRUCT_QUERY,
        );
        return known
            ? { root_hash: null, root_label: "Struct", remaining_path: parsed.remaining_path }
            : null;
    }

    const root_hash = result.records[0].get("root_hash");

    return {
        root_hash,
        root_label: "Struct",
        remaining_path: parsed.remaining_path,
    };
}

/**
 * Get symbol root for a commit.
 * Finds the PE blob and returns the Symbol node.
 * Path format: /Windows/System32/ntoskrnl.exe::NtCreateFile
 * Symbols are leaf nodes — remaining_path is always empty.
 */
async function get_symbol_root(
    driver: Driver,
    session: Session,
    commit_hash: string,
    path: string,
): Promise<EntityRootResult> {
    const parsed = parseSymbolPath(path);

    const result = await session.executeRead((tx: ManagedTransaction) =>
        tx.run(GET_SYMBOL_ROOT_QUERY, {
            commit_hash,
            blob_path: parsed.blob_path,
            symbol_name: parsed.entity_name,
        }),
    );

    if (result.records.length === 0) {
        const known = await is_extracted(
            driver,
            session,
            commit_hash,
            parsed.blob_path,
            HAS_ANY_SYMBOL_QUERY,
        );
        return known
            ? { root_hash: null, root_label: "Symbol", remaining_path: "" }
            : null;
    }

    const root_hash = result.records[0].get("root_hash");

    return {
        root_hash,
        root_label: "Symbol",
        remaining_path: "",
    };
}
