import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const bvSource = readFileSync(new URL("../src/bv.js", import.meta.url), "utf8");
const workerSource = readFileSync(
  new URL("../src/service-worker.js", import.meta.url),
  "utf8"
);

function createWorker({ items = [], tagItems = [] } = {}) {
  let messageListener;
  const stored = { raindropToken: "test-token" };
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
    if (String(url).endsWith("/tags/0")) {
      return response({ result: true, items: tagItems });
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
      return response({ result: true, user: { fullName: "Tester" } });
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
