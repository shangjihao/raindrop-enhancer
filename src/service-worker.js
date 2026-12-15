importScripts("bv.js");

const API_BASE = "https://api.raindrop.io/rest/v1";
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_PAGES = 200;
const PAGE_SIZE = 50;
const COLLECTION_NOTES_COOLDOWN_MS = 30 * 1000;
const NOTE_FETCH_CONCURRENCY = 4;
const VIDEO_SEARCHES = [
  "link:bilibili.com/video/",
  "link:youtube.com/",
  "link:youtu.be/"
];

let cachedIndex = null;
let cacheCreatedAt = 0;
let indexRequest = null;
let cachedTagCatalog = null;
let tagCatalogCreatedAt = 0;
let tagCatalogRequest = null;
let cachedCollectionCatalog = null;
let collectionCatalogCreatedAt = 0;
let collectionCatalogRequest = null;
const noteCache = new Map();
const collectionNoteFetchAt = new Map();

void restrictLocalStorage();

chrome.runtime.onInstalled.addListener(() => {
  void restrictLocalStorage();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: normalizeError(error)
      });
    });

  return true;
});

async function restrictLocalStorage() {
  if (typeof chrome.storage.local.setAccessLevel === "function") {
    await chrome.storage.local.setAccessLevel({
      accessLevel: "TRUSTED_CONTEXTS"
    });
  }
}

async function handleMessage(message) {
  switch (message && message.type) {
    case "GET_CONFIG":
      return getConfig();
    case "SAVE_TOKEN":
      return saveToken(message.token);
    case "CLEAR_TOKEN":
      return clearToken();
    case "TEST_TOKEN":
      return testToken(message.token);
    case "GET_PAGE_STATE":
      return getPageState(message);
    case "GET_RAINDROP_NOTES":
      return getRaindropNotes(message);
    case "GET_RAINDROP_ITEM":
      return getRaindropItem(message);
    case "GET_TAGS":
      return getTags();
    case "GET_COLLECTIONS":
      return getCollections();
    case "CREATE_RAINDROP":
      return createRaindrop(message);
    case "UPDATE_NOTE":
      return updateNote(message);
    case "UPDATE_TAGS":
      return updateTags(message);
    case "UPDATE_COLLECTION":
      return updateCollection(message);
    default:
      return { ok: false, error: "unknown_request" };
  }
}

async function getConfig() {
  const { raindropToken = "" } = await chrome.storage.local.get("raindropToken");
  return {
    ok: true,
    hasToken: Boolean(raindropToken)
  };
}

async function saveToken(value) {
  const token = typeof value === "string" ? value.trim() : "";
  if (!token) {
    return { ok: false, error: "empty_token" };
  }

  const user = await apiRequest("/user", { token });
  await chrome.storage.local.set({ raindropToken: token });
  invalidateCache();

  return {
    ok: true,
    user: {
      name: user.user && (user.user.fullName || user.user.email)
    }
  };
}

async function clearToken() {
  await chrome.storage.local.remove("raindropToken");
  invalidateCache();
  return { ok: true };
}

async function testToken(value) {
  const typedToken = typeof value === "string" ? value.trim() : "";
  const token = typedToken || await getStoredToken();
  if (!token) {
    return { ok: false, error: "missing_token" };
  }

  const user = await apiRequest("/user", { token });
  return {
    ok: true,
    user: {
      name: user.user && (user.user.fullName || user.user.email)
    }
  };
}

async function getPageState(message) {
  const requested = [];

  if (Array.isArray(message.videoKeys)) {
    for (const value of message.videoKeys) {
      const video = RaindropVideo.parseVideoKey(value);
      if (video) {
        requested.push({ video, responseKey: video.key });
      }
    }
  } else if (Array.isArray(message.bvids)) {
    for (const value of message.bvids) {
      const bvid = RaindropBV.extractBvid(value);
      if (bvid) {
        requested.push({
          video: { platform: "bilibili", id: bvid, key: `bilibili:${bvid}` },
          responseKey: bvid
        });
      }
    }
  }

  const [index, collections] = await Promise.all([
    getRaindropIndex(),
    getCollectionCatalog().catch(() => [])
  ]);
  const items = Object.create(null);

  for (const { video, responseKey } of requested) {
    const item = index[video.key];
    if (item) {
      items[responseKey] = publicItem(item, collections);
    }
  }

  return { ok: true, items };
}

