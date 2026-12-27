// Store resource manifests in the graph, for a corpus that has none.
// usage: NEO4J_URI=bolt://localhost:7687 node scripts/load-manifests.mjs <directory of *.json>
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import neo4j from "neo4j-driver";

const { NEO4J_URI, NEO4J_USER = "neo4j", NEO4J_PASSWORD = "" } = process.env;
const [directory] = process.argv.slice(2);
if (!NEO4J_URI || !directory) {
    console.error(
        "usage: NEO4J_URI=... node scripts/load-manifests.mjs <directory>",
    );
    process.exit(2);
}

const driver = neo4j.driver(
    NEO4J_URI,
    neo4j.auth.basic(NEO4J_USER, NEO4J_PASSWORD),
);
try {
    await driver.executeQuery(
        "CREATE CONSTRAINT IF NOT EXISTS FOR (m:Manifest) REQUIRE m.name IS UNIQUE",
    );
    for (const file of readdirSync(directory).filter((f) =>
        f.endsWith(".json"),
    )) {
        const manifest = JSON.parse(readFileSync(join(directory, file)));
        await driver.executeQuery(
            "MERGE (m:Manifest {name: $name}) SET m.version = $version, m.json = $json",
            {
                name: manifest.name,
                version: neo4j.int(manifest.version),
                json: JSON.stringify(manifest),
            },
        );
        console.log(`${manifest.name} version ${manifest.version}`);
    }
} finally {
    await driver.close();
}
