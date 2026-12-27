import { GraphQLError } from "graphql";

/** An error of the caller. The message must not repeat the input. */
export const badInput = (message: string) =>
    new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
