import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const bvSource = readFileSync(new URL("../src/bv.js", import.meta.url), "utf8");
const workerSource = readFileSync(
  new URL("../src/service-worker.js", import.meta.url),
  "utf8"
);

function createWorker({
  items = [],
  collectionItems = {},
  singleItems = {},
  tagItems = [],
  rootCollections = [],
  childCollections = [],
  groups = [],
  failCollections = false,
  token = "test-token"
} = {}) {
  let messageListener;
  const stored = token ? { raindropToken: token } : {};
  const requests = [];

  const chrome = {
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: {
        addListener(listener) {
          messageListener = listener;
        }
      }
    },
    storage: {
      local: {
        async get(key) {
          return { [key]: stored[key] };
        },
        async set(values) {
          Object.assign(stored, values);
        },
        async remove(key) {
          delete stored[key];
        },
        async setAccessLevel() {}
      }
    }
  };

  const fetch = async (url, options) => {
    requests.push({
      url: String(url),
      method: options.method,
      body: options.body ? JSON.parse(options.body) : null
    });

    if (String(url).includes("/raindrops/0?")) {
      return response({ result: true, items });
    }
    const collectionMatch = String(url).match(/\/raindrops\/(-?\d+)\?/);
    if (collectionMatch) {
      const colId = collectionMatch[1];
      return response({ result: true, items: collectionItems[colId] || [] });
    }
    const singleMatch = String(url).match(/\/raindrop\/(\d+)$/);
    if (singleMatch && options.method === "GET") {
      const item = singleItems[singleMatch[1]];
      return item
        ? response({ result: true, item })
        : response({ result: false, error: "not_found" }, 404);
    }
    if (String(url).endsWith("/tags/0")) {
      return response({ result: true, items: tagItems });
    }
    if (String(url).endsWith("/collections/childrens")) {
      return failCollections
        ? response({ result: false, error: "unavailable" }, 503)
        : response({ result: true, items: childCollections });
    }
    if (String(url).endsWith("/collections")) {
      return failCollections
        ? response({ result: false, error: "unavailable" }, 503)
        : response({ result: true, items: rootCollections });
    }
    if (String(url).endsWith("/raindrop") && options.method === "POST") {
      return response({
        result: true,
        item: {
          _id: 99,
          ...JSON.parse(options.body),
          note: "",
          created: "2026-07-31T00:00:00.000Z"
        }
      });
    }
    if (String(url).includes("/raindrop/") && options.method === "PUT") {
      return response({ result: true });
    }
    if (String(url).endsWith("/user")) {
      return response({ result: true, user: { fullName: "Tester", groups } });
    }

    return response({ result: false, error: "unexpected" }, 404);
  };

  const context = vm.createContext({
    AbortController,
    URL,
    URLSearchParams,
    chrome,
    clearTimeout,
    console,
    fetch,
    globalThis: null,
    importScripts() {},
    setTimeout
  });
  context.globalThis = context;
  vm.runInContext(bvSource, context);
  vm.runInContext(workerSource, context);

  async function dispatch(message) {
    return new Promise((resolve) => {
      const asyncResponse = messageListener(message, {}, resolve);
      assert.equal(asyncResponse, true);
    });
  }

  return { dispatch, requests, stored };
}

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    }
  };
}

test("builds a BV index and keeps the newest created duplicate", async () => {
  const { dispatch, requests } = createWorker({
    items: [
      {
        _id: 2,
        link: "https://www.bilibili.com/video/BV1xx411c7mD",
        note: "new",
        created: "2026-01-01T00:00:00.000Z"
      },
      {
        _id: 1,
        link: "https://www.bilibili.com/video/BV1xx411c7mD?spm=old",
        note: "old",
        created: "2025-01-01T00:00:00.000Z"
      }
    ]
  });

  const result = await dispatch({
    type: "GET_PAGE_STATE",
    bvids: ["BV1xx411c7mD"]
  });

  assert.equal(result.ok, true);
  assert.equal(result.items.BV1xx411c7mD.id, 2);
  assert.equal(result.items.BV1xx411c7mD.note, "new");
  assert.match(requests[0].url, /search=link%3Abilibili\.com%2Fvideo%2F/);
  assert.match(requests[0].url, /sort=-created/);
});

test("creates a canonical video in Unsorted", async () => {
  const { dispatch, requests } = createWorker();

  const result = await dispatch({
    type: "CREATE_RAINDROP",
    bvid: "BV1xx411c7mD",
    title: "  A   useful video  "
  });

  assert.equal(result.ok, true);
  const createRequest = requests.find((request) => request.method === "POST");
  assert.equal(
    createRequest.body.link,
    "https://www.bilibili.com/video/BV1xx411c7mD/"
  );
  assert.equal(createRequest.body.title, "A useful video");
  assert.equal(createRequest.body.collection.$id, -1);
});

