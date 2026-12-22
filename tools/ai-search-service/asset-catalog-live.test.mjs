import { test } from 'node:test';
import assert from 'node:assert/strict';
import reference from '../../scripts/build-ai-asset-catalog.cjs';
import { createAssetCatalogLoader, FEATURE_INDEX_CHECK_MS } from './asset-catalog-loader.mjs';
import { featureFixture, identityFixture } from './asset-catalog-fixture.mjs';
import { FEATURE_LOCALES } from './asset-features.mjs';
import { getAssetDetails, searchAssets } from './asset-search.mjs';

const environment = { ASSET_FEATURES_BASE_URL: 'https://assets.example/catalog' };
const markerPath = 'AISearch/index.json';
const soundPath = 'SoundEffectPlayer/data.json';
const catalogEnv = snapshot => ({ ASSET_SEARCH_CATALOG: snapshot.catalog, RETRIEVAL_MODE: 'keyword' });

async function fixture(storage) {
  const files = new Map(), requests = [];
  const snapshots = reference.SOURCES.map(({ kind, project, namespace }) => {
    const row = { id: 41, giVersion: '7.3' };
    const data = kind === 'effect' ? { effectData: { 41: row } }
      : kind === 'bgm' ? { musicData: [{ ...row, time: 103 }] } : { data: [{ ...row, duration: 1.5 }] };
    files.set(project + '/data.json', data);
    const dictionaries = {};
    for (const locale of reference.LOCALES) {
      // A title can be translated before its data row ships. Release 2 only changes data.json.
      const raw = { translations: { 'data.41': kind + ' moonrise ' + locale, 'data.42': 'frostvellum ' + locale } };
      files.set(project + '/i18n/' + locale.toLowerCase() + '.json', raw);
      dictionaries[locale] = reference.dictionary(raw, namespace);
    }
    return { kind, project, data, dictionaries };
  });
  const identities = reference.buildIdentityCatalog(snapshots);
  async function publishFeatures({ kind, project }, indexVersion) {
    const { i18n, ...feature } = await featureFixture(kind, { ...identities, indexVersion });
    files.set(project + '/features.json', { ...feature, i18nSource: 'project-i18n-v1' });
    for (const locale of FEATURE_LOCALES) {
      Object.assign(files.get(project + '/i18n/' + locale + '.json').translations, i18n[locale]);
    }
  }
  for (const source of reference.SOURCES) await publishFeatures(source, identities.indexVersion);
  let clock = 0, marker = 'release-1';
  const fetcher = async url => {
    const path = new URL(url).pathname.slice('/catalog/'.length);
    requests.push(path);
    if (path === markerPath) return Response.json({ data: marker });
    if (!files.has(path)) return new Response(null, { status: 404 });
    return Response.json(files.get(path));
  };
  // The deployment fixture has IDs 1 and 2. ID 41 must come from the remote data tables.
  const create = () => createAssetCatalogLoader({ indexDriven: true, liveIdentities: true,
    identities: identityFixture(), now: () => clock, fetcher, storage });
  const loader = create();
  return {
    files, requests, publishFeatures,
    coldRead: () => create().read(environment),
    read: () => loader.read(environment),
    acquire: () => loader.acquire(environment),
    check(nextMarker = marker) {
      clock += FEATURE_INDEX_CHECK_MS;
      marker = nextMarker;
      return loader.checkForUpdates(environment);
    },
  };
}

// Durable Object storage returns independent copies. The manifest write is
// the commit point, after all replacement chunks have reached storage.
function snapshotStorage() {
  const values = new Map();
  return {
    chunkReads: 0,
    async get(key) {
      if (!key.endsWith(':manifest')) this.chunkReads++;
      return structuredClone(values.get(key));
    },
    async put(key, value) {
      if (key.endsWith(':manifest')) await this.beforeCommit?.(value.markerVersion);
      values.set(key, structuredClone(value));
    },
    async delete(keys) { for (const key of keys) values.delete(key); },
    async list({ prefix, limit }) {
      return new Map([...values].filter(([key]) => key.startsWith(prefix)).slice(0, limit));
    },
  };
}

