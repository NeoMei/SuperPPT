import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StyleRecipeSchema } from '../src/styles/schemas.js';
import { builtInStyleAssetsRoot, loadBuiltInStyleCatalog, loadStyleCatalog, selectStyleVariant } from '../src/styles/catalog.js';
import { loadRemoteStyleAssets } from '../src/styles/remote-assets.js';
import { compileSlidePrompt } from '../src/styles/prompt-compiler.js';

const htmlIds = ['professional'];
const businessIds = ['business'];
const expectedIds = ['professional', 'business', 'tactile', 'glass', 'ink', 'hand-drawn', 'textbook', 'collage', 'cinematic-tech', 'luxury-photo', 'blueprint', 'fantasy'];
const acceptedSourceFixture = join(process.cwd(), 'tests/fixtures/accepted-style-source');
const legacyRecipeHashes = {
  "tactile": "f35ef03c47a590b52087797d52e33c4d0fa63a204a9904ad849e941830d4efd7",
  "glass": "042470b0f17e2231054757ebc3243cd69509334cd4a311d6c3d91badc7fa70bd",
  "ink": "c79a48614070a1659c514772e06cad0679d6386656c3bbec88e01b3dd9cf60cd"
} as const;
const unrelatedSpec = {
  schemaVersion: 1 as const,
  slideId: '00000000-0000-4000-8000-000000000010',
  title: '季度交付计划',
  role: 'process' as const,
  coreMessage: '验证后再扩展',
  requiredText: ['季度交付计划', '先完成迁移', '再验证服务', '最后逐步扩展'],
  relationships: ['迁移 → 验证 → 扩展'],
  forbidden: [],
  sourceRefs: ['source/original.md'],
};

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

test('bundled catalog exposes the accepted twelve styles in order while preserving the original definitions', async () => {
  const catalog = await loadBuiltInStyleCatalog();
  assert.deepEqual(catalog.styles.map(style => style.id), expectedIds);
  assert.equal(catalog.styles[0]?.id, 'professional');
  assert.equal(catalog.styles[0]?.name, '专业风格');
  assert.equal(catalog.styles[0]?.engine, 'html');
  assert.equal(catalog.styles[1]?.id, 'business');
  for (const style of catalog.styles.slice(2, 5)) {
    assert.equal(hash({ tiers: style.tiers, palettes: style.palettes }), legacyRecipeHashes[style.id as keyof typeof legacyRecipeHashes]);
  }
});

test('skill documentation states the shipped catalog counts', async () => {
  const skill = await readFile('skills/superppt/SKILL.md', 'utf8');
  const dependencies = await readFile('skills/superppt/references/依赖说明.md', 'utf8');
  assert.match(skill, /全部 12 种内置风格/);
  assert.match(skill, /99 个组合、99 张精确预览和 11 张代表图/);
  assert.match(dependencies, /全部 12 个条目/);
});

test('all built-in styles compile every accepted tier and palette without fixture copy', async () => {
  const catalog = await loadBuiltInStyleCatalog();
  for (const style of catalog.styles) {
    assert.deepEqual(style.tiers.map(t => t.level), [1, 2, 3]);
    assert.deepEqual(style.palettes.map(p => p.id), ['cool', 'mid', 'warm']);
    if (!htmlIds.includes(style.id)) {
      assert.equal(style.previews.length, 9);
    }
    for (const level of [1, 2, 3]) for (const paletteId of ['cool', 'mid', 'warm']) {
      const selected = selectStyleVariant(style, { level, paletteId });
      const text = compileSlidePrompt({ spec: unrelatedSpec, style: selected }).text;
      assert.ok(text.includes(unrelatedSpec.requiredText.join('\n')));
      assert.ok(text.includes(unrelatedSpec.relationships.join('\n')));
      assert.ok(text.includes('本页核心信息（仅作为语义指导，不新增画面文字）：' + unrelatedSpec.coreMessage));
      assert.match(text, /内容优先与视觉层级（必须遵守）/);
      assert.doesNotMatch(text, /SuperPPT|10 大精选模板|让内容，自带设计感|用途说明|广告展示页|五组亮点|{{|}}/);
      if (!htmlIds.includes(style.id)) {
        assert.ok(style.previews.some(p => p.level === level && p.paletteId === paletteId));
      }
    }
    assert.throws(() => selectStyleVariant(style, { level: 1, paletteId: 'unknown' }), /palette/);
  }
});

