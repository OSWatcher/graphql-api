import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    jest,
} from "@jest/globals";
import { OpenTransaction, runQueries } from "../../src/lib/run-queries.js";

/**
 * Neo4j driver whose queries yield `rowCount` rows and then stay pending, like
 * a real query that finds nothing more, until their session closes.
 */
function createMockDriver(rowCount: number) {
    let openSessions = 0;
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
                beginTransaction: () => ({
                    run: async function* () {
                        for (let i = 0; i < rowCount; i++) yield i;
                        await closed;
                    },
                }),
                close: async () => {
                    if (open) openSessions--;
                    open = false;
                    abort();
                },
            };
        },
    } as any;
    return { driver, openSessions: () => openSessions };
}

async function* query(openTransaction: OpenTransaction) {
    const { session, tx } = openTransaction();
    try {
        for await (const row of tx.run("") as any) yield row as number;
    } finally {
        await session.close();
    }
}

async function* failing(): AsyncGenerator<number> {
    throw new Error("Neo4j is down");
}

describe("runQueries", () => {
    beforeEach(() => {
        jest.spyOn(console, "error").mockReturnValue(undefined);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("closes its sessions when cancelled while no row is coming", async () => {
        const { driver, openSessions } = createMockDriver(0);
        const results = runQueries(driver, 1000, (open) => [
            query(open),
            query(open),
        ]);
        const pending = results.next();
        await new Promise((r) => setTimeout(r, 20));
        expect(openSessions()).toBe(2);

        void results.return!(undefined);

        expect((await pending).done).toBe(true);
        expect(openSessions()).toBe(0);
    }, 2000);

    it("closes every session when one query fails", async () => {
        const { driver, openSessions } = createMockDriver(0);

        await expect(
            runQueries(driver, 1000, (open) => [query(open), failing()]).next(),
        ).rejects.toThrow("Neo4j is down");
        expect(openSessions()).toBe(0);
    }, 2000);

    it("stops when the reader leaves the loop, with rows left", async () => {
        const { driver, openSessions } = createMockDriver(20_000);
        let read = 0;
        for await (const _ of runQueries(driver, 1000, (open) => [
            query(open),
        ])) {
            if (++read === 1500) break;
        }
        expect(openSessions()).toBe(0);
    }, 5000);
});
