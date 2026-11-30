const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const fileSystem = require("node:fs");
const childProcess = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { setTimeout: delay } = require("node:timers/promises");
const { registerExternalEditorHandlers } = require("./externalEditor.cjs");

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==", "base64");
const otherPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for an external editor event.");
    await delay(10);
  }
}

async function waitForRemoval(filePath) {
  await waitFor(async () => {
    try {
      await fs.access(filePath);
      return false;
    } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
  });
}

function createSender() {
  const sender = new EventEmitter();
  sender.isDestroyed = () => false;
  sender.updates = [];
  sender.send = (channel, payload) => sender.updates.push({ channel, payload });
  return sender;
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openpack-external-editor-"));
  const app = new EventEmitter();
  app.getPath = (name) => {
    assert.equal(name, "temp");
    return directory;
  };
  let quitCount = 0;
  app.quit = () => { quitCount += 1; };
  const handlers = new Map();
  const sender = createSender();
  const openedPaths = [];
  let launchError = "";
  registerExternalEditorHandlers({
    app,
    shell: { openPath: async (filePath) => { openedPaths.push(filePath); return launchError; } },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    isTrustedSender: (event) => event.trusted === true,
  });
  const invokeAs = (owner, channel, request, trusted = true) =>
    Promise.resolve().then(() => handlers.get(`externalEditor:${channel}`)({ sender: owner, trusted }, request));
  const invoke = (channel, request) => invokeAs(sender, channel, request);
  const open = (overrides = {}) => invoke("openTexture", {
    sessionId: "texture-1", fileName: "stone.png", pngBytes: new Uint8Array(png), ...overrides,
  });
  t.after(async () => {
    app.emit("before-quit", { preventDefault() {} });
    await waitFor(() => quitCount > 0);
    await fs.rm(directory, { recursive: true, force: true });
  });
  return {
    directory, app, sender, openedPaths, invoke, invokeAs, open,
    setLaunchError: (message) => { launchError = message; },
    quitCount: () => quitCount,
  };
}

test("isolates sessions and sanitizes filenames inside the required scratch directory", async (t) => {
  const f = await fixture(t);
  await Promise.all([
    f.open({ sessionId: "../../one", fileName: "..\\..\\CON:<frame 2>.png" }),
    f.open({ sessionId: "two", fileName: "..\\..\\CON:<frame 2>.png" }),
  ]);
  assert.equal(f.openedPaths.length, 2);
  assert.notEqual(f.openedPaths[0], f.openedPaths[1]);
  const scratchRoot = path.join(f.directory, "openpack-studio", "external-edit");
  for (const filePath of f.openedPaths) {
    assert.ok(filePath.startsWith(scratchRoot + path.sep));
    assert.match(path.basename(filePath), /^texture-[a-zA-Z0-9_-]+\.png$/);
    assert.deepEqual(await fs.readFile(filePath), png);
  }
  await assert.rejects(f.open({ sessionId: "two" }), /already open/);
  await f.invoke("stopWatching", { sessionId: "two" });
  await f.open({ sessionId: "two" });
  assert.equal(new Set(f.openedPaths).size, 3);
});

test("debounces rapid saves and survives real atomic rename-on-save replacements", async (t) => {
  const f = await fixture(t);
  await f.open();
  const filePath = f.openedPaths[0];
  await fs.writeFile(filePath, otherPng);
  await delay(30);
  await fs.writeFile(filePath, png);
  await delay(30);
  await fs.writeFile(filePath, otherPng);
  await delay(70);
  assert.equal(f.sender.updates.length, 0);
  await waitFor(() => f.sender.updates.length === 1);
  assert.equal(f.sender.updates[0].channel, "externalEditor:fileUpdated");
  assert.equal(f.sender.updates[0].payload.sessionId, "texture-1");
  assert.ok(f.sender.updates[0].payload.pngBytes instanceof Uint8Array);
  assert.deepEqual(Buffer.from(f.sender.updates[0].payload.pngBytes), otherPng);

  const replacement = path.join(path.dirname(filePath), "replacement.tmp");
  await fs.writeFile(replacement, png);
  await fs.rename(replacement, filePath);
  await waitFor(() => f.sender.updates.length === 2);
  assert.deepEqual(Buffer.from(f.sender.updates[1].payload.pngBytes), png);
  await fs.writeFile(replacement, otherPng);
  await fs.rename(replacement, filePath);
  await waitFor(() => f.sender.updates.length === 3);
});

