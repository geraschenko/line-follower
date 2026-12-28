import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
  watch,
  type BigIntStats,
  type FSWatcher,
} from "node:fs";
import { LineReader, type Line } from "./line-reader.ts";
import {
  isPathOfOpenFileSupported,
  pathOfOpenFile,
} from "./path-of-open-file.ts";

export type FollowEvent =
  | { kind: "line"; line: Line }
  /** Emitted after the lines this read completed. `atEnd`: the read reached
   *  the file's size as of this read; later appends arrive as new reads. */
  | { kind: "read"; endOffset: number; atEnd: boolean }
  /** Only with `follow: "descriptor"`. The followed file was renamed to
   *  `filePath` and is followed there from now on. Lines and offsets
   *  continue: nothing is read again. */
  | { kind: "renamed"; filePath: string }
  /** Later lines and offsets start from byte 0 of the file now at the path. */
  | { kind: "restart"; cause: "replaced" | "truncated" }
  /** Terminal: the follower is closed. */
  | { kind: "failed"; error: Error };

/** An exception thrown by onEvent is the consumer's bug, not a follower
 *  event. It closes the follower and propagates out of drain(), or, in the
 *  background loop, is rethrown as an uncaught exception. */
export interface LineFollower {
  /** Deliver everything visible now, synchronously. Throws the error that
   *  ended the follower during this call; it is also emitted as `failed`.
   *  No-op after close or failure. */
  drain(): void;
  /** Release the watcher and file handle. Idempotent. */
  close(): void;
}

/** What the follower stays with when the file is renamed, like `tail --follow`.
 * - `"path"`: whichever file the path names. A path that names no file fails
 *   the follower.
 * - `"descriptor"`: the file it opened, at whatever path that file has
 *   (`renamed`). Once the file has no path (it was deleted, or another file
 *   was renamed over it), as `"path"`. Not on every platform:
 *   docs/platforms.md. */
export type FollowTarget = "path" | "descriptor";

/** Whether `follow: "descriptor"` works on this platform. `followLines`
 *  throws for it where this is false. */
export const canFollowDescriptor = isPathOfOpenFileSupported;

export interface FollowOptions {
  follow: FollowTarget;
}

/** Throws if filePath can't be opened or watched, or if the platform cannot
 *  follow a descriptor and `options` asks for it. Delivers no events
 *  synchronously; the first lines arrive on the background loop's first step or drain().
 *
 *  The default follows the path: a path is what the caller gives, it works
 *  on every platform, and it is what surviving a replacement means. */
export function followLines(
  filePath: string,
  onEvent: (event: FollowEvent) => void,
  options: FollowOptions = { follow: "path" },
): LineFollower {
  if (options.follow === "descriptor" && !canFollowDescriptor) {
    throw new Error(
      `cannot follow ${filePath} with follow: "descriptor": ` +
        `${process.platform} cannot say where an open file is`,
    );
  }
  return new Follower(filePath, onEvent, options.follow);
}

/** Bounds both the memory per read and how long one step holds the event
 *  loop. */
const MAX_READ_BYTES = 1 << 20;

/** Bigints: inode numbers can exceed 2^53 on some filesystems. */
type FileIdentity = Pick<BigIntStats, "dev" | "ino">;

interface WatchedFile {
  /** The path the file is followed at: where the watcher is attached and
   *  where a replacement is looked for. */
  filePath: string;
  fd: number;
  fileIdentity: FileIdentity;
  watcher: FSWatcher;
}

/** The follower's position in the file it has open. A step may push into
 *  `lineReader` and return a new cursor sharing it; the old cursor is then
 *  stale. */
interface Cursor {
  watchedFile: WatchedFile;
  /** Holds the torn suffix of the bytes before `byteOffset`. */
  lineReader: LineReader;
  /** Bytes of `watchedFile` consumed so far. */
  byteOffset: number;
}

