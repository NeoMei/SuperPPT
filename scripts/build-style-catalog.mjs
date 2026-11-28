import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

// catalog.json is the canonical checked-in definition. Rebuilding validates
// and formats it; it never substitutes a second collection of styles.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assetRoot = join(repoRoot, "skills/superppt/assets/styles");
const catalogPath = join(assetRoot, "catalog.json");
const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
const provenance = JSON.parse(await readFile(join(assetRoot, "provenance.json"), "utf8"));
const paletteIds = ["cool", "mid", "warm"];
const slots = ["{{PALETTE}}", "{{CONTENT_RELATIONSHIPS}}", "{{SLIDE_COPY}}"];
const htmlStyleIds = ["professional"];
const htmlStyleNames = ["专业风格"];
const businessStyleIds = ["business"];
const businessStyleNames = ["商务风格"];
// These arrays belong exclusively to the original accepted source and its manifest.
const acceptedStyleIds = ["tactile", "glass", "ink", "hand-drawn", "textbook", "collage", "cinematic-tech", "luxury-photo", "blueprint", "fantasy"];
const acceptedStyleNames = ["立体", "玻璃", "水墨", "经典手绘", "教材图解", "创意拼贴", "电影科技", "奢华摄影", "建筑蓝图", "叙事幻想"];
const acceptedManifestStyleIds = ["tactile", "glass", "ink", "01-hand-drawn", "02-textbook", "01-collage", "04-cinematic-tech", "05-luxury-photo", "06-blueprint", "07-fantasy"];
const expectedRecipeTransformations = [
  { operation: "replace", from: "中文 PPT 广告展示页", to: "中文 PPT 页面" },
  { operation: "replace", from: "的 SuperPPT 标题和副标题区", to: "的标题和副标题区" },
  { operation: "replace-section", source: "内容关系", with: "{{CONTENT_RELATIONSHIPS}}" },
  { operation: "replace-paragraph", source: "本轮基准配色", with: "{{PALETTE}}" },
  { operation: "replace-block", source: "逐字使用的完整文案", with: "{{SLIDE_COPY}}" },
  { operation: "remove", source: "用途说明", reason: "fixture-specific usage note" },
];
const args = process.argv.slice(2);
const normalize = args.includes("--normalize-previews");
let sourceRoot;
let acceptedSourceRoot;
let businessSourceRoot;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--normalize-previews") continue;
  if (args[index] === "--design-session-dir" && args[index + 1] && !args[index + 1].startsWith("--")) {
    sourceRoot = resolve(args[++index]);
    continue;
  }
  if (args[index] === "--accepted-source-dir" && args[index + 1] && !args[index + 1].startsWith("--")) {
    acceptedSourceRoot = resolve(args[++index]);
    continue;
  }
  if (args[index] === "--business-source-dir" && args[index + 1] && !args[index + 1].startsWith("--")) {
    businessSourceRoot = resolve(args[++index]);
    continue;
  }
  throw new Error("Unknown or incomplete argument: " + args[index]);
}
assert.equal(normalize, Boolean(sourceRoot || acceptedSourceRoot), "--normalize-previews requires a legacy source directory, and legacy source directories require --normalize-previews");
function assertSafeRelativePath(path, label) {
  assert.ok(typeof path === "string" && path.length > 0, label + ": missing path");
  assert.ok(!path.startsWith("/") && !/^[a-zA-Z]:\//.test(path) && !path.includes("\\"), label + ": path must be portable and relative");
  assert.ok(path.split("/").every((part) => part && part !== "." && part !== ".."), label + ": path must remain contained");
}
function replaceExactlyOnce(value, from, to, label) {
  assert.equal(value.split(from).length, 2, label + ": expected exactly one source phrase");
  return value.replace(from, to);
}
function extractAcceptedRecipe(sourcePrompt, styleId) {
  let promptTemplate = sourcePrompt.trimEnd();
  promptTemplate = replaceExactlyOnce(promptTemplate, "中文 PPT 广告展示页", "中文 PPT 页面", styleId + ": page wording");
  promptTemplate = replaceExactlyOnce(promptTemplate, "的 SuperPPT 标题和副标题区", "的标题和副标题区", styleId + ": title-area wording");
  const paletteMatches = [...promptTemplate.matchAll(/\n\n本轮基准配色：\n([^\n]+)(?=\n\n)/g)];
  assert.equal(paletteMatches.length, 1, styleId + ": expected one palette paragraph");
  const palettePrompt = paletteMatches[0][1];
  const relationshipMatches = promptTemplate.match(/内容关系：[^\n]+/g) ?? [];
  assert.equal(relationshipMatches.length, 1, styleId + ": expected one content relationship section");
  promptTemplate = promptTemplate.replace(/内容关系：[^\n]+/, "内容关系：{{CONTENT_RELATIONSHIPS}}");
  promptTemplate = promptTemplate.replace(/\n\n本轮基准配色：\n[^\n]+(?=\n\n)/, "\n\n本轮基准配色：\n{{PALETTE}}");
  const visibleCopyMatches = promptTemplate.match(/逐字使用的完整文案：\n[\s\S]*?(?=\n\n用途说明：)/g) ?? [];
  assert.equal(visibleCopyMatches.length, 1, styleId + ": expected one visible-copy block");
  promptTemplate = promptTemplate.replace(/逐字使用的完整文案：\n[\s\S]*?(?=\n\n用途说明：)/, "逐字使用的完整文案：\n{{SLIDE_COPY}}");
  const usageMatches = promptTemplate.match(/\n\n用途说明：[^\n]*$/g) ?? [];
  assert.equal(usageMatches.length, 1, styleId + ": expected one fixture usage note");
  promptTemplate = promptTemplate.replace(/\n\n用途说明：[^\n]*$/, "") + "\n";
  return { promptTemplate, palettePrompt };
}
assert.equal(catalog.catalogVersion, 2);
assert.equal(catalog.selectionMode, "single");
assert.deepEqual(catalog.styles.map((style) => style.id), [...htmlStyleIds, ...businessStyleIds, ...acceptedStyleIds]);
assert.deepEqual(catalog.styles.map((style) => style.name), [...htmlStyleNames, ...businessStyleNames, ...acceptedStyleNames]);
assert.equal(new Set(catalog.styles.map((style) => style.id)).size, catalog.styles.length, "Style ids must be unique");
const previews = [];
const showcases = [];
for (const style of catalog.styles) {
  assert.match(style.id, /^[a-z0-9-]+$/);
  assert.ok(typeof style.name === "string" && style.name.trim(), style.id + ": missing name");
  assert.ok(Array.isArray(style.tiers) && style.tiers.length >= 1 && style.tiers.length <= 3);
  assert.ok(style.tiers.every((tier) => [1, 2, 3].includes(tier.level)));
  assert.equal(new Set(style.tiers.map((tier) => tier.level)).size, style.tiers.length);
  assert.ok(Array.isArray(style.palettes) && style.palettes.length > 0);
  assert.equal(new Set(style.palettes.map((palette) => palette.id)).size, style.palettes.length);
  for (const tier of style.tiers) {
    assert.equal(typeof tier.promptTemplate, "string");
    for (const slot of slots) {
      assert.equal(tier.promptTemplate.split(slot).length, 2, style.id + "/" + tier.level + ": exactly one " + slot + " required");
    }
    assert.equal((tier.promptTemplate.match(/{{/g) ?? []).length, 3, "Unexpected template slot");
    assert.ok(!tier.promptTemplate.includes("/Users/"), "Template must be portable");
  }
  for (const palette of style.palettes) {
    assert.match(palette.id, /^[a-z0-9-]+$/);
    assert.ok(typeof palette.name === "string" && palette.name.trim());
    assert.ok(typeof palette.prompt === "string" && palette.prompt.trim());
    assert.ok(!palette.prompt.includes("{{"), "Palette must not contain unresolved slots");
    if (paletteIds.includes(palette.id)) {
      assert.equal(palette.name, { cool: "偏冷", mid: "基准中线", warm: "偏暖" }[palette.id]);
    }
  }
  const seen = new Set();
  for (const preview of style.previews) {
    assert.ok(style.tiers.some((tier) => tier.level === preview.level));
    assert.ok(style.palettes.some((palette) => palette.id === preview.paletteId));
    const key = style.id + "-" + preview.level + "-" + preview.paletteId;
    assert.ok(!seen.has(key), "Duplicate preview: " + key);
    seen.add(key);
    assertSafeRelativePath(preview.path, "Preview " + key);
    assert.equal(preview.path, "previews/" + key + ".jpg", "Preview paths must be portable and combination-specific");
    previews.push({ ...preview, styleId: style.id });
  }
  assert.deepEqual(style.tiers.map(tier => tier.level), [1, 2, 3], style.id + ": complete tiers");
  assert.deepEqual(style.palettes.map(palette => palette.id), paletteIds, style.id + ": complete palettes");
  if (htmlStyleIds.includes(style.id)) {
    assert.equal(style.engine, "html", style.id + ": html engine required");
    assert.equal(style.previews.length, 0, style.id + ": html style uses live SVG previews, no bundled raster previews");
    assert.equal(style.showcase, undefined, style.id + ": html style has no raster showcase");
    continue;
  }
  assert.equal(style.previews.length, 9, style.id + ": nine exact previews required");
  assert.ok(style.showcase, style.id + ": missing showcase");
  assert.ok(style.tiers.some((tier) => tier.level === style.showcase.level), style.id + ": showcase tier unavailable");
  assert.ok(style.palettes.some((palette) => palette.id === style.showcase.paletteId), style.id + ": showcase palette unavailable");
  assertSafeRelativePath(style.showcase.path, "Showcase " + style.id);
  assert.equal(style.showcase.path, "showcases/" + style.id + ".jpg");
  showcases.push({ ...style.showcase, styleId: style.id });
  if (businessStyleIds.includes(style.id)) {
    assert.deepEqual(style.tiers.map((tier) => tier.level), [1, 2, 3], style.id + ": business tiers");
    assert.deepEqual(style.palettes.map((palette) => palette.id), paletteIds, style.id + ": business palettes");
    assert.equal(style.previews.length, 9, style.id + ": business previews");
    assert.equal(style.showcase.level, 3, style.id + ": business showcase tier");
    assert.equal(style.showcase.paletteId, "mid", style.id + ": business showcase palette");
  }
}
assert.equal(catalog.styles.reduce((sum, style) => sum + style.tiers.length * style.palettes.length, 0), 108, "Expected 108 selectable combinations");
assert.equal(previews.length, 99, "Expected 99 previews");
assert.equal(showcases.length, 11, "Expected 11 showcases");
assert.ok(["business-layout-v1", "business-layout-v2"].includes(provenance.businessSource.id), "Unknown business source id");
assert.equal(provenance.businessSource.manifest, "manifest.json");
assert.match(provenance.businessSource.manifestSha256, /^[0-9a-f]{64}$/);
function validateBusinessAssetSource(asset, source) {
  const key = asset.styleId + "-" + asset.level + "-" + asset.paletteId;
  assert.equal(source.acceptedSourceId, provenance.businessSource.id, "Business source id: " + asset.path);
  assert.equal(source.sourceImage, "images/" + key + ".png", "Business source image: " + asset.path);
  assert.equal(source.sourcePrompt, "prompts/" + key + ".txt", "Business source prompt: " + asset.path);
  assert.match(source.sourceImageSha256, /^[0-9a-f]{64}$/, "Business source image hash: " + asset.path);
  assert.match(source.sourcePromptSha256, /^[0-9a-f]{64}$/, "Business source prompt hash: " + asset.path);
}
assert.equal(provenance.previews.length, previews.length, "Provenance must cover precisely the active previews");
const sources = new Map(provenance.previews.map((item) => [item.path, item]));
assert.equal(sources.size, previews.length, "Duplicate preview provenance");
for (const preview of previews) {
  const source = sources.get(preview.path);
  assert.ok(source, "Missing provenance: " + preview.path);
  assert.equal(source.styleId, preview.styleId);
  assert.equal(source.level, preview.level);
  assert.equal(source.paletteId, preview.paletteId);
  assertSafeRelativePath(source.sourceImage, "Preview source " + preview.path);
  if (businessStyleIds.includes(preview.styleId)) {
    validateBusinessAssetSource(preview, source);
  } else if (source.acceptedSourceId === provenance.variantSource.id) {
    assert.match(source.sourceImage, /^images\/[a-z0-9-]+\.png$/);
    assertSafeRelativePath(source.sourcePrompt, "Variant prompt");
    assert.match(source.sourcePromptSha256, /^[0-9a-f]{64}$/);
  } else if (source.acceptedSourceId) {
    assert.equal(source.acceptedSourceId, provenance.acceptedSource.id);
    assert.match(source.sourceImage, /^images\/[a-z0-9-]+\.png$/);
  } else {
    assert.match(source.sourceImage, /^design-system-round\d+\/[a-z0-9-]+\.png$/);
  }
  assert.match(source.sourceImageSha256, /^[0-9a-f]{64}$/);
}

assert.equal(provenance.acceptedSource.id, "ten-style-showcase-v1");
assertSafeRelativePath(provenance.acceptedSource.manifest, "Accepted manifest");
assert.match(provenance.acceptedSource.manifestSha256, /^[0-9a-f]{64}$/);
assert.equal(provenance.showcases.length, showcases.length, "Provenance must cover precisely the accepted showcases");
const showcaseSources = new Map(provenance.showcases.map((item) => [item.path, item]));
assert.equal(showcaseSources.size, showcases.length, "Duplicate showcase provenance");
for (const showcase of showcases) {
  const source = showcaseSources.get(showcase.path);
  assert.ok(source, "Missing showcase provenance: " + showcase.path);
  assert.equal(source.styleId, showcase.styleId);
  assert.equal(source.level, showcase.level);
  assert.equal(source.paletteId, showcase.paletteId);
  if (businessStyleIds.includes(showcase.styleId)) {
    validateBusinessAssetSource(showcase, source);
    const previewSource = sources.get("previews/" + showcase.styleId + "-3-mid.jpg");
    assert.equal(source.sourceImageSha256, previewSource.sourceImageSha256, "Business showcase image differs from preview");
    assert.equal(source.sourcePromptSha256, previewSource.sourcePromptSha256, "Business showcase prompt differs from preview");
  } else {
    assert.equal(source.acceptedSourceId, provenance.acceptedSource.id);
  }
  assertSafeRelativePath(source.sourceImage, "Showcase source image " + showcase.path);
  assertSafeRelativePath(source.sourcePrompt, "Showcase source prompt " + showcase.path);
  assert.match(source.sourceImage, /^images\/[a-z0-9-]+\.png$/);
  assert.match(source.sourcePrompt, /^prompts\/[a-z0-9-]+\.txt$/);
  assert.match(source.sourceImageSha256, /^[0-9a-f]{64}$/);
  assert.match(source.sourcePromptSha256, /^[0-9a-f]{64}$/);
}
const newStyleIds = acceptedStyleIds.slice(3);
assert.deepEqual(provenance.recipes.map((recipe) => recipe.styleId), newStyleIds);
for (const recipe of provenance.recipes) {
  assertSafeRelativePath(recipe.sourcePrompt, "Recipe source " + recipe.styleId);
  assert.match(recipe.sourcePromptSha256, /^[0-9a-f]{64}$/);
  assert.match(recipe.promptTemplateSha256, /^[0-9a-f]{64}$/);
  assert.match(recipe.palettePromptSha256, /^[0-9a-f]{64}$/);
  const style = catalog.styles.find((candidate) => candidate.id === recipe.styleId);
  assert.ok(style, "Recipe style missing: " + recipe.styleId);
  assert.equal(createHash("sha256").update(style.tiers.find(tier => tier.level === 3).promptTemplate).digest("hex"), recipe.promptTemplateSha256, recipe.styleId + ": prompt template changed");
  assert.equal(createHash("sha256").update(style.palettes.find(palette => palette.id === "mid").prompt).digest("hex"), recipe.palettePromptSha256, recipe.styleId + ": palette prompt changed");
}
assert.deepEqual(provenance.recipeTransformations, expectedRecipeTransformations, "Recipe transformation contract changed");
assert.equal(provenance.variantSource.id, "ten-styles-ninety-variants-r1");
assert.match(provenance.variantSource.manifestSha256, /^[0-9a-f]{64}$/);
assert.deepEqual(provenance.variantRecipes.tiers.map(r => r.styleId + "/" + r.level).sort(), newStyleIds.flatMap(id => [id + "/1", id + "/2"]).sort());
assert.deepEqual(provenance.variantRecipes.palettes.map(r => r.styleId + "/" + r.paletteId).sort(), newStyleIds.flatMap(id => [id + "/cool", id + "/warm"]).sort());
for (const recipe of provenance.variantRecipes.tiers) {
  const tier = catalog.styles.find(s => s.id === recipe.styleId).tiers.find(t => t.level === recipe.level);
  assertSafeRelativePath(recipe.sourcePrompt, "Variant recipe prompt");
  assert.match(recipe.sourcePromptSha256, /^[0-9a-f]{64}$/);
  assert.equal(createHash("sha256").update(tier.promptTemplate).digest("hex"), recipe.promptTemplateSha256, "Variant tier changed");
}
for (const recipe of provenance.variantRecipes.palettes) {
  const palette = catalog.styles.find(s => s.id === recipe.styleId).palettes.find(p => p.id === recipe.paletteId);
  assert.equal(createHash("sha256").update(palette.prompt).digest("hex"), recipe.promptSha256, "Variant palette changed");
}


// Business recipes are independent of the seven extracted legacy recipes.
const businessStyles = catalog.styles.filter((style) => businessStyleIds.includes(style.id));
const businessTierKeys = businessStyles.flatMap((style) => style.tiers.map((tier) => style.id + "/" + tier.level)).sort();
const businessPaletteKeys = businessStyles.flatMap((style) => style.palettes.map((palette) => style.id + "/" + palette.id)).sort();
assert.deepEqual(provenance.businessRecipes.tiers.map((recipe) => recipe.styleId + "/" + recipe.level).sort(), businessTierKeys, "Business tier recipe coverage");
assert.deepEqual(provenance.businessRecipes.palettes.map((recipe) => recipe.styleId + "/" + recipe.paletteId).sort(), businessPaletteKeys, "Business palette recipe coverage");
for (const recipe of provenance.businessRecipes.tiers) {
  const tier = businessStyles.find((style) => style.id === recipe.styleId).tiers.find((tier) => tier.level === recipe.level);
  assert.equal(createHash("sha256").update(tier.promptTemplate).digest("hex"), recipe.promptTemplateSha256, "Business prompt template changed: " + recipe.styleId + "/" + recipe.level);
}
for (const recipe of provenance.businessRecipes.palettes) {
  const palette = businessStyles.find((style) => style.id === recipe.styleId).palettes.find((palette) => palette.id === recipe.paletteId);
  assert.equal(createHash("sha256").update(palette.prompt).digest("hex"), recipe.palettePromptSha256, "Business palette prompt changed: " + recipe.styleId + "/" + recipe.paletteId);
}

// Read-only source verification. JPEG production is owned by the business asset workflow.
if (businessSourceRoot) {
  const manifestBytes = await readFile(join(businessSourceRoot, provenance.businessSource.manifest));
  assert.equal(createHash("sha256").update(manifestBytes).digest("hex"), provenance.businessSource.manifestSha256, "Business manifest changed");
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.id, provenance.businessSource.id, "Business manifest id changed");
  const variantKey = (variant) => variant.styleId + "/" + variant.level + "/" + variant.paletteId;
  const expectedVariants = previews.filter((preview) => businessStyleIds.includes(preview.styleId));
  assert.deepEqual(manifest.variants.map(variantKey).sort(), expectedVariants.map(variantKey).sort(), "Business manifest variant coverage");
  const manifestVariants = new Map(manifest.variants.map((variant) => [variantKey(variant), variant]));
  for (const asset of [...expectedVariants, ...showcases.filter((showcase) => businessStyleIds.includes(showcase.styleId))]) {
    const source = sources.get(asset.path) ?? showcaseSources.get(asset.path);
    const variant = manifestVariants.get(variantKey(asset));
    assert.equal(variant.image, source.sourceImage, "Business image mapping changed: " + asset.path);
    assert.equal(variant.sha256, source.sourceImageSha256, "Business image hash mapping changed: " + asset.path);
    assert.equal(variant.prompt, source.sourcePrompt, "Business prompt mapping changed: " + asset.path);
    assert.equal(variant.promptSha256, source.sourcePromptSha256, "Business prompt hash mapping changed: " + asset.path);
    const promptBytes = await readFile(join(businessSourceRoot, source.sourcePrompt));
    assert.equal(createHash("sha256").update(promptBytes).digest("hex"), source.sourcePromptSha256, "Business prompt changed: " + source.sourcePrompt);
    const imageBytes = await readFile(join(businessSourceRoot, source.sourceImage));
    assert.equal(createHash("sha256").update(imageBytes).digest("hex"), source.sourceImageSha256, "Business image changed: " + source.sourceImage);
    const metadata = await sharp(imageBytes).metadata();
    assert.equal(metadata.format, "png", "Business source must be PNG: " + source.sourceImage);
    assert.ok(Math.abs(metadata.width / metadata.height - 16 / 9) < 0.001, "Business source must be 16:9: " + source.sourceImage);
  }
}

if (normalize) {
  await mkdir(join(assetRoot, "previews"), { recursive: true });
  await mkdir(join(assetRoot, "showcases"), { recursive: true });
  async function normalizeAsset(target, source, root) {
    const bytes = await readFile(join(root, source.sourceImage));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), source.sourceImageSha256, "Source changed: " + source.sourceImage);
    const metadata = await sharp(bytes).metadata();
    assert.ok(Math.abs(metadata.width / metadata.height - 16 / 9) < 0.001, "Refuse to crop a non-16:9 source");
    await sharp(bytes)
      .resize(1280, 720, { fit: "fill" })
      .jpeg({ quality: 85, chromaSubsampling: "4:4:4", mozjpeg: true })
      .toFile(join(assetRoot, target.path));
  }
  if (sourceRoot) {
    for (const preview of previews) {
      const source = sources.get(preview.path);
      if (!source.acceptedSourceId) await normalizeAsset(preview, source, sourceRoot);
    }
  }
  if (acceptedSourceRoot) {
    const manifestBytes = await readFile(join(acceptedSourceRoot, provenance.acceptedSource.manifest));
    assert.equal(createHash("sha256").update(manifestBytes).digest("hex"), provenance.acceptedSource.manifestSha256, "Accepted manifest changed");
    const manifest = JSON.parse(manifestBytes);
    assert.deepEqual(manifest.styles.map((style) => style.id), acceptedManifestStyleIds, "Accepted manifest style roster changed");
    const manifestStyles = new Map(manifest.styles.map((style) => [style.id, style]));
    for (let index = 0; index < acceptedStyleIds.length; index += 1) {
      const styleId = acceptedStyleIds[index];
      const source = showcaseSources.get("showcases/" + styleId + ".jpg");
      const manifestStyle = manifestStyles.get(acceptedManifestStyleIds[index]);
      assert.ok(manifestStyle, "Accepted manifest mapping missing: " + styleId);
      assert.equal(manifestStyle.name, acceptedStyleNames[index], "Accepted manifest name changed: " + styleId);
      assert.equal(source.sourceImage, manifestStyle.image, "Showcase image mapping changed: " + styleId);
      assert.equal(source.sourceImageSha256, manifestStyle.sha256, "Showcase image hash mapping changed: " + styleId);
      assert.equal(source.sourcePrompt, manifestStyle.prompt, "Showcase prompt mapping changed: " + styleId);
      const promptBytes = await readFile(join(acceptedSourceRoot, source.sourcePrompt));
      assert.equal(createHash("sha256").update(promptBytes).digest("hex"), source.sourcePromptSha256, "Accepted prompt changed: " + source.sourcePrompt);
      const recipe = provenance.recipes.find((candidate) => candidate.styleId === styleId);
      if (recipe) {
        assert.equal(recipe.sourcePrompt, manifestStyle.prompt, "Recipe prompt mapping changed: " + styleId);
        assert.equal(recipe.sourcePromptSha256, source.sourcePromptSha256, "Recipe prompt hash mapping changed: " + styleId);
        const extracted = extractAcceptedRecipe(promptBytes.toString("utf8"), styleId);
        const catalogStyle = catalog.styles.find((candidate) => candidate.id === styleId);
        assert.equal(extracted.promptTemplate, catalogStyle.tiers.find(tier => tier.level === 3).promptTemplate, "Recipe extraction changed: " + styleId);
        assert.equal(extracted.palettePrompt, catalogStyle.palettes.find(palette => palette.id === "mid").prompt, "Palette extraction changed: " + styleId);
      }
    }
    for (const preview of previews) {
      const source = sources.get(preview.path);
      if (source.acceptedSourceId === provenance.acceptedSource.id) {
        const showcaseSource = showcaseSources.get("showcases/" + preview.styleId + ".jpg");
        assert.equal(source.sourceImage, showcaseSource.sourceImage, "Preview source mapping changed: " + preview.path);
        assert.equal(source.sourceImageSha256, showcaseSource.sourceImageSha256, "Preview source hash mapping changed: " + preview.path);
        await normalizeAsset(preview, source, acceptedSourceRoot);
      }
    }
    for (const showcase of showcases) {
      const source = showcaseSources.get(showcase.path);
      if (source.acceptedSourceId === provenance.acceptedSource.id) await normalizeAsset(showcase, source, acceptedSourceRoot);
    }
  }
}