test("waits exactly 150 ms after the final matching watcher event", async (t) => {
  const f = await fixture(t);
  let notify;
  t.mock.method(fileSystem, "watch", (_directory, callback) => {
    notify = callback;
    const watcher = new EventEmitter();
    watcher.close = () => {};
    return watcher;
  });
  await f.open();
  await fs.writeFile(f.openedPaths[0], otherPng);
  const reads = t.mock.method(fs, "open");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const name = path.basename(f.openedPaths[0]);
  notify("change", name);
  t.mock.timers.tick(100);
  notify("rename", name);
  t.mock.timers.tick(149);
  assert.equal(reads.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await waitFor(() => f.sender.updates.length === 1);
  assert.equal(reads.mock.callCount(), 1);
});

test("suppresses self-writes for 300 ms and deduplicates unchanged bytes without suppressing later saves", async (t) => {
  const f = await fixture(t);
  await f.open();
  const filePath = f.openedPaths[0];
  await f.invoke("notifySelfWrite", { sessionId: "texture-1" });
  await fs.writeFile(filePath, otherPng);
  await delay(350);
  assert.equal(f.sender.updates.length, 0);
  await fs.writeFile(filePath, otherPng);
  await delay(200);
  assert.equal(f.sender.updates.length, 0);
  await fs.writeFile(filePath, png);
  await waitFor(() => f.sender.updates.length === 1);
  assert.deepEqual(Buffer.from(f.sender.updates[0].payload.pngBytes), png);
  await delay(200);
  assert.equal(f.sender.updates.length, 1);
});

test("retries incomplete PNG saves rather than delivering half-written bytes", async (t) => {
  const f = await fixture(t);
  await f.open();
  const filePath = f.openedPaths[0];
  await fs.writeFile(filePath, otherPng.subarray(0, 40));
  await delay(180);
  assert.equal(f.sender.updates.length, 0);
  await fs.writeFile(filePath, otherPng);
  await waitFor(() => f.sender.updates.length === 1);
  assert.deepEqual(Buffer.from(f.sender.updates[0].payload.pngBytes), otherPng);
});

test("scopes operations to the calling renderer and stops timers, watchers and scratch files", async (t) => {
  const f = await fixture(t);
  const otherSender = createSender();
  await f.open();
  await f.invokeAs(otherSender, "openTexture", { sessionId: "texture-1", fileName: "stone.png", pngBytes: png });
  assert.equal(f.openedPaths.length, 2);
  await fs.writeFile(f.openedPaths[0], otherPng);
  await f.invoke("stopWatching", { sessionId: "texture-1" });
  await assert.rejects(fs.access(f.openedPaths[0]), { code: "ENOENT" });
  await fs.writeFile(f.openedPaths[1], otherPng);
  await waitFor(() => otherSender.updates.length === 1);
  assert.equal(f.sender.updates.length, 0);
  await assert.rejects(f.invoke("notifySelfWrite", { sessionId: "texture-1" }), /not open/);
  await f.invoke("stopWatching");
  await fs.access(f.openedPaths[1]);
  await f.invokeAs(otherSender, "stopWatching", {});
  await assert.rejects(fs.access(f.openedPaths[1]), { code: "ENOENT" });
});

test("cleans up sessions on renderer loss, navigation and application quit", async (t) => {
  const f = await fixture(t);
  await f.open();
  f.sender.emit("did-start-navigation", {}, "https://example.com", false, false);
  await fs.access(f.openedPaths[0]);
  f.sender.emit("did-start-navigation", {}, "https://example.com", false, true);
  await waitFor(() => f.sender.listenerCount("destroyed") === 0);
  await waitForRemoval(f.openedPaths[0]);
  for (const event of ["render-process-gone", "destroyed"]) {
    await f.open();
    const filePath = f.openedPaths.at(-1);
    f.sender.emit(event);
    await waitFor(() => f.sender.listenerCount("did-start-navigation") === 0);
    await waitForRemoval(filePath);
  }
  await f.open();
  let prevented = false;
  f.app.emit("before-quit", { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  await waitFor(() => f.quitCount() > 0);
  await assert.rejects(fs.access(f.openedPaths.at(-1)), { code: "ENOENT" });
});

test("rejects untrusted or invalid requests and cleans up default-app launch failures", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.invokeAs(f.sender, "openTexture", {}, false), /Unauthorized/);
  for (const overrides of [
    { sessionId: "" }, { sessionId: null }, { fileName: "" }, { pngBytes: "png" },
    { pngBytes: new Uint8Array(24) }, { preferredAppPath: "relative.exe" }, { preferredAppPath: null },
  ]) {
    await assert.rejects(f.open(overrides));
  }
  await assert.rejects(f.invoke("stopWatching", null), /session request/);
  await assert.rejects(f.invoke("notifySelfWrite", {}), /session ID/);
  assert.equal(f.openedPaths.length, 0);
  f.setLaunchError("No PNG editor is associated.");
  await assert.rejects(f.open(), /No PNG editor is associated/);
  await assert.rejects(fs.access(f.openedPaths[0]), { code: "ENOENT" });
  f.setLaunchError("");
  await f.open();
});

test("launches a custom executable without a shell and propagates spawn errors", async (t) => {
  const f = await fixture(t);
  const launches = [];
  let fail = false;
  t.mock.method(childProcess, "spawn", (executable, args, options) => {
    launches.push({ executable, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => {
      if (fail) child.emit("error", new Error("Editor executable was not found"));
      else child.emit("spawn");
    });
    return child;
  });
  const executable = path.join(f.directory, "Editor App", "aseprite");
  await f.open({ preferredAppPath: executable });
  assert.equal(f.openedPaths.length, 0);
  assert.equal(launches[0].executable, executable);
  assert.equal(launches[0].args.length, 1);
  assert.equal(launches[0].options.shell, false);
  assert.deepEqual(await fs.readFile(launches[0].args[0]), png);
  await f.invoke("stopWatching");
  fail = true;
  await assert.rejects(f.open({ preferredAppPath: executable }), /executable was not found/);
  await assert.rejects(fs.access(launches[1].args[0]), { code: "ENOENT" });
});

test("stops a session even if its editor is still launching", async (t) => {
  const f = await fixture(t);
  let releaseLaunch;
  t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.unref = () => {};
    releaseLaunch = () => child.emit("spawn");
    return child;
  });
  const opening = f.open({ preferredAppPath: path.join(f.directory, "editor") });
  const rejected = assert.rejects(opening, /session was closed/);
  await waitFor(() => !!releaseLaunch);
  const stopping = f.invoke("stopWatching");
  releaseLaunch();
  await Promise.all([stopping, rejected]);
  const root = path.join(f.directory, "openpack-studio", "external-edit");
  assert.deepEqual(await fs.readdir(root), []);
});

