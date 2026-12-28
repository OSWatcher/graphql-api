// Two manifests of invented kinds: no code knows them
export const FILES = {
    name: "files",
    version: 1,
    kinds: { Dir: { props: {} }, File: { props: {} } },
    edges: [
        { from: "Commit", rel: "ROOT", to: "Dir", display: "tree", title: "F" },
        { from: "Dir", rel: "SUBDIR", to: "Dir" },
        { from: "Dir", rel: "FILE", to: "File" },
    ],
};

export const TOY = {
    name: "toy",
    version: 2,
    kinds: {
        Box: { props: {} },
        Ball: {
            props: {
                size: { type: "int", format: "hex" },
                is_new: { type: "int", format: "flag" },
            },
        },
        Tag: { props: {} },
    },
    edges: [
        { from: "File", rel: "BOX", to: "Box", display: "tree", title: "B" },
        { from: "File", rel: "TAG", to: "Tag", display: "table", title: "T" },
        { from: "Box", rel: "IN_BOX", to: "Box" },
        { from: "Box", rel: "IN_BOX", to: "Ball" },
    ],
};
