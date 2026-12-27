import { ApolloServer } from "@apollo/server";
import { ApolloServerPluginDrainHttpServer } from "@apollo/server/plugin/drainHttpServer";
import neo4j from "neo4j-driver";
import * as dotenv from "dotenv";
import { cleanEnv, str, url, bool, num } from "envalid";
import { createConstraintsIfNotExists } from "./constraints.js";
import { createResourceSchema } from "./resources/schema.js";
import { createRestRouter } from "./rest-routes.js";
import { createRateLimit, getClientIp, TRUSTED_PROXIES } from "./rate-limit.js";
import express, { Request } from "express";
import { expressMiddleware } from "@as-integrations/express5";
// The API is public, read-only and unauthenticated: no cookies, no
// Authorization header, nothing a browser could be tricked into attaching. An
// origin allow-list therefore protects nothing (curl ignores CORS entirely)
// while breaking every local frontend and third-party tool. Access control
// that does matter is enforced server-side: rate limiting.
import cors from "cors";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import { useServer } from "graphql-ws/use/ws";
import {
    createErrorFormatter,
    maxFieldsRule,
    webSocketLimits,
} from "./graphql-limits.js";

dotenv.config();

// Validate required environment variables
const env = cleanEnv(process.env, {
    NEO4J_URI: url({ desc: "Neo4j connection URI" }),
    NEO4J_USER: str({ desc: "Neo4j username" }),
    NEO4J_PASSWORD: str({ desc: "Neo4j password" }),
    OBJECT_STORAGE_URI: url({ desc: "S3/MinIO object storage endpoint" }),
    MINIO_ACCESS_KEY: str({
        desc: "MinIO access key for authenticated requests",
    }),
    MINIO_SECRET_KEY: str({
        desc: "MinIO secret key for authenticated requests",
    }),
    MINIO_OBJECTS_BUCKET_NAME: str({
        default: "objects",
        desc: "MinIO bucket name for blob storage",
    }),
    // Optional environment variables
    NODE_ENV: str({
        choices: ["development", "production", "test"],
        default: "development",
        desc: "Node environment",
    }),
    // Winbindex fast path for Windows PE blob downloads -- see
    // docs/reference/winbindex-source.md
    WINBINDEX_ENABLED: bool({
        default: true,
        desc: "Enable the Winbindex fast path for Windows PE blob downloads",
    }),
    WINBINDEX_DATA_URL: url({
        default: "https://winbindex.m417z.com/data/by_filename_compressed",
        desc: "Winbindex per-filename JSON index host",
    }),
    WINBINDEX_SYMBOL_SERVER_URL: url({
        default: "https://msdl.microsoft.com/download/symbols",
        desc: "Microsoft public symbol server (serves PE binaries by timestamp+size)",
    }),
    WINBINDEX_FETCH_TIMEOUT_MS: num({
        default: 15000,
        desc: "Timeout for each Winbindex index / symbol-server request",
    }),
});

// Neo4j driver instance
const driver = neo4j.driver(
    env.NEO4J_URI,
    neo4j.auth.basic(env.NEO4J_USER, env.NEO4J_PASSWORD),
    {
        disableLosslessIntegers: true, // Auto-convert Neo4j Integers to JS numbers
    },
);

// ensure Neo4j constraints are applied
console.log("Ensure Neo4j constraints are effective");
await createConstraintsIfNotExists(driver);

const formatError = createErrorFormatter(env.NODE_ENV === "production");

