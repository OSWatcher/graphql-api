// Added to the tiny corpus by integration.test.ts: a resource attached to the root directories, and an
// attribute of files (an entry point without a display) that changes between commits. No code names them.
// A statement ends with ";" at the end of a line, as in the corpus.

CREATE CONSTRAINT IF NOT EXISTS FOR (n:PrivilegedFile) REQUIRE n.hash IS UNIQUE;

CREATE CONSTRAINT IF NOT EXISTS FOR (n:ToyFlags) REQUIRE n.hash IS UNIQUE;

UNWIND [
  {name: "privileged", version: 1, json: '{"name":"privileged","version":1,"kinds":{"PrivilegedFile":{"props":{"mode":{"type":"string"},"uid":{"type":"int"},"gid":{"type":"int"},"caps":{"type":"string"}}}},"edges":[{"from":"Tree","rel":"HAS_PRIVILEGED_FILE","to":"PrivilegedFile","display":"table","title":"Privileged files"}]}'},
  {name: "toyflags", version: 1, json: '{"name":"toyflags","version":1,"kinds":{"ToyFlags":{"props":{"pie":{"type":"int","format":"flag"},"relro":{"type":"string"}}}},"edges":[{"from":"Blob","rel":"HAS_TOY_FLAGS","to":"ToyFlags"}]}'}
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
