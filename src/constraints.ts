// CREATE CONSTRAINT FOR syntax requires Neo4j 4.4+
// https://neo4j.com/docs/cypher-manual/current/deprecations-additions-removals-compatibility/#cypher-deprecations-additions-removals-4.4

import { Driver } from "neo4j-driver";

const CONSTRAINT_LABELS = {
    Blob: "Blob",
    Tree: "Tree",
    Commit: "Commit",
} as const;

const createConstraintQuery = (label: string) => {
    const safeLabel =
        CONSTRAINT_LABELS[label as keyof typeof CONSTRAINT_LABELS];
    if (!safeLabel) {
        throw new Error("Invalid constraint label");
    }
    return `
CREATE CONSTRAINT ${safeLabel.toLowerCase()}_hash_unique IF NOT EXISTS
FOR (n:${safeLabel})
REQUIRE n.hash IS UNIQUE
`;
};

async function createConstraintsIfNotExists(driver: Driver) {
    const session = driver.session();
    try {
        await session.executeWrite(async (tx) => {
            const label_array = ["Blob", "Tree", "Commit"];
            const promises = label_array.map((label) =>
                tx.run(createConstraintQuery(label)),
            );
            await Promise.all(promises);
        });
    } catch (error) {
        console.log(error);
    } finally {
        session.close();
    }
}

export { createConstraintsIfNotExists };
