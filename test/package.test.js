import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = file => fs.readFile(path.join(root, file), 'utf8')

test('bundle manifest exports runtime, locale, icon and documented compatibility', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.name, 'dsh-session-project-docs')
  assert.equal(manifest.version, '0.1.1')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.2')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  for (const required of ['index.js', 'src', 'cordis.patch.yml', 'locale', 'icon.svg', 'docs', 'README.md', 'LICENSE']) {
    assert.equal(manifest.files.includes(required), true, `files must include ${required}`)
  }
  for (const entry of manifest.files) {
    await fs.access(path.join(root, entry))
  }
  assert.equal(manifest.scripts.test, 'node --test test/*.test.js')
  assert.equal(manifest.repository.url, 'git+https://github.com/n0b0just1n-oss/dsh-session-project-docs.git')
})

test('patch inserts one valid plugin row with a unique id', async () => {
  const patch = await read('cordis.patch.yml')
  assert.match(patch, /^- insert:/u)
  assert.match(patch, /id: project-docs/u)
  assert.match(patch, /name: dsh-session-project-docs/u)
  assert.equal((patch.match(/^\s+- id:/gmu) ?? []).length, 1)
})

test('localized Plugin Manager metadata is complete and describes the actual limitations', async () => {
  for (const locale of ['zh', 'en']) {
    const metadata = JSON.parse(await read(`locale/${locale}.json`)).meta
    assert.equal(typeof metadata.title, 'string')
    assert.equal(metadata.title.length > 0, true)
    assert.equal(metadata.description.length > 80, true)
    assert.equal('detail' in metadata, false)
  }
  const zh = JSON.parse(await read('locale/zh.json')).meta
  assert.match(zh.title, /项目知识文档/u)
  assert.match(zh.description, /额外调用模型一次/u)
  assert.match(zh.description, /不直接上传 ima/u)
  const en = JSON.parse(await read('locale/en.json')).meta
  assert.match(en.description, /extra model request/u)
  assert.match(en.description, /does not upload to ima/u)
})

test('icon is original self-contained SVG geometry of the expected size', async () => {
  const svg = await read('icon.svg')
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="36" height="36" viewBox="0 0 36 36">/u)
  assert.equal(Buffer.byteLength(svg, 'utf8') <= 256 * 1024, true)
  assert.equal(/<script\b|<style\b|<foreignObject\b|<image\b|onload=|javascript:/iu.test(svg), false)
  assert.equal(/href=|url\(/iu.test(svg), false)
  assert.equal((svg.match(/<path\b/g) ?? []).length >= 3, true)
})

test('README local links resolve and the checked-in example remains complete Markdown', async () => {
  const readme = await read('README.md')
  const links = [...readme.matchAll(/\]\(([^)]+)\)/gu)].map(match => match[1])
  for (const target of links) {
    if (/^(?:https?:|#)/u.test(target) || target.startsWith('mailto:')) continue
    const local = target.split('#')[0]
    await fs.access(path.join(root, local))
  }
  const example = await read('docs/EXAMPLE.md')
  assert.match(example, /^---\ntitle: /u)
  assert.match(example, /generation_status: "complete"/u)
  assert.match(example, /turns: 2/u)
  assert.match(example, /### 第 2 轮/u)
  assert.ok(example.indexOf('### 第 2 轮') < example.indexOf('### 第 1 轮'))
  assert.match(await read('docs/PRIOR_ART.md'), /HluckyRing\/dsh-memory/u)
  assert.match(await read('LICENSE'), /^MIT License/u)
})
