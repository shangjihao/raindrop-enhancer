(function registerVideoUtilities(scope) {
  "use strict";

  const BV_PATTERN = /BV[0-9A-Za-z]{10}/i;
  const YOUTUBE_ID_PATTERN = /^[0-9A-Za-z_-]{11}$/;

  function extractBvid(value) {
    if (typeof value !== "string") {
      return null;
    }

    const match = value.match(BV_PATTERN);
    return match ? `BV${match[0].slice(2)}` : null;
  }

  function extractYoutubeId(value) {
    if (typeof value !== "string") {
      return null;
    }

    if (YOUTUBE_ID_PATTERN.test(value)) {
      return value;
    }

    try {
      const url = new URL(value, "https://www.youtube.com");
      const hostname = url.hostname.toLowerCase();
      let candidate = null;

      if (hostname === "youtu.be" || hostname.endsWith(".youtu.be")) {
        candidate = url.pathname.split("/").filter(Boolean)[0] || null;
      } else if (hostname === "youtube.com" || hostname.endsWith(".youtube.com")) {
        candidate = url.searchParams.get("v");
        if (!candidate) {
          const match = url.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/);
          candidate = match && match[1];
        }
      }

      return candidate && YOUTUBE_ID_PATTERN.test(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }

  function identifyVideo(value, platformHint = "") {
    const platforms = platformHint === "youtube"
      ? ["youtube", "bilibili"]
      : ["bilibili", "youtube"];

    for (const platform of platforms) {
      const id = platform === "youtube"
        ? extractYoutubeId(value)
        : extractBvid(value);
      if (id) {
        return { platform, id, key: `${platform}:${id}` };
      }
    }

    return null;
  }

  function parseVideoKey(value) {
    if (typeof value !== "string") {
      return null;
    }

    const separator = value.indexOf(":");
    if (separator === -1) {
      const bvid = extractBvid(value);
      return bvid ? { platform: "bilibili", id: bvid, key: `bilibili:${bvid}` } : null;
    }

    const platform = value.slice(0, separator);
    const rawId = value.slice(separator + 1);
    const id = platform === "youtube"
      ? extractYoutubeId(rawId)
      : platform === "bilibili"
        ? extractBvid(rawId)
        : null;
    return id ? { platform, id, key: `${platform}:${id}` } : null;
  }

  function normalizeVideo(value) {
    if (value && typeof value === "object") {
      const platform = value.platform;
      const id = platform === "youtube"
        ? extractYoutubeId(value.id)
        : platform === "bilibili"
          ? extractBvid(value.id)
          : null;
      return id ? { platform, id, key: `${platform}:${id}` } : null;
    }

    return parseVideoKey(value) || identifyVideo(value);
  }

  function canonicalVideoUrl(value) {
    const video = normalizeVideo(value);
    if (!video) {
      return null;
    }

    return video.platform === "youtube"
      ? `https://www.youtube.com/watch?v=${video.id}`
      : `https://www.bilibili.com/video/${video.id}/`;
  }

  function canonicalUrl(bvid) {
    const id = extractBvid(bvid);
    return id ? canonicalVideoUrl({ platform: "bilibili", id }) : null;
  }

  function newestVideosByCreated(items) {
    const index = Object.create(null);

    for (const item of items || []) {
      const video = identifyVideo(item && item.link);
      if (!video) {
        continue;
      }

      const current = index[video.key];
      const itemTime = Date.parse(item.created || "") || 0;
      const currentTime = current ? Date.parse(current.created || "") || 0 : -1;
      if (!current || itemTime > currentTime) {
        index[video.key] = item;
      }
    }

    return index;
  }

  function newestByCreated(items) {
    const videoIndex = newestVideosByCreated(items);
    const legacyIndex = Object.create(null);
    for (const [key, item] of Object.entries(videoIndex)) {
      if (key.startsWith("bilibili:")) {
        legacyIndex[key.slice("bilibili:".length)] = item;
      }
    }
    return legacyIndex;
  }

  function normalizeTags(value) {
    if (!Array.isArray(value)) {
      return [];
    }

    const tags = [];
    const seen = new Set();
    for (const valueItem of value) {
      if (typeof valueItem !== "string") {
        continue;
      }
      const tag = valueItem.trim().slice(0, 100);
      if (tag && !seen.has(tag)) {
        tags.push(tag);
        seen.add(tag);
      }
    }
    return tags;
  }

  function filterTagSuggestions(catalog, selected, query = "", limit = 8) {
    const selectedTags = new Set(
      normalizeTags(selected).map((tag) => tag.toLowerCase())
    );
    const search = String(query || "").trim().toLowerCase();
    const maximum = Number.isSafeInteger(limit) && limit >= 0 ? limit : 8;

    return normalizeTags(catalog)
      .filter((tag) => {
        const normalized = tag.toLowerCase();
        return !selectedTags.has(normalized) && (!search || normalized.includes(search));
      })
      .slice(0, maximum);
  }

  scope.RaindropVideo = Object.freeze({
    canonicalVideoUrl,
    extractBvid,
    extractYoutubeId,
    filterTagSuggestions,
    identifyVideo,
    newestVideosByCreated,
    normalizeTags,
    normalizeVideo,
    parseVideoKey
  });

  // Backward-compatible alias for existing Bilibili-only callers and tests.
  scope.RaindropBV = Object.freeze({
    extractBvid,
    canonicalUrl,
    newestByCreated
  });
})(globalThis);
