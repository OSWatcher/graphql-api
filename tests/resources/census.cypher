// Added to the tiny corpus by integration.test.ts: a resource attached to the root directories, and an
// attribute of files (an entry point without a display) that changes between commits. No code names them.
// A statement ends with ";" at the end of a line, as in the corpus.

CREATE CONSTRAINT IF NOT EXISTS FOR (n:PrivilegedFile) REQUIRE n.hash IS UNIQUE;

CREATE CONSTRAINT IF NOT EXISTS FOR (n:ToyFlags) REQUIRE n.hash IS UNIQUE;

UNWIND [
  {name: "privileged", version: 1, json: '{"name":"privileged","version":1,"kinds":{"PrivilegedFile":{"props":{"mode":{"type":"string"},"uid":{"type":"int"},"gid":{"type":"int"},"caps":{"type":"string"}}}},"edges":[{"from":"Tree","rel":"HAS_PRIVILEGED_FILE","to":"PrivilegedFile","display":"table","title":"Privileged files"}]}'},
  {name: "toyflags", version: 2, json: '{"name":"toyflags","version":2,"kinds":{"ToyFlags":{"props":{"pie":{"type":"int","format":"flag"},"relro":{"type":"string","refs":[{"kind":"ToyAdvice","prop":"about","title":"Advised against"}]}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_FLAGS","to":"ToyFlags"}]}'},
  {name: "toyadvice", version: 1, json: '{"name":"toyadvice","version":1,"kinds":{"ToyAdvice":{"props":{"about":{"type":"string"}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_ADVICE","to":"ToyAdvice","display":"table","title":"Advice"}]}'},
  {name: "toycase", version: 1, json: '{"name":"toycase","version":1,"kinds":{"ToyCase":{"props":{}},"ToyPart":{"props":{"relro":{"type":"string","refs":[{"kind":"ToyAdvice","prop":"about","title":"Advised against"}]}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_CASE","to":"ToyCase","display":"tree","title":"Case"},{"from":"ToyCase","rel":"HAS_PART","to":"ToyPart"}]}'}
] AS row
MERGE (m:Manifest {name: row.name}) SET m += row;

UNWIND [
  {hash: "suid", mode: "4755", uid: 0, gid: 0},
  {hash: "sgid", mode: "2755", uid: 0, gid: 42},
  {hash: "caps", mode: "0755", uid: 0, gid: 0, caps: "cap_net_raw=ep"}
] AS row
MERGE (n:PrivilegedFile {hash: row.hash}) SET n += row;

// By commit: the root directories have no other name
UNWIND [
  {commit: "tiny-1.0", files: {`/usr/bin/tiny`: "suid"}},
  {commit: "KB-0001", files: {`/usr/bin/tiny`: "suid"}},
  {commit: "KB-0002", files: {`/usr/bin/tiny`: "sgid", `/usr/lib/patch.ini`: "suid"}},
  {commit: "KB-0003", files: {`/usr/bin/tiny`: "sgid", `/usr/lib/patch-renamed.ini`: "suid"}},
  {commit: "tiny-2.0", files: {`/usr/bin/tiny`: "caps", `/opt/new-app/config.ini`: "suid", `/usr/binary`: "suid"}}
] AS row
MATCH (:Commit {name: row.commit})-[:OWNS_FILESYSTEM]->(root:Tree)
SET root.extracted_privileged = 1
WITH root, row UNWIND keys(row.files) AS name
MATCH (n:PrivilegedFile {hash: row.files[name]})
MERGE (root)-[:HAS_PRIVILEGED_FILE {name: name}]->(n);

UNWIND [
  {hash: "hard", pie: 1, relro: "full"},
  {hash: "soft", pie: 0, relro: "partial"},
  {hash: "bare", pie: 0},
  {hash: "none"}
] AS row
MERGE (n:ToyFlags {hash: row.hash}) SET n += row;

