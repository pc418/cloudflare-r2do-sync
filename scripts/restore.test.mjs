import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hiddenInput } from "./hidden-input.mjs";
import { preflightRestore, writeFileSafely } from "./restore.mjs";

test("restore checks all names on the target filesystem, then creates exclusively", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "restore-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const note = path.join(dir, "original");
  writeFileSync(note, "keep");
  await assert.rejects(preflightRestore(dir, ["first", "original"]), /original/);
  await assert.rejects(preflightRestore(dir, ["a/b", "a"]), /"a\/b".*"a"/);
  const pair = preflightRestore(dir, ["Note.md", "note.md"]);
  if (existsSync(path.join(dir, "ORIGINAL"))) await assert.rejects(pair, /Note.md.*note.md/);
  else await pair;
  assert.deepEqual(readdirSync(dir), ["original"]);
  await preflightRestore(dir, ["first", "a/b", "a/c"]);
  linkSync(note, path.join(dir, "first"));
  await assert.rejects(writeFileSafely(dir, "first", "overwrite"), /EEXIST/);
  assert.equal(readFileSync(note, "utf8"), "keep");
  await writeFileSafely(dir, "a/b", "restored");
  assert.equal(readFileSync(path.join(dir, "a/b"), "utf8"), "restored");
});

test("hidden input never forwards readline redraws", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const result = hiddenInput("Token: ", input, output);
  input.write("secrex\x7ft\x1b[D");
  output.emit("resize");
  input.write("\x1b[C\r");
  assert.equal(await result, "secret");
  assert.equal(output.read().toString(), "Token: \n");
});

function restoreCLI(dir, stub, env = {}) {
  return spawnSync(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(stub)}`,
    fileURLToPath(new URL("./restore.mjs", import.meta.url)), "--out", dir, "--head", "snap", "--plaintext",
  ], { encoding: "utf8", env: { WORKER_URL: "https://vault.example", ACCESS_TOKEN: "stub", ...env } });
}

test("the restore CLI refuses a late clash before fetching even the first note", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "restore-cli-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(path.join(dir, "last.md"), "keep");
  const stub = `globalThis.fetch = async url => {
    if (url.endsWith('/api/manifests/snap')) return Response.json({
      id: 'snap', v: 1, files: { 'first.md': {}, 'last.md': {} }
    });
    throw new Error('unexpected blob request');
  };`;
  const result = restoreCLI(dir, stub);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /last.md.*already exists/);
  assert.deepEqual(readdirSync(dir), ["last.md"]);
  assert.equal(readFileSync(path.join(dir, "last.md"), "utf8"), "keep");
});

test("the restore CLI checks aliases using the existing child directory's rules", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "restore-child-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const child = path.join(dir, "child");
  mkdirSync(child);
  // Model a case-sensitive root and a case-folding mount at child, regardless
  // of the host filesystem. Both lookups and creations use the same rules.
  const stub = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    for (const op of ["lstat", "mkdir", "open"]) {
      const original = fs[op];
      fs[op] = (file, ...args) => {
        if (path.basename(file) === "Note.md") {
          const inChild = file.startsWith(process.env.CHILD + path.sep);
          file = path.join(path.dirname(file), inChild ? "note.md" : "upper.md");
        }
        return original(file, ...args);
      };
    }
    syncBuiltinESMExports();
    globalThis.fetch = async url => {
      if (url.endsWith('/api/manifests/snap')) return Response.json({
        id: 'snap', v: 1, files: { 'first.md': {}, 'child/Note.md': {}, 'child/note.md': {} }
      });
      throw new Error('unexpected blob request');
    };`;
  const result = restoreCLI(dir, stub, { CHILD: child });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /child\/Note\.md.*child\/note\.md/);
  assert.deepEqual(readdirSync(dir), ["child"]);
  assert.deepEqual(readdirSync(child), []);
});