test("logs watcher errors and refuses symlink replacements instead of reading outside the session", async (t) => {
  const f = await fixture(t);
  const errors = [];
  const watchers = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  t.mock.method(fileSystem, "watch", (_directory, callback) => {
    const watcher = new EventEmitter();
    watcher.close = () => {};
    watcher.notify = callback;
    watchers.push(watcher);
    return watcher;
  });
  await f.open();
  watchers[0].emit("error", new Error("Watch failed"));
  assert.match(String(errors[0]), /Watch failed/);
  await f.invoke("stopWatching");
  await f.open();
  const filePath = f.openedPaths.at(-1);
  const outside = path.join(f.directory, "outside.png");
  await fs.writeFile(outside, otherPng);
  await fs.rm(filePath);
  await fs.symlink(outside, filePath);
  watchers[1].notify("rename", path.basename(filePath));
  await waitFor(() => errors.length === 2);
  assert.match(String(errors[1]), /symbolic link/);
  assert.equal(f.sender.updates.length, 0);
  await f.invoke("stopWatching");
  assert.deepEqual(await fs.readFile(outside), otherPng);
});

test("preload forwards scoped methods and unsubscribes update callbacks without exposing IPC events", async () => {
  const calls = [];
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (...args) => { calls.push(args); };
  let api;
  vm.runInNewContext(await fs.readFile(path.join(__dirname, "preload.cjs"), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, exposed) => { api = exposed.externalEditor; } },
      ipcRenderer,
    }),
  });
  const request = { sessionId: "frame-2", fileName: "stone.png", pngBytes: png };
  await api.openTexture(request);
  await api.stopWatching({ sessionId: "frame-2" });
  await api.stopWatching();
  await api.notifySelfWrite({ sessionId: "frame-2" });
  assert.equal(calls[0][0], "externalEditor:openTexture");
  assert.equal(calls[0][1], request);
  assert.equal(calls[1][0], "externalEditor:stopWatching");
  assert.equal(calls[2][0], "externalEditor:stopWatching");
  assert.equal(calls[3][0], "externalEditor:notifySelfWrite");
  const received = [];
  const callback = (...args) => received.push(args);
  const unsubscribe = api.onFileUpdated(callback);
  const update = { sessionId: "frame-2", pngBytes: png };
  ipcRenderer.emit("externalEditor:fileUpdated", { sender: "private" }, update);
  assert.equal(received[0].length, 1);
  assert.equal(received[0][0], update);
  unsubscribe();
  assert.equal(ipcRenderer.listenerCount("externalEditor:fileUpdated"), 0);
  ipcRenderer.emit("externalEditor:fileUpdated", {}, update);
  assert.equal(received.length, 1);
});