// Three versions of /etc/app.ini, /etc/shared.ini (at two paths), /usr/bin/tiny, /usr/bin/tiny-link
UNWIND [
  {file: "e6b629ceb8d107bf3e8240be1d00ef61093588eb", flags: "soft"},
  {file: "3f9ebd723524563b4619ae9bafdeecc7439cf257", flags: "hard"},
  {file: "d371626bb13a17215c6ac5d177c8af52f519ae72", flags: "bare"},
  {file: "a01e74d9a769cceae0ac6d7a8dfff10bab0e342d", flags: "none"},
  {file: "36b88ae762dbfebe5639cd11a4c7b9091d15e994", flags: "hard"},
  {file: "0afc511be5d8db6431598cd7b90c9f9db701be0c", flags: "soft"}
] AS row
MATCH (b:Blob {hash: row.file}), (n:ToyFlags {hash: row.flags})
SET b.extracted_toyflags = 1
MERGE (b)-[:HAS_TOY_FLAGS {name: "flags"}]->(n);

// Which commits were fully analyzed: one of them by the previous version
UNWIND [["tiny-1.0", 2], ["KB-0001", 1], ["KB-0002", 2]] AS row
MATCH (:Commit {name: row[0]})-[:OWNS_FILESYSTEM]->(root:Tree)
SET root.extracted_toyflags = row[1];

// Lists of advice, in two files of KB-0001: the next updates keep /etc/hostname, and change /etc/app.ini. And a
// resource with something below it that refers to them
UNWIND [["hostname", "partial"], ["app.ini", "full"]] AS row
MATCH (:Commit {name: "KB-0001"})-[:OWNS_FILESYSTEM]->(:Tree)-[:HAS_CHILD_TREE {name: "etc"}]->(etc:Tree)
MATCH (etc)-[:HAS_CHILD_BLOB {name: row[0]}]->(b:Blob)
MERGE (n:ToyAdvice {hash: row[1], about: row[1]})
MERGE (b)-[:HAS_TOY_ADVICE {name: row[1]}]->(n);

MATCH (:Commit {name: "tiny-2.0"})-[:OWNS_FILESYSTEM]->(:Tree)-[:HAS_CHILD_TREE {name: "etc"}]->(:Tree)-[:HAS_CHILD_BLOB {name: "hostname"}]->(b:Blob)
MERGE (b)-[:HAS_TOY_CASE {name: "case"}]->(:ToyCase {hash: "case"})-[:HAS_PART {name: "lid"}]->(:ToyPart {hash: "lid", relro: "full"});

// Two commits: in the second one, /bin and /sbin became symlinks to usr/bin and usr/sbin, itself one to bin.
// The hash of a symlink is the SHA-1 of its target
CREATE (:Commit {hash: "split", name: "split", date: datetime("2024-01-01")}),
       (:Commit {hash: "merged", name: "merged", date: datetime("2025-01-01")});

UNWIND ["soft-a", "soft-b", "hard-a", "hard-b", "link", "da39a3ee5e6b4b0d3255bfef95601890afd80709",
        "4207f4f6ed006c9244ccd335aef0bf75c6217412", "5601d65c4628a4934569ce51a9a662d2f7f86fa4",
        "9a5d56716d566997fa290054d161af96305aff9a"] AS hash
MERGE (:Blob {hash: hash});

UNWIND ["soft-a", "soft-b", "hard-a", "hard-b"] AS hash
MATCH (b:Blob {hash: hash}), (n:ToyFlags {hash: split(hash, "-")[0]})
MERGE (b)-[:HAS_TOY_FLAGS {name: "flags"}]->(n);

UNWIND [
  {commit: "split", at: "bin", files: {moved: "soft-a", same: "hard-a", linked: "soft-a", twice: "hard-a", gone: "soft-a"}},
  {commit: "split", at: "sbin", files: {chained: "soft-a"}},
  {commit: "split", at: "usr/bin", files: {linked: "link", twice: "soft-b", stays: "soft-a"}},
  {commit: "split", at: "usr/sbin", files: {other: "soft-b"}},
  {commit: "split", at: "", files: {}},
  {commit: "merged", at: "usr/bin", files: {moved: "hard-b", same: "hard-b", linked: "hard-a", twice: "hard-b",
    stays: "hard-a", chained: "hard-a", other: "hard-b", new: "hard-a"}},
  {commit: "merged", at: "usr", files: {sbin: "9a5d56716d566997fa290054d161af96305aff9a"}},
  {commit: "merged", at: "", files: {bin: "4207f4f6ed006c9244ccd335aef0bf75c6217412",
    sbin: "5601d65c4628a4934569ce51a9a662d2f7f86fa4", empty: "da39a3ee5e6b4b0d3255bfef95601890afd80709"}}
] AS row
MERGE (tree:Tree {hash: row.commit + ":" + row.at})
WITH tree, row UNWIND keys(row.files) AS name
MATCH (b:Blob {hash: row.files[name]})
MERGE (tree)-[:HAS_CHILD_BLOB {name: name}]->(b);