test('live failed publication reloads the last verified snapshot and leaves it available on restart', async () => {
  const storage = snapshotStorage(), state = await fixture(storage);
  const first = await state.read();
  state.files.get(soundPath).data.push({ id: 42 });
  const reads = storage.chunkReads;
  storage.beforeCommit = () => { throw new Error('manifest write failed'); };
  const stale = await state.check('release-2');
  assert.ok(storage.chunkReads > reads, 'rebuild failure must rehydrate the durable snapshot');
  assert.notEqual(stale.catalog, first.catalog);
  assert.equal(stale.catalog.indexVersion, first.catalog.indexVersion);
  assert.equal(stale.featureSync.status, 'stale');
  assert.equal(stale.featureSync.markerVersion, 'release-1');
  assert.equal((await state.read()).catalog, stale.catalog);
  assert.deepEqual(getAssetDetails(['sound:42'], 'en-US', catalogEnv(stale)).missingIds, ['sound:42']);
  assert.equal((await searchAssets({ query: 'thunder', scope: 'sound' }, catalogEnv(stale))).candidates[0]?.resourceId, 'sound:41');
  state.requests.length = 0;
  const cold = await state.coldRead();
  assert.equal(cold.catalog.indexVersion, first.catalog.indexVersion);
  assert.equal(cold.featureSync.status, 'ready');
  assert.deepEqual(state.requests, []);
  storage.beforeCommit = undefined;
  assert.equal((await state.check()).featureSync.markerVersion, 'release-2');
});

test('live readers join the single replacement while the new manifest is pending', async () => {
  const storage = snapshotStorage(), state = await fixture(storage);
  const first = await state.read();
  state.files.get(soundPath).data.push({ id: 42 });
  state.requests.length = 0;
  const started = Promise.withResolvers(), commit = Promise.withResolvers();
  storage.beforeCommit = () => { started.resolve(); return commit.promise; };
  const pending = state.check('release-2');
  await started.promise;
  const read = state.read(), acquire = state.acquire();
  commit.resolve();
  const [updated, joined, pin] = await Promise.all([pending, read, acquire]);
  try {
    assert.equal(updated.featureSync.markerVersion, 'release-2');
    assert.notEqual(updated.catalog.indexVersion, first.catalog.indexVersion);
    assert.equal(joined.catalog, updated.catalog);
    assert.equal(pin.catalog, updated.catalog);
    assert.equal(storage.chunkReads, 0, 'concurrent readers must not restore the previous snapshot');
    assert.deepEqual(state.requests.filter(path => path !== markerPath).sort(), [...state.files.keys()].sort());
  } finally { pin.release(); }
});

test('live replacement waits for the last active pin and retries the same marker once released', async () => {
  const state = await fixture(snapshotStorage());
  const first = await state.acquire(), second = await state.acquire();
  state.files.get(soundPath).data.push({ id: 42 });
  state.requests.length = 0;
  assert.equal((await state.check('release-2')).catalog, first.catalog);
  first.release();
  const deferred = await state.check();
  assert.equal(deferred.catalog, second.catalog);
  assert.equal(deferred.featureSync.markerVersion, 'release-1');
  assert.deepEqual(state.requests, [markerPath, markerPath]);
  second.release();
  const updated = await state.check();
  assert.equal(updated.featureSync.status, 'ready');
  assert.equal(updated.featureSync.markerVersion, 'release-2');
  assert.equal((await searchAssets({ query: 'frostvellum' }, catalogEnv(updated))).candidates[0]?.resourceId, 'sound:42');
  assert.equal((await state.coldRead()).catalog.indexVersion, updated.catalog.indexVersion);
});

