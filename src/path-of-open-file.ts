// Where an open file is now: the one file that knows how each platform
// answers. Node has no call from a descriptor to its path, and no
// `fcntl`, so each platform gets what works there without native code:
//
// - Linux reads the link /proc/self/fd/<fd>.
// - macOS runs `lsof`, which ships with the system. The native call is
//   fcntl(F_GETPATH).
// - Windows has no answer. The native call is GetFinalPathNameByHandle,
//   and no tool shipped with Windows prints a process's handle paths.
//
// The plan is to replace `lsof` and add Windows with `node:ffi` once it
// is stable (it is experimental in Node 26); docs/platforms.md says what
// that needs.

import { execFileSync } from "node:child_process";
import { readlinkSync } from "node:fs";

/** Bounds how long the macOS lookup holds the event loop. */
const LSOF_TIMEOUT_MS = 1_000;

/** The function that answers `pathOfOpenFile` on `platform`; undefined
 *  where the platform has no answer. May throw. */
function pathOfOpenFileLookupFor(
  platform: NodeJS.Platform,
): ((fd: number) => string | undefined) | undefined {
  switch (platform) {
    case "linux":
      return (fd) => readlinkSync(`/proc/self/fd/${fd}`);
    case "darwin":
      return lsofFilePath;
    default:
      return undefined;
  }
}

const pathOfOpenFileLookup = pathOfOpenFileLookupFor(process.platform);

/** Whether this platform can say where an open file is. */
export const isPathOfOpenFileSupported = pathOfOpenFileLookup !== undefined;

/** The path the open file `fd` has now. Undefined where the platform gives
 *  no answer or the lookup failed. The path of a deleted file names no
 *  file or another one, so a caller checks that the path names the file
 *  it has open. */
export function pathOfOpenFile(fd: number): string | undefined {
  try {
    return pathOfOpenFileLookup?.(fd);
  } catch {
    return undefined;
  }
}

/** `-F n` prints one field per line, each led by its letter: the process
 *  (`p<pid>`), the descriptor (`f<fd>`), and the name (`n<path>`). lsof
 *  escapes control characters in a name, so such a path comes back as one
 *  that names no file. */
function lsofFilePath(fd: number): string | undefined {
  const lsofOutput = execFileSync(
    // By its full path: a service's PATH may lack /usr/sbin.
    "/usr/sbin/lsof",
    ["-p", String(process.pid), "-a", "-d", String(fd), "-F", "n"],
    {
      encoding: "utf8",
      timeout: LSOF_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  return lsofOutput
    .split("\n")
    .find((field) => field.startsWith("n"))
    ?.slice(1);
}