UNWIND [["split", "", "bin"], ["split", "", "sbin"], ["split", "", "usr"], ["split", "usr", "usr/bin"],
        ["split", "usr", "usr/sbin"], ["merged", "", "usr"], ["merged", "usr", "usr/bin"]] AS row
MERGE (parent:Tree {hash: row[0] + ":" + row[1]})
MERGE (tree:Tree {hash: row[0] + ":" + row[2]})
MERGE (parent)-[:HAS_CHILD_TREE {name: split(row[2], "/")[-1]}]->(tree);

// changed, the same, in both directories before, gone, new
UNWIND [["split", "/bin/moved", "suid"], ["merged", "/usr/bin/moved", "sgid"],
        ["split", "/sbin/chained", "suid"], ["merged", "/usr/bin/chained", "suid"],
        ["split", "/bin/twice", "suid"], ["split", "/usr/bin/twice", "suid"], ["merged", "/usr/bin/twice", "suid"],
        ["split", "/usr/sbin/gone", "sgid"], ["merged", "/usr/bin/new", "sgid"]] AS row
MATCH (commit:Commit {hash: row[0]}), (root:Tree {hash: row[0] + ":"}), (n:PrivilegedFile {hash: row[2]})
MERGE (commit)-[:OWNS_FILESYSTEM]->(root)
MERGE (root)-[:HAS_PRIVILEGED_FILE {name: row[1]}]->(n);

// A list on its own branch, that KB-0001 already has a copy of, and that drops an entry. Rules that say yes or no.
// And packages whose file is named after their version: pack-2 has two of them, and nobody looked at the new one of pack-4
UNWIND [
  {name: "toyrecall", version: 1, json: '{"name":"toyrecall","version":1,"kinds":{"ToyRecall":{"props":{"about":{"type":"string"}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_RECALL","to":"ToyRecall","display":"table","title":"Recalls"}]}'},
  {name: "toyrule", version: 1, json: '{"name":"toyrule","version":1,"kinds":{"ToyRule":{"props":{"about":{"type":"string"},"verdict":{"type":"string"}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_RULE","to":"ToyRule","display":"table","title":"Rules"}]}'},
  {name: "toycard", version: 1, json: '{"name":"toycard","version":1,"kinds":{"ToyCard":{"props":{"relro":{"type":"string","refs":[{"kind":"ToyRecall","prop":"about","title":"Recalled","branches":"lists/"},{"kind":"ToyRecall","prop":"about","title":"Copied"},{"kind":"ToyRule","prop":"about","title":"Refused","where":{"verdict":"no"}},{"kind":"ToyRule","prop":"about","title":"Accepted","tone":"neutral","where":{"verdict":"yes"}}]}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_CARD","to":"ToyCard"}]}'},
  {name: "toypackage", version: 1, json: '{"name":"toypackage","version":1,"kinds":{"ToyPackage":{"props":{"name":{"type":"string"},"arch":{"type":"string"},"version":{"type":"string"}}},"ToyItem":{"props":{"size":{"type":"int"}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_PACKAGE","to":"ToyPackage","display":"tree","title":"Package","identity":["name","arch"]},{"from":"ToyPackage","rel":"HAS_ITEM","to":"ToyItem"}]}'}
] AS row
MERGE (m:Manifest {name: row.name}) SET m += row;