test("keeps a successful Unsorted save independent from the collection catalog", async () => {
  const { dispatch } = createWorker({ failCollections: true });

  const result = await dispatch({
    type: "CREATE_RAINDROP",
    video: { platform: "youtube", id: "dQw4w9WgXcQ" },
    title: "YouTube video"
  });

  assert.equal(result.ok, true);
  assert.deepEqual({ ...result.item.collection }, { id: -1, title: "未分类" });
});

test("returns an existing raindrop when the collection catalog is unavailable", async () => {
  const { dispatch, requests } = createWorker({
    items: [{
      _id: 42,
      link: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      collection: { $id: 12 },
      created: "2026-01-01T00:00:00.000Z"
    }],
    failCollections: true
  });

  const result = await dispatch({
    type: "CREATE_RAINDROP",
    video: { platform: "youtube", id: "dQw4w9WgXcQ" },
    title: "YouTube video"
  });

  assert.equal(result.ok, true);
  assert.equal(result.existed, true);
  assert.deepEqual({ ...result.item.collection }, { id: 12, title: "收藏夹" });
  assert.equal(requests.some(({ method }) => method === "POST"), false);
});

test("updates only the selected raindrop note", async () => {
  const { dispatch, requests } = createWorker();

  const result = await dispatch({
    type: "UPDATE_NOTE",
    id: 42,
    bvid: "BV1xx411c7mD",
    note: "remember this"
  });

  assert.equal(result.ok, true);
  assert.equal(result.note, "remember this");
  const updateRequest = requests.find((request) => request.method === "PUT");
  assert.match(updateRequest.url, /\/raindrop\/42$/);
  assert.deepEqual(updateRequest.body, { note: "remember this" });
});

test("returns raindrop tags with page state", async () => {
  const { dispatch } = createWorker({
    items: [{
      _id: 42,
      link: "https://www.bilibili.com/video/BV1xx411c7mD",
      note: "",
      tags: ["浏览器扩展", "教程"],
      created: "2026-01-01T00:00:00.000Z"
    }]
  });

  const result = await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["bilibili:BV1xx411c7mD"]
  });

  assert.deepEqual(
    Array.from(result.items["bilibili:BV1xx411c7mD"].tags),
    ["浏览器扩展", "教程"]
  );
});

test("returns the current collection name with page state", async () => {
  const { dispatch } = createWorker({
    items: [{
      _id: 42,
      link: "https://www.bilibili.com/video/BV1xx411c7mD",
      collection: { $id: 12 },
      created: "2026-01-01T00:00:00.000Z"
    }],
    rootCollections: [{ _id: 12, title: "稍后观看", sort: 20 }],
    groups: [{ title: "我的收藏", sort: 0, collections: [12] }]
  });

  const result = await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["bilibili:BV1xx411c7mD"]
  });

  assert.deepEqual(
    { ...result.items["bilibili:BV1xx411c7mD"].collection },
    { id: 12, title: "稍后观看" }
  );
});

test("keeps page state available when the collection catalog is unavailable", async () => {
  const { dispatch } = createWorker({
    items: [{
      _id: 42,
      link: "https://www.bilibili.com/video/BV1xx411c7mD",
      collection: { $id: 12 },
      created: "2026-01-01T00:00:00.000Z"
    }],
    failCollections: true
  });

  const result = await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["bilibili:BV1xx411c7mD"]
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    { ...result.items["bilibili:BV1xx411c7mD"].collection },
    { id: 12, title: "收藏夹" }
  );
});

test("returns Unsorted and nested collections in Raindrop account order", async () => {
  const { dispatch, requests } = createWorker({
    rootCollections: [
      { _id: 10, title: "个人", parent: null, color: "#ff0000", sort: 10 },
      { _id: 20, title: "工作", parent: null, color: "#0000ff", sort: 20 }
    ],
    childCollections: [
      { _id: 11, title: "阅读", parent: { $id: 10 }, sort: 30 },
      { _id: 12, title: "视频", parent: { $id: 10 }, sort: 20 },
      { _id: 13, title: "前端", parent: { $id: 11 }, sort: 10 }
    ],
    groups: [{ title: "默认", sort: 0, collections: [20, 10] }]
  });

  const first = await dispatch({ type: "GET_COLLECTIONS" });
  const second = await dispatch({ type: "GET_COLLECTIONS" });

  assert.equal(first.ok, true);
  assert.deepEqual(
    Array.from(first.collections, ({ id, title, depth, group }) => ({ id, title, depth, group })),
    [
      { id: -1, title: "未分类", depth: 0, group: "" },
      { id: 20, title: "工作", depth: 0, group: "默认" },
      { id: 10, title: "个人", depth: 0, group: "默认" },
      { id: 11, title: "阅读", depth: 1, group: "默认" },
      { id: 13, title: "前端", depth: 2, group: "默认" },
      { id: 12, title: "视频", depth: 1, group: "默认" }
    ]
  );
  assert.deepEqual(Array.from(second.collections), Array.from(first.collections));
  assert.equal(requests.filter(({ url }) => url.endsWith("/collections")).length, 1);
  assert.equal(requests.filter(({ url }) => url.endsWith("/collections/childrens")).length, 1);
  assert.equal(requests.filter(({ url }) => url.endsWith("/user")).length, 1);
});