test('live catalog reads three data tables and five dictionaries each, and checks only the marker between releases', async () => {
  const state = await fixture();
  const first = await state.read();
  assert.equal(first.featureSync.status, 'ready');
  assert.equal(first.featureSync.markerVersion, 'release-1');
  assert.deepEqual(state.requests.filter(path => path !== markerPath).sort(), [...state.files.keys()].sort());
  assert.equal(first.catalog.assets.length, 3);
  const ids = ['sound:41', 'effect:41', 'bgm:41'];
  const { assets } = getAssetDetails(ids, 'ja-JP', catalogEnv(first));
  assert.deepEqual(assets.map(asset => asset.title), ['sound moonrise ja-JP', 'effect moonrise ja-JP', 'bgm moonrise ja-JP']);
  assert.equal(assets[0].giVersion, '7.3');
  assert.equal(assets[2].duration, 103);
  const hit = await searchAssets({ query: 'thunder', scope: 'sound' }, catalogEnv(first));
  assert.equal(hit.candidates[0]?.resourceId, 'sound:41');
  state.requests.length = 0;
  state.files.get(soundPath).data.push({ id: 42, giVersion: '7.4' });
  const same = await state.check();
  assert.equal(same.catalog, first.catalog);
  assert.deepEqual(state.requests, [markerPath]);
  assert.deepEqual(getAssetDetails(['sound:42'], 'en-US', catalogEnv(same)).missingIds, ['sound:42']);

  const updated = await state.check('release-2');
  assert.equal(updated.featureSync.status, 'ready');
  assert.equal(updated.featureSync.markerVersion, 'release-2');
  assert.notEqual(updated.catalog.indexVersion, first.catalog.indexVersion);
  assert.equal(updated.catalog.assets.length, 4);
  const search = await searchAssets({ query: 'frostvellum', scope: 'sound', locale: 'en-US' }, catalogEnv(updated));
  assert.equal(search.candidates[0]?.resourceId, 'sound:42');
  const detail = getAssetDetails(['sound:42'], 'en-US', catalogEnv(updated)).assets[0];
  assert.equal(detail.title, 'frostvellum en-US');
  assert.equal(detail.giVersion, '7.4');
  assert.equal(detail.description, '');
  assert.equal((await searchAssets({ query: 'thunder', scope: 'sound' }, catalogEnv(updated))).candidates[0]?.resourceId, 'sound:41');
  // Cold start has no previous generation to lean on. The indexed IDs still
  // prove the old feature base; the newer title must survive a fresh assembly.
  const cold = await state.coldRead();
  assert.equal(cold.catalog.indexVersion, updated.catalog.indexVersion);
  assert.equal((await searchAssets({ query: 'frostvellum' }, catalogEnv(cold))).candidates[0]?.resourceId, 'sound:42');
});

for (const mismatch of ['unknown base', 'missing identity']) {
  test('live ' + mismatch + ' retains the last verified catalog and retries the unpublished generation', async () => {
    const state = await fixture();
    const first = await state.read();
    const original = structuredClone(state.files);
    if (mismatch === 'unknown base') {
      // Even a self-consistent feature hash and index cannot vouch for an unknown identity base.
      await state.publishFeatures(reference.SOURCES.find(source => source.kind === 'sound'), '0'.repeat(64));
    } else {
      state.files.get(soundPath).data[0].id = 99;
    }
    const stale = await state.check('release-2');
    assert.equal(stale.featureSync.status, 'stale');
    assert.equal(stale.featureSync.errorCode, 'ASSET_FEATURES_INVALID');
    assert.equal(stale.featureSync.markerVersion, 'release-1');
    assert.equal(stale.catalog, first.catalog);
    assert.equal((await state.read()).catalog, first.catalog);
    assert.equal((await searchAssets({ query: 'thunder', scope: 'sound' }, catalogEnv(stale))).candidates[0]?.resourceId, 'sound:41');
    for (const [path, body] of original) state.files.set(path, body);
    const recovered = await state.check('release-2');
    assert.equal(recovered.featureSync.status, 'ready');
    assert.equal(recovered.featureSync.markerVersion, 'release-2');
  });
}