UNWIND [
  ["lists/recalls", "list-1", "2024-05-01", null, "/", ["list-1.txt"], []],
  ["lists/recalls", "list-2", "2024-06-01", "list-1", "/", ["list-2.txt"], []],
  ["packages", "pack-1", "2024-01-01", null, "/pkgs", ["demo_1.9"], ["toypackage"]],
  ["packages", "pack-2", "2024-02-01", "pack-1", "/pkgs", ["demo_1.9", "demo_1.10"], ["toypackage"]],
  ["packages", "pack-3", "2024-03-01", "pack-2", "/pkgs", ["demo_1.10", "demo_arm_3.0"], ["toypackage"]],
  ["packages", "pack-4", "2024-04-01", "pack-3", "/pkgs", ["demo_1.10", "demo_2.0"], []],
  ["packages", "pack-5", "2024-05-01", "pack-4", "/pkgs", ["demo_arm_3.0"], ["toypackage"]]
] AS row
MERGE (branch:Branch {name: row[0]})
MERGE (commit:Commit {hash: row[1], name: row[1], date: datetime(row[2])})
MERGE (root:Tree {hash: row[1] + ":"})
MERGE (commit)-[:OWNS_FILESYSTEM]->(root)
MERGE (branch)-[tracks:TRACKS_COMMIT]->(commit)
FOREACH (previous IN CASE WHEN row[3] IS NULL THEN [] ELSE [row[3]] END |
  MERGE (p:Commit {hash: previous}) MERGE (commit)-[:HAS_PREVIOUS]->(p))
FOREACH (name IN CASE row[4] WHEN "/" THEN [] ELSE [substring(row[4], 1)] END |
  MERGE (tree:Tree {hash: row[1] + ":" + name}) MERGE (root)-[:HAS_CHILD_TREE {name: name}]->(tree))
FOREACH (name IN row[6] | SET root.extracted_toypackage = 1)
WITH row MERGE (tree:Tree {hash: row[1] + ":" + substring(row[4], 1)})
WITH row, tree UNWIND row[5] AS file
MERGE (blob:Blob {hash: file})
MERGE (tree)-[:HAS_CHILD_BLOB {name: file}]->(blob);

// Only the last commit of a branch is tracked
MATCH (b:Branch)-[tracks:TRACKS_COMMIT]->(c:Commit)<-[:HAS_PREVIOUS]-(next:Commit)<-[:HAS_PREVIOUS*0..]-(head:Commit)
WHERE b.name IN ["lists/recalls", "packages"] AND (b)-[:TRACKS_COMMIT]->(head)
DELETE tracks;

UNWIND [["list-1.txt", "partial"], ["list-1.txt", "full"], ["list-2.txt", "full"]] AS row
MATCH (b:Blob {hash: row[0]})
MERGE (n:ToyRecall {hash: row[1], about: row[1]})
MERGE (b)-[:HAS_TOY_RECALL {name: row[1]}]->(n);

MATCH (:Commit {name: "KB-0001"})-[:OWNS_FILESYSTEM]->(:Tree)-[:HAS_CHILD_TREE {name: "etc"}]->(:Tree)-[:HAS_CHILD_BLOB {name: "hostname"}]->(b:Blob)
MATCH (n:ToyRecall {hash: "partial"})
MERGE (b)-[:HAS_TOY_RECALL {name: "partial"}]->(n)
MERGE (b)-[:HAS_TOY_RULE {name: "1"}]->(:ToyRule {hash: "yes", about: "partial", verdict: "yes"});

MATCH (b:Blob {hash: "list-2.txt"})
MERGE (b)-[:HAS_TOY_RULE {name: "1"}]->(:ToyRule {hash: "no", about: "partial", verdict: "no"})
MERGE (b)-[:HAS_TOY_CARD {name: "card"}]->(:ToyCard {hash: "card", relro: "partial"});

UNWIND [["demo_1.9", "amd", "1.9", 9], ["demo_1.10", "amd", "1.10", 10], ["demo_arm_3.0", "arm", "3.0", 30]] AS row
MATCH (b:Blob {hash: row[0]})
MERGE (b)-[:HAS_TOY_PACKAGE {name: "demo"}]->(:ToyPackage {hash: row[0], name: "demo", arch: row[1], version: row[2]})
  -[:HAS_ITEM {name: "item"}]->(:ToyItem {hash: row[0], size: row[3]});