test("moves a raindrop and updates its cached collection", async () => {
  const { dispatch, requests } = createWorker({
    items: [{
      _id: 42,
      link: "https://www.bilibili.com/video/BV1xx411c7mD",
      collection: { $id: 10 },
      created: "2026-01-01T00:00:00.000Z"
    }],
    rootCollections: [
      { _id: 10, title: "个人", sort: 20 },
      { _id: 20, title: "工作", sort: 10 }
    ],
    groups: [{ title: "默认", sort: 0, collections: [10, 20] }]
  });

  await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["bilibili:BV1xx411c7mD"]
  });
  const moved = await dispatch({
    type: "UPDATE_COLLECTION",
    id: 42,
    video: { platform: "bilibili", id: "BV1xx411c7mD" },
    collectionId: 20
  });
  const refreshed = await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["bilibili:BV1xx411c7mD"]
  });

  assert.deepEqual({ ...moved.collection }, { id: 20, title: "工作" });
  const updateRequest = requests.find(({ method, body }) => (
    method === "PUT" && body && body.collection
  ));
  assert.deepEqual(updateRequest.body, { collection: { $id: 20 } });
  assert.deepEqual(
    { ...refreshed.items["bilibili:BV1xx411c7mD"].collection },
    { id: 20, title: "工作" }
  );
});

test("rejects moving a raindrop into a read-only collection", async () => {
  const { dispatch, requests } = createWorker({
    rootCollections: [{
      _id: 30,
      title: "团队只读",
      sort: 10,
      access: { level: 2, draggable: false }
    }],
    groups: [{ title: "共享", sort: 0, collections: [30] }]
  });

  const catalog = await dispatch({ type: "GET_COLLECTIONS" });
  const result = await dispatch({
    type: "UPDATE_COLLECTION",
    id: 42,
    video: { platform: "bilibili", id: "BV1xx411c7mD" },
    collectionId: 30
  });

  assert.equal(catalog.collections.find(({ id }) => id === 30).writable, false);
  assert.deepEqual({ ...result }, { ok: false, error: "invalid_collection" });
  assert.equal(requests.some(({ method }) => method === "PUT"), false);
});

test("returns popular account tags from one cached request", async () => {
  const { dispatch, requests } = createWorker({
    tagItems: [
      { _id: "AI", count: 2 },
      { _id: "Career", count: 8 },
      { _id: "", count: 20 },
      { _id: "FDE", count: 5 }
    ]
  });

  const first = await dispatch({ type: "GET_TAGS" });
  const second = await dispatch({ type: "GET_TAGS" });

  assert.deepEqual(Array.from(first.tags), ["Career", "FDE", "AI"]);
  assert.deepEqual(Array.from(second.tags), ["Career", "FDE", "AI"]);
  assert.equal(
    requests.filter((request) => request.url.endsWith("/tags/0")).length,
    1
  );
});

test("normalizes saved tags and updates the cached raindrop", async () => {
  const { dispatch, requests } = createWorker({
    items: [{
      _id: 42,
      link: "https://www.bilibili.com/video/BV1xx411c7mD",
      note: "",
      tags: ["旧标签"],
      created: "2026-01-01T00:00:00.000Z"
    }]
  });

  await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["bilibili:BV1xx411c7mD"]
  });
  const result = await dispatch({
    type: "UPDATE_TAGS",
    id: 42,
    video: { platform: "bilibili", id: "BV1xx411c7mD" },
    tags: [" 教程 ", "", "效率", "教程", null]
  });
  const refreshed = await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["bilibili:BV1xx411c7mD"]
  });

  assert.deepEqual(Array.from(result.tags), ["教程", "效率"]);
  const updateRequest = requests.find((request) => request.method === "PUT");
  assert.deepEqual(updateRequest.body, { tags: ["教程", "效率"] });
  assert.deepEqual(
    Array.from(refreshed.items["bilibili:BV1xx411c7mD"].tags),
    ["教程", "效率"]
  );
});

