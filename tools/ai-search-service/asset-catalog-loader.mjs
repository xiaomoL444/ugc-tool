import { BoundedJsonParser } from './asset-json-stream.mjs';
import { clearAssetSearchCache, compileLexicalIndex } from './asset-search.mjs';
import { createIdentityBuilder, computeIdentityVersion } from './worker-identities.mjs';
import { createAssetCatalogSnapshotStore } from './asset-catalog-snapshot.mjs';
import defaultIdentities from './generated/asset-identities.json' with { type: 'json' };
import { verifyAssetFeatureSidecar, normalizeAssetFeatureResources, extractAssetFeatureDictionary, computeAssetCatalogVersion, computeAssetFeatureSourceHash, FEATURE_LOCALES } from './asset-features.mjs';

export const FEATURE_CACHE_MS = 60_000;
export const FEATURE_INDEX_CHECK_MS = 5 * 60_000;
const FEATURE_INDEX_PATH = 'AISearch/index.json';
export const FEATURE_SOURCE_PATHS = Object.freeze([
  { kind: 'sound', project: 'SoundEffectPlayer', path: 'SoundEffectPlayer/features.json' },
  { kind: 'effect', project: 'EffectPlayer', path: 'EffectPlayer/features.json' },
  { kind: 'bgm', project: 'BgmPlayer', path: 'BgmPlayer/features.json' },
]);
export class AssetCatalogError extends Error {
  constructor(code = 'ASSET_FEATURES_UNAVAILABLE') {
    super('暂时无法更新资源特征文件，请稍后重试。');
    this.name = 'AssetCatalogError'; this.code = code; this.status = 503;
  }
}
function baseUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || value.length > 2048) throw new Error();
    return url.href.replace(/\/$/, '');
  } catch { throw new AssetCatalogError('ASSET_FEATURES_SOURCE_INVALID'); }
}
async function hash(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}
async function readFeatureResponse(response, signal, maxBytes, previousPostings) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) throw new AssetCatalogError('ASSET_FEATURES_TOO_LARGE');
  if (!response.body) throw new AssetCatalogError();
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  // DigestStream is a Cloudflare native extension and never retains written source bytes.
  // Node unit fixtures use the bounded WebCrypto fallback instead.
  const digestStream = typeof crypto.DigestStream === 'function' ? new crypto.DigestStream('SHA-256') : null;
  const writer = digestStream?.getWriter(); let chunks = digestStream ? null : [], size = 0;
  const parser = new BoundedJsonParser({ previousPostings });
  digestStream?.digest.catch(() => {});
  const cancel = () => { Promise.resolve(reader.cancel()).catch(() => {}); if (writer) void writer.abort().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw new AssetCatalogError('ASSET_FEATURES_TIMEOUT');
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new AssetCatalogError('ASSET_FEATURES_TOO_LARGE'); }
      if (writer) await writer.write(value); else chunks.push(value);
      try { parser.feed(decoder.decode(value, { stream: true })); } catch { throw new AssetCatalogError('ASSET_FEATURES_INVALID'); }
    }
    try { parser.feed(decoder.decode()); } catch { throw new AssetCatalogError('ASSET_FEATURES_INVALID'); }
    if (signal.aborted) throw new AssetCatalogError('ASSET_FEATURES_TIMEOUT');
    let contentHash;
    if (writer) {
      await writer.close();
      contentHash = [...new Uint8Array(await digestStream.digest)].map(value => value.toString(16).padStart(2, '0')).join('');
    } else {
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      chunks = null; contentHash = await hash(bytes);
    }
    let value; try { value = parser.finish(); } catch { throw new AssetCatalogError('ASSET_FEATURES_INVALID'); }
    return { contentHash, value };
  } catch (error) { cancel(); throw error; }
  finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); writer?.releaseLock(); }
}
function shareLexical(index, previous) {
  if (!index || !previous || !Array.isArray(index.docs) || !index.postings || typeof index.postings !== 'object') return;
  for (const term in index.postings) if (Object.hasOwn(index.postings, term) && typeof index.postings[term] === 'string'
    && Object.hasOwn(previous.postings, term) && index.postings[term] === previous.postings[term]) index.postings[term] = previous.postings[term];
  for (let i = 0; i < index.docs.length; i++) {
    const a = index.docs[i], b = previous.docs[i];
    if (Array.isArray(a) && b && a.length === 3 && a.every((value, j) => value === b[j])) index.docs[i] = b;
  }
}
function sameMap(a = {}, b = {}) {
  const keys = Object.keys(a); if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(b, key)) return false;
    const left = a[key], right = b[key];
    if (left === right) continue;
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || left.some((value, i) => value !== right[i])) return false;
  }
  return true;
}
function sameIdentity(asset, before) {
  return !!before && ['resourceId', 'id', 'kind', 'duration', 'hasAudio', 'isLoop', 'category', 'giVersion']
    .every(key => asset[key] === before[key]) && sameMap(asset.titles, before.titles)
    && asset.identityFeatureText === (before.identityFeatureText ?? before.facetTexts?.feature);
}
function shareAsset(asset, before) {
  if (!before) return asset;
  let unchanged = true, audioUnchanged = true;
  for (const field of ['description', 'detailedDescription', 'keywords', 'suggestedUses']) {
    if (sameMap(asset[field], before[field])) asset[field] = before[field]; else unchanged = false;
    if (sameMap(asset.audio?.[field], before.audio?.[field])) asset.audio[field] = before.audio[field];
    else { unchanged = false; audioUnchanged = false; }
  }
  if (unchanged && sameIdentity(asset, before)) return before;
  if (audioUnchanged) asset.audio = before.audio;
  return asset;
}
async function readJsonFile(url, previous, fetcher, timeoutMs, maxBytes, previousPostings) {
  const controller = new AbortController(); let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new AssetCatalogError('ASSET_FEATURES_TIMEOUT')); }, timeoutMs);
  });
  const pending = (async () => {
    const response = await fetcher(url, { method: 'GET', redirect: 'manual', cache: 'no-store',
      headers: { accept: 'application/json', 'cache-control': 'no-cache', ...(previous?.etag ? { 'if-none-match': previous.etag } : {}) }, signal: controller.signal });
    if (response.redirected) throw new AssetCatalogError();
    if (response.status === 304 && previous) return { ...previous };
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || !(type === 'application/json' || type.endsWith('+json'))) throw new AssetCatalogError();
    const payload = await readFeatureResponse(response, controller.signal, maxBytes, previousPostings);
    return { hash: payload.contentHash, etag: response.headers.get('etag'), value: payload.value };
  })();
  try { return await Promise.race([pending, timedOut]); }
  catch (error) { throw error instanceof AssetCatalogError ? error : new AssetCatalogError(); }
  finally { clearTimeout(timer); }
}
const fileState = file => ({ hash: file.hash, etag: file.etag });
async function readSource(url, previous, source, identities, fetcher, timeoutMs, maxBytes, onPhase, liveIdentities = false) {
  const projectUrl = path => {
    const target = new URL(path, url);
    target.search = new URL(url).search;
    return target.href;
  };
  let builder, dataHash;
  if (liveIdentities) {
    const data = await readJsonFile(projectUrl('data.json'), undefined, fetcher, timeoutMs, Math.min(maxBytes, 16_000_000));
    dataHash = data.hash;
    try { builder = createIdentityBuilder(source, data.value); }
    catch { throw new AssetCatalogError('ASSET_FEATURES_INVALID'); }
    data.value = undefined;
  }
  // On a new release rebuild names and feature evidence from the same dictionary reads.
  const conditional = liveIdentities ? undefined : previous;
  let feature = await readJsonFile(url, conditional?.files?.feature || (conditional && { hash: conditional.hash, etag: conditional.etag }), fetcher, timeoutMs, maxBytes, previous?.lexical?.postings);
  const external = feature.value === undefined ? previous?.external === true : feature.value?.i18nSource === 'project-i18n-v1';
  if (liveIdentities && !external) throw new AssetCatalogError('ASSET_FEATURES_INVALID');
  const dictionaryFiles = {}, dictionaries = {};
  const rememberDictionary = (locale, file) => {
    dictionaryFiles[locale] = file;
    if (file.value !== undefined) {
      try {
        builder?.addLocale(locale, file.value);
        dictionaries[locale] = extractAssetFeatureDictionary(source.project, file.value);
      }
      catch { throw new AssetCatalogError('ASSET_FEATURES_INVALID'); }
      // Keep the raw-byte hash/ETag, but release each complete project table before reading the next locale.
      file.value = undefined;
    }
  };
  shareLexical(feature.value?.lexical, previous?.lexical);
  const dictionaryUrl = locale => projectUrl('i18n/' + locale + '.json');
  let contentHash = feature.hash;
  if (external) {
    // File state retains only hashes/ETags, not a second complete source dictionary.
    for (const locale of FEATURE_LOCALES) rememberDictionary(locale, await readJsonFile(dictionaryUrl(locale), conditional?.files?.i18n?.[locale], fetcher, timeoutMs, Math.min(maxBytes, 12_000_000)));
    contentHash = await computeAssetFeatureSourceHash(feature.hash, Object.fromEntries(FEATURE_LOCALES.map(locale => [locale, dictionaryFiles[locale].hash])));
  }
  const states = () => ({ feature: fileState(feature), ...(external ? { i18n: Object.fromEntries(FEATURE_LOCALES.map(locale => [locale, fileState(dictionaryFiles[locale])])) } : {}) });
  if (previous?.hash === contentHash && previous.dataHash === dataHash) return { ...previous, etag: feature.etag, files: states() };
  // An unchanged 304 file is fetched without conditionals only when another file
  // changed and the whole project must be validated/normalized together.
  if (feature.value === undefined) feature = await readJsonFile(url, undefined, fetcher, timeoutMs, maxBytes, previous?.lexical?.postings);
  if (external) {
    if (feature.value?.i18nSource !== 'project-i18n-v1') throw new AssetCatalogError('ASSET_FEATURES_INVALID');
    for (const locale of FEATURE_LOCALES) {
      if (dictionaries[locale] === undefined) rememberDictionary(locale, await readJsonFile(dictionaryUrl(locale), undefined, fetcher, timeoutMs, Math.min(maxBytes, 12_000_000)));
    }
    contentHash = await computeAssetFeatureSourceHash(feature.hash, Object.fromEntries(FEATURE_LOCALES.map(locale => [locale, dictionaryFiles[locale].hash])));
  } else contentHash = feature.hash;
  let raw = feature.value;
  if (external) raw.i18n = dictionaries; // Hydrate once with already selected feature evidence.
  shareLexical(raw?.lexical, previous?.lexical);
  if (onPhase) { await onPhase(source.kind + ':read'); await onPhase(source.kind + ':parsed'); }
  let sidecar;
  try {
    const rows = builder ? builder.finish() : identities.assets;
    builder = undefined;
    // Global base hashes are checked in assemble once all three projects are known.
    sidecar = await verifyAssetFeatureSidecar(raw, { project: source.project, kind: source.kind,
      identities: rows, baseIndexVersion: liveIdentities ? undefined : identities.indexVersion, requireCompiled: true });
    if (liveIdentities) {
      const indexed = new Set();
      for (const [id, facet] of sidecar.lexical.docs) if (facet === 'feature') {
        if (indexed.has(id)) throw new AssetCatalogError('ASSET_FEATURES_INVALID');
        indexed.add(id);
      }
      for (const id of Object.keys(sidecar.resources)) {
        if (!indexed.has(source.kind + ':' + id)) throw new AssetCatalogError('ASSET_FEATURES_INVALID');
      }
    }
    if (onPhase) await onPhase(source.kind + ':verified');
    const identityById = new Map(), previousById = new Map();
    for (const asset of rows) identityById.set(asset.resourceId, asset);
    for (const asset of previous?.assets || []) previousById.set(asset.resourceId, asset);
    const assets = normalizeAssetFeatureResources(sidecar, rows, { includeFacetTexts: false, reuseAsset(asset) {
      asset.featureFacetsLazy = true; asset.identityFeatureText = identityById.get(asset.resourceId)?.facetTexts?.feature;
      return shareAsset(asset, previousById.get(asset.resourceId));
    } });
    if (onPhase) await onPhase(source.kind + ':normalized');
    return { hash: contentHash, ...(liveIdentities ? { dataHash } : {}), etag: feature.etag, external, files: states(), assets, lexical: sidecar.lexical };
  } catch (error) { throw new AssetCatalogError(error?.code === 'ASSET_FEATURES_INVALID' ? error.code : 'ASSET_FEATURES_INVALID'); }
  finally { raw = null; sidecar = null; feature.value = undefined; for (const locale of FEATURE_LOCALES) { dictionaries[locale] = undefined; if (dictionaryFiles[locale]) dictionaryFiles[locale].value = undefined; } }
}
function coverageFor(assets, original = {}) {
  const coverage = { ...original, total: assets.length, byKind: { sound: 0, effect: 0, bgm: 0 },
    descriptions: { sound: 0, effect: 0, bgm: 0 }, detailedDescriptions: 0, audioDescriptions: 0, effectsWithAudio: 0,
    namesByLocale: {}, descriptionLocales: {}, describedAssetCount: 0, describedAudioAssetCount: 0 };
  for (const asset of assets) {
    coverage.byKind[asset.kind] += 1;
    const described = Object.values(asset.description || {}).some(Boolean);
    if (described) { coverage.descriptions[asset.kind] += 1; coverage.describedAssetCount += 1; }
    if (Object.values(asset.detailedDescription || {}).some(Boolean)) coverage.detailedDescriptions += 1;
    const audioDescribed = Object.values(asset.audio?.description || {}).some(Boolean) || Object.values(asset.audio?.detailedDescription || {}).some(Boolean);
    if (audioDescribed) coverage.audioDescriptions += 1;
    if (asset.kind === 'effect' && asset.hasAudio) coverage.effectsWithAudio += 1;
    if ((asset.kind === 'sound' || asset.kind === 'bgm') && described || asset.kind === 'effect' && audioDescribed) coverage.describedAudioAssetCount += 1;
    for (const locale of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ru-RU']) {
      coverage.namesByLocale[locale] = (coverage.namesByLocale[locale] || 0) + Number(Boolean(asset.titles?.[locale]));
      coverage.descriptionLocales[locale] = (coverage.descriptionLocales[locale] || 0) + Number(Boolean(asset.description?.[locale]));
    }
  }
  return coverage;
}
async function assembleLive(identities, sources, previous) {
  const assets = sources.flatMap(source => source.assets);
  const indexed = new Set();
  for (const { lexical } of sources) {
    for (const [id, facet] of lexical.docs) if (facet === 'feature') indexed.add(id);
  }
  const missing = assets.filter(asset => !indexed.has(asset.resourceId));
  const baseIndexVersion = await computeIdentityVersion(assets);
  const coveredVersion = missing.length
    ? await computeIdentityVersion(assets.filter(asset => indexed.has(asset.resourceId))) : baseIndexVersion;
  for (const [index, source] of sources.entries()) {
    const version = source.lexical.baseIndexVersion;
    if (version === baseIndexVersion || version === coveredVersion) continue;
    // A project may still point to a previously verified global generation when
    // only its siblings changed. Prove every indexed identity matches that generation.
    const old = previous?.[index];
    const embedded = version === identities.indexVersion;
    const reference = embedded ? identities.assets
      : old?.dataHash && version === old.lexical.baseIndexVersion ? old.assets : null;
    if (!reference) throw new AssetCatalogError('ASSET_FEATURES_INVALID');
    const priorIds = new Set();
    if (!embedded) for (const [id, facet] of old.lexical.docs) if (facet === 'feature') priorIds.add(id);
    const byId = new Map(reference.map(asset => [asset.resourceId, asset]));
    if (!source.assets.every(asset => !indexed.has(asset.resourceId)
      || ((embedded || priorIds.has(asset.resourceId)) && sameIdentity(asset, byId.get(asset.resourceId))))) {
      throw new AssetCatalogError('ASSET_FEATURES_INVALID');
    }
  }
  const shards = sources.map(source => ({ lexical: source.lexical }));
  // Assets published before their descriptions still need an ID/title search document.
  if (missing.length) shards.push({ lexical: compileLexicalIndex({ assets: missing.map(asset => ({
    resourceId: asset.resourceId, titles: asset.titles, kind: asset.kind, facetTexts: { feature: asset.identityFeatureText },
  })) }) });
  const hashes = Object.fromEntries(FEATURE_SOURCE_PATHS.map(({ kind }, i) => [kind, sources[i].hash]));
  const coverage = coverageFor(assets, identities.coverage);
  const counts = new Map(FEATURE_SOURCE_PATHS.map(({ project, kind }) => [project, coverage.byKind[kind]]));
  return { ...identities, assets, baseIndexVersion, indexVersion: await computeAssetCatalogVersion(baseIndexVersion, hashes),
    sources: identities.sources?.map(source => ({ ...source, count: counts.get(source.project) })), coverage,
    lexical: { format: 'sharded-uint32-base64-v1', shards } };
}
async function assemble(identities, sources, previous) {
  if (sources.every(source => source.dataHash)) return assembleLive(identities, sources, previous);
  const byKind = new Map(sources.map((source, index) => [FEATURE_SOURCE_PATHS[index].kind, source]));
  const assets = [...sources.flatMap(source => source.assets), ...identities.assets.filter(asset => !byKind.has(asset.kind))];
  const hashes = Object.fromEntries(FEATURE_SOURCE_PATHS.map((source, index) => [source.kind, sources[index].hash]));
  const indexVersion = await computeAssetCatalogVersion(identities.indexVersion, hashes);
  return { ...identities, assets, indexVersion, coverage: coverageFor(assets, identities.coverage),
    lexical: { format: 'sharded-uint32-base64-v1', shards: [
      { lexical: identities.lexical, excludeKinds: [...byKind.keys()] }, ...sources.map(source => ({ lexical: source.lexical })),
    ] } };
}
/** Legacy request-driven or scheduled index-driven refresh. Visitor cancellation never cancels shared work. */
export function createAssetCatalogLoader({ fetcher, now = () => Date.now(), timeoutMs = 5000, maxBytes = 48_000_000,
  identities = defaultIdentities, cacheMs = FEATURE_CACHE_MS, onPhase, indexDriven = false, liveIdentities = false, storage } = {}) {
  if (indexDriven) return createIndexDrivenLoader({ fetcher: fetcher ?? fetch, now, timeoutMs, maxBytes, identities, onPhase, storage, liveIdentities });
  let current, sources, sync, nextCheckAt = 0, inFlight, configuredBase, activePins = 0;
  const pinWaiters = new Set();
  const snapshot = () => ({ catalog: current, featureSync: { ...sync, hashes: { ...sync.hashes } } });
  const waitForPins = signal => new Promise((resolve, reject) => {
    const waiter = { finish: () => { pinWaiters.delete(waiter); signal?.removeEventListener('abort', abort); resolve(); } };
    const abort = () => { pinWaiters.delete(waiter); signal?.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')); };
    if (signal?.aborted) { abort(); return; }
    pinWaiters.add(waiter); signal?.addEventListener('abort', abort, { once: true });
  });
  const api = {
    async acquire(env = {}, { signal } = {}) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      // New long-running turns wait for an overdue generation to drain instead of
      // extending the lifetime of the old generation indefinitely.
      while (current && activePins && now() >= nextCheckAt) await waitForPins(signal);
      const selected = await api.read(env);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (selected.featureSync.status === 'disabled') return { ...selected, release() {} };
      activePins += 1; let released = false;
      return { ...selected, release() {
        if (released) return; released = true; activePins -= 1;
        if (!activePins) for (const waiter of [...pinWaiters]) waiter.finish();
      } };
    },
    async read(env = {}) {
      if (env.ASSET_SEARCH_CATALOG) return { catalog: env.ASSET_SEARCH_CATALOG,
        featureSync: env.ASSET_FEATURE_SYNC || { status: 'disabled', hashes: {} } };
      if (!env.ASSET_FEATURES_BASE_URL) return { catalog: identities, featureSync: { status: 'disabled', hashes: {} } };
      const base = baseUrl(env.ASSET_FEATURES_BASE_URL);
      if (configuredBase && configuredBase !== base && (inFlight || activePins)) throw new AssetCatalogError('ASSET_FEATURES_SOURCE_INVALID');
      if (configuredBase && configuredBase !== base) { current = sources = sync = undefined; nextCheckAt = 0; }
      configuredBase = base;
      if (current && activePins) return snapshot();
      if (inFlight) return inFlight;
      if (now() < nextCheckAt) { if (current) return snapshot(); throw new AssetCatalogError(sync?.errorCode); }
      const checkedAt = now();
      inFlight = (async () => {
        try {
          // Pins have drained before a refresh starts. The last-good catalog remains fully usable if loading fails.
          if (current && activePins === 0) clearAssetSearchCache(current);
          const candidate = [];
          // Read sequentially: never retain two source response byte buffers or parsed dictionaries.
          for (const [index, source] of FEATURE_SOURCE_PATHS.entries()) {
            const url = new URL(`${base}/${source.path}`); url.searchParams.set('_t', String(checkedAt));
            candidate.push(await readSource(url.href, sources?.[index], source, identities, fetcher ?? fetch, timeoutMs, maxBytes, onPhase));
          }
          const changed = !sources || candidate.some((source, index) => source.hash !== sources[index].hash);
          if (changed) {
            if (onPhase) await onPhase('before-swap');
            current = await assemble(identities, candidate);
            if (onPhase) await onPhase('after-swap');
          }
          sources = candidate;
          const hashes = Object.fromEntries(FEATURE_SOURCE_PATHS.map((source, index) => [source.kind, sources[index].hash]));
          sync = { status: 'ready', hashes, checkedAt, lastGoodAt: now(),
            updatedAt: changed ? now() : sync?.updatedAt ?? now() };
          nextCheckAt = now() + cacheMs;
          return snapshot();
        } catch (error) {
          const failure = error instanceof AssetCatalogError ? error : new AssetCatalogError();
          sync = { ...sync, status: 'stale', hashes: sync?.hashes || {}, checkedAt, errorCode: failure.code };
          nextCheckAt = now() + cacheMs;
          if (current) return snapshot();
          throw failure;
        } finally { inFlight = undefined; }
      })();
      return inFlight;
    },
  };
  return api;
}