/** No events means there was nothing to do. */
interface Step {
  cursor: Cursor;
  events: FollowEvent[];
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function cursorAtStart(file: WatchedFile): Cursor {
  return { watchedFile: file, lineReader: new LineReader(), byteOffset: 0 };
}

/** Open, then watch, then check that the path still names the opened file:
 *  fs.watch doesn't report which inode it attached to, and a replacement
 *  between open and watch would leave the watch on a different file. */
function openWatchedFile(
  filePath: string,
  onChange: () => void,
  onError: (error: Error) => void,
): WatchedFile {
  for (;;) {
    const fd = openSync(filePath, "r");
    let watcher: FSWatcher;
    try {
      watcher = watch(filePath, onChange).on("error", onError);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    const { dev, ino } = fstatSync(fd, { bigint: true });
    const pathStats = statSync(filePath, {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (pathStats !== undefined && sameFile({ dev, ino }, pathStats)) {
      return { filePath, fd, fileIdentity: { dev, ino }, watcher };
    }
    closeWatchedFile({ filePath, fd, fileIdentity: { dev, ino }, watcher });
  }
}

function closeWatchedFile(file: WatchedFile): void {
  file.watcher.close();
  closeSync(file.fd);
}

/** The next thing the follower has to report, as events, with the cursor
 *  to continue from. No events means nothing has changed since `cursor`.
 *  A caller steps again until that happens.
 *
 *  A step reports one change, the first of:
 *  1. The open file shrank: `restart` (truncated).
 *  2. The open file has unread bytes: their lines and a `read`.
 *  3. The path no longer names the open file. `rewatch` finds and watches
 *     the file at its new path: `renamed`. When it finds none, another
 *     file at the path is a `restart` (replaced), opened with `reopen`
 *     before the old file is closed, and an empty path is thrown.
 *
 *  Unread bytes come before the path so that a replaced file is read to
 *  its end first. Throws filesystem errors. Each step works from the
 *  cursor alone, so drain() and the background loop can interleave
 *  between steps. */
function nextStep(
  cursor: Cursor,
  reopen: () => WatchedFile,
  rewatch: (file: WatchedFile) => WatchedFile | undefined,
): Step {
  const filePath = cursor.watchedFile.filePath;
  const fileSize = fstatSync(cursor.watchedFile.fd).size;
  if (fileSize < cursor.byteOffset) {
    // The same file, cut short in place: `fileSize` is the open file's, not
    // that of whatever the path names. A shorter file at the path is a
    // replacement, below.
    return {
      cursor: cursorAtStart(cursor.watchedFile),
      events: [{ kind: "restart", cause: "truncated" }],
    };
  }
  if (fileSize > cursor.byteOffset) {
    return readStep(cursor, fileSize);
  }
  const pathStats = statSync(filePath, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (
    pathStats !== undefined &&
    sameFile(pathStats, cursor.watchedFile.fileIdentity)
  ) {
    return { cursor, events: [] };
  }
  const renamedFile = rewatch(cursor.watchedFile);
  if (renamedFile !== undefined) {
    return {
      cursor: { ...cursor, watchedFile: renamedFile },
      events: [{ kind: "renamed", filePath: renamedFile.filePath }],
    };
  }
  if (pathStats === undefined) {
    throw new Error(`${filePath} no longer exists`);
  }
  const replacementFile = reopen();
  closeWatchedFile(cursor.watchedFile);
  return {
    cursor: cursorAtStart(replacementFile),
    events: [{ kind: "restart", cause: "replaced" }],
  };
}

/** A file renamed again while it is being found is looked for this many
 *  times before the follower gives up. */
const REWATCH_ATTEMPTS = 3;

/** Whether `filePath` names the open file. */
function namesFile(filePath: string, file: WatchedFile): boolean {
  const pathStats = statSync(filePath, {
    bigint: true,
    throwIfNoEntry: false,
  });
  return pathStats !== undefined && sameFile(pathStats, file.fileIdentity);
}

/** The open file watched at the path it has now, with its old watcher
 *  closed. Undefined, with the old watcher left as it was, when the
 *  operating system names no path for it: the file was deleted, or the
 *  platform cannot say. Checks the path again once the watch is attached,
 *  as `openWatchedFile` does: a rename in between would leave the watch
 *  on a path the file has left. */
function rewatchOpenFile(
  file: WatchedFile,
  onChange: () => void,
  onError: (error: Error) => void,
): WatchedFile | undefined {
  for (let attempt = 0; attempt < REWATCH_ATTEMPTS; attempt++) {
    const filePath = pathOfOpenFile(file.fd);
    if (filePath === undefined || !namesFile(filePath, file)) {
      continue;
    }
    let watcher: FSWatcher;
    try {
      watcher = watch(filePath, onChange).on("error", onError);
    } catch {
      continue;
    }
    let isWatchingFile = false;
    try {
      isWatchingFile = namesFile(filePath, file);
    } finally {
      // Also when the check throws: nothing else holds this watcher.
      if (!isWatchingFile) {
        watcher.close();
      }
    }
    if (isWatchingFile) {
      file.watcher.close();
      return { ...file, filePath, watcher };
    }
  }
  return undefined;
}

/** The step for unread bytes: reads up to one chunk of the bytes between
 *  the cursor and `fileSize`, the open file's size. */
function readStep(cursor: Cursor, fileSize: number): Step {
  const buffer = Buffer.alloc(
    Math.min(MAX_READ_BYTES, fileSize - cursor.byteOffset),
  );
  const bytesRead = readSync(
    cursor.watchedFile.fd,
    buffer,
    0,
    buffer.length,
    cursor.byteOffset,
  );
  if (bytesRead === 0) {
    return { cursor, events: [] };
  }
  const endOffset = cursor.byteOffset + bytesRead;
  const lines = cursor.lineReader.push(buffer.subarray(0, bytesRead));
  return {
    cursor: { ...cursor, byteOffset: endOffset },
    events: [
      // `read` comes last so that a consumer acting on it acts after this
      // read's lines: one that tells its scheduler "more is coming" when
      // !atEnd must say so after sending them, or their own arrival would
      // end the wait.
      ...lines.map((line): FollowEvent => ({ kind: "line", line })),
      { kind: "read", endOffset: endOffset, atEnd: endOffset === fileSize },
    ],
  };
}

/** Owns the follower's lifecycle: scheduling steps, delivering their events,
 *  and closing on failure. */
class Follower implements LineFollower {
  private readonly onEvent: (event: FollowEvent) => void;
  private readonly followTarget: FollowTarget;
  private cursor: Cursor;
  private isBackgroundLoopActive = false;
  private isClosed = false;
  private failure: Error | undefined;

  constructor(
    filePath: string,
    onEvent: (event: FollowEvent) => void,
    followTarget: FollowTarget,
  ) {
    this.onEvent = onEvent;
    this.followTarget = followTarget;
    this.cursor = cursorAtStart(this.openFile(filePath));
    this.startBackgroundLoop();
  }

  drain(): void {
    if (this.isClosed) {
      return;
    }
    try {
      while (this.deliverNextStep());
    } catch (error) {
      this.close();
      throw error;
    }
    if (this.failure !== undefined) {
      throw this.failure;
    }
  }

  close(): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    closeWatchedFile(this.cursor.watchedFile);
  }

  private openFile(filePath: string): WatchedFile {
    return openWatchedFile(
      filePath,
      () => this.startBackgroundLoop(),
      (error) => this.fail(error),
    );
  }

  /** The file at the path it was renamed to. Undefined when the follower
   *  stays with its path, or the file is at no path. */
  private rewatchFile(file: WatchedFile): WatchedFile | undefined {
    switch (this.followTarget) {
      case "path":
        return undefined;
      case "descriptor":
        return rewatchOpenFile(
          file,
          () => this.startBackgroundLoop(),
          (error) => this.fail(error),
        );
    }
  }

  private startBackgroundLoop(): void {
    if (!this.isBackgroundLoopActive && !this.isClosed) {
      this.isBackgroundLoopActive = true;
      setImmediate(() => this.runBackgroundStep());
    }
  }

  /** One step per turn of the event loop, so a large read never holds it
   *  for more than a chunk. */
  private runBackgroundStep(): void {
    let shouldStepAgain: boolean;
    try {
      shouldStepAgain = this.deliverNextStep();
    } catch (error) {
      this.isBackgroundLoopActive = false;
      this.close();
      throw error;
    }
    if (shouldStepAgain) {
      setImmediate(() => this.runBackgroundStep());
    } else {
      this.isBackgroundLoopActive = false;
    }
  }

  /** Takes one step and delivers its events. Returns whether to step
   *  again. Throws only what onEvent throws. */
  private deliverNextStep(): boolean {
    if (this.isClosed) {
      return false;
    }
    let step: Step;
    try {
      step = nextStep(
        this.cursor,
        () => this.openFile(this.cursor.watchedFile.filePath),
        (file) => this.rewatchFile(file),
      );
    } catch (error) {
      this.fail(error);
      return false;
    }
    this.cursor = step.cursor;
    for (const event of step.events) {
      if (this.isClosed) {
        return false;
      }
      this.onEvent(event);
    }
    return step.events.length > 0 && !this.isClosed;
  }

  private fail(error: unknown): void {
    if (this.isClosed) {
      return;
    }
    this.failure = error instanceof Error ? error : new Error(String(error));
    this.close();
    this.onEvent({ kind: "failed", error: this.failure });
  }
}
