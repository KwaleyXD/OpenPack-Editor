import { describe, expect, it } from "vitest";
import { DEFAULT_TEXTURE_PATHS } from "./assetManifest";
import {
  resolveTextureCategory,
  sortTextures,
  type AssetCategory,
} from "./textureSorter";

describe("resolveTextureCategory", () => {
  it.each([
    ["textures/block/item_frame.png", "Blocks"],
    ["textures/item/armor_stand.png", "Items"],
    ["textures/entity/chest/normal.png", "Entities"],
    ["textures/gui/sprites/hud/heart/full.png", "GUI"],
    ["textures/models/armor/diamond_layer_1.png", "Entities"],
    ["textures/particle/splash.png", "Particles"],
    ["textures/painting/alban.png", "Paintings"],
    ["textures/environment/clouds.png", "Environment"],
    ["textures/colormap/grass.png", "Colormaps"],
    ["textures/font/ascii.png", "Fonts"],
    ["textures/map/map_background.png", "Maps"],
    ["textures/effect/dither.png", "Effects"],
    ["textures/mob_effect/speed.png", "Mob Effects"],
    ["textures/misc/unknown_pack.png", "Misc"],
    ["textures/palettes/trim_base.png", "Palettes"],
    ["textures/trims/items/diamond.png", "Trims"],
  ] as const)("resolves %s strictly by its path prefix", (path, category) => {
    expect(resolveTextureCategory(path)).toBe(category);
  });

  it("normalizes separators, casing, and optional resource-pack prefixes", () => {
    expect(resolveTextureCategory("assets\\minecraft\\textures\\BLOCK\\stone.png")).toBe("Blocks");
    expect(resolveTextureCategory("/assets/example/textures/item/apple.png")).toBe("Items");
    expect(resolveTextureCategory("./textures/gui/sprites/title.png")).toBe("GUI");
  });

  it("does not use filename keywords for category selection", () => {
    expect(resolveTextureCategory("textures/entity/custom_sword.png")).toBe("Entities");
    expect(resolveTextureCategory("textures/item/item_frame.png")).toBe("Items");
    expect(resolveTextureCategory("textures/block/armor_stand.png")).toBe("Blocks");
  });

  it("falls back deterministically for paths outside the texture roots", () => {
    expect(resolveTextureCategory("models/item/diamond.png")).toBe("Other");
    expect(resolveTextureCategory("")).toBe("Other");
  });
});

describe("bundled vanilla texture coverage", () => {
  it("resolves every manifest entry without throwing or falling through", () => {
    const categories: AssetCategory[] = [];

    expect(() => {
      for (const path of DEFAULT_TEXTURE_PATHS) categories.push(resolveTextureCategory(path));
    }).not.toThrow();
    expect(categories).toHaveLength(DEFAULT_TEXTURE_PATHS.length);
    expect(categories).not.toContain("Other");
  });

  it("preserves every manifest path exactly once while grouping by category", () => {
    const groups = sortTextures(DEFAULT_TEXTURE_PATHS);
    expect(groups.flatMap(({ files }) => files)).toEqual(DEFAULT_TEXTURE_PATHS);
    expect(new Set(groups.map(({ category }) => category)).has("Other")).toBe(false);
  });
});

describe("sortTextures", () => {
  it("groups paths by resolved category while preserving each original path", () => {
    const files = [
      "assets/minecraft/textures/item/diamond_sword.png",
      "block/oak_log.png",
      "textures\\item\\iron_sword.PNG",
      "entity/creeper/creeper.png",
    ];

    expect(sortTextures(files)).toEqual([
      { category: "Items", files: [files[0], files[2]] },
      { category: "Blocks", files: [files[1]] },
      { category: "Entities", files: [files[3]] },
    ]);
  });

  it("returns no groups for an empty asset list and does not mutate its input", () => {
    const files = Object.freeze(["item/iron_sword.png"]);
    expect(sortTextures([])).toEqual([]);
    expect(sortTextures(files)).toEqual([{ category: "Items", files: ["item/iron_sword.png"] }]);
    expect(files).toEqual(["item/iron_sword.png"]);
  });
});
