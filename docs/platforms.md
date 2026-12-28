# Platforms

What differs between operating systems, and what is planned.

## Following a renamed file

A follower of the descriptor (`follow: "descriptor"`) whose path no
longer names its file asks the operating system where its open file is
now. If the answer names the file it has open (same device and inode),
it follows the file there and emits `renamed`; otherwise it does as a
follower of the path does: `restart` when another file is at the path,
`failed` when none is. Node has no call from an open file to
its path, and no `fcntl`, so `src/path-of-open-file.ts` uses what each
platform offers without native code:

<!-- dprint-ignore -->
| Platform | How                                         | Result of a rename  |
| -------- | ------------------------------------------- | ------------------- |
| Linux    | reads the link `/proc/self/fd/<fd>`         | `renamed`           |
| macOS    | runs `lsof -p <pid> -a -d <fd> -F n` once, synchronously (up to 1 s) | `renamed` |
| Windows  | nothing                                     | none: `followLines` throws |

The CI workflow (`.github/workflows/test.yml`) runs the tests on all
three; development happens on Linux.

Known limits of the macOS lookup: a path with a control character (a
newline, a tab) comes back escaped and names no file, so that rename
is not followed; and the subprocess holds the event loop while it
runs.

A file renamed again while the follower is finding it is looked for
three times before the follower gives up.

## Replacing a followed file on Windows

On Windows a writer cannot rename a file over a path that is being
followed: the rename fails with `EPERM` while the follower has the file
open. So an atomic write (write a temp file, rename it over the path)
fails for the writer, and the follower never sees a replacement of that
kind. Renaming the followed file away works, and so does deleting it.

This rests on the CI run of 2026-12-28 (three tests failed in the
writer's rename) and is pinned by the Windows-only test "a rename over a
followed file fails for the writer on Windows". Not checked: whether
the follower's open file or its watch is what blocks the rename, and
whether a writer that renames with POSIX semantics succeeds.

## Plan: `node:ffi`

The native calls are `fcntl(fd, F_GETPATH, buffer)` on macOS and
`GetFinalPathNameByHandle` on Windows. `node:ffi` can reach both without
a native addon. It is experimental in Node 26 ("might change at any
time"), and this package supports Node 22.19, so the move waits until it
is stable. It then replaces `lsof` and gives Windows an answer, behind
the same `pathOfOpenFile(fd)`. Two things to check first:

- `fcntl` is variadic, and Apple arm64 passes variadic arguments
  differently from fixed ones. The declaration must say so, or the call
  reads garbage.
- Node's descriptor is not a Windows handle. Converting it needs
  `_get_osfhandle` from the C runtime Node itself uses, which a DLL may
  not expose.

Not chosen: a native addon. It would work today on all three, and would
make a pure TypeScript package ship prebuilt binaries.
