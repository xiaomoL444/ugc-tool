// Keep the wire format in lockstep with scripts/build-ai-asset-catalog.cjs.
// Only identity fields take part in this hash. Descriptions stay in the sidecars.
const locales = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ru-RU'];
const projects = { sound: 'SoundEffectPlayer', effect: 'EffectPlayer', bgm: 'BgmPlayer' };
const order = new Intl.Collator('en', { numeric: true });
const compare = (a, b) => order.compare(a.resourceId, b.resourceId);
const text = value => typeof value === 'string' ? value.trim() : '';
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const blocked = /(?:^|\.)(?:__proto__|constructor|prototype)(?:\.|$)/;
function hasEntries(value) {
  if (record(value)) for (const key in value) if (Object.hasOwn(value, key)) return true;
  return false;
}

export function createIdentityBuilder({ kind, project }, data) {
  if (!Object.hasOwn(projects, kind) || project !== projects[kind] || !record(data)) throw new Error('Invalid identity project');
  const prefix = project[0].toLowerCase() + project.slice(1) + '.';
  const rows = kind === 'effect' ? (record(data.effectData) ? Object.values(data.effectData) : [])
    : Array.isArray(data.data) ? data.data : Array.isArray(data.musicData) ? data.musicData : [];
  if (!rows.length) throw new Error('Empty identity project');
  const categories = new Map();
  for (const entry of Array.isArray(data.category) ? data.category : []) {
    if (record(entry) && !categories.has(String(entry.id))) categories.set(String(entry.id), text(entry.nameI18nKey));
  }
  // One shared slot per referenced key, independent of the number of assets
  // using a category, tag or album. Never keep a reference to a full dictionary.
  const slots = new Map(), seen = new Set(), received = new Set();
  const slot = key => {
    if (!key || !key.startsWith(prefix) || blocked.test(key)) return [];
    if (!slots.has(key)) slots.set(key, []);
    return slots.get(key);
  };
  const pending = rows.map(row => {
    const id = String(row?.id ?? '');
    if (!/^\d{1,12}$/.test(id) || seen.has(id)) throw new Error('Invalid or duplicate identity ID');
    seen.add(id);
    const resourceId = kind + ':' + id;
    const name = (text(row.nameI18nKey) || (kind === 'effect' && text(row.title)) || prefix + 'data.' + id)
      .replace(/^effectPlayer\.names\./, 'effectPlayer.data.');
    const extras = [row.sourceName, row.sourceTitle, row.name, row.album].map(text).filter(v => v && !v.startsWith(prefix));
    const fallback = text(row.sourceName) || text(row.sourceTitle) ||
      (!text(row.name).startsWith(prefix) && text(row.name)) || kind + ' ' + id;
    const hasAudio = kind !== 'effect' || (row.hasAudio === true && !!text(row.audioPath));
    const duration = kind === 'bgm' ? Number(row.time ?? (Number(row.minute) * 60 + Number(row.second))) : Number(row.duration ?? undefined);
    const asset = { resourceId, id, kind, titles: {}, hasAudio,
      ...(Number.isFinite(duration) && duration >= 0 ? { duration } : {}),
      ...(typeof row.isLoop === 'boolean' ? { isLoop: row.isLoop } : {}),
      ...(text(row.giVersion) ? { giVersion: text(row.giVersion) } : {}),
      ...(row.category != null ? { category: String(row.category) } : {}) };
    return { asset, name: slot(name), fallback, extras, category: slot(categories.get(String(row.category))),
      tags: Array.isArray(row.tagList) ? row.tagList.map(tag => slot(prefix + 'tags.' + tag)) : [],
      album: slot(text(row.albumI18nKey) || prefix + 'album.' + row.album_id) };
  });

  return {
    addLocale(locale, rawDictionary) {
      const code = locales.find(tag => tag.toLowerCase() === String(locale).toLowerCase());
      if (!code || received.has(code) || !record(rawDictionary)) throw new Error('Invalid or duplicate identity locale');
      received.add(code);
      const position = locales.indexOf(code);
      const source = hasEntries(rawDictionary.translations) ? rawDictionary.translations : rawDictionary;
      for (const key in source) {
        if (!Object.hasOwn(source, key)) continue;
        const values = slots.get(key.startsWith(prefix) ? key : prefix + key);
        if (values && typeof source[key] === 'string') values[position] = text(source[key]);
      }
    },
    finish() {
      if (received.size !== locales.length) throw new Error('Incomplete identity locales');
      return pending.map(({ asset, name, fallback, extras, category, tags, album }) => {
        for (let i = 0; i < locales.length; i++) if (name[i]) asset.titles[locales[i]] = name[i];
        if (!asset.titles['zh-CN']) asset.titles['zh-CN'] = fallback;
        const values = [asset.id, ...Object.values(asset.titles), ...extras, ...category, ...tags.flat(), ...album];
        asset.facetTexts = { feature: [...new Set(values.filter(Boolean))].join('\n') };
        return asset;
      }).sort(compare);
    },
  };
}

function identityRow(asset) {
  const { resourceId, id, kind, titles, hasAudio, duration, isLoop, giVersion, category } = asset;
  const feature = asset.identityFeatureText ?? asset.facetTexts?.feature;
  if (typeof feature !== 'string') throw new Error('Missing identity feature text');
  // JSON.stringify omits undefined optional properties without changing order.
  return { resourceId, id, kind, titles, hasAudio, duration, isLoop, giVersion, category, facetTexts: { feature } };
}

export async function computeIdentityVersion(assets) {
  const counts = () => ({ sound: 0, effect: 0, bgm: 0 });
  const localeCounts = () => Object.fromEntries(locales.map(locale => [locale, 0]));
  const coverage = { total: assets.length, byKind: counts(), descriptions: counts(),
    detailedDescriptions: 0, audioDescriptions: 0, effectsWithAudio: 0, externalAudioDescriptions: 0,
    namesByLocale: localeCounts(), descriptionLocales: localeCounts(), describedAssetCount: 0, describedAudioAssetCount: 0 };
  const ordered = [...assets].sort(compare);
  for (const asset of ordered) {
    if (!Object.hasOwn(projects, asset.kind)) throw new Error('Unsupported identity kind');
    coverage.byKind[asset.kind]++;
    if (asset.kind === 'effect' && asset.hasAudio) coverage.effectsWithAudio++;
    for (const locale of locales) if (asset.titles[locale]) coverage.namesByLocale[locale]++;
  }
  const sources = Object.entries(projects).map(([kind, project]) => ({ project, count: coverage.byKind[kind], locales }));
  const header = { schemaVersion: 1, lexicalVersion: 2, sourceBase: 'ugc-tool-data', sources, coverage };
  const digest = typeof crypto.DigestStream === 'function' ? new crypto.DigestStream('SHA-256') : null;
  const writer = digest?.getWriter();
  // Node fixture runs use the built-in incremental hasher without a Node import in the Worker.
  const hash = writer ? null : globalThis.process.getBuiltinModule('node:crypto').createHash('sha256');
  const encoder = new TextEncoder();
  let buffer = JSON.stringify(header).slice(0, -1) + ',"assets":[';
  const flush = async () => {
    if (writer) await writer.write(encoder.encode(buffer));
    else hash.update(buffer);
    buffer = '';
  };
  for (let i = 0; i < ordered.length; i++) {
    buffer += (i ? ',' : '') + JSON.stringify(identityRow(ordered[i]));
    if (buffer.length >= 32768) await flush();
  }
  buffer += ']}';
  await flush();
  if (!writer) return hash.digest('hex');
  await writer.close();
  return Array.from(new Uint8Array(await digest.digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
