const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

/** @param {Pick<import("electron").App, "getPath">} app */
function getMinecraftResourcepacksPath(app, platform = process.platform) {
  if (platform === "win32") {
    return path.join(app.getPath("appData"), ".minecraft", "resourcepacks");
  }
  if (platform === "darwin") {
    return path.join(app.getPath("home"), "Library", "Application Support", "minecraft", "resourcepacks");
  }
  return path.join(app.getPath("home"), ".minecraft", "resourcepacks");
}

function validateFolderPath(folderPath) {
  if (typeof folderPath !== "string" || !folderPath.trim() ||
    folderPath.includes("\0") || !path.isAbsolute(folderPath)) {
    throw new Error("Live sync requires an absolute folder path.");
  }
  return path.resolve(folderPath);
}

/** @param {import("../src/electron").LiveSyncFileRequest} request */
function resolveFilePath(request) {
  if (!request || typeof request !== "object") {
    throw new Error("Live sync requires a file request.");
  }
  const folderPath = validateFolderPath(request.folderPath);
  if (typeof request.relativePath !== "string") {
    throw new Error("Live sync requires a relative resource pack path.");
  }
  const relativePath = request.relativePath.replace(/\\/g, "/");
  if (path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) ||
    relativePath.split("/").some((part) => part === ".." || part === "." || part === "")) {
    throw new Error("Live sync paths must stay strictly inside the resource pack folder.");
  }
  if (relativePath !== "pack.mcmeta" && relativePath !== "pack.png" &&
    !/^assets\/(?:[^/\0:]+\/)+[^/\0:]+\.png(?:\.mcmeta)?$/.test(relativePath)) {
    throw new Error("Live sync only supports pack.mcmeta, pack.png, and PNG files or PNG metadata under assets/.");
  }
  const filePath = path.resolve(folderPath, relativePath);
  if (!filePath.startsWith(folderPath + path.sep)) {
    throw new Error("Live sync paths must stay strictly inside the resource pack folder.");
  }
  return { folderPath, filePath, relativePath };
}

async function lstatIfExists(filePath) {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function checkFilePath(root, relativePath) {
  let current = root;
  const parts = relativePath.split("/");
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await lstatIfExists(current);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error("Live sync cannot write or delete through symbolic links.");
    }
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error("Live sync path contains an unexpected file or directory.");
    }
  }
}

/**
 * @param {{
 *   app: Pick<import("electron").App, "getPath">,
 *   dialog: Pick<import("electron").Dialog, "showOpenDialog">,
 *   ipcMain: Pick<import("electron").IpcMain, "handle">,
 *   isTrustedSender: (event: import("electron").IpcMainInvokeEvent) => boolean
 * }} options
 */
function registerLiveSyncHandlers({ app, dialog, ipcMain, isTrustedSender }) {
  const verifiedFolders = new Map();

  /** @param {string} folderPath */
  async function verifyFolder(folderPath) {
    const resolved = validateFolderPath(folderPath);
    verifiedFolders.delete(resolved);
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isDirectory()) return false;
      await fs.access(resolved, constants.W_OK);
      verifiedFolders.set(resolved, await fs.realpath(resolved));
      return true;
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return false;
      throw error;
    }
  }

  function handle(channel, handler) {
    ipcMain.handle(`liveSync:${channel}`, async (event, ...args) => {
      if (!isTrustedSender(event)) throw new Error("Unauthorized live sync IPC sender.");
      return handler(...args);
    });
  }

  async function prepareFile(request) {
    const resolved = resolveFilePath(request);
    const root = verifiedFolders.get(resolved.folderPath);
    if (!root) throw new Error("Select or verify the live sync folder before modifying files.");
    if (await fs.realpath(resolved.folderPath) !== root) {
      verifiedFolders.delete(resolved.folderPath);
      throw new Error("The live sync folder has changed. Select or verify it again.");
    }
    await checkFilePath(root, resolved.relativePath);
    const filePath = path.resolve(root, resolved.relativePath);
    if (!filePath.startsWith(root + path.sep)) {
      throw new Error("Live sync paths must stay strictly inside the resource pack folder.");
    }
    return { root, filePath, relativePath: resolved.relativePath };
  }

  handle("selectFolder", async () => {
    const defaultPath = getMinecraftResourcepacksPath(app);
    let defaultExists = true;
    try {
      await fs.access(defaultPath);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) defaultExists = false;
      else throw error;
    }
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
      ...(defaultExists ? { defaultPath } : {}),
    });
    if (result.canceled) return { canceled: true };
    const folderPath = result.filePaths[0];
    if (!folderPath || !await verifyFolder(folderPath)) {
      throw new Error("The selected live sync folder is not a writable directory.");
    }
    return { canceled: false, folderPath: path.resolve(folderPath) };
  });

  handle("verifyFolder", verifyFolder);

  /** @param {import("../src/electron").LiveSyncWriteRequest} request */
  const writeFile = async (request) => {
    if (!request || (typeof request.data !== "string" && !(request.data instanceof Uint8Array))) {
      throw new Error("Live sync file data must be a string or Uint8Array.");
    }
    const { root, filePath, relativePath } = await prepareFile(request);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await checkFilePath(root, relativePath);
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    const temporaryFile = await fs.open(temporaryPath, "wx");
    try {
      try {
        await temporaryFile.writeFile(request.data);
      } finally {
        await temporaryFile.close();
      }
      await fs.rename(temporaryPath, filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true });
    }
  };
  handle("writeFile", writeFile);

  /** @param {import("../src/electron").LiveSyncFileRequest} request */
  const deleteFile = async (request) => {
    const { filePath } = await prepareFile(request);
    await fs.rm(filePath, { force: true });
  };
  handle("deleteFile", deleteFile);
}

module.exports = { getMinecraftResourcepacksPath, registerLiveSyncHandlers };
