const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { getMinecraftResourcepacksPath, registerLiveSyncHandlers } = require("./liveSync.cjs");

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openpack-live-sync-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const folderPath = path.join(directory, "pack");
  await fs.mkdir(folderPath);
  const handlers = new Map();
  const app = { getPath: (name) => path.join(directory, name) };
  let pickerOptions;
  let pickerResult = { canceled: false, filePaths: [folderPath] };
  registerLiveSyncHandlers({
    app,
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    dialog: {
      showOpenDialog: async (options) => {
        pickerOptions = options;
        return pickerResult;
      },
    },
    isTrustedSender: (event) => event.trusted === true,
  });
  return {
    directory,
    folderPath,
    app,
    invoke: (channel, ...args) => handlers.get(`liveSync:${channel}`)({ trusted: true }, ...args),
    invokeUntrusted: (channel, ...args) => handlers.get(`liveSync:${channel}`)({ trusted: false }, ...args),
    getPickerOptions: () => pickerOptions,
    cancelPicker: () => { pickerResult = { canceled: true, filePaths: [] }; },
  };
}

test("detects Minecraft resourcepacks paths on Windows, macOS, and Linux", () => {
  const app = { getPath: (name) => `/user/${name}` };
  assert.equal(getMinecraftResourcepacksPath(app, "win32"), path.join("/user/appData", ".minecraft", "resourcepacks"));
  assert.equal(getMinecraftResourcepacksPath(app, "darwin"), path.join("/user/home", "Library", "Application Support", "minecraft", "resourcepacks"));
  assert.equal(getMinecraftResourcepacksPath(app, "linux"), path.join("/user/home", ".minecraft", "resourcepacks"));
});

test("only passes an existing default directory to the picker and handles cancellation", async (t) => {
  const f = await fixture(t);
  await f.invoke("selectFolder");
  assert.deepEqual(f.getPickerOptions(), { properties: ["openDirectory", "createDirectory"] });
  const defaultPath = getMinecraftResourcepacksPath(f.app);
  await fs.mkdir(defaultPath, { recursive: true });
  assert.deepEqual(await f.invoke("selectFolder"), { canceled: false, folderPath: f.folderPath });
  assert.equal(f.getPickerOptions().defaultPath, defaultPath);
  f.cancelPicker();
  assert.deepEqual(await f.invoke("selectFolder"), { canceled: true });
});

test("requires a verified folder, rejects untrusted senders, and reports missing folders", async (t) => {
  const f = await fixture(t);
  const request = { folderPath: f.folderPath, relativePath: "pack.mcmeta", data: "{}" };
  await assert.rejects(f.invoke("writeFile", request), /Select or verify/);
  await assert.rejects(f.invokeUntrusted("verifyFolder", f.folderPath), /Unauthorized/);
  assert.equal(await f.invoke("verifyFolder", path.join(f.directory, "missing")), false);
  const notDirectory = path.join(f.directory, "file");
  await fs.writeFile(notDirectory, "");
  assert.equal(await f.invoke("verifyFolder", notDirectory), false);
  assert.equal(await f.invoke("verifyFolder", f.folderPath), true);
});

