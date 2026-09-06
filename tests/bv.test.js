import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../src/bv.js", import.meta.url), "utf8");
const context = vm.createContext({ URL });
vm.runInContext(source, context);

const { extractBvid, canonicalUrl, newestByCreated } = context.RaindropBV;
const {
  canonicalVideoUrl,
  extractYoutubeId,
  filterTagSuggestions,
  newestVideosByCreated,
  normalizeTags
} = context.RaindropVideo;

test("normalizes tag chips while preserving their order", () => {
  assert.equal(typeof normalizeTags, "function");
  assert.deepEqual(
    Array.from(normalizeTags([" 教程 ", "", "效率", "教程", null])),
    ["教程", "效率"]
  );
});

test("filters tag suggestions without offering selected tags", () => {
  assert.equal(typeof filterTagSuggestions, "function");
  assert.deepEqual(
    Array.from(filterTagSuggestions(
      ["Career", "Frontend", "FDE", "AI"],
      ["FDE"],
      "e",
      2
    )),
    ["Career", "Frontend"]
  );
});

test("extracts a BV id from canonical and tracked links", () => {
  assert.equal(
    extractBvid("https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=333.1"),
    "BV1xx411c7mD"
  );
  assert.equal(
    extractBvid("https://m.bilibili.com/video/bv1xx411c7mD"),
    "BV1xx411c7mD"
  );
});

test("rejects links without a complete BV id", () => {
  assert.equal(extractBvid("https://www.bilibili.com/video/av123"), null);
  assert.equal(extractBvid("BV123"), null);
  assert.equal(extractBvid(null), null);
});

test("creates a clean canonical URL", () => {
  assert.equal(
    canonicalUrl("BV1xx411c7mD"),
    "https://www.bilibili.com/video/BV1xx411c7mD/"
  );
});

test("keeps the newest created duplicate", () => {
  const older = {
    _id: 1,
    link: "https://www.bilibili.com/video/BV1xx411c7mD",
    created: "2025-01-01T00:00:00.000Z"
  };
  const newer = {
    _id: 2,
    link: "https://www.bilibili.com/video/BV1xx411c7mD?from=old",
    created: "2026-01-01T00:00:00.000Z"
  };

  assert.equal(newestByCreated([older, newer]).BV1xx411c7mD._id, 2);
  assert.equal(newestByCreated([newer, older]).BV1xx411c7mD._id, 2);
});

test("extracts YouTube ids from standard and alternate URLs", () => {
  assert.equal(extractYoutubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("not-a-valid-video-id"), null);
});

test("creates a canonical YouTube URL", () => {
  assert.equal(
    canonicalVideoUrl({ platform: "youtube", id: "dQw4w9WgXcQ" }),
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
  );
});

test("indexes the newest YouTube duplicate by platform and id", () => {
  const older = { _id: 3, link: "https://youtu.be/dQw4w9WgXcQ", created: "2025-01-01" };
  const newer = { _id: 4, link: "https://www.youtube.com/shorts/dQw4w9WgXcQ", created: "2026-01-01" };
  assert.equal(newestVideosByCreated([older, newer])["youtube:dQw4w9WgXcQ"]._id, 4);
});