async function getRaindropNotes(message) {
  const rawIds = Array.isArray(message && message.ids) ? message.ids : [];
  const ids = [];
  const seen = new Set();

  for (const rawId of rawIds) {
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
    if (ids.length >= 100) {
      break;
    }
  }

  if (!ids.length) {
    return { ok: true, notes: Object.create(null) };
  }

  const token = await getStoredToken();
  if (!token) {
    return { ok: false, error: "missing_token" };
  }

  const forceRefresh = Boolean(message && message.forceRefresh);
  const now = Date.now();
  const notes = Object.create(null);
  let missingIds = [];

  for (const id of ids) {
    const cached = !forceRefresh ? noteCache.get(id) : null;
    if (cached && now - cached.cachedAt < CACHE_TTL_MS) {
      notes[id] = cached.note;
    } else {
      missingIds.push(id);
    }
  }

  const collectionId = normalizeNoteCollectionId(message && message.collectionId);
  if (
    !forceRefresh &&
    collectionId !== null &&
    missingIds.length >= 2 &&
    now - (collectionNoteFetchAt.get(collectionId) || 0) >= COLLECTION_NOTES_COOLDOWN_MS
  ) {
    collectionNoteFetchAt.set(collectionId, now);
    try {
      const query = new URLSearchParams({
        perpage: String(PAGE_SIZE),
        page: "0"
      });
      const result = await apiRequest(`/raindrops/${collectionId}?${query}`, { token });
      const fetchedAt = Date.now();
      for (const item of Array.isArray(result.items) ? result.items : []) {
        const itemId = Number(item && item._id);
        if (!Number.isSafeInteger(itemId) || itemId <= 0) {
          continue;
        }
        const noteText = typeof item.note === "string" ? item.note : "";
        noteCache.set(itemId, { note: noteText, cachedAt: fetchedAt });
      }
      const stillMissing = [];
      for (const id of missingIds) {
        const entry = noteCache.get(id);
        if (entry && fetchedAt - entry.cachedAt < CACHE_TTL_MS) {
          notes[id] = entry.note;
        } else {
          stillMissing.push(id);
        }
      }
      missingIds = stillMissing;
    } catch (error) {
      if (error && error.status === 401) {
        throw error;
      }
    }
  }

  if (missingIds.length) {
    let fatalError = null;
    await runWithConcurrency(missingIds, NOTE_FETCH_CONCURRENCY, async (id) => {
      if (fatalError) {
        return;
      }
      try {
        const result = await apiRequest(`/raindrop/${id}`, { token });
        const noteText = result && result.item && typeof result.item.note === "string"
          ? result.item.note
          : "";
        noteCache.set(id, { note: noteText, cachedAt: Date.now() });
        notes[id] = noteText;
      } catch (error) {
        if (error && error.status === 401) {
          fatalError = error;
        }
      }
    });
    if (fatalError) {
      throw fatalError;
    }
  }

  return { ok: true, notes };
}

async function getRaindropItem(message) {
  const id = Number(message && message.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { ok: false, error: "invalid_id" };
  }

  const token = await getStoredToken();
  if (!token) {
    return { ok: false, error: "missing_token" };
  }

  const result = await apiRequest(`/raindrop/${id}`, { token });
  if (!result || !result.item) {
    return { ok: false, error: "not_found" };
  }

  const note = typeof result.item.note === "string" ? result.item.note : "";
  noteCache.set(id, { note, cachedAt: Date.now() });

  return {
    ok: true,
    item: {
      id: result.item._id,
      title: result.item.title || "",
      note,
      tags: RaindropVideo.normalizeTags(result.item.tags)
    }
  };
}

function normalizeNoteCollectionId(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id)) {
    return null;
  }
  if (id === 0 || id === -1 || id === -99 || id > 0) {
    return id;
  }
  return null;
}