// During a live rebuild keep the last-good payload in SQLite. Only the proof for
// an unchanged older project needs to survive across two generations in memory.
function identityProofs(sources) {
  return sources.map(source => {
    if (!source.dataHash) return null;
    const docs = source.lexical.docs.filter(([, facet]) => facet === 'feature');
    const assets = source.assets.map(({ resourceId, id, kind, titles, hasAudio, duration, isLoop, giVersion, category, identityFeatureText }) =>
      ({ resourceId, id, kind, titles, hasAudio, duration, isLoop, giVersion, category, identityFeatureText }));
    return { dataHash: source.dataHash, lexical: { baseIndexVersion: source.lexical.baseIndexVersion, docs }, assets };
  });
}
/** Check only the marker on ordinary visits, and publish a fully verified generation. */
function createIndexDrivenLoader({ fetcher, now, timeoutMs, maxBytes, identities, onPhase, storage, liveIdentities }) {
  const persisted = storage ? createAssetCatalogSnapshotStore(storage, { baseIndexVersion: identities.indexVersion }) : null;
  let current, sources, sync, markerVersion, configuredBase, inFlight, initialization, nextMarkerCheckAt = 0, restored = false;
  const pins = new Map();
  const snapshot = () => ({ catalog: current, featureSync: { ...sync, hashes: { ...sync.hashes } } });
  const local = env => env.ASSET_SEARCH_CATALOG ? { catalog: env.ASSET_SEARCH_CATALOG,
    featureSync: env.ASSET_FEATURE_SYNC || { status: 'disabled', hashes: {} } }
    : !env.ASSET_FEATURES_BASE_URL ? { catalog: identities, featureSync: { status: 'disabled', hashes: {} } } : null;
  const configure = env => {
    const base = baseUrl(env.ASSET_FEATURES_BASE_URL);
    if (configuredBase && configuredBase !== base) {
      if (inFlight || initialization || pins.size) throw new AssetCatalogError('ASSET_FEATURES_SOURCE_INVALID');
      current = sources = sync = markerVersion = undefined; nextMarkerCheckAt = 0; restored = false;
    }
    configuredBase = base;
    return base;
  };
  const readMarker = async base => {
    const url = new URL(`${base}/${FEATURE_INDEX_PATH}`); url.searchParams.set('_t', String(now()));
    const { value } = await readJsonFile(url.href, undefined, fetcher, timeoutMs, 65_536);
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.data !== 'string'
      || !value.data.trim() || value.data.length > 256) throw new AssetCatalogError('ASSET_FEATURES_INDEX_INVALID');
    return value.data.trim();
  };
  const fail = (error, checkedAt) => {
    const failure = error instanceof AssetCatalogError ? error : new AssetCatalogError();
    sync = { ...sync, status: 'stale', hashes: sync?.hashes || {}, checkedAt, errorCode: failure.code };
    nextMarkerCheckAt = now() + FEATURE_INDEX_CHECK_MS;
    if (current) return snapshot();
    throw failure;
  };
  let rebuilding = false;
  const refresh = async (base, version, checkedAt) => {
    // A current generation and at most one pinned predecessor can be retained.
    // Defer another replacement without making new readers wait for old model turns.
    if (current && ((liveIdentities && persisted && pins.size) || [...pins.keys()].some(catalog => catalog !== current))) {
      nextMarkerCheckAt = now() + FEATURE_INDEX_CHECK_MS;
      return snapshot();
    }
    if (current) clearAssetSearchCache(current);
    if (!current || !persisted || !liveIdentities) return build(base, version, checkedAt);
    return replace(base, version, checkedAt, identityProofs(sources));
  };
  const replace = async (base, version, checkedAt, proofs) => {
    // Two complete catalogs plus five validation dictionaries exceed the isolate
    // budget. Readers arriving during this rare rebuild join the one in-flight
    // operation. Keep the durable pointer unchanged until the last write succeeds.
    rebuilding = true;
    current = sources = undefined;
    try {
      return await build(base, version, checkedAt, proofs);
    } catch (error) {
      const stored = await persisted.read(base);
      if (stored) await restore(stored);
      throw error;
    } finally { rebuilding = false; }
  };
  const build = async (base, version, checkedAt, proofs) => {
    const candidate = [];
    for (const [index, source] of FEATURE_SOURCE_PATHS.entries()) {
      const url = new URL(`${base}/${source.path}`); url.searchParams.set('_t', String(checkedAt));
      candidate.push(await readSource(url.href, sources?.[index], source, identities, fetcher, timeoutMs, maxBytes, onPhase, liveIdentities));
    }
    // The publisher updates the marker last. Never commit a release that changed during the read.
    if (await readMarker(base) !== version) throw new AssetCatalogError('ASSET_FEATURES_VERSION_CHANGED');
    const changed = !sources || candidate.some((source, index) => source.hash !== sources[index].hash || source.dataHash !== sources[index].dataHash);
    const catalog = changed ? await assemble(identities, candidate, proofs ?? sources) : current;
    const ready = { status: 'ready', ...(liveIdentities ? { baseIndexVersion: catalog.baseIndexVersion } : {}),
      hashes: Object.fromEntries(FEATURE_SOURCE_PATHS.map((source, index) => [source.kind, candidate[index].hash])),
      checkedAt, markerCheckedAt: checkedAt, markerVersion: version, lastGoodAt: now(), updatedAt: changed ? now() : sync?.updatedAt ?? now() };
    if (onPhase) await onPhase('before-swap');
    // Persist all chunks before changing either the durable manifest or the in-memory generation.
    await persisted?.write(base, { sources: candidate, sync: ready, markerVersion: version });
    current = catalog; sources = candidate; sync = ready; markerVersion = version;
    nextMarkerCheckAt = now() + FEATURE_INDEX_CHECK_MS;
    if (onPhase) await onPhase('after-swap');
    return snapshot();
  };
  const start = operation => {
    if (inFlight) return inFlight;
    inFlight = (async () => { try { return await operation(); } finally { inFlight = undefined; } })();
    return inFlight;
  };
  const restore = async stored => {
    // Only successfully verified generations are committed to this snapshot.
    const catalog = await assemble(identities, stored.sources, stored.sources);
    current = catalog; sources = stored.sources; sync = stored.sync; markerVersion = stored.markerVersion;
    nextMarkerCheckAt = liveIdentities && !sync.baseIndexVersion ? 0 : (sync.markerCheckedAt ?? sync.checkedAt ?? 0) + FEATURE_INDEX_CHECK_MS;
    return snapshot();
  };
  const initialize = async base => {
    if (!restored) {
      const stored = await persisted?.read(base);
      restored = true;
      if (stored) return restore(stored);
    }
    return refresh(base, await readMarker(base), now());
  };
  const ensureInitialized = base => {
    if (initialization) return initialization;
    const checkedAt = now();
    initialization = (async () => {
      try { return await initialize(base); }
      catch (error) { return fail(error, checkedAt); }
      finally { initialization = undefined; }
    })();
    return initialization;
  };
  const api = {
    async read(env = {}) {
      const injected = local(env); if (injected) return injected;
      const base = configure(env);
      if (current) return snapshot();
      if (rebuilding) return inFlight;
      if (initialization) return initialization;
      if (restored && sync?.status === 'stale' && now() < nextMarkerCheckAt) throw new AssetCatalogError(sync.errorCode);
      return ensureInitialized(base);
    },
    async acquire(env = {}, { signal } = {}) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const selected = await api.read(env);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (selected.featureSync.status === 'disabled') return { ...selected, release() {} };
      pins.set(selected.catalog, (pins.get(selected.catalog) || 0) + 1);
      let released = false;
      return { ...selected, release() {
        if (released) return; released = true;
        const remaining = pins.get(selected.catalog) - 1;
        if (remaining) pins.set(selected.catalog, remaining); else pins.delete(selected.catalog);
      } };
    },
    async checkForUpdates(env = {}, { respectInterval = false, metadataOnly = false } = {}) {
      const injected = local(env); if (injected) return injected;
      const base = configure(env);
      if (inFlight) return inFlight;
      if (respectInterval && now() < nextMarkerCheckAt) {
        if (current) return snapshot();
        throw new AssetCatalogError(sync?.errorCode);
      }
      const checkedAt = now();
      return start(async () => {
        try {
          // An idle Cron needs only the durable manifest and the tiny release marker.
          // Keep the complete snapshot on disk until a visitor needs it or a release changes.
          if (metadataOnly && !current && persisted) {
            const metadata = await persisted.readMetadata(base);
            if (metadata) {
              const version = await readMarker(base);
              if (liveIdentities && !metadata.sync.baseIndexVersion && !current && !initialization) {
                // The legacy snapshot has no dynamic proofs to reuse. Leave it on
                // disk for rollback instead of loading it just to discard it.
                restored = true;
                return await replace(base, version, checkedAt);
              }
              if (version === metadata.markerVersion && (!liveIdentities || metadata.sync.baseIndexVersion)) {
                const { errorCode: _errorCode, ...previous } = metadata.sync;
                const ready = { ...previous, status: 'ready', checkedAt, markerCheckedAt: checkedAt };
                await persisted.updateSync(base, ready);
                if (current && markerVersion === version) sync = ready;
                nextMarkerCheckAt = now() + FEATURE_INDEX_CHECK_MS;
                return { catalog: current, featureSync: { ...ready, hashes: { ...ready.hashes } } };
              }
            }
          }
          if (!current) {
            await ensureInitialized(base);
            // A brand-new baseline was checked on both sides of its source read already.
            if (sync.markerCheckedAt >= checkedAt && (!liveIdentities || sync.baseIndexVersion)) return snapshot();
          }
          const version = await readMarker(base);
          if (version !== markerVersion || (liveIdentities && !sources.every(source => source.dataHash))) return await refresh(base, version, checkedAt);
          const { errorCode: _errorCode, ...previous } = sync;
          const ready = { ...previous, status: 'ready', checkedAt, markerCheckedAt: checkedAt };
          await persisted?.updateSync(base, ready);
          sync = ready;
          // Saving an unchanged marker updates only the small manifest, never the snapshot chunks.
          nextMarkerCheckAt = now() + FEATURE_INDEX_CHECK_MS;
          return snapshot();
        } catch (error) { return fail(error, checkedAt); }
      });
    },
  };
  return api;
}
