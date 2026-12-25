import { Commit, DiffItem } from "../ogm-types.js";

/**
 * Result of resolving an entity root for a given commit and entity type.
 * The root node is the starting point for path traversal.
 * Null when nothing is known about the entity in this commit (e.g., registry hive not extracted).
 */
export type EntityRootResult = {
    /** Hash of the root node to start traversal from, null when the entity is known to be absent */
    root_hash: string | null;
    /** Label/type of the root node (e.g., "Tree", "WinRegKey", "Struct", "Symbol") */
    root_label: string;
    /** Remaining path to traverse from the root node */
    remaining_path: string;
} | null;

/**
 * Internal type for git log entries during processing.
 * Maps to GraphQL GitLogEntry type.
 */
export type GitLogEntry = {
    /** Older commit (null when there is no earlier commit to compare with) */
    base_commit: Commit | null;
    /** Newer commit where change is visible */
    diffee_commit: Commit;
    /** The change details */
    diff: DiffItem;
};

/**
 * Options for git log query
 */
export type GitLogOptions = {
    /** Maximum number of entries to return */
    limit?: number;
    /** Number of entries to skip */
    offset?: number;
    /** Filter to specific change types */
    status_filter?: string[];
    /** Processing order (DESC = newest first, ASC = oldest first) */
    order?: "ASC" | "DESC";
};