async function runWithConcurrency(items, limit, worker) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      await worker(current);
    }
  });
  await Promise.all(workers);
}

async function createRaindrop(message) {
  const video = RaindropVideo.normalizeVideo(message && message.video) || (
    RaindropBV.extractBvid(message && message.bvid)
      ? RaindropVideo.normalizeVideo({ platform: "bilibili", id: message.bvid })
      : null
  );
  if (!video) {
    return { ok: false, error: "invalid_video" };
  }

  const index = await getRaindropIndex();
  if (index[video.key]) {
    const collections = await getCollectionCatalog().catch(() => []);
    return {
      ok: true,
      item: publicItem(index[video.key], collections),
      existed: true
    };
  }

  const title = cleanTitle(message.title) || video.id;
  const result = await apiRequest("/raindrop", {
    method: "POST",
    body: {
      link: RaindropVideo.canonicalVideoUrl(video),
      title,
      type: "video",
      collection: { $id: -1 },
      pleaseParse: {}
    }
  });

  if (!result.item) {
    throw new Error("invalid_response");
  }

  cachedIndex = cachedIndex || Object.create(null);
  cachedIndex[video.key] = result.item;
  cacheCreatedAt = Date.now();

  return {
    ok: true,
    item: publicItem(result.item, [{ id: -1, title: "未分类" }]),
    existed: false
  };
}

async function updateNote(message) {
  const id = Number(message && message.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { ok: false, error: "invalid_id" };
  }

  const note = typeof message.note === "string"
    ? message.note.slice(0, 10000)
    : "";

  await apiRequest(`/raindrop/${id}`, {
    method: "PUT",
    body: { note }
  });

  const video = RaindropVideo.normalizeVideo(message && message.video) || (
    RaindropBV.extractBvid(message && message.bvid)
      ? RaindropVideo.normalizeVideo({ platform: "bilibili", id: message.bvid })
      : null
  );
  if (video && cachedIndex && cachedIndex[video.key] && cachedIndex[video.key]._id === id) {
    cachedIndex[video.key] = {
      ...cachedIndex[video.key],
      note,
      lastUpdate: new Date().toISOString()
    };
  }
  noteCache.set(id, { note, cachedAt: Date.now() });

  return { ok: true, note };
}

async function updateTags(message) {
  const id = Number(message && message.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { ok: false, error: "invalid_id" };
  }

  const tags = RaindropVideo.normalizeTags(message && message.tags);

  await apiRequest(`/raindrop/${id}`, {
    method: "PUT",
    body: { tags }
  });

  const video = RaindropVideo.normalizeVideo(message && message.video) || (
    RaindropBV.extractBvid(message && message.bvid)
      ? RaindropVideo.normalizeVideo({ platform: "bilibili", id: message.bvid })
      : null
  );
  if (video && cachedIndex && cachedIndex[video.key] && cachedIndex[video.key]._id === id) {
    cachedIndex[video.key] = {
      ...cachedIndex[video.key],
      tags,
      lastUpdate: new Date().toISOString()
    };
  }

  if (cachedTagCatalog) {
    const known = new Set(cachedTagCatalog);
    const added = tags.filter((tag) => !known.has(tag));
    cachedTagCatalog = [...added, ...cachedTagCatalog];
  }

  return { ok: true, tags };
}

async function updateCollection(message) {
  const id = Number(message && message.id);
  const collectionId = Number(message && message.collectionId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { ok: false, error: "invalid_id" };
  }
  if (!Number.isSafeInteger(collectionId) || (collectionId !== -1 && collectionId <= 0)) {
    return { ok: false, error: "invalid_collection" };
  }

  const collections = await getCollectionCatalog();
  const collection = collections.find(({ id: candidate }) => candidate === collectionId);
  if (!collection || collection.writable === false) {
    return { ok: false, error: "invalid_collection" };
  }

  await apiRequest(`/raindrop/${id}`, {
    method: "PUT",
    body: { collection: { $id: collectionId } }
  });

  const video = RaindropVideo.normalizeVideo(message && message.video) || (
    RaindropBV.extractBvid(message && message.bvid)
      ? RaindropVideo.normalizeVideo({ platform: "bilibili", id: message.bvid })
      : null
  );
  if (video && cachedIndex && cachedIndex[video.key] && cachedIndex[video.key]._id === id) {
    cachedIndex[video.key] = {
      ...cachedIndex[video.key],
      collection: { $id: collectionId },
      lastUpdate: new Date().toISOString()
    };
  }

  return {
    ok: true,
    collection: publicCollection(collection)
  };
}

