import childProcess, { type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import workerThreads, { type WorkerOptions } from "node:worker_threads";

const desktopAppPrefix = path.resolve(__dirname, "../../scratch/asar") + path.sep;
const workerPreloadPath = path.join(__dirname, "electron/worker-preload.js");

const childProcessWithHiddenWindows = {
  ...childProcess,
  spawn(
    command: string,
    args?: string[] | SpawnOptions | null,
    options?: SpawnOptions,
  ) {
    const [argv, spawnOptions]: [string[], SpawnOptions | undefined] =
      Array.isArray(args) || args == null ? [args ?? [], options] : [[], args];

    return childProcess.spawn(command, argv, {
      ...spawnOptions,
      windowsHide: true,
    });
  },
};

const desktopWorkerThreads = {
  ...workerThreads,
  Worker: new Proxy(workerThreads.Worker, {
    construct(target, args, newTarget) {
      const options: WorkerOptions | undefined = args[1];
      const execArgv = options?.execArgv ?? process.execArgv;
      if (!execArgv.includes(workerPreloadPath)) {
        args[1] = {
          ...options,
          execArgv: [...execArgv, "--require", workerPreloadPath],
        } satisfies WorkerOptions;
      }
      return Reflect.construct(target, args, newTarget);
    },
  }),
};


// @parcel/watcher is a native module from the desktop bundle and is not
// present in the web deployment, so require() yields an empty namespace
// and git-repo-watcher dies on parcelWatcher.subscribe. Provide the one
// method it uses on top of fs.watch. Paths that do not exist yet (e.g.
// .git/refs/remotes in a repo without remotes) are polled until they
// appear instead of failing the subscription.
type WatcherEvent = { path: string; type: "create" | "update" | "delete" };
type WatcherCallback = (error: Error | null, events: WatcherEvent[]) => void;

const parcelWatcherShim = {
  async subscribe(
    dir: string,
    callback: WatcherCallback,
    options?: { ignore?: string[] },
  ): Promise<{ unsubscribe: () => Promise<void> }> {
    const ignore = options?.ignore ?? [];
    let watcher: fs.FSWatcher | null = null;
    let pollTimer: NodeJS.Timeout | null = null;
    let closed = false;
    const pending = new Map<string, WatcherEvent["type"]>();
    let flushTimer: NodeJS.Timeout | null = null;

    const flush = (): void => {
      flushTimer = null;
      if (closed || pending.size === 0) return;
      const events = [...pending].map(([eventPath, type]) => ({
        path: eventPath,
        type,
      }));
      pending.clear();
      callback(null, events);
    };
    const queue = (eventPath: string): void => {
      if (
        ignore.some(
          (pattern) =>
            eventPath === pattern || eventPath.startsWith(pattern + path.sep),
        )
      ) {
        return;
      }
      pending.set(eventPath, fs.existsSync(eventPath) ? "update" : "delete");
      flushTimer ??= setTimeout(flush, 50);
    };
    const startWatching = (): boolean => {
      try {
        watcher = fs.watch(dir, { recursive: true }, (_event, filename) => {
          queue(filename ? path.join(dir, filename.toString()) : dir);
        });
      } catch {
        return false;
      }
      watcher.on("error", () => {
        watcher?.close();
        watcher = null;
        if (!closed) pollTimer = setTimeout(tryStart, 2000);
      });
      return true;
    };
    const tryStart = (): void => {
      pollTimer = null;
      if (closed) return;
      if (!startWatching()) {
        pollTimer = setTimeout(tryStart, 2000);
        pollTimer.unref();
      }
    };
    tryStart();

    return {
      async unsubscribe(): Promise<void> {
        closed = true;
        if (pollTimer) clearTimeout(pollTimer);
        if (flushTimer) clearTimeout(flushTimer);
        watcher?.close();
        watcher = null;
      },
    };
  },
};

export function installModuleAliasHook(): void {
  const moduleWithLoad = Module as typeof Module & {
    _load: (
      request: string,
      parent: NodeModule | undefined,
      isMain: boolean,
    ) => unknown;
  };
  const originalLoad = moduleWithLoad._load;

  moduleWithLoad._load = function moduleAliasLoad(
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
  ): unknown {
    if (request === "@parcel/watcher") {
      return parcelWatcherShim;
    }

    if (request === "original-fs") {
      return originalLoad.call(this, "node:fs", parent, isMain);
    }

    if (request === "node:child_process" || request === "child_process") {
      return childProcessWithHiddenWindows;
    }

    if (
      (request === "node:worker_threads" || request === "worker_threads") &&
      parent?.filename.startsWith(desktopAppPrefix)
    ) {
      return desktopWorkerThreads;
    }

    if (request === "electron") {
      return originalLoad.call(this, path.resolve(
        path.resolve(__dirname, "../.."),
        "src/server/electron/index.js",
      ), parent, isMain);
    }

    return originalLoad.call(this, request, parent, isMain);
  };
}
