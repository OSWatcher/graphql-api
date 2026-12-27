import { badInput } from "./errors.js";

/** One named edge to follow. `rel` is set when it is an entry point. */
export type Step = { rel: string | null; name: string };

export type Selector = {
    steps: Step[];
    /** Everything attached to the last node by this entry point */
    collection: string | null;
};

const MAX_LENGTH = 8192;
const REL = /^[A-Za-z_][A-Za-z0-9_]*$/;

const decode = (name: string) => {
    try {
        return decodeURIComponent(name);
    } catch {
        throw badInput("Invalid selector: % must start a valid escape (%25)");
    }
};

/** See resources.graphql for the format. */
export function parseSelector(text: string): Selector {
    if (text.length > MAX_LENGTH) {
        throw badInput("Invalid selector: too long");
    }
    const [path, ...entries] = text.split("::");
    if (!path.startsWith("/")) {
        throw badInput("Invalid selector: it must start with /");
    }

    const steps: Step[] =
        path === "/"
            ? []
            : path
                  .slice(1)
                  .split("/")
                  .map((name) => ({ rel: null, name: decode(name) }));
    if (steps.some(({ name }) => name === "")) {
        throw badInput("Invalid selector: empty name in the path");
    }

    let collection: string | null = null;
    entries.forEach((entry, i) => {
        const [rel, ...names] = entry.split("/");
        if (!REL.test(rel)) {
            throw badInput(
                "Invalid selector: expected a relationship after :: (write : as %3A in a name)",
            );
        }
        if (names.length > 0) {
            // Unlike a file, what is inside one may have an empty name
            names.forEach((name, j) =>
                steps.push({ rel: j === 0 ? rel : null, name: decode(name) }),
            );
        } else if (i === entries.length - 1) {
            collection = rel;
        } else {
            throw badInput("Invalid selector: expected a name between two ::");
        }
    });
    return { steps, collection };
}

export function formatSelector({ steps, collection }: Selector): string {
    const text = steps
        .map(
            ({ rel, name }) =>
                (rel ? `::${rel}/` : "/") +
                name.replace(/[%/:]/g, encodeURIComponent),
        )
        .join("");
    return (
        (text.startsWith("/") ? text : `/${text}`) +
        (collection ? `::${collection}` : "")
    );
}