async function main() {
    try {
        const schema = createResourceSchema(driver);

        // Create Express app and HTTP server
        const app = express();
        app.set("trust proxy", TRUSTED_PROXIES);
        const httpServer = createServer(app);

        // Track WebSocket connections per IP for rate limiting
        const wsConnections = new Map<string, number>();
        const MAX_WS_CONNECTIONS_PER_IP = 5;

        // Create WebSocket server for subscriptions with security limits
        const wsServer = new WebSocketServer({
            server: httpServer,
            path: "/graphql",
            maxPayload: 100 * 1024, // 100KB max message size
            perMessageDeflate: false, // Prevent compression bombs
        });

        // Set up WebSocket subscription handler with security
        const serverCleanup = useServer<
            Record<string, unknown>,
            { clientIp: string }
        >(
            {
                schema,
                context: async () => ({}),
                onConnect: async (ctx) => {
                    const ip = getClientIp(app, ctx.extra.request) ?? "unknown";
                    // The address can no longer be read once the socket closes
                    ctx.extra.clientIp = ip;
                    console.log(`WebSocket connecting from ${ip}`);

                    // Rate limit connections per IP
                    const currentConnections = wsConnections.get(ip) || 0;

                    if (currentConnections >= MAX_WS_CONNECTIONS_PER_IP) {
                        console.warn(
                            `WebSocket connection limit exceeded for IP: ${ip}`,
                        );
                        return false; // Reject connection
                    }

                    wsConnections.set(ip, currentConnections + 1);
                    console.log(
                        `WebSocket connected from ${ip} (${currentConnections + 1}/${MAX_WS_CONNECTIONS_PER_IP})`,
                    );
                    return true;
                },
                onDisconnect: async (ctx) => {
                    // Clean up connection tracking
                    const ip = ctx.extra.clientIp ?? "unknown";
                    const currentConnections = wsConnections.get(ip) || 1;
                    if (currentConnections <= 1) {
                        wsConnections.delete(ip);
                    } else {
                        wsConnections.set(ip, currentConnections - 1);
                    }
                    console.log(
                        `WebSocket disconnected from ${ip} (${currentConnections - 1} remaining)`,
                    );
                },
                ...webSocketLimits(formatError),
            },
            wsServer,
        );

        const server = new ApolloServer({
            schema,
            plugins: [
                ApolloServerPluginDrainHttpServer({ httpServer }),
                {
                    async serverWillStart() {
                        return {
                            async drainServer() {
                                await serverCleanup.dispose();
                            },
                        };
                    },
                },
            ],
            validationRules: [maxFieldsRule],
            formatError,
        });

        // Start Apollo Server
        await server.start();

        // Blob REST API - mounted before GraphQL
        app.use(
            "/blob",
            cors(),
            createRateLimit(100, 60000), // 100 requests per minute
            express.json({ limit: "1mb" }),
            createRestRouter(
                env.OBJECT_STORAGE_URI,
                env.MINIO_ACCESS_KEY,
                env.MINIO_SECRET_KEY,
                env.MINIO_OBJECTS_BUCKET_NAME,
                {
                    enabled: env.WINBINDEX_ENABLED,
                    dataUrl: env.WINBINDEX_DATA_URL,
                    symbolServerUrl: env.WINBINDEX_SYMBOL_SERVER_URL,
                    timeoutMs: env.WINBINDEX_FETCH_TIMEOUT_MS,
                },
            ),
        );

        // Apply middleware
        app.use(
            "/graphql",
            cors(),
            createRateLimit(100, 60000), // 100 requests per minute
            express.json({ limit: "1mb" }),
            expressMiddleware(server, {
                context: async ({ req }: { req: Request }) => ({ req }),
            }),
        );

        // Start the server (using httpServer to support both HTTP and WebSocket)
        httpServer.listen(4000, () => {
            console.log(`🚀 Server ready at http://localhost:4000/graphql`);
            console.log(`🔌 WebSocket ready at ws://localhost:4000/graphql`);
            console.log(`📦 Blob API ready at http://localhost:4000/blob`);
        });
    } catch (error) {
        console.error("❌ Server startup failed:", error);
        console.error("Error details:", JSON.stringify(error, null, 2));
        process.exit(1);
    }
}

main().catch((error) => {
    console.error("❌ Unhandled error in main():", error);
    process.exit(1);
});
