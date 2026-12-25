import { afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRestRouter } from "../src/rest-routes.js";

const BLOB_SIZE = 50_000_000;
const servers: http.Server[] = [];

async function listen(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The blob route, backed by a fake S3 server. */
async function listenApi(s3Handler: http.RequestListener): Promise<string> {
    const app = express();
    app.use(
        "/blob",
        createRestRouter(await listen(s3Handler), "key", "secret", "objects", {
            enabled: false,
            dataUrl: "",
            symbolServerUrl: "",
            timeoutMs: 0,
        }),
    );
    return `${await listen(app)}/blob/${"a".repeat(40)}`;
}

describe("GET /blob/:hash", () => {
    // Not restored: the route may still log after the last test
    beforeAll(() => {
        jest.spyOn(console, "log").mockImplementation(() => {});
        jest.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
        for (const server of servers.splice(0)) {
            server.closeAllConnections();
            server.close();
        }
    });

    it("closes the S3 connection when the client cancels", async () => {
        let s3Closed = () => {};
        const closed = new Promise<void>((r) => (s3Closed = r));
        const url = await listenApi((_req, res) => {
            res.on("close", s3Closed);
            res.writeHead(200, { "content-length": BLOB_SIZE });
            res.write(Buffer.alloc(BLOB_SIZE - 1));
        });

        await new Promise<void>((r) => {
            http.get(url, (res) => {
                res.once("data", () => {
                    res.destroy();
                    r();
                });
            });
        });

        await closed;
    }, 3000);

    it("closes the client connection when the S3 stream breaks", async () => {
        const url = await listenApi((_req, res) => {
            res.writeHead(200, { "content-length": 1000 });
            res.write(Buffer.alloc(10), () => res.destroy());
        });

        const error = await new Promise<Error>((r) => {
            http.get(url, (res) => res.on("error", r).resume());
        });

        expect(error.message).toBe("aborted");
    }, 3000);
});