test("writes PNG bytes, metadata and icons atomically and deletes only requested files", async (t) => {
  const f = await fixture(t);
  await f.invoke("selectFolder");
  const png = new Uint8Array([137, 80, 78, 71]);
  const relativePath = "assets/minecraft/textures/entity/chest/normal.png";
  await f.invoke("writeFile", { folderPath: f.folderPath, relativePath, data: png });
  assert.deepEqual(await fs.readFile(path.join(f.folderPath, relativePath)), Buffer.from(png));
  const filePath = path.join(f.folderPath, "pack.mcmeta");
  await fs.writeFile(filePath, "old");
  const rename = fs.rename;
  const renameMock = t.mock.method(fs, "rename", async (temporaryPath, destination) => {
    assert.equal(await fs.readFile(destination, "utf8"), "old");
    assert.equal(await fs.readFile(temporaryPath, "utf8"), '{"pack":{"pack_format":34}}');
    await rename(temporaryPath, destination);
  });
  await f.invoke("writeFile", {
    folderPath: f.folderPath, relativePath: "pack.mcmeta", data: '{"pack":{"pack_format":34}}',
  });
  renameMock.mock.restore();
  assert.equal(await fs.readFile(filePath, "utf8"), '{"pack":{"pack_format":34}}');
  assert.deepEqual((await fs.readdir(f.folderPath)).sort(), ["assets", "pack.mcmeta"]);
  await f.invoke("writeFile", { folderPath: f.folderPath, relativePath: "pack.png", data: png });
  await f.invoke("deleteFile", { folderPath: f.folderPath, relativePath });
  await f.invoke("deleteFile", { folderPath: f.folderPath, relativePath });
  await assert.rejects(fs.access(path.join(f.folderPath, relativePath)), { code: "ENOENT" });
  assert.deepEqual(await fs.readFile(path.join(f.folderPath, "pack.png")), Buffer.from(png));
  assert.equal(await fs.readFile(filePath, "utf8"), '{"pack":{"pack_format":34}}');
});

test("accepts PNG files anywhere under assets/, not only textures/", async (t) => {
  const f = await fixture(t);
  await f.invoke("verifyFolder", f.folderPath);
  for (const relativePath of [
    "assets/minecraft/optifine/sky/world0/sky1.png",
    "assets/custompack/gui/title.png",
    "assets/minecraft/textures/block/water_still.png.mcmeta",
    "assets\\minecraft\\textures\\Block\\Stone_Bricks.png",
  ]) {
    await f.invoke("writeFile", { folderPath: f.folderPath, relativePath, data: "png" });
    const filePath = path.join(f.folderPath, ...relativePath.split(/[\\/]/));
    assert.equal(await fs.readFile(filePath, "utf8"), "png");
    await f.invoke("deleteFile", { folderPath: f.folderPath, relativePath });
    await assert.rejects(fs.access(filePath), { code: "ENOENT" });
  }
});

test("rejects traversal, absolute paths, unsupported files and invalid payloads", async (t) => {
  const f = await fixture(t);
  await f.invoke("verifyFolder", f.folderPath);
  for (const relativePath of [
    "../pack.mcmeta", "assets/../pack.png", "/pack.mcmeta", "C:\\pack.mcmeta",
    "..\\pack.png", "assets//minecraft/textures/block/a.png", ".", "",
    "config.json", "assets/minecraft/textures/block/a.png/evil",
    "assets/a.png", "assets/minecraft/sounds.json", "textures/block/a.png",
    "assets/minecraft/textures/a.png:stream",
  ]) {
    const request = { folderPath: f.folderPath, relativePath };
    await assert.rejects(f.invoke("writeFile", { ...request, data: "data" }));
    await assert.rejects(f.invoke("deleteFile", request));
  }
  await assert.rejects(f.invoke("writeFile", {
    folderPath: f.folderPath, relativePath: "pack.mcmeta", data: {},
  }), /string or Uint8Array/);
  await assert.rejects(f.invoke("verifyFolder", "relative/folder"), /absolute folder/);
  assert.deepEqual(await fs.readdir(f.folderPath), []);
});

test("rejects symlink escapes on both write and delete", async (t) => {
  const f = await fixture(t);
  await f.invoke("verifyFolder", f.folderPath);
  const outside = path.join(f.directory, "outside");
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "keep.png"), "unchanged");
  await fs.symlink(outside, path.join(f.folderPath, "assets"), "junction");
  const request = { folderPath: f.folderPath, relativePath: "assets/minecraft/textures/block/stone.png" };
  await assert.rejects(f.invoke("writeFile", { ...request, data: "bad" }), /symbolic links/);
  await assert.rejects(f.invoke("deleteFile", request), /symbolic links/);
  await fs.symlink(path.join(outside, "keep.png"), path.join(f.folderPath, "pack.png"));
  await assert.rejects(f.invoke("writeFile", {
    folderPath: f.folderPath, relativePath: "pack.png", data: "bad",
  }), /symbolic links/);
  await assert.rejects(f.invoke("deleteFile", {
    folderPath: f.folderPath, relativePath: "pack.png",
  }), /symbolic links/);
  assert.equal(await fs.readFile(path.join(outside, "keep.png"), "utf8"), "unchanged");
});

