import { createPinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePackStore } from "../../stores/packState";
import ExternalEditorControls from "./ExternalEditorControls.vue";

vi.mock("../../engine/imageLoader", () => ({
  parsePngToGrid: vi.fn(async (_url: string, width: number, height = width) =>
    Array.from({ length: height }, () => Array<null>(width).fill(null))),
}));

describe("ExternalEditorControls", () => {
  const mounted: Array<{
    wrapper: ReturnType<typeof mount<typeof ExternalEditorControls>>;
    store: ReturnType<typeof usePackStore>;
  }> = [];

  function mountControls() {
    const pinia = createPinia();
    const store = usePackStore(pinia);
    const wrapper = mount(ExternalEditorControls, { global: { plugins: [pinia] } });
    mounted.push({ store, wrapper });
    return { store, wrapper };
  }

  async function selectedControls(path = "block/stone.png") {
    const result = mountControls();
    result.store.loadTextures([path, "block/dirt.png"]);
    await result.store.selectItem(path);
    return result;
  }

  function watchCurrent(store: ReturnType<typeof usePackStore>) {
    store.externalEditor.activeSession = {
      sessionId: "session-1", textureId: store.activeItemId,
      frameIndex: store.activeFrameIndex, fileName: "external-frame.png",
    };
    store.externalEditor.isWatching = true;
  }

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    window.electronAPI = {
      liveSync: {
        selectFolder: vi.fn(async () => ({ canceled: true })),
        verifyFolder: vi.fn(async () => true),
        writeFile: vi.fn(async () => {}),
        deleteFile: vi.fn(async () => {}),
      },
      externalEditor: {
        openTexture: vi.fn(async () => {}),
        stopWatching: vi.fn(async () => {}),
        notifySelfWrite: vi.fn(async () => {}),
        onFileUpdated: vi.fn(() => () => {}),
      },
    };
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute("open", ""); } },
      close: { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute("open"); } },
    });
  });

  afterEach(() => {
    mounted.splice(0).forEach(({ wrapper, store }) => { wrapper.unmount(); store.$dispose(); });
    delete window.electronAPI;
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
    localStorage.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("hides desktop-only actions in the browser", () => {
    delete window.electronAPI;
    const { wrapper } = mountControls();
    expect(wrapper.find('section[aria-label="External editor"]').exists()).toBe(false);
    expect(wrapper.find("button").exists()).toBe(false);
  });

  it("requires a loaded selection before opening the external editor", async () => {
    const { store, wrapper } = mountControls();
    const open = wrapper.get("button");
    expect(open.attributes("disabled")).toBeDefined();
    store.loadTextures(["block/stone.png"]);
    await store.selectItem("block/stone.png");
    expect(open.attributes("disabled")).toBeUndefined();
    store.pendingItemId = "block/dirt.png";
    await wrapper.vm.$nextTick();
    expect(open.attributes("disabled")).toBeDefined();
  });

  it("opens the current frame, announces saves briefly and stops watching", async () => {
    const { store, wrapper } = await selectedControls();
    const open = vi.spyOn(store, "openInExternalEditor").mockImplementation(async () => {
      watchCurrent(store);
      return true;
    });
    const stop = vi.spyOn(store, "stopExternalEditorSession");
    await wrapper.get("button").trigger("click");
    await flushPromises();
    expect(open).toHaveBeenCalledOnce();
    expect(wrapper.get('[role="status"]').text()).toContain("Watching in external editor (Ctrl+S to reload)");
    expect(wrapper.text()).toContain("external-frame.png");

    store.externalEditor.lastReloadedAt = Date.now();
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("Reloaded external PNG. Undo with Ctrl+Z.");
    await vi.advanceTimersByTimeAsync(2499);
    expect(wrapper.text()).toContain("Reloaded external PNG.");
    await vi.advanceTimersByTimeAsync(1);
    expect(wrapper.text()).not.toContain("Reloaded external PNG.");

    await wrapper.findAll("button").find((button) => button.text() === "Stop Watching")!.trigger("click");
    await flushPromises();
    expect(stop).toHaveBeenCalledOnce();
    expect(store.externalEditor.activeSession).toBeNull();
    expect(wrapper.text()).not.toContain("Ctrl+S to reload");
    expect(wrapper.get('[role="status"]').text()).toBe("Stopped watching the external editor.");
  });

  it("edits the saved application path, supports cancellation and restores the OS default", async () => {
    const { store, wrapper } = await selectedControls();
    const configure = wrapper.get('button[aria-label="Configure external editor"]');
    await configure.trigger("click");
    await wrapper.get('dialog input[type="text"]').setValue("  C:\\Tools\\aseprite.exe  ");
    await wrapper.get("dialog form").trigger("submit");
    expect(store.externalEditor.preferredAppPath).toBe("C:\\Tools\\aseprite.exe");
    expect(wrapper.find("dialog").exists()).toBe(false);
    expect(wrapper.text()).toContain("App: aseprite.exe");

    await configure.trigger("click");
    expect(wrapper.get<HTMLInputElement>('dialog input[type="text"]').element.value).toBe("C:\\Tools\\aseprite.exe");
    await wrapper.get('dialog input[type="text"]').setValue("/different/app");
    await wrapper.get("dialog").findAll("button").find((button) => button.text() === "Cancel")!.trigger("click");
    expect(store.externalEditor.preferredAppPath).toBe("C:\\Tools\\aseprite.exe");

    await configure.trigger("click");
    await wrapper.get("dialog").findAll("button").find((button) => button.text() === "Use OS Default")!.trigger("click");
    expect(store.externalEditor.preferredAppPath).toBeNull();
    expect(wrapper.text()).toContain("App: OS default PNG app");
  });

  it.each(["texture", "frame"])("stops a session immediately when the selected %s changes", async (selection) => {
    const { store, wrapper } = await selectedControls("block/lantern.png");
    watchCurrent(store);
    const stop = vi.spyOn(store, "stopExternalEditorSession");
    if (selection === "texture") await store.selectItem("block/dirt.png");
    else store.selectFrame(1);
    expect(stop).toHaveBeenCalledOnce();
    expect(store.externalEditor.activeSession).toBeNull();
    await flushPromises();
    expect(wrapper.text()).toContain("Stopped watching because the selected texture or frame changed.");
    expect(wrapper.text()).not.toContain("Ctrl+S to reload");
  });

  it("cancels a pending open on selection changes and disables duplicate launches", async () => {
    const { store, wrapper } = await selectedControls();
    let finish!: (result: boolean) => void;
    const open = vi.spyOn(store, "openInExternalEditor").mockImplementation(() =>
      new Promise<boolean>((resolve) => { finish = resolve; }));
    const stop = vi.spyOn(store, "stopExternalEditorSession");
    await wrapper.get("button").trigger("click");
    expect(wrapper.get("button").attributes("disabled")).toBeDefined();
    expect(wrapper.get("button").attributes("aria-busy")).toBe("true");
    expect(wrapper.get('button[aria-label="Configure external editor"]').attributes("disabled")).toBeDefined();
    await store.selectItem("block/dirt.png");
    expect(stop).toHaveBeenCalled();
    finish(false);
    await flushPromises();
    expect(open).toHaveBeenCalledOnce();
    expect(wrapper.get("button").attributes("disabled")).toBeUndefined();
    expect(wrapper.text()).toContain("selected texture or frame changed");
  });

  it("shows launch errors and releases the pending button state", async () => {
    const { store, wrapper } = await selectedControls();
    vi.spyOn(store, "openInExternalEditor").mockImplementation(async () => {
      store.externalEditor.lastError = "External editing failed: executable not found.";
      return false;
    });
    await wrapper.get("button").trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("executable not found");
    expect(wrapper.get("button").attributes("disabled")).toBeUndefined();
    expect(wrapper.get("button").attributes("aria-busy")).toBe("false");
  });

  it("stops the current session when its controls unmount", async () => {
    const { store, wrapper } = await selectedControls();
    watchCurrent(store);
    const stop = vi.spyOn(store, "stopExternalEditorSession");
    wrapper.unmount();
    expect(stop).toHaveBeenCalledOnce();
    expect(store.externalEditor.activeSession).toBeNull();
  });
});