async function getTags() {
  if (cachedTagCatalog && Date.now() - tagCatalogCreatedAt < CACHE_TTL_MS) {
    return { ok: true, tags: cachedTagCatalog };
  }

  if (!tagCatalogRequest) {
    tagCatalogRequest = fetchTagCatalog().finally(() => {
      tagCatalogRequest = null;
    });
  }

  return { ok: true, tags: await tagCatalogRequest };
}

async function getCollections() {
  return { ok: true, collections: await getCollectionCatalog() };
}

async function getCollectionCatalog() {
  if (cachedCollectionCatalog && Date.now() - collectionCatalogCreatedAt < CACHE_TTL_MS) {
    return cachedCollectionCatalog;
  }

  if (!collectionCatalogRequest) {
    collectionCatalogRequest = fetchCollectionCatalog().finally(() => {
      collectionCatalogRequest = null;
    });
  }

  return collectionCatalogRequest;
}

async function fetchCollectionCatalog() {
  const [userResult, rootResult, childResult] = await Promise.all([
    apiRequest("/user"),
    apiRequest("/collections"),
    apiRequest("/collections/childrens")
  ]);
  const roots = normalizeCollections(rootResult.items);
  const children = normalizeCollections(childResult.items);
  const rootsById = new Map(roots.map((collection) => [collection.id, collection]));
  const childrenByParent = new Map();

  for (const child of children) {
    const siblings = childrenByParent.get(child.parentId) || [];
    siblings.push(child);
    childrenByParent.set(child.parentId, siblings);
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort(compareCollectionOrder);
  }

  const catalog = [{
    id: -1,
    title: "未分类",
    depth: 0,
    group: "",
    color: "#8b949e",
    writable: true
  }];
  const added = new Set();

  const appendBranch = (collection, depth, group, ancestry = new Set()) => {
    if (!collection || added.has(collection.id) || ancestry.has(collection.id)) {
      return;
    }
    added.add(collection.id);
    catalog.push({ ...collection, depth, group });
    const nextAncestry = new Set(ancestry).add(collection.id);
    for (const child of childrenByParent.get(collection.id) || []) {
      appendBranch(child, depth + 1, group, nextAncestry);
    }
  };

  const groups = Array.isArray(userResult.user && userResult.user.groups)
    ? [...userResult.user.groups].sort((left, right) => (left.sort || 0) - (right.sort || 0))
    : [];
  for (const group of groups) {
    for (const rootId of Array.isArray(group.collections) ? group.collections : []) {
      appendBranch(rootsById.get(Number(rootId)), 0, String(group.title || ""));
    }
  }
  for (const root of [...roots].sort(compareCollectionOrder)) {
    appendBranch(root, 0, "");
  }

  cachedCollectionCatalog = catalog;
  collectionCatalogCreatedAt = Date.now();
  return catalog;
}

function normalizeCollections(items) {
  const collections = [];
  for (const item of Array.isArray(items) ? items : []) {
    const id = Number(item && item._id);
    if (!Number.isSafeInteger(id) || id <= 0 || typeof item.title !== "string") {
      continue;
    }
    const parentId = item.parent ? Number(item.parent.$id) : null;
    collections.push({
      id,
      title: item.title.trim() || "未命名收藏夹",
      parentId: Number.isSafeInteger(parentId) && parentId > 0
        ? parentId
        : null,
      sort: Number.isFinite(item.sort) ? item.sort : 0,
      color: /^#[0-9a-f]{6}$/i.test(item.color || "") ? item.color : "#8b949e",
      writable: !item.access || ![1, 2].includes(item.access.level)
    });
  }
  return collections;
}

