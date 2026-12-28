# GraphQL-API

This repository contains the API server for OSWatcher, based on GraphQL and Neo4j.
The schema is in `resources.graphql`

## Configuration

Create and fill a `.env` configuration file:

~~~
# Neo4j Database
NEO4J_URI=
NEO4J_USER=neo4j
NEO4J_PASSWORD=

# Object Storage (S3/MinIO)
OBJECT_STORAGE_URI=
MINIO_ACCESS_KEY=
MINIO_SECRET_KEY=
MINIO_OBJECTS_BUCKET_NAME=objects

# Optional - Environment
NODE_ENV=development

# Optional - Requests of one client address in a minute, blobs and GraphQL together
RATE_LIMIT_PER_MINUTE=100

# Optional - Winbindex fast path for Windows PE blob downloads
# (all defaulted; see docs/reference/winbindex-source.md)
WINBINDEX_ENABLED=true
WINBINDEX_DATA_URL=https://winbindex.m417z.com/data/by_filename_compressed
WINBINDEX_SYMBOL_SERVER_URL=https://msdl.microsoft.com/download/symbols
WINBINDEX_FETCH_TIMEOUT_MS=15000
~~~

## Resource manifests

The API only knows the resource kinds described by the `(:Manifest)` nodes of the
graph. To add them to a corpus that has none:

~~~
NEO4J_URI=bolt://localhost:7687 node scripts/load-manifests.mjs ../oswatcher/docs/adr/manifests
~~~
