import { ManagedTransaction } from "neo4j-driver";
import { CommitInfo, CommitRange, commitsInRange } from "./commits.js";
import { ChangeStatus } from "./diff.js";
import { badInput } from "./errors.js";
import { follow } from "./identity.js";
import { Catalog } from "./manifest.js";
import { fetchNodes, NodeVersion, Ref, Resolved } from "./nodes.js";
import { OffsetPage } from "./page.js";
import { parseSelector } from "./selector.js";

export type Change = {
    status: ChangeStatus;
    commit: CommitInfo;
    previousCommit: CommitInfo | null;
    before: Ref | null;
    after: Ref | null;
};

const without = (refs: Ref[], others: Ref[]) =>
    refs.filter(
        (ref) =>
            !others.some((o) => o.hash === ref.hash && o.kind === ref.kind),
    );

/**
 * What changed from each commit to the next one. Both lists are oldest first.
 * A commit that tells nothing is left out: its neighbours are compared.
 */
export function changes(commits: CommitInfo[], found: Resolved[]): Change[] {
    const result: Change[] = [];
    let previous: { commit: CommitInfo; nodes: Ref[] } | null = null;
    commits.forEach((commit, i) => {
        const { state, nodes } = found[i];
        if (state === "NOT_EXTRACTED") return;
        // A name can lead to several nodes: the ones on both sides did not change
        const [before = null] = without(previous?.nodes ?? [], nodes);
        const [after = null] = without(nodes, previous?.nodes ?? []);
        if (before || after) {
            result.push({
                status: !before ? "ADDED" : !after ? "REMOVED" : "MODIFIED",
                commit,
                previousCommit: previous?.commit ?? null,
                before,
                after,
            });
        }
        previous = { commit, nodes };
    });
    return result;
}

export async function historyPage(
    tx: ManagedTransaction,
    catalog: Catalog,
    args: {
        selector: string;
        kind?: string | null;
        range: CommitRange;
        ignoreCase: boolean;
        status?: ChangeStatus[] | null;
    },
    page: OffsetPage,
) {
    const selector = parseSelector(args.selector);
    if (selector.collection) {
        throw badInput("The selector must end with a name to have a history");
    }
    const commits = (await commitsInRange(tx, args.range)).reverse();
    const found = (
        await follow(
            tx,
            catalog,
            commits.map(({ hash }) => hash),
            { selector, kind: args.kind },
            args.ignoreCase,
        )
    ).map(({ state, nodes }) => ({
        state,
        // Of several versions side by side, the highest one
        nodes: nodes[0]?.at ? nodes.slice(0, 1) : nodes,
    }));
    const { items, next } = page.of(
        changes(commits, found)
            .filter(({ status }) => args.status?.includes(status) ?? true)
            .reverse()
            .slice(page.offset),
    );

    const nodes = await fetchNodes(
        tx,
        catalog,
        items.flatMap(({ before, after }) => [before, after]),
    );
    return {
        items: items.map((item, i) => ({
            ...item,
            before: nodes[2 * i] as NodeVersion | null,
            after: nodes[2 * i + 1] as NodeVersion | null,
        })),
        next,
    };
}