test("finds a YouTube bookmark by video id", async () => {
  const { dispatch } = createWorker({
    items: [{
      _id: 55,
      link: "https://youtu.be/dQw4w9WgXcQ?t=10",
      note: "classic",
      created: "2026-01-01T00:00:00.000Z"
    }]
  });

  const result = await dispatch({
    type: "GET_PAGE_STATE",
    videoKeys: ["youtube:dQw4w9WgXcQ"]
  });

  assert.equal(result.ok, true);
  assert.equal(result.items["youtube:dQw4w9WgXcQ"].id, 55);
  assert.equal(result.items["youtube:dQw4w9WgXcQ"].note, "classic");
});

test("creates a canonical YouTube video in Unsorted", async () => {
  const { dispatch, requests } = createWorker();

  const result = await dispatch({
    type: "CREATE_RAINDROP",
    video: { platform: "youtube", id: "dQw4w9WgXcQ" },
    title: "YouTube video"
  });

  assert.equal(result.ok, true);
  const createRequest = requests.find((request) => request.method === "POST");
  assert.equal(createRequest.body.link, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(createRequest.body.collection.$id, -1);
});

test("rejects boolean-like YouTube titles", async () => {
  const { dispatch, requests } = createWorker();

  const result = await dispatch({
    type: "CREATE_RAINDROP",
    video: { platform: "youtube", id: "dQw4w9WgXcQ" },
    title: "true"
  });

  assert.equal(result.ok, true);
  const createRequest = requests.find((request) => request.method === "POST");
  assert.equal(createRequest.body.title, "dQw4w9WgXcQ");
});

test("batch-fetches collection notes, falls back to single item, and caches results", async () => {
  const { dispatch, requests } = createWorker({
    collectionItems: {
      "2026": [
        { _id: 101, note: "## First\n\n- item one" },
        { _id: 102, note: "Second **note**" }
      ]
    },
    singleItems: {
      "103": { _id: 103, note: "> Third note on page 2" }
    }
  });

  const first = await dispatch({
    type: "GET_RAINDROP_NOTES",
    collectionId: 2026,
    ids: [101, 102, 103]
  });

  assert.equal(first.ok, true);
  assert.equal(first.notes[101], "## First\n\n- item one");
  assert.equal(first.notes[102], "Second **note**");
  assert.equal(first.notes[103], "> Third note on page 2");
  assert.equal(requests.length, 2);
  assert.ok(requests[0].url.includes("/raindrops/2026?"));
  assert.ok(requests[1].url.endsWith("/raindrop/103"));

  // Second call hits cache with zero extra requests.
  const second = await dispatch({
    type: "GET_RAINDROP_NOTES",
    collectionId: 2026,
    ids: [101, 103]
  });
  assert.equal(second.ok, true);
  assert.equal(second.notes[101], "## First\n\n- item one");
  assert.equal(second.notes[103], "> Third note on page 2");
  assert.equal(requests.length, 2);
});

test("forceRefresh re-fetches updated note directly", async () => {
  const singleItems = {
    "101": { _id: 101, note: "Initial note" }
  };
  const { dispatch, requests } = createWorker({ singleItems });

  const first = await dispatch({
    type: "GET_RAINDROP_NOTES",
    ids: [101]
  });
  assert.equal(first.ok, true);
  assert.equal(first.notes[101], "Initial note");
  assert.equal(requests.length, 1);

  singleItems["101"] = { _id: 101, note: "### Updated note" };
  const refreshed = await dispatch({
    type: "GET_RAINDROP_NOTES",
    ids: [101],
    forceRefresh: true
  });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.notes[101], "### Updated note");
  assert.equal(requests.length, 2);
});

test("returns missing_token when fetching notes without a configured token", async () => {
  const { dispatch, requests } = createWorker({ token: "" });

  const result = await dispatch({
    type: "GET_RAINDROP_NOTES",
    ids: [101]
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "missing_token");
  assert.equal(requests.length, 0);
});

test("fetches a single raindrop item with note and normalized tags", async () => {
  const { dispatch } = createWorker({
    singleItems: {
      "202": {
        _id: 202,
        title: "Article title",
        note: "## Key takeaway",
        tags: ["Reading", " Reading ", "AI"]
      }
    }
  });

  const result = await dispatch({
    type: "GET_RAINDROP_ITEM",
    id: 202
  });

  assert.equal(result.ok, true);
  assert.equal(result.item.id, 202);
  assert.equal(result.item.note, "## Key takeaway");
  assert.deepEqual(Array.from(result.item.tags), ["Reading", "AI"]);
});
