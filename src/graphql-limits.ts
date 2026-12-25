import {
    GraphQLError,
    GraphQLFormattedError,
    specifiedRules,
    validate,
    ValidationRule,
} from "graphql";
import { ServerOptions } from "graphql-ws";

const MAX_FIELDS = 100;
const MAX_WS_OPERATIONS = 10;

/** Prevent complex queries by limiting field count */
export const maxFieldsRule: ValidationRule = (context) => {
    let fieldCount = 0;
    return {
        Field() {
            fieldCount++;
            // Report once, not for every field over the limit
            if (fieldCount === MAX_FIELDS + 1) {
                context.reportError(
                    new GraphQLError(
                        "Query complexity exceeded: too many fields requested",
                    ),
                );
            }
        },
    };
};

type ErrorFormatter = (err: GraphQLFormattedError) => GraphQLFormattedError;

export const createErrorFormatter = (isProduction: boolean): ErrorFormatter => {
    return (err: GraphQLFormattedError): GraphQLFormattedError => {
        // Log full error details for debugging (server-side only)
        console.error("GraphQL Error:", {
            message: err.message,
            path: err.path,
            extensions: err.extensions,
        });

        // Sanitize error messages to prevent information disclosure
        const isSensitiveError =
            err.message.includes("Neo4j") ||
            err.message.includes("Cypher") ||
            err.message.includes("database") ||
            err.message.includes("driver") ||
            err.message.includes("session") ||
            err.message.includes("transaction");

        if (isSensitiveError) {
            // Return generic error, hide internal details
            return {
                message: "An internal error occurred",
                extensions: {
                    code: err.extensions?.code || "INTERNAL_SERVER_ERROR",
                },
            };
        }

        // For validation errors (from Zod), return helpful messages
        if (err.extensions?.code === "BAD_USER_INPUT") {
            return {
                message: err.message,
                extensions: {
                    code: "BAD_USER_INPUT",
                    // Don't include stack traces or internal details
                },
            };
        }

        // In production, always hide stack traces
        if (isProduction) {
            return {
                message: err.message,
                extensions: {
                    code: err.extensions?.code || "INTERNAL_SERVER_ERROR",
                },
            };
        }

        // In development, return error but still sanitize stack traces
        return {
            message: err.message,
            extensions: {
                code: err.extensions?.code,
                // Stack traces only in development logs, not to client
            },
        };
    };
};

/** Apollo Server only covers HTTP: apply the same limits to WebSockets. */
export const webSocketLimits = (
    formatError: ErrorFormatter,
): Pick<ServerOptions, "validate" | "onSubscribe" | "onNext" | "onError"> => ({
    validate: (schema, document) =>
        validate(schema, document, [...specifiedRules, maxFieldsRule]),
    onSubscribe: (ctx) => {
        // Includes the operation being started
        if (Object.keys(ctx.subscriptions).length > MAX_WS_OPERATIONS) {
            return [
                new GraphQLError(
                    `Too many operations at once (max ${MAX_WS_OPERATIONS})`,
                ),
            ];
        }
    },
    onNext: (_ctx, _id, _payload, _args, result) =>
        result.errors && {
            ...result,
            errors: result.errors.map((error) => formatError(error.toJSON())),
        },
    onError: (_ctx, _id, _payload, errors) =>
        errors.map((error) => formatError(error.toJSON())),
});