test('accepted recipes compile unrelated copy without leaking showcase advertising fixtures', async () => {
  const catalog = await loadBuiltInStyleCatalog();
  const newStyles = catalog.styles.slice(5);
  assert.equal(newStyles.length, 7);
  for (const recipe of newStyles) {
    const style = selectStyleVariant(recipe, { level: 3, paletteId: 'mid' });
    const text = compileSlidePrompt({ spec: unrelatedSpec, style }).text;
    assert.ok(text.includes(unrelatedSpec.requiredText.join('\n')), recipe.id);
    assert.ok(text.includes(unrelatedSpec.relationships.join('\n')), recipe.id);
    assert.ok(text.includes('本页核心信息（仅作为语义指导，不新增画面文字）：' + unrelatedSpec.coreMessage), recipe.id);
    assert.match(text, /内容优先与视觉层级（必须遵守）/, recipe.id);
    assert.doesNotMatch(text, /SuperPPT|10 大精选模板|让内容，自带设计感|用途说明|广告展示页/, recipe.id);

    const brandedSpec = {
      ...unrelatedSpec,
      title: 'SuperPPT 产品路线',
      requiredText: ['SuperPPT 产品路线', '先完成迁移', '再验证服务'],
    };
    const brandedText = compileSlidePrompt({ spec: brandedSpec, style }).text;
    assert.equal((brandedText.match(/SuperPPT/g) ?? []).length, 1, recipe.id);
    assert.ok(brandedText.includes(brandedSpec.requiredText.join('\n')), recipe.id);
  }
});

test('showcases must reference selectable options and use portable contained paths', () => {
  const base = {
    id: 'example', name: '示例',
    tiers: [{ level: 3, promptTemplate: '{{PALETTE}}\n{{CONTENT_RELATIONSHIPS}}\n{{SLIDE_COPY}}' }],
    palettes: [{ id: 'mid', name: '基准中线', prompt: 'neutral' }],
    previews: [{ level: 3, paletteId: 'mid', path: 'previews/example-3-mid.jpg' }],
    showcase: { level: 3, paletteId: 'mid', path: 'showcases/example.jpg' },
  };
  assert.equal(StyleRecipeSchema.safeParse(base).success, true);
  assert.equal(StyleRecipeSchema.safeParse({ ...base, showcase: { ...base.showcase, level: 2 } }).success, false);
  for (const path of ['/tmp/example.jpg', '../example.jpg', 'showcases/../../example.jpg']) {
    assert.equal(StyleRecipeSchema.safeParse({ ...base, showcase: { ...base.showcase, path } }).success, false, path);
  }
});

