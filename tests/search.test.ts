import { describe, expect, it } from "@jest/globals";
import { EntityType, type CommitRange } from "../src/ogm-types.js";
import { resolvers } from "../src/resolvers.js";
import { search } from "../src/search.js";

const COMMIT = "a".repeat(40);

const row = {
    get: (key: string) =>
        key === "commit" ? { properties: { hash: COMMIT } } : key,
};

/**
 * Neo4j driver whose search query yields `rowCount` rows and then stays
 * pending, like a real query that finds nothing more, until its session closes.
 */
function createMockDriver(rowCount: number, failingQuery?: string) {
    let openSessions = 0;
    const timeouts: number[] = [];
    const driver = {
        session: () => {
            openSessions++;
            let abort = () => {};
            const closed = new Promise<never>((_, reject) => {
                abort = () => reject(new Error("Transaction terminated"));
            });
            closed.catch(() => {});
            let open = true;
            return {
                // resolveRef(): no such branch
                executeRead: async () => ({ records: [] }),
                beginTransaction: ({ timeout }: { timeout: number }) => (
                    timeouts.push(timeout),
                    {
                        run: (query: string) =>
                            query.includes("RETURN c as commit")
                                ? Promise.resolve({ records: [row] })
                                : (async function* () {
                                      if (
                                          failingQuery &&
                                          query.includes(failingQuery)
                                      )
                                          throw new Error("Neo4j is down");
                                      for (let i = 0; i < rowCount; i++)
                                          yield row;
                                      await closed;
                                  })(),
                        commit: async () => undefined,
                        rollback: async () => undefined,
                    }
                ),
                close: async () => {
                    if (open) openSessions--;
                    open = false;
                    abort();
                },
            };
        },
    } as any;
    return { driver, timeouts, openSessions: () => openSessions };
}

const input = (startRef: string) => ({
    commit_range: { startRef } as CommitRange,
    search_term: "term",
    entity_types: [EntityType.Filesystem, EntityType.Symbol],
});

describe("search", () => {
    it("rejects when the branch does not exist", async () => {
        const { driver, openSessions } = createMockDriver(0);

        await expect(
            search(driver, input("nope"), 1000).next(),
        ).rejects.toThrow("Branch or commit not found: nope");
        expect(openSessions()).toBe(0);
    });

    it("closes its sessions when cancelled while no row is coming", async () => {
        const { driver, openSessions } = createMockDriver(0);
        const results = search(driver, input(COMMIT), 1000);
        const pending = results.next();
        await new Promise((r) => setTimeout(r, 20));
        expect(openSessions()).toBe(2);

        void results.return!(undefined);

        expect((await pending).done).toBe(true);
        expect(openSessions()).toBe(0);
    }, 2000);

    it("closes every session when one entity type fails", async () => {
        const { driver, openSessions } = createMockDriver(0, "HAS_SYMBOL");

        await expect(
            search(driver, input(COMMIT), 1000).next(),
        ).rejects.toThrow("Neo4j is down");
        expect(openSessions()).toBe(0);
    }, 2000);

    it("fails the search query instead of returning too many rows", async () => {
        const { driver, openSessions } = createMockDriver(20_000);
        const { Query } = resolvers(driver, null as any);

        await expect(
            Query.search(null, { input: input(COMMIT) }, {}),
        ).rejects.toThrow("Too many results (over 10000)");
        expect(openSessions()).toBe(0);
    }, 5000);

    it("gives the stream more time than the query", async () => {
        const { driver, timeouts } = createMockDriver(20_000);
        const { Query, Subscription } = resolvers(driver, null as any);
        const args = {
            input: { ...input(COMMIT), entity_types: [EntityType.Symbol] },
        };
        const MINUTE = 60_000;

        await expect(Query.search(null, args, {})).rejects.toThrow();
        const stream = Subscription.searchStream.subscribe(null, args);
        await stream.next();
        await stream.return!(undefined);

        expect(timeouts).toEqual([10 * MINUTE, 60 * MINUTE]);
    }, 5000);
});
