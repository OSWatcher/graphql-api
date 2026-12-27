import { Driver, ManagedTransaction, Session, Transaction } from "neo4j-driver";

const READ_TIMEOUT_MS = 60_000;

/** One read transaction, in a session of its own. */
export async function read<T>(
    driver: Driver,
    work: (tx: ManagedTransaction) => Promise<T>,
): Promise<T> {
    const session = driver.session();
    try {
        return await session.executeRead(work, { timeout: READ_TIMEOUT_MS });
    } finally {
        await session.close();
    }
}

/** Rows kept in memory while the client reads slower than Neo4j produces. */
const MAX_QUEUED_RESULTS = 1000;

// Merge multiple async generators, yielding results as they arrive from any
// source. The first source to fail fails the merged generator.
async function* mergeAsyncGenerators<T>(
    ...generators: AsyncGenerator<T>[]
): AsyncGenerator<T> {
    const queue: T[] = [];
    const failures: unknown[] = [];
    let activeCount = generators.length;
    let stopped = false;
    let wakeReader = () => {};
    let wakeWriters: (() => void)[] = [];

    const releaseWriters = () => {
        wakeWriters.forEach((wake) => wake());
        wakeWriters = [];
    };

    // Consume all generators in parallel. These promises are not awaited, so
    // they must never reject: an unhandled rejection kills the process.
    for (const gen of generators) {
        void (async () => {
            try {
                for await (const value of gen) {
                    queue.push(value);
                    wakeReader();
                    while (queue.length >= MAX_QUEUED_RESULTS && !stopped) {
                        await new Promise<void>((r) => wakeWriters.push(r));
                    }
                    if (stopped) return;
                }
            } catch (error) {
                failures.push(error);
            } finally {
                activeCount--;
                wakeReader();
            }
        })();
    }

    try {
        while (activeCount > 0 || queue.length > 0) {
            if (failures.length > 0) throw failures[0];
            if (queue.length > 0) {
                const value = queue.shift()!;
                if (queue.length < MAX_QUEUED_RESULTS) releaseWriters();
                yield value;
            } else {
                await new Promise<void>((r) => {
                    wakeReader = r;
                });
            }
        }
        if (failures.length > 0) throw failures[0];
    } finally {
        stopped = true;
        releaseWriters();
        for (const gen of generators) {
            gen.return(undefined).catch(() => {});
        }
    }
}

export type OpenTransaction = () => { session: Session; tx: Transaction };

/**
 * Run queries in parallel, and merge their results. `return()` cancels them at
 * once by closing their sessions: a plain async generator would only see it at
 * the next row, which may never come.
 *
 * @param timeoutMs Safety net for queries nobody can cancel any more
 */
export function runQueries<T>(
    driver: Driver,
    timeoutMs: number,
    start: (openTransaction: OpenTransaction) => AsyncGenerator<T>[],
): AsyncIterableIterator<T> {
    const sessions: Session[] = [];
    let cancelled = false;
    const results = mergeAsyncGenerators(
        ...start(() => {
            if (cancelled) {
                throw new Error("Search cancelled");
            }
            const session = driver.session();
            sessions.push(session);
            return {
                session,
                tx: session.beginTransaction({ timeout: timeoutMs }),
            };
        }),
    );

    const cancel = async () => {
        cancelled = true;
        results.return(undefined).catch(() => {});
        await Promise.allSettled(sessions.map((session) => session.close()));
    };

    return {
        async next() {
            try {
                return await results.next();
            } catch (error) {
                // Closing the sessions makes the running queries fail
                if (cancelled) return { done: true, value: undefined };
                console.error("Search failed:", error);
                // The other queries are still running
                await cancel();
                throw error;
            }
        },
        async return() {
            await cancel();
            return { done: true, value: undefined };
        },
        [Symbol.asyncIterator]() {
            return this;
        },
    };
}