test('catalog loading checks the showcase file as well as preview files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'superppt-style-catalog-'));
  try {
    const catalog = {
      catalogVersion: 2, selectionMode: 'single', styles: [{
        id: 'example', name: '示例',
        tiers: [{ level: 3, promptTemplate: '{{PALETTE}}\n{{CONTENT_RELATIONSHIPS}}\n{{SLIDE_COPY}}' }],
        palettes: [{ id: 'mid', name: '基准中线', prompt: 'neutral' }],
        previews: [],
        showcase: { level: 3, paletteId: 'mid', path: 'showcases/example.jpg' },
      }],
    };
    const path = join(directory, 'catalog.json');
    await writeFile(path, JSON.stringify(catalog));
    await assert.rejects(() => loadStyleCatalog(path), /ENOENT/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('legacy assets remain remote and business assets resolve through a registry entry or local JPEG', async () => {
  const catalog = await loadBuiltInStyleCatalog();
  const root = builtInStyleAssetsRoot();
  const remote = await loadRemoteStyleAssets(root);
  for (const style of catalog.styles) {
    for (const asset of [...style.previews, ...(style.showcase ? [style.showcase] : [])]) {
      if (businessIds.includes(style.id) && !remote[asset.path]) {
        const sharp = (await import('sharp')).default;
        const metadata = await sharp(join(root, asset.path)).metadata();
        assert.equal(metadata.format, 'jpeg');
        assert.equal(metadata.width, 1280);
        assert.equal(metadata.height, 720);
        continue;
      }
      assert.ok(remote[asset.path], asset.path);
      assert.match(remote[asset.path]!.url, /^https:\/\//);
      assert.equal(remote[asset.path]!.width * 9, remote[asset.path]!.height * 16);
      await assert.rejects(() => stat(join(root, asset.path)), /ENOENT/);
    }
  }
});

test('accepted-source normalization rejects prompt drift from a portable accepted-source fixture', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'superppt-accepted-source-'));
  try {
    await cp(acceptedSourceFixture, directory, { recursive: true });
    const driftedPrompt = 'prompts/tactile.txt';
    await writeFile(join(directory, driftedPrompt), await readFile(join(directory, driftedPrompt), 'utf8') + '\nDRIFT');
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['scripts/build-style-catalog.mjs', '--normalize-previews', '--accepted-source-dir', directory], { cwd: process.cwd() });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.once('error', reject);
      child.once('exit', code => resolve({ code, stderr }));
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Accepted prompt changed: prompts\/tactile\.txt/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test('business style exposes nine variants and uses the level-three midpoint showcase', async () => {
  const catalog = await loadBuiltInStyleCatalog();
  assert.deepEqual(catalog.styles.slice(0, 2).map(style => [style.id, style.name]), [['professional', '专业风格'], ['business', '商务风格']]);
  assert.equal(catalog.styles.flatMap(style => style.previews).length, 99);
  assert.equal(catalog.styles.filter(style => style.showcase).length, 11);
  for (const style of catalog.styles.slice(1, 2)) {
    assert.deepEqual(style.tiers.map(tier => tier.level), [1, 2, 3]);
    assert.deepEqual(style.palettes.map(palette => palette.id), ['cool', 'mid', 'warm']);
    assert.equal(style.previews.length, 9);
    for (const level of [1, 2, 3]) for (const paletteId of ['cool', 'mid', 'warm']) {
      assert.ok(style.previews.some(preview => preview.level === level && preview.paletteId === paletteId && preview.path === `previews/${style.id}-${level}-${paletteId}.jpg`));
      assert.doesNotThrow(() => selectStyleVariant(style, { level, paletteId }));
    }
    assert.deepEqual(style.showcase, { level: 3, paletteId: 'mid', path: `showcases/${style.id}.jpg` });
  }
});

test('business tier one retains its text-only direction after the shared semantic prompt is compiled', async () => {
  const recipe = (await loadBuiltInStyleCatalog()).styles.find(style => style.id === 'business')!;
  for (const palette of recipe.palettes) {
    const text = compileSlidePrompt({ spec: unrelatedSpec, style: selectStyleVariant(recipe, { level: 1, paletteId: palette.id }) }).text;
    assert.match(text, /正文不使用图标、流程箭头、关系连线或节点/);
    assert.match(text, /风格配方明确采用纯文字时遵循该档位，不强行添加图形/);
    assert.ok(text.includes(unrelatedSpec.requiredText.join('\n')));
  }
});

test('business prompts preserve text-led body layouts, factual data boundaries and literal input without advertising fixtures', async () => {
  const catalog = await loadBuiltInStyleCatalog();
  const styles = catalog.styles.filter(style => businessIds.includes(style.id));
  assert.equal(styles.length, 1);
  for (const recipe of styles) for (const tier of recipe.tiers) {
    const label = `${recipe.id}/${tier.level}`;
    for (const slot of ['{{PALETTE}}', '{{CONTENT_RELATIONSHIPS}}', '{{SLIDE_COPY}}']) {
      assert.equal(tier.promptTemplate.split(slot).length, 2, label + ': ' + slot);
    }
    assert.equal((tier.promptTemplate.match(/{{/g) ?? []).length, 3, label);
    for (const palette of recipe.palettes) {
      const style = selectStyleVariant(recipe, { level: tier.level, paletteId: palette.id });
      const text = compileSlidePrompt({ spec: unrelatedSpec, style }).text;
      assert.match(text, /文字(?:为主|是[^。；\n]*主角|[^。；\n]*核心)|以文字为主/, label);
      assert.match(text, /(?:不|禁止|不得|不要)[^。；\n]*(?:编造|虚构|制造|捏造)[^。；\n]*(?:数据|数字)|(?:不|禁止|不得)[^。；\n]*(?:假数据|假数字)/, label);
      assert.match(text, /(?:没有|无|未提供)[^。；\n]*数据[^。；\n]*(?:不|禁止)|(?:仅|只有)[^。；\n]*(?:提供|输入)[^。；\n]*数据[^。；\n]*(?:图表|KPI|统计图)/, label);
      assert.match(text, /正文[^。；\n]*(?:禁止|不得|不使用|不用|无)[^。；\n]*流光/, label);
      assert.doesNotMatch(text, /SuperPPT|10 大精选模板|让内容，自带设计感|五组亮点|恰好五组|总共12句|用途说明|广告展示页|{{|}}/, label);
      assert.ok(text.includes(unrelatedSpec.requiredText.join('\n')), label);
      assert.ok(text.includes(unrelatedSpec.relationships.join('\n')), label);
      assert.ok(text.includes(palette.prompt), label);
      const branded = compileSlidePrompt({ spec: { ...unrelatedSpec, requiredText: ['SuperPPT 产品路线', '本季度收入增长 18%'] }, style }).text;
      assert.equal((branded.match(/SuperPPT/g) ?? []).length, 1, label);
      assert.ok(branded.includes('本季度收入增长 18%'), label);
    }
  }
});
