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