function compareCollectionOrder(left, right) {
  return right.sort - left.sort || left.title.localeCompare(right.title);
}

async function fetchTagCatalog() {
  const result = await apiRequest("/tags/0");
  const entries = [];

  for (const [index, item] of (Array.isArray(result.items) ? result.items : []).entries()) {
    const name = RaindropVideo.normalizeTags([item && item._id])[0];
    if (!name) {
      continue;
    }
    entries.push({
      name,
      count: Number.isFinite(item.count) ? item.count : 0,
      index
    });
  }

  entries.sort((left, right) => right.count - left.count || left.index - right.index);
  cachedTagCatalog = RaindropVideo.normalizeTags(entries.map(({ name }) => name));
  tagCatalogCreatedAt = Date.now();
  return cachedTagCatalog;
}

async function getRaindropIndex() {
  if (cachedIndex && Date.now() - cacheCreatedAt < CACHE_TTL_MS) {
    return cachedIndex;
  }

  if (!indexRequest) {
    indexRequest = fetchRaindropIndex().finally(() => {
      indexRequest = null;
    });
  }

  return indexRequest;
}

async function fetchRaindropIndex() {
  const resultSets = await Promise.all(VIDEO_SEARCHES.map(fetchItemsForSearch));
  const allItems = resultSets.flat();
  cachedIndex = RaindropVideo.newestVideosByCreated(allItems);
  cacheCreatedAt = Date.now();
  return cachedIndex;
}

async function fetchItemsForSearch(search) {
  const allItems = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      search,
      sort: "-created",
      page: String(page),
      perpage: String(PAGE_SIZE),
      nested: "true"
    });
    const result = await apiRequest(`/raindrops/0?${query}`);
    const items = Array.isArray(result.items) ? result.items : [];
    allItems.push(...items);

    if (items.length < PAGE_SIZE) {
      return allItems;
    }
  }

  throw new Error("too_many_pages");
}

async function apiRequest(path, options = {}) {
  const token = options.token || await getStoredToken();
  if (!token) {
    throw new Error("missing_token");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(`${API_BASE}${path}`, {
      method: options.method || "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal
    });

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      // The HTTP status below still provides a useful diagnostic.
    }

    if (!response.ok || !payload || payload.result === false) {
      const error = new Error(payload && (payload.errorMessage || payload.error) || `http_${response.status}`);
      error.status = response.status;
      throw error;
    }

    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

async function getStoredToken() {
  const { raindropToken = "" } = await chrome.storage.local.get("raindropToken");
  return raindropToken;
}

function publicItem(item, collections = []) {
  const collectionId = Number(item.collection && item.collection.$id);
  const collection = collections.find(({ id }) => id === collectionId) || (
    collectionId === -1
      ? { id: -1, title: "未分类" }
      : { id: collectionId, title: "收藏夹" }
  );
  return {
    id: item._id,
    title: item.title || "",
    note: item.note || "",
    tags: RaindropVideo.normalizeTags(item.tags),
    collection: publicCollection(collection),
    created: item.created || ""
  };
}

function publicCollection(collection) {
  return {
    id: collection.id,
    title: collection.title
  };
}

function cleanTitle(value) {
  if (typeof value !== "string") {
    return "";
  }

  const title = value.replace(/\s+/g, " ").trim().slice(0, 1000);
  return /^(?:true|false|null|undefined)$/i.test(title) ? "" : title;
}

function invalidateCache() {
  cachedIndex = null;
  cacheCreatedAt = 0;
  indexRequest = null;
  cachedTagCatalog = null;
  tagCatalogCreatedAt = 0;
  tagCatalogRequest = null;
  cachedCollectionCatalog = null;
  collectionCatalogCreatedAt = 0;
  collectionCatalogRequest = null;
  noteCache.clear();
  collectionNoteFetchAt.clear();
}

function normalizeError(error) {
  if (error && error.name === "AbortError") {
    return "timeout";
  }
  if (error && error.status === 401) {
    return "invalid_token";
  }
  return error && error.message || "request_failed";
}
