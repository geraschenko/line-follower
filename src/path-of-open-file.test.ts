import assert from "node:assert/strict";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathOfOpenFile } from "./path-of-open-file.ts";

/** Windows has no lookup (see the file comment of path-of-open-file.ts). */
const hasLookup = process.platform !== "win32";

function openTempFile(t: TestContext): { dir: string; fd: number } {
  // The real path: macOS's temporary directory is behind a symlink, and
  // the lookup answers with the path the system holds.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "line-follower-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "log.jsonl"), "a\n");
  const fd = openSync(join(dir, "log.jsonl"), "r");
  t.after(() => closeSync(fd));
  return { dir, fd };
}

test("names the path a file was opened at", { skip: !hasLookup }, (t) => {
  const { dir, fd } = openTempFile(t);
  assert.equal(pathOfOpenFile(fd), join(dir, "log.jsonl"));
});

test(
  "names the new path after a rename to another directory",
  { skip: !hasLookup },
  (t) => {
    const { dir, fd } = openTempFile(t);
    mkdirSync(join(dir, "elsewhere"));
    renameSync(join(dir, "log.jsonl"), join(dir, "elsewhere", "moved.jsonl"));
    assert.equal(pathOfOpenFile(fd), join(dir, "elsewhere", "moved.jsonl"));
  },
);

test("names no file after the file is deleted", { skip: !hasLookup }, (t) => {
  const { dir, fd } = openTempFile(t);
  unlinkSync(join(dir, "log.jsonl"));
  const path = pathOfOpenFile(fd);
  assert.ok(
    path === undefined ||
      statSync(path, { throwIfNoEntry: false }) === undefined,
    `${path} names a file`,
  );
});

test("answers undefined on Windows", { skip: hasLookup }, (t) => {
  const { fd } = openTempFile(t);
  assert.equal(pathOfOpenFile(fd), undefined);
});
