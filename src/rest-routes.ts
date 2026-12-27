import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router, Request, Response } from "express";
import { z, ZodError } from "zod";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { WinbindexConfig, tryServeFromWinbindex } from "./winbindex.js";

const BlobHashParamSchema = z.object({
    hash: z.string().regex(/^[a-f0-9]{40}$/i, "Invalid commit hash format"),
});

export const createRestRouter = (
    objectStorageUri: string,
    minioAccessKey: string,
    minioSecretKey: string,
    minioObjectsBucketName: string,
    winbindexConfig: WinbindexConfig,
) => {
    const router = Router();

    // Create S3 client for authenticated MinIO access
    const s3Client = new S3Client({
        endpoint: objectStorageUri, // MinIO endpoint
        region: "us-east-1", // Default for MinIO (doesn't matter)
        credentials: {
            accessKeyId: minioAccessKey,
            secretAccessKey: minioSecretKey,
        },
        forcePathStyle: true, // Required for MinIO compatibility
    });

    // GET /blob/:hash - Download a blob
    router.get("/:hash", async (req: Request, res: Response) => {
        try {
            // Validate hash parameter
            const { hash } = BlobHashParamSchema.parse(req.params);

            console.log(`Blob download requested: ${hash}`);

            // Winbindex fast path: for Windows PE files the frontend passes
            // `?filename=`, letting us resolve the file on Winbindex and serve
            // SHA-1-verified bytes from Microsoft's symbol server instead of
            // MinIO. Any miss or failure falls through to MinIO unchanged.
            const filename =
                typeof req.query.filename === "string"
                    ? req.query.filename
                    : undefined;
            if (filename) {
                try {
                    const outcome = await tryServeFromWinbindex(
                        winbindexConfig,
                        hash,
                        filename,
                        res,
                    );
                    if (outcome === "served") {
                        return;
                    }
                } catch (winbindexError) {
                    console.warn(
                        "Winbindex fast path threw, falling back to MinIO:",
                        winbindexError,
                    );
                }
            }

            // Fetch blob from MinIO using S3 SDK
            const command = new GetObjectCommand({
                Bucket: minioObjectsBucketName,
                Key: hash, // blob hash is the S3 object key
            });

            const s3Response = await s3Client.send(command);

            // Set response headers from S3 metadata
            res.setHeader(
                "Content-Type",
                s3Response.ContentType || "application/octet-stream",
            );
            if (s3Response.ContentLength) {
                res.setHeader(
                    "Content-Length",
                    s3Response.ContentLength.toString(),
                );
            }

            // Forward additional S3 metadata headers if present
            if (s3Response.ContentDisposition) {
                res.setHeader(
                    "Content-Disposition",
                    s3Response.ContentDisposition,
                );
            }
            if (s3Response.ETag) {
                res.setHeader("ETag", s3Response.ETag);
            }
            if (s3Response.LastModified) {
                res.setHeader(
                    "Last-Modified",
                    s3Response.LastModified.toUTCString(),
                );
            }
            if (s3Response.CacheControl) {
                res.setHeader("Cache-Control", s3Response.CacheControl);
            }

            // Stream S3 body to HTTP response
            if (s3Response.Body) {
                // Unlike pipe(), closes the S3 stream when the client leaves,
                // and the client's connection when the S3 stream breaks
                await pipeline(s3Response.Body as Readable, res);
            } else {
                return res.status(500).json({
                    error: "Internal Server Error",
                    message: "Empty response from storage",
                });
            }
        } catch (error: any) {
            // Too late for an error response: pipeline() closed the connection
            if (res.headersSent) {
                console.warn("Blob download interrupted:", error.message);
                return;
            }

            console.error("Error in blob download:", error);

            // Return validation errors
            if (error instanceof ZodError) {
                return res.status(400).json({
                    error: "Bad Request",
                    message: "Invalid blob hash format",
                });
            }

            // Handle S3-specific errors
            if (error.name === "NoSuchKey") {
                return res.status(404).json({
                    error: "Not Found",
                    message: "Blob not found in storage",
                });
            }

            // Handle other S3 errors
            if (error.$metadata) {
                return res.status(502).json({
                    error: "Storage Error",
                    message: "Error accessing object storage",
                });
            }

            res.status(500).json({
                error: "Internal Server Error",
                message: "An error occurred while processing the request",
            });
        }
    });

    return router;
};
