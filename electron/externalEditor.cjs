const fs = require("node:fs/promises");
const fileSystem = require("node:fs");
const { constants } = fileSystem;
const path = require("node:path");
const childProcess = require("node:child_process");

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");

function validatePng(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 45 ||
    !Buffer.from(bytes.subarray(0, 8)).equals(PNG_SIGNATURE) ||
    Buffer.from(bytes.subarray(12, 16)).toString("ascii") !== "IHDR" ||
    !Buffer.from(bytes.subarray(-12)).equals(PNG_END)) {
    throw new Error("External editing requires PNG image bytes.");
  }
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.includes("\0")) {
    throw new Error("External editing requires a session ID.");
  }
}

function safeFileName(fileName) {
  if (typeof fileName !== "string" || !fileName.trim()) {
    throw new Error("External editing requires a PNG file name.");
  }
  const stem = path.posix.basename(fileName.replace(/\\/g, "/")).replace(/\.png$/i, "")
    .replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100);
  return `texture-${stem || "image"}.png`;
}

async function createScratchDirectory(app) {
  let directory = app.getPath("temp");
  for (const part of ["openpack-studio", "external-edit"]) {
    directory = path.join(directory, part);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("The external editor scratch directory must not be a symbolic link.");
    }
    if (typeof process.getuid === "function" &&
      (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0)) {
      throw new Error("The external editor scratch directory must be owned by this user and not writable by others.");
    }
  }
  return fs.mkdtemp(path.join(directory, "session-"));
}

function launchApplication(executable, filePath) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(executable, [filePath], { shell: false, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.removeListener("error", reject);
      child.on("error", (error) => console.error("External editor process error:", error));
      child.once("exit", (code) => {
        if (code) console.error(`External editor exited with code ${code}.`);
      });
      child.unref();
      resolve();
    });
  });
}

/**
 * @param {{
 *   app: Pick<import("electron").App, "getPath" | "on" | "quit">,
 *   shell: Pick<import("electron").Shell, "openPath">,
 *   ipcMain: Pick<import("electron").IpcMain, "handle">,
 *   isTrustedSender: (event: import("electron").IpcMainInvokeEvent) => boolean
 * }} options
 */
