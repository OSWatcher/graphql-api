#!/usr/bin/env bash
# Run integration.test.ts against a throwaway Neo4j.
# usage: tests/resources/run-integration.sh <oswatcher-procedures.jar> [corpus.cypher]
set -euo pipefail
jar=$(realpath "$1")
port=${TEST_PORT:-47687}
[ $# -lt 2 ] || TEST_FIXTURE=$(realpath "$2")
export TEST_FIXTURE=${TEST_FIXTURE:-$PWD/../oswatcher/fixtures/tiny-corpus.cypher}

container=$(docker run -d --rm -p "127.0.0.1:$port:7687" -e NEO4J_AUTH=none \
    -v "$jar:/plugins/oswatcher-procedures.jar:ro" neo4j:5.26)
trap 'docker rm -fv "$container" >/dev/null' EXIT
until docker exec "$container" cypher-shell "RETURN 1" >/dev/null 2>&1; do sleep 1; done

TEST_NEO4J_URI="bolt://localhost:$port" npm test -- tests/resources/integration.test.ts
