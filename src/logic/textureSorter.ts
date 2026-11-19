export const ASSET_CATEGORIES = [
  "Blocks",
  "Items",
  "GUI",
  "Entities",
  "Particles",
  "Paintings",
  "Environment",
  "Colormaps",
  "Fonts",
  "Maps",
  "Effects",
  "Mob Effects",
  "Palettes",
  "Trims",
  "Misc",
  "Other",
] as const;

export type AssetCategory = typeof ASSET_CATEGORIES[number];

export interface TextureGroup {
  category: AssetCategory;
  files: string[];
}

const categoryRules: ReadonlyArray<{
  prefix: string;
  category: AssetCategory;
}> = [
  { prefix: "models/armor/", category: "Entities" },
  { prefix: "entity/", category: "Entities" },
  { prefix: "block/", category: "Blocks" },
  { prefix: "item/", category: "Items" },
  { prefix: "gui/", category: "GUI" },
  { prefix: "particle/", category: "Particles" },
  { prefix: "painting/", category: "Paintings" },
  { prefix: "environment/", category: "Environment" },
  { prefix: "colormap/", category: "Colormaps" },
  { prefix: "font/", category: "Fonts" },
  { prefix: "map/", category: "Maps" },
  { prefix: "mob_effect/", category: "Mob Effects" },
  { prefix: "effect/", category: "Effects" },
  { prefix: "palettes/", category: "Palettes" },
  { prefix: "trims/", category: "Trims" },
  { prefix: "misc/", category: "Misc" },
];

function normalizeTexturePath(texturePath: string): string {
  return texturePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .toLowerCase()
    .replace(/^(?:\.\/)+/, "")
    .replace(/^assets\/minecraft\/textures\//, "")
    .replace(/^assets\/[^/]+\/textures\//, "")
    .replace(/^assets\//, "")
    .replace(/^textures\//, "");
}

export function resolveTextureCategory(texturePath: string): AssetCategory {
  const normalizedPath = normalizeTexturePath(texturePath);
  return categoryRules.find(({ prefix }) => normalizedPath.startsWith(prefix))?.category ?? "Other";
}

export function getCategoryId(categoryName: string): string {
  return categoryName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

export function sortTextures(assetPaths: readonly string[]): TextureGroup[] {
  const grouped = new Map<AssetCategory, string[]>();

  for (const assetPath of assetPaths) {
    const category = resolveTextureCategory(assetPath);
    const files = grouped.get(category) ?? [];
    files.push(assetPath);
    grouped.set(category, files);
  }

  return [...grouped].map(([category, files]) => ({ category, files }));
}
