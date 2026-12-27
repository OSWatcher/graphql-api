import neo4j from "neo4j-driver";
import { badInput } from "./errors.js";

const MAX_PAGE_SIZE = 5000;

export function pageSize(first: number): number {
    if (first < 1 || first > MAX_PAGE_SIZE) {
        throw badInput(`first must be between 1 and ${MAX_PAGE_SIZE}`);
    }
    return first;
}

/**
 * A page of a list that never changes: what the graph stores is immutable, so
 * the position in the list is a stable cursor. One more item than the page is
 * read, to know whether there is a next one.
 */
export class OffsetPage {
    readonly size: number;
    readonly offset: number;

    constructor(first: number, after?: string | null) {
        this.size = pageSize(first);
        this.offset = Number(after ?? 0);
        if (!/^\d{1,12}$/.test(after ?? "0")) throw badInput("Invalid cursor");
    }

    /** Parameters of `SKIP $skip LIMIT $limit` */
    get params() {
        return {
            skip: neo4j.int(this.offset),
            limit: neo4j.int(this.size + 1),
        };
    }

    of<T>(rows: T[]): { items: T[]; next: string | null } {
        return {
            items: rows.slice(0, this.size),
            next:
                rows.length > this.size
                    ? String(this.offset + this.size)
                    : null,
        };
    }
}