function registerExternalEditorHandlers({ app, shell, ipcMain, isTrustedSender }) {
  const owners = new Map();
  let quitting = false;

  function report(session, error) {
    console.error(`External editor session "${session.id}" failed:`, error);
  }

  async function closeSession(session) {
    session.closed = true;
    session.revision += 1;
    clearTimeout(session.timer);
    session.watcher?.close();
    session.watcher = null;
    const owner = owners.get(session.sender);
    if (owner?.sessions.get(session.id) === session) owner.sessions.delete(session.id);
    if (session.directory) await fs.rm(session.directory, { recursive: true, force: true });
  }

  async function stopSession(session) {
    await closeSession(session);
    // Let a canceled open finish creating/cleaning its directory before shutdown.
    if (session.opening) await Promise.allSettled([session.opening]);
    await closeSession(session);
  }

  async function closeOwner(sender) {
    const owner = owners.get(sender);
    if (!owner) return;
    owners.delete(sender);
    sender.removeListener("destroyed", owner.onClosed);
    sender.removeListener("render-process-gone", owner.onClosed);
    sender.removeListener("did-start-navigation", owner.onNavigation);
    const results = await Promise.allSettled([...owner.sessions.values()].map(stopSession));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  function getOwner(sender) {
    let owner = owners.get(sender);
    if (!owner) {
      const onClosed = () => {
        void closeOwner(sender).catch((error) => console.error("Unable to clean up external editor sessions:", error));
      };
      const onNavigation = (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) onClosed();
      };
      owner = { sessions: new Map(), onClosed, onNavigation };
      owners.set(sender, owner);
      sender.once("destroyed", onClosed);
      sender.once("render-process-gone", onClosed);
      sender.on("did-start-navigation", onNavigation);
    }
    return owner;
  }

  function assertActive(session) {
    if (quitting || session.closed || session.sender.isDestroyed() ||
      owners.get(session.sender)?.sessions.get(session.id) !== session) {
      throw new Error("The external editor session was closed.");
    }
  }

  async function readUpdatedFile(session, revision, suppressed, attempt = 0) {
    if (session.closed || revision !== session.revision) return;
    try {
      const stat = await fs.lstat(session.filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("The external editor PNG must be a regular file, not a symbolic link.");
      }
      const file = await fs.open(session.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes;
      try {
        bytes = await file.readFile();
      } finally {
        await file.close();
      }
      validatePng(bytes);
      if (session.closed || revision !== session.revision || session.sender.isDestroyed()) return;
      const unchanged = session.lastBytes.equals(bytes);
      session.lastBytes = bytes;
      if (!unchanged && !suppressed && Date.now() >= session.ignoreUntil) {
        session.sender.send("externalEditor:fileUpdated", { sessionId: session.id, pngBytes: new Uint8Array(bytes) });
      }
    } catch (error) {
      if (session.closed || revision !== session.revision) return;
      // Editors may briefly remove, lock, or partially write the PNG while saving.
      if (attempt < 5 && (["ENOENT", "EBUSY", "EACCES", "EPERM"].includes(error.code) ||
        error.message === "External editing requires PNG image bytes.")) {
        session.timer = setTimeout(() => {
          void readUpdatedFile(session, revision, suppressed, attempt + 1);
        }, 100);
      } else {
        report(session, error);
      }
    }
  }

  function scheduleRead(session) {
    if (session.closed) return;
    clearTimeout(session.timer);
    const revision = ++session.revision;
    const suppressed = Date.now() < session.ignoreUntil;
    session.timer = setTimeout(() => { void readUpdatedFile(session, revision, suppressed); }, 150);
  }

  function handle(channel, handler) {
    ipcMain.handle(`externalEditor:${channel}`, (event, request) => {
      if (!isTrustedSender(event)) throw new Error("Unauthorized external editor IPC sender.");
      return handler(event.sender, request);
    });
  }

  /** @param {import("electron").WebContents} sender
   *  @param {import("../src/electron").ExternalEditorOpenRequest} request */
  async function openTexture(sender, request) {
    if (!request || typeof request !== "object") throw new Error("External editing requires a texture request.");
    validateSessionId(request.sessionId);
    validatePng(request.pngBytes);
    const fileName = safeFileName(request.fileName);
    if (request.preferredAppPath !== undefined &&
      (typeof request.preferredAppPath !== "string" || !path.isAbsolute(request.preferredAppPath) ||
        request.preferredAppPath.includes("\0"))) {
      throw new Error("The preferred external editor must be an absolute executable path.");
    }
    if (quitting) throw new Error("The application is closing.");
    const owner = getOwner(sender);
    if (owner.sessions.has(request.sessionId)) {
      throw new Error("This external editor session is already open. Stop watching it before reopening.");
    }
    const session = {
      id: request.sessionId, sender, directory: null, filePath: null,
      watcher: null, timer: null, closed: false, revision: 0, ignoreUntil: 0,
      lastBytes: Buffer.from(request.pngBytes),
    };
    owner.sessions.set(session.id, session);
    session.opening = (async () => {
      try {
        session.directory = await createScratchDirectory(app);
        assertActive(session);
        session.filePath = path.join(session.directory, fileName);
        await fs.writeFile(session.filePath, session.lastBytes, { flag: "wx", mode: 0o600 });
        assertActive(session);
        // Watching the parent survives editors replacing the PNG with an atomic rename.
        session.watcher = fileSystem.watch(session.directory, (_event, changedName) => {
          if (changedName === null || changedName.toString() === fileName) scheduleRead(session);
        });
        session.watcher.on("error", (error) => {
          report(session, error);
          session.revision += 1;
          clearTimeout(session.timer);
          session.watcher?.close();
        });
        if (request.preferredAppPath) {
          await launchApplication(request.preferredAppPath, session.filePath);
        } else {
          const error = await shell.openPath(session.filePath);
          if (error) throw new Error(`Unable to open the external editor: ${error}`);
        }
        assertActive(session);
      } catch (error) {
        await closeSession(session);
        throw error;
      }
    })();
    return session.opening;
  }
  handle("openTexture", openTexture);

  handle("stopWatching", async (sender, request = {}) => {
    if (!request || typeof request !== "object") throw new Error("External editing requires a session request.");
    if (request.sessionId === undefined) {
      await closeOwner(sender);
    } else {
      validateSessionId(request.sessionId);
      const session = owners.get(sender)?.sessions.get(request.sessionId);
      if (session) await stopSession(session);
    }
  });

  handle("notifySelfWrite", (sender, request) => {
    validateSessionId(request?.sessionId);
    const session = owners.get(sender)?.sessions.get(request.sessionId);
    if (!session || session.closed) throw new Error("The external editor session is not open.");
    session.ignoreUntil = Date.now() + 300;
    session.revision += 1;
    clearTimeout(session.timer);
  });

  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void Promise.allSettled([...owners.keys()].map(closeOwner)).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") console.error("Unable to clean up external editor sessions:", result.reason);
      }
      app.quit();
    });
  });
}

module.exports = { registerExternalEditorHandlers };