let remoteAssets = {};
try {
  const registry = JSON.parse(await readFile(join(assetRoot, "remote-assets.json"), "utf8"));
  assert.equal(registry.version, 1, "Unsupported remote registry version");
  assert.ok(registry.assets && typeof registry.assets === "object" && !Array.isArray(registry.assets));
  remoteAssets = registry.assets;
  for (const [key, asset] of Object.entries(remoteAssets)) {
    assert.match(key, /^(previews|showcases)\/[a-z0-9-]+\.(jpg|jpeg|png)$/);
    const url = new URL(asset.url);
    assert.ok(url.protocol === "https:" && !url.username && !url.password && !url.hash, key + ": unsafe remote URL");
    assert.match(asset.sha256, /^[a-f0-9]{64}$/);
    for (const field of ["bytes", "width", "height"]) assert.ok(Number.isSafeInteger(asset[field]) && asset[field] > 0, key + ": invalid " + field);
    assert.equal(asset.width * 9, asset.height * 16, key + ": expected 16:9");
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
let totalBytes = 0;
let remoteCount = 0;
let localCount = 0;
for (const asset of [...previews, ...showcases]) {
  if (Object.hasOwn(remoteAssets, asset.path)) {
    const source = sources.get(asset.path);
    if (source?.acceptedSourceId === provenance.variantSource.id) {
      assert.equal(remoteAssets[asset.path].sha256, source.sourceImageSha256, "Hosted variant differs from accepted image: " + asset.path);
    }
    remoteCount += 1;
    continue;
  }
  localCount += 1;
  const path = join(assetRoot, asset.path);
  const metadata = await sharp(path).metadata();
  assert.equal(metadata.format, "jpeg", asset.path);
  assert.equal(metadata.width, 1280, asset.path);
  assert.equal(metadata.height, 720, asset.path);
  const bytes = (await stat(path)).size;
  assert.ok(bytes <= 500_000, "Asset exceeds 500 KB: " + asset.path);
  totalBytes += bytes;
}
const serialized = JSON.stringify(catalog, null, 2) + "\n";
// A standalone business-source check must not rewrite the catalog being audited.
if ((!businessSourceRoot || normalize) && await readFile(catalogPath, "utf8") !== serialized) await writeFile(catalogPath, serialized);
const tierCount = catalog.styles.reduce((sum, style) => sum + style.tiers.length, 0);
const paletteCount = catalog.styles.reduce((sum, style) => sum + style.palettes.length, 0);
console.log("Validated catalog v2: " + catalog.styles.length + " styles, " + tierCount + " tiers, " + paletteCount + " palettes, " + previews.length + " previews and " + showcases.length + " showcases (" + remoteCount + " remote references, " + localCount + " local JPEGs, " + totalBytes + " bundled image bytes). Missing previews do not disable combinations.");
