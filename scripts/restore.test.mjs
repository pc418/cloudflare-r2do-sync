import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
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
