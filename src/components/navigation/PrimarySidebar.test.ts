import { createPinia } from "pinia";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PrimarySidebar from "./PrimarySidebar.vue";
import { usePackStore } from "../../stores/packState";
import { buildPackZip, buildPackMcmeta } from "../../engine/exportEngine";
import { initGrid } from "../../engine/canvasEngine";
import { importResourcePack } from "../../logic/packImporter";
import AssetExplorer from "../explorer/AssetExplorer.vue";

vi.mock("../../engine/exportEngine", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../engine/exportEngine")>(),
  buildPackZip: vi.fn(),
  packIconDataUrlToBlob: vi.fn((dataUrl: string) => new Blob([dataUrl], { type: "image/png" })),
}));
vi.mock("../../logic/packImporter", () => ({ importResourcePack: vi.fn() }));
vi.mock("../../engine/imageLoader", () => ({
  parsePngToGrid: vi.fn(async (_url: string, width: number, height = width) =>
    Array.from({ length: height }, () => Array<null>(width).fill(null))),
}));
enableAutoUnmount(afterEach);
afterAll(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

function mountSidebar() {
  const pinia = createPinia();
  const store = usePackStore(pinia);
  const wrapper = mount(PrimarySidebar, { global: { plugins: [pinia] } });
  return { store, wrapper };
}

describe("PrimarySidebar", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(buildPackZip).mockReset();
    vi.mocked(importResourcePack).mockReset().mockResolvedValue();
    Object.defineProperties(HTMLDialogElement.prototype, {
      showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute("open", ""); } },
      close: { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute("open"); } },
    });
  });

  afterEach(() => {
    usePackStore().$dispose();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("shows settings and opens the resize modal without changing the active texture first", async () => {
    const { store, wrapper } = mountSidebar();
    await wrapper.get('button[aria-label="Settings"]').trigger("click");
    expect(wrapper.get('[role="status"]').text()).toContain("not available yet");
    await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
    expect([store.width, store.height]).toEqual([16, 16]);
    await wrapper.get('input[type="number"]').setValue("32");
    await wrapper.get('form').trigger("submit");
    expect([store.width, store.height]).toEqual([32, 32]);
    expect(wrapper.get('[role="status"]').text()).toContain("32 by 32");
  });

  it("exports cached and live edited textures with the project metadata", async () => {
    const { store, wrapper } = mountSidebar();
    store.packName = "Test Pack";
    store.packDescription = "Test description";
    store.loadTextures(["block/stone.png", "item/diamond_sword.png"]);
    await store.selectItem("block/stone.png");
    store.layers[0].data[0][0] = "#123456";
    store.markItemEdited(store.activeItemId);
    await store.selectItem("item/diamond_sword.png");
    store.layers[0].data[0][0] = "#abcdef";
    store.markItemEdited(store.activeItemId);
    vi.mocked(buildPackZip).mockResolvedValue(new Blob());
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    expect(buildPackZip).not.toHaveBeenCalled();
    expect(wrapper.get('[aria-label="pack.mcmeta preview"]').text()).toBe(
      buildPackMcmeta({ packName: "Test Pack", packFormat: 34, description: "Test description" }),
    );
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(buildPackZip).toHaveBeenCalledWith(
      "Test Pack", store.getEditedItems(), { packFormat: 34 }, "Test description", undefined, undefined,
    );
    expect(wrapper.get('[role="status"]').text()).toContain("download started");
  });

  it("opens the separate icon designer and includes an applied icon in pack export", async () => {
    const { store, wrapper } = mountSidebar();
    await wrapper.get('button[aria-label="Design resource pack icon"]').trigger("click");
    expect(wrapper.find('input[aria-label="Choose icon image"]').exists()).toBe(true);
    expect(wrapper.find('input[aria-label="Icon brightness"]').exists()).toBe(true);
    await wrapper.get('button[aria-label="Close dialog"]').trigger("click");
    store.packIconDataUrl = "data:image/png;base64,AAAA";
    vi.mocked(buildPackZip).mockResolvedValue(new Blob());
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(buildPackZip).toHaveBeenCalledWith(
      store.packName, store.getEditedItems(), { packFormat: store.packFormat }, store.packDescription,
      undefined, expect.objectContaining({ type: "image/png" }),
    );
  });

  it("locks proportions, supports custom dimensions and commits anchored crop/pad as one undo step", async () => {
    const { store, wrapper } = mountSidebar();
    store.layers[0].data[0][0] = "#12345680";
    await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
    const dimensions = wrapper.findAll<HTMLInputElement>('input[type="number"]');
    await dimensions[0].setValue("32");
    expect(dimensions[1].element.value).toBe("32");
    await wrapper.get('[aria-label="Lock proportions"]').trigger("click");
    await dimensions[1].setValue("20");
    await wrapper.get('[aria-label="Anchor bottom-right"]').trigger("click");
    expect(wrapper.get('[aria-label="Anchor bottom-right"]').attributes("aria-pressed")).toBe("true");
    await wrapper.get("form").trigger("submit");
    expect([store.width, store.height]).toEqual([32, 20]);
    expect(store.layers[0].data[4][16]).toBe("#12345680");
    expect(store.layers[0].data[0][0]).toBeNull();
    expect(store.historyStack).toHaveLength(1);
    expect(wrapper.find("dialog").exists()).toBe(false);
    store.undo();
    expect([store.width, store.height]).toEqual([16, 16]);
    expect(store.layers[0].data[0][0]).toBe("#12345680");
    store.redo();
    expect([store.width, store.height]).toEqual([32, 20]);
  });

  it("scales content with nearest neighbors and disables the irrelevant anchor grid", async () => {
    const { store, wrapper } = mountSidebar();
    store.layers[0].data[0][0] = "#123456";
    await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
    await wrapper.get('input[type="number"]').setValue("32");
    await wrapper.get('input[type="checkbox"]').setValue(true);
    expect(wrapper.get("fieldset").attributes("disabled")).toBeDefined();
    await wrapper.get("form").trigger("submit");
    expect(store.layers[0].data[1][1]).toBe("#123456");
    expect(store.layers[0].data[2][2]).toBeNull();
  });

  it("resizes grouped frames from the default-on modal option and refreshes their thumbnails", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      return { canvas: this, clearRect: vi.fn(), fillRect: vi.fn() } as unknown as CanvasRenderingContext2D;
    });
    const pinia = createPinia();
    const store = usePackStore(pinia);
    store.loadTextures(["item/clock_00.png", "item/clock_01.png", "item/clock_02.png"]);
    await store.selectItem("item/clock_00.png");
    const sidebar = mount(PrimarySidebar, { global: { plugins: [pinia] } });
    const explorer = mount(AssetExplorer, { global: { plugins: [pinia] } });
    await explorer.get('input[type="search"]').setValue("clock");
    await explorer.get('button[aria-expanded]').trigger("click");
    await explorer.get('[aria-label="Expand frames of clock.png"]').trigger("click");
    await sidebar.get('button[aria-label="Resize canvas"]').trigger("click");
    const checkbox = sidebar.get<HTMLInputElement>('label input[type="checkbox"]');
    expect(checkbox.element.checked).toBe(true);
    expect(sidebar.text()).toContain("Resize all frames in group (3 frames)");
    await sidebar.get('input[type="number"]').setValue("32");
    await sidebar.get("form").trigger("submit");
    await flushPromises();
    const items = store.categories.flatMap(({ items }) => items);
    expect([store.width, store.height]).toEqual([32, 32]);
    expect(items.every(({ edited }) => edited)).toBe(true);
    expect(items.slice(1).every(({ savedLayers }) =>
      savedLayers?.[0].data.length === 32 && savedLayers[0].data[0].length === 32)).toBe(true);
    const previews = explorer.get('[aria-label="Frames of clock.png"]')
      .findAll('canvas[aria-label^="Preview of clock_"]');
    expect(previews).toHaveLength(3);
    expect(previews.every((preview) => preview.attributes("width") === "28" &&
      preview.attributes("height") === "28")).toBe(true);
  });

  it("warns before a single-frame group resize and leaves neighboring frame dimensions unchanged", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { store, wrapper } = mountSidebar();
    store.loadTextures(["item/compass_00.png", "item/compass_01.png"]);
    await store.selectItem("item/compass_00.png");
    await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
    const group = wrapper.get<HTMLInputElement>('label input[type="checkbox"]');
    await group.setValue(false);
    await wrapper.get('input[type="number"]').setValue("32");
    expect(wrapper.get('[role="note"]').text()).toContain("neighboring frames to share matching dimensions");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    const neighbor = store.categories.flatMap(({ items }) => items)
      .find(({ id }) => id === "item/compass_01.png")!;
    expect([store.width, store.height]).toEqual([32, 32]);
    expect(neighbor.edited).toBe(false);
    expect(neighbor.savedLayers).toBeUndefined();
  });

  it.each(["block/stone.png", "block/lantern.png"])(
    "hides the group resize option for non-grouped texture %s", async (itemId) => {
      const { store, wrapper } = mountSidebar();
      store.loadTextures([itemId]);
      await store.selectItem(itemId);
      await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
      expect(wrapper.text()).not.toContain("Resize all frames in group");
    },
  );

  it("cancels resize with Cancel or Escape and reports invalid dimensions without mutations", async () => {
    const { store, wrapper } = mountSidebar();
    await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
    await wrapper.get('input[type="number"]').setValue("0");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.get('[role="alert"]').text()).toContain("positive integers");
    expect(store.historyStack).toEqual([]);
    await wrapper.get("dialog").trigger("cancel");
    expect(wrapper.find("dialog").exists()).toBe(false);
    await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
    await wrapper.get('input[type="number"]').setValue("64");
    await wrapper.get("dialog").trigger("keydown", { key: "Escape" });
    expect(wrapper.find("dialog").exists()).toBe(false);
    await wrapper.get('button[aria-label="Resize canvas"]').trigger("click");
    const cancel = wrapper.findAll("button").find((button) => button.text() === "Cancel");
    await cancel?.trigger("click");
    expect(wrapper.find("dialog").exists()).toBe(false);
    expect([store.width, store.height]).toEqual([16, 16]);
  });

  it("requires explicit replacement confirmation before creating a new pack", async () => {
    const { store, wrapper } = mountSidebar();
    store.packName = "Old pack";
    store.layers[0].data[0][0] = "#ffffff";
    await wrapper.get('button[aria-label="Create new pack"]').trigger("click");
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
    await wrapper.get("form").trigger("submit");
    expect(store.packName).toBe("Old pack");
    expect(wrapper.get('[role="alert"]').text()).toContain("Confirm replacement");
    await wrapper.get("dialog").get("input").setValue("Fresh pack");
    await wrapper.get("textarea").setValue("New description");
    await wrapper.get('input[type="checkbox"]').setValue(true);
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.find("dialog").exists()).toBe(false);
    expect(store.packName).toBe("Fresh pack");
    expect(store.packDescription).toBe("New description");
    expect(store.packFormat).toBe(34);
    expect(store.categories.length).toBeGreaterThan(0);
    expect(store.layers[0].data[0][0]).toBeNull();
    expect(wrapper.get('[role="status"]').text()).toBe("New pack created.");
  });

  it("requires confirmation and a ZIP before importing a replacement pack", async () => {
    const { store, wrapper } = mountSidebar();
    store.packName = "Keep this";
    await wrapper.get('button[aria-label="Import pack"]').trigger("click");
    expect(wrapper.find("dialog").exists()).toBe(true);
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
    const fileInput = wrapper.get('input[type="file"]').element as HTMLInputElement;
    Object.defineProperty(fileInput, "files", {
      configurable: true,
      value: [new File(["zip"], "pack.zip", { type: "application/zip" })],
    });
    await wrapper.get('input[type="file"]').trigger("change");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.get('[role="alert"]').text()).toContain("Confirm replacement");
    expect(importResourcePack).not.toHaveBeenCalled();
    await wrapper.get('input[type="checkbox"]').setValue(true);
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(importResourcePack).toHaveBeenCalledOnce();
    expect(importResourcePack).toHaveBeenCalledWith(expect.objectContaining({ name: "pack.zip" }));
    expect(wrapper.find("dialog").exists()).toBe(false);
    expect(store.packName).toBe("Keep this");
    expect(wrapper.get('[role="status"]').text()).toContain("Pack imported");
  });

  it("surfaces new-pack storage errors and preserves the existing project when removal fails", async () => {
    const { store, wrapper } = mountSidebar();
    store.packName = "Keep this";
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("Storage blocked"); });
    await wrapper.get('button[aria-label="Create new pack"]').trigger("click");
    await wrapper.get('input[type="checkbox"]').setValue(true);
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("Storage blocked");
    expect(store.packName).toBe("Keep this");
    expect(wrapper.find("dialog").exists()).toBe(true);
  });

  it("blocks repeated exports while pending and surfaces failures", async () => {
    const { wrapper } = mountSidebar();
    let rejectExport!: (error: Error) => void;
    vi.mocked(buildPackZip).mockImplementation(() => new Promise((_resolve, reject) => {
      rejectExport = reject;
    }));
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    const button = wrapper.get('button[type="submit"]');
    await wrapper.get("form").trigger("submit");
    expect(button.attributes("disabled")).toBeDefined();
    await wrapper.get("form").trigger("submit");
    expect(buildPackZip).toHaveBeenCalledOnce();
    rejectExport(new Error("Encoding failed"));
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("Encoding failed");
    expect(button.attributes("disabled")).toBeUndefined();
  });

  it("reports invalid asset paths before attempting a download", async () => {
    const { store, wrapper } = mountSidebar();
    store.loadTextures(["stone.png"]);
    store.markItemEdited("stone.png");
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.get('[role="alert"]').text()).toContain("no saved pixel data");
    expect(buildPackZip).not.toHaveBeenCalled();
  });

  it("updates the preview and export options for modern presets and description changes", async () => {
    const { store, wrapper } = mountSidebar();
    vi.mocked(buildPackZip).mockResolvedValue(new Blob());
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    const dropdown = wrapper.get("select");
    expect(dropdown.element.value).toBe("1.21");
    await dropdown.setValue("1.21.9+");
    await wrapper.get("textarea").setValue("Modern description");
    const options = { minFormat: 65, maxFormat: 69 };
    const expected = buildPackMcmeta({
      packName: store.packName, description: "Modern description", ...options,
    });
    expect(wrapper.get('[aria-label="pack.mcmeta preview"]').text()).toBe(expected);
    expect(wrapper.find('input[type="number"]').exists()).toBe(false);
    await wrapper.get("form").trigger("submit");
    expect(buildPackZip).toHaveBeenCalledWith(
      store.packName, [], options, "Modern description", undefined, undefined,
    );
    expect(wrapper.find("dialog").exists()).toBe(false);
  });

  it("supports legacy overrides and custom cross-version ranges, blocking invalid previews", async () => {
    const { store, wrapper } = mountSidebar();
    store.packFormat = 42;
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    expect(wrapper.get("select").element.value).toBe("custom");
    expect(wrapper.get('[aria-label="pack.mcmeta preview"]').text()).toContain('"pack_format": 42');
    await wrapper.findAll("select")[1].setValue("modern");
    const inputs = wrapper.findAll('input[type="number"]');
    await inputs[1].setValue("64");
    await inputs[2].setValue("69");
    expect(JSON.parse(wrapper.get('[aria-label="pack.mcmeta preview"]').text()).pack).toEqual({
      pack_format: 42, min_format: 64, max_format: 69, description: store.packDescription,
    });
    await inputs[1].setValue("70");
    expect(wrapper.get('[role="alert"]').text()).toContain("greater than maxFormat");
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
    await wrapper.get("form").trigger("submit");
    expect(buildPackZip).not.toHaveBeenCalled();
    await inputs[1].setValue("65");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeUndefined();
  });

  it("cancels export without downloading and retains the project version selection", async () => {
    const { store, wrapper } = mountSidebar();
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    await wrapper.get("select").setValue("1.21.4");
    await wrapper.get("dialog").trigger("cancel");
    expect(buildPackZip).not.toHaveBeenCalled();
    expect(store.exportPresetId).toBe("1.21.4");
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    expect(wrapper.get("select").element.value).toBe("1.21.4");
    expect(wrapper.get('[aria-label="pack.mcmeta preview"]').text()).toContain('"pack_format": 46');
  });

  it("does not persist invalid manual inputs over the last valid format", async () => {
    const { store, wrapper } = mountSidebar();
    await wrapper.get('button[aria-label="Export Pack"]').trigger("click");
    await wrapper.get("select").setValue("custom");
    await wrapper.get('input[type="number"]').setValue("0");
    expect(wrapper.get('[role="alert"]').text()).toContain("positive integers");
    expect(wrapper.get('button[type="submit"]').attributes("disabled")).toBeDefined();
    expect(store.packFormat).toBe(34);
    expect(store.saveProjectLocal()).toBe(true);
    expect(store.loadProjectLocal()).toBe(true);
    expect(store.packFormat).toBe(34);
    await wrapper.get('input[type="number"]').setValue("42");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(store.packFormat).toBe(42);
  });
});