test("cleans up temporary files after a failed rename without altering the original", async (t) => {
  const f = await fixture(t);
  await f.invoke("verifyFolder", f.folderPath);
  await fs.writeFile(path.join(f.folderPath, "pack.mcmeta"), "old");
  t.mock.method(fs, "rename", async () => { throw new Error("Rename failed"); });
  await assert.rejects(f.invoke("writeFile", {
    folderPath: f.folderPath, relativePath: "pack.mcmeta", data: "new",
  }), /Rename failed/);
  assert.deepEqual(await fs.readdir(f.folderPath), ["pack.mcmeta"]);
  assert.equal(await fs.readFile(path.join(f.folderPath, "pack.mcmeta"), "utf8"), "old");
});

test("preload exposes only the scoped liveSync methods and forwards their payloads", async () => {
  const calls = [];
  let exposed;
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "preload.cjs"), "utf8"), {
    require: (name) => {
      assert.equal(name, "electron");
      return {
        contextBridge: { exposeInMainWorld: (name, api) => { exposed = { name, api }; } },
        ipcRenderer: { invoke: async (...args) => { calls.push(args); } },
      };
    },
  });
  assert.equal(exposed.name, "electronAPI");
  assert.deepEqual(Object.keys(exposed.api), ["liveSync", "externalEditor"]);
  assert.deepEqual(Object.keys(exposed.api.liveSync), ["selectFolder", "verifyFolder", "writeFile", "deleteFile"]);
  const request = { folderPath: "/pack", relativePath: "pack.png", data: new Uint8Array([1]) };
  await exposed.api.liveSync.selectFolder();
  await exposed.api.liveSync.verifyFolder("/pack");
  await exposed.api.liveSync.writeFile(request);
  await exposed.api.liveSync.deleteFile(request);
  assert.deepEqual(calls, [
    ["liveSync:selectFolder"], ["liveSync:verifyFolder", "/pack"],
    ["liveSync:writeFile", request], ["liveSync:deleteFile", request],
  ]);
});

test("main loads the sandboxed preload and only authorizes its own top-level renderer", async () => {
  let registration;
  let externalRegistration;
  let windowOptions;
  const sender = { mainFrame: { url: "app://openpack/index.html" } };
  class BrowserWindow {
    constructor(options) {
      windowOptions = options;
      this.webContents = { setWindowOpenHandler: () => {} };
    }
    loadURL() {}
    static fromWebContents(contents) { return contents === sender ? {} : null; }
  }
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "main.cjs"), "utf8"), {
    __dirname,
    URL,
    process: { platform: process.platform },
    require: (name) => {
      if (name === "electron") {
        return {
          app: { whenReady: () => ({ then: (callback) => callback() }), on: () => {} },
          BrowserWindow,
          protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
          dialog: {},
          ipcMain: {},
        };
      }
      if (name === "./liveSync.cjs") {
        return { registerLiveSyncHandlers: (options) => { registration = options; } };
      }
      if (name === "./externalEditor.cjs") {
        return { registerExternalEditorHandlers: (options) => { externalRegistration = options; } };
      }
      return require(name);
    },
  });
  assert.equal(windowOptions.webPreferences.preload, path.join(__dirname, "preload.cjs"));
  assert.equal(windowOptions.webPreferences.contextIsolation, true);
  assert.equal(windowOptions.webPreferences.nodeIntegration, false);
  assert.equal(windowOptions.webPreferences.sandbox, true);
  assert.equal(externalRegistration.isTrustedSender, registration.isTrustedSender);
  assert.equal(registration.isTrustedSender({ sender, senderFrame: sender.mainFrame }), true);
  assert.equal(registration.isTrustedSender({ sender, senderFrame: { url: "app://openpack/index.html" } }), false);
  assert.equal(registration.isTrustedSender({ sender: {}, senderFrame: sender.mainFrame }), false);
  sender.mainFrame.url = "https://example.com";
  assert.equal(registration.isTrustedSender({ sender, senderFrame: sender.mainFrame }), false);
});
