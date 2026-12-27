import { GraphQLScalarType } from "graphql";
import { DateTime, Driver, ManagedTransaction } from "neo4j-driver";
import { read } from "../lib/run-queries.js";
import { Direction } from "./commits.js";
import { badInput } from "./errors.js";

const MAX_COMMITS = 5000;

/** A commit with the ones next to it. These do not have theirs. */
const WITH_NEIGHBOURS = `c {
    .*,
    previous: head([(c)-[:HAS_PREVIOUS]->(p:Commit) | properties(p)]),
    next: [(c)<-[:HAS_PREVIOUS]-(n:Commit) | properties(n)]
}`;

type CommitRow = Record<string, unknown>;

const rows = async (tx: ManagedTransaction, query: string, params: object) =>
    (await tx.run(query, params)).records.map((record) => record.toObject());

/** The value of the only filter there is. Other ones must not be ignored. */
function filter(where: Record<string, unknown> | null | undefined, on: string) {
    const { [on]: value, ...others } = where ?? {};
    if (Object.keys(others).length > 0) {
        throw badInput(`Can only filter on ${on}`);
    }
    return value;
}

/** What is `null` or empty in the graph is there, what was not read is not. */
const neighbour = (field: "previous" | "next") => (commit: CommitRow) => {
    if (!(field in commit)) {
        throw badInput("previous and next can only be followed once");
    }
    return commit[field];
};

/** Branches and commits: the only part of the graph no manifest describes. */
export const timeAxisResolvers = (driver: Driver) => ({
    DateTime: new GraphQLScalarType({
        name: "DateTime",
        serialize: (value) =>
            (typeof value === "string"
                ? new Date(value)
                : (value as DateTime).toStandardDate()
            ).toISOString(),
    }),
    Commit: { previous: neighbour("previous"), next: neighbour("next") },
    Query: {
        branches: (_: unknown, args: { where?: { name?: string } | null }) => {
            const name = filter(args.where, "name");
            return read(driver, (tx) =>
                rows(
                    tx,
                    `
MATCH (b:Branch${name == null ? "" : " {name: $name}"})
OPTIONAL MATCH (b)-[:TRACKS_COMMIT]->(c:Commit)
RETURN b.name AS name, ${WITH_NEIGHBOURS} AS tracks`,
                    { name },
                ),
            );
        },
        commits: (_: unknown, args: { where?: { hash?: string } | null }) => {
            const hash = filter(args.where, "hash");
            return read(driver, async (tx) =>
                (
                    await rows(
                        tx,
                        `
MATCH (c:Commit${hash == null ? "" : " {hash: $hash}"})
RETURN ${WITH_NEIGHBOURS} AS commit LIMIT ${MAX_COMMITS}`,
                        { hash },
                    )
                ).map(({ commit }) => commit),
            );
        },
        fetchCommitHistory: (
            _: unknown,
            args: { commit_hash: string; direction?: Direction | null },
        ) => {
            const step =
                args.direction === "FORWARD"
                    ? "<-[:HAS_PREVIOUS*0..]-"
                    : "-[:HAS_PREVIOUS*0..]->";
            return read(driver, async (tx) =>
                (
                    await rows(
                        tx,
                        `
MATCH path = (:Commit {hash: $hash})${step}(c:Commit)
WITH c, length(path) AS distance ORDER BY distance
RETURN ${WITH_NEIGHBOURS} AS commit`,
                        { hash: args.commit_hash },
                    )
                ).map(({ commit }) => commit),
            );
        },
    },
});
