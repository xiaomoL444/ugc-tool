import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import reference from '../../scripts/build-ai-asset-catalog.cjs';
import { createIdentityBuilder, computeIdentityVersion } from './worker-identities.mjs';

const { buildIdentityCatalog, dictionary, LOCALES, SOURCES } = reference;
function fixtures() {
  const sound = {
    category: [{ id: 4, nameI18nKey: 'soundEffectPlayer.categories.4' }],
    data: [
      { id: 11, name: 'soundEffectPlayer.data.11', nameI18nKey: 'soundEffectPlayer.other.id',
        tagList: [5, 3, 5], category: 4, isLoop: false, duration: '0', giVersion: ' 7.3 ',
        description: 'must not enter the identity', keywordsI18nKey: 'soundEffectPlayer.tags.3' },
      { id: 2, sourceName: '  Fallback  ', duration: null, audioShortDescription: 'irrelevant' },
    ],
  };
  const effect = { effectData: {
    10: { id: 10, title: 'effectPlayer.names.10', hasAudio: true, audioPath: '  ', sourceTitle: 'Fire' },
    12: { id: '12', name: 'Snow', hasAudio: true, audioPath: 'sound.mp3', duration: 1.25, isLoop: true },
  } };
  const bgm = { musicData: [
    { id: 1, album_id: 8, minute: 1, second: 42, album: 'Some music' },
    { id: 3, time: 0, albumI18nKey: 'bgmPlayer.album.custom', nameI18nKey: 'bgmPlayer.constructor.key' },
  ] };
  return SOURCES.map(source => {
    const tables = LOCALES.map((locale, i) => {
      const values = {
        'other.id': ' 音乐 ' + locale, 'tags.3': 'Tag 3 ' + locale, 'tags.5': 'Tag 5 ' + locale, 'categories.4': 'Category ' + locale,
        'effectPlayer.data.10': 'Flame ' + locale, 'album.8': 'Album ' + locale, 'album.custom': 'Custom',
        'constructor.key': 'unsafe', 'data.1': 'Song 🎵', ...(i ? { 'data.2': 'Localized ' + locale } : {}),
      };
      return i % 2 === 0 ? { translations: values } : values;
    });
    const data = { sound, effect, bgm }[source.kind];
    const dictionaries = Object.fromEntries(LOCALES.map((locale, i) => [locale, dictionary(tables[i], source.namespace)]));
    return { ...source, data, tables, dictionaries };
  });
}

function project(source) {
  const builder = createIdentityBuilder(source, source.data);
  // The order in which the HTTP requests complete must not affect the hash.
  for (const i of [4, 1, 0, 3, 2]) builder.addLocale(LOCALES[i].toLowerCase(), source.tables[i]);
  return builder.finish();
}

test('identity projection matches the offline builder including field order, fallbacks, tags and BGM duration', async () => {
  const sources = fixtures();
  const expected = buildIdentityCatalog(sources);
  const assets = sources.flatMap(source => {
    const rows = project(source);
    assert.equal(JSON.stringify(rows), JSON.stringify(expected.assets.filter(a => a.kind === source.kind)));
    return rows;
  });
  const ids = assets.map(a => a.resourceId);
  assert.equal(await computeIdentityVersion(assets), expected.indexVersion);
  assert.deepEqual(assets.map(a => a.resourceId), ids);
  const normalized = assets.map(({ facetTexts, ...row }) => ({ ...row, identityFeatureText: facetTexts.feature,
    featureFacetsLazy: true, description: { 'zh-CN': 'new description' }, audio: {} }));
  assert.equal(await computeIdentityVersion(normalized.reverse()), expected.indexVersion);
  normalized[0].giVersion = '8.0';
  assert.notEqual(await computeIdentityVersion(normalized), expected.indexVersion);
});

test('identity digest uses incremental Worker writes and matches Node across chunk boundaries', async t => {
  const sources = fixtures();
  sources[0].data.data.push(...Array.from({ length: 500 }, (_, i) => ({ id: 10000 + i, name: '海港🎵' + i })));
  const expected = buildIdentityCatalog(sources);
  const assets = sources.flatMap(project);
  const original = Object.getOwnPropertyDescriptor(crypto, 'DigestStream');
  t.after(() => {
    if (original) Object.defineProperty(crypto, 'DigestStream', original);
    else delete crypto.DigestStream;
  });
  let writes = 0;
  class DigestStream {
    constructor(algorithm) { assert.equal(algorithm, 'SHA-256'); }
    getWriter() {
      const hash = createHash('sha256');
      return {
        write(bytes) { writes++; hash.update(bytes); },
        close: () => { this.digest = Promise.resolve(hash.digest()); },
      };
    }
  }
  Object.defineProperty(crypto, 'DigestStream', { configurable: true, value: DigestStream });
  assert.equal(await computeIdentityVersion(assets), expected.indexVersion);
  assert.ok(writes > 1);
});

test('rejects duplicate or malformed IDs and incomplete or repeated dictionaries', () => {
  const source = SOURCES[0];
  for (const data of [[], [{ id: 'sound:1' }], [{ id: 42 }, { id: '42' }]]) {
    assert.throws(() => createIdentityBuilder(source, { data }));
  }
  const builder = createIdentityBuilder(source, { data: [{ id: 1 }] });
  builder.addLocale('zh-CN', {});
  assert.throws(() => builder.addLocale('zh-cn', {}));
  assert.throws(() => builder.addLocale('xx', {}));
  assert.throws(() => builder.finish());
});
