import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    jest,
} from "@jest/globals";
import { buildSchema } from "graphql";
import { createClient, type Client } from "graphql-ws";
import { useServer } from "graphql-ws/use/ws";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import {
    createErrorFormatter,
    webSocketLimits,
} from "../src/graphql-limits.js";

describe("WebSocket limits", () => {
    let server: WebSocketServer;
    let client: Client;

    beforeAll(async () => {
        server = new WebSocketServer({ port: 0 });
        useServer(
            {
                schema: buildSchema("type Query { ok: Int fail: Int hang: Int }"),
                roots: {
                    query: {
                        ok: 1,
                        fail: () => {
                            throw new Error("Neo4j at bolt://10.0.0.1 is down");
                        },
                        hang: () => new Promise(() => {}),
                    },
                },
                ...webSocketLimits(createErrorFormatter(true)),
            },
            server,
        );
        client = createClient({
            url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
            webSocketImpl: WebSocket,
        });
    });

    beforeEach(() => {
        jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterAll(async () => {
        jest.restoreAllMocks();
        await client.dispose();
        server.clients.forEach((socket) => socket.terminate());
        server.close();
    });

    const run = (query: string) =>
        new Promise<unknown>((resolve) => {
            client.subscribe(
                { query },
                { next: resolve, error: resolve, complete: () => {} },
            );
        });
    const fields = (count: number) =>
        `{ ${Array.from({ length: count }, (_, i) => `f${i}: ok`).join(" ")} }`;

    it("accepts 100 fields and refuses 101", async () => {
        expect(await run(fields(100))).toHaveProperty("data.f99", 1);
        expect(await run(fields(101))).toMatchObject([
            { message: "Query complexity exceeded: too many fields requested" },
        ]);
    });

    it("hides internal details in errors", async () => {
        expect(await run("{ fail }")).toMatchObject({
            errors: [{ message: "An internal error occurred" }],
        });
    });

    it("refuses an 11th operation on the same connection", async () => {
        for (let i = 0; i < 10; i++) void run("{ hang }");

        expect(await run("{ ok }")).toMatchObject([
            { message: "Too many operations at once (max 10)" },
        ]);
    });
});
