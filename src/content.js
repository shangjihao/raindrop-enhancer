(function startRaindropEnhancer() {
  "use strict";

  const HOST_CLASS = "raindrop-enhancer-host";
  const ACTIVE_CARD_CLASS = "raindrop-enhancer-card-active";
  const MARKDOWN_TAGS = new Set([
    "A", "BLOCKQUOTE", "BR", "CODE", "DEL", "EM", "H1", "H2", "H3",
    "H4", "H5", "H6", "HR", "IMG", "INPUT", "LI", "OL", "P", "PRE",
    "STRONG", "TABLE", "TBODY", "TD", "TH", "THEAD", "TR", "UL"
  ]);
  const VIDEO_LINK_SELECTOR = [
    'a[href*="/video/BV"]',
    'a[href*="/video/bv"]',
    'a[href*="/watch?"]',
    'a[href^="/shorts/"]',
    'a[href*="youtube.com/shorts/"]',
    'a[href^="/live/"]',
    'a[href*="youtube.com/live/"]'
  ].join(",");
  const CARD_ROOT_CLASSES = new Set([
    "bili-video-card",
    "video-card",
    "video-item",
    "fav-video-card",
    "small-item"
  ]);
  const YOUTUBE_CARD_TAGS = new Set([
    "YTD-COMPACT-VIDEO-RENDERER",
    "YTD-GRID-VIDEO-RENDERER",
    "YTD-PLAYLIST-PANEL-VIDEO-RENDERER",
    "YTD-PLAYLIST-VIDEO-RENDERER",
    "YTD-REEL-ITEM-RENDERER",
    "YTD-REEL-VIDEO-RENDERER",
    "YTD-RICH-GRID-MEDIA",
    "YTD-RICH-ITEM-RENDERER",
    "YTD-VIDEO-RENDERER",
    "YT-LOCKUP-VIEW-MODEL",
    "YTM-COMPACT-VIDEO-RENDERER",
    "YTM-LOCKUP-VIEW-MODEL",
    "YTM-PLAYLIST-PANEL-VIDEO-RENDERER",
    "YTM-RICH-ITEM-RENDERER",
    "YTM-VIDEO-WITH-CONTEXT-RENDERER"
  ]);
  const PAGE_PLATFORM = location.hostname.includes("youtube.com")
    ? "youtube"
    : "bilibili";

  let scanTimer = 0;
  let scanInFlight = false;
  let scanAgain = false;

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href"]
  });

  window.addEventListener("pageshow", scheduleScan);
  scheduleScan();

  function scheduleScan() {
    window.clearTimeout(scanTimer);
    scanTimer = window.setTimeout(scanPage, 250);
  }

  async function scanPage() {
    if (scanInFlight) {
      scanAgain = true;
      return;
    }

    scanInFlight = true;
    try {
      removeStaleControls();
      const candidates = collectCandidates();
      const pending = candidates.filter(({ container, videoKey }) => {
        return !container.querySelector(`.${HOST_CLASS}[data-video-key="${CSS.escape(videoKey)}"]`);
      });

      if (!pending.length) {
        return;
      }

      const response = await sendMessage({
        type: "GET_PAGE_STATE",
        videoKeys: pending.map(({ videoKey }) => videoKey)
      });

      // Page-level failures intentionally remain invisible.
      if (!response || !response.ok) {
        return;
      }

      for (const candidate of pending) {
        if (!candidate.container.isConnected) {
          continue;
        }
        mountControl(candidate, response.items[candidate.videoKey] || null);
      }
    } finally {
      scanInFlight = false;
      if (scanAgain) {
        scanAgain = false;
        scheduleScan();
      }
    }
  }

  function collectCandidates() {
    const byContainer = new Map();
    const anchors = [...document.querySelectorAll(VIDEO_LINK_SELECTOR)];
    const entries = anchors
      .map((anchor) => {
        const video = identifyAnchorVideo(anchor);
        const container = video ? findCardContainer(anchor) : null;
        if (!video || !container || isPlaylistCollectionCard(container)) {
          return null;
        }
        return video ? {
          anchor,
          video,
          container,
          thumbnail: hasThumbnail(anchor)
        } : null;
      })
      .filter(Boolean);
    const thumbnailKeysByContainer = new Map();

    for (const entry of entries) {
      if (!entry.thumbnail) {
        continue;
      }
      let keys = thumbnailKeysByContainer.get(entry.container);
      if (!keys) {
        keys = new Set();
        thumbnailKeysByContainer.set(entry.container, keys);
      }
      keys.add(entry.video.key);
    }

    for (const { anchor, video, container, thumbnail } of entries) {
      // Prefer the thumbnail only within this card. The same video can appear
      // in multiple YouTube playlist rows and each row still needs a control.
      if (!thumbnail && thumbnailKeysByContainer.get(container)?.has(video.key)) {
        continue;
      }

      const score = candidateScore(anchor);
      let candidates = byContainer.get(container);
      if (!candidates) {
        candidates = new Map();
        byContainer.set(container, candidates);
      }

      const previous = candidates.get(video.key);
      if (!previous || score > previous.score) {
        candidates.set(video.key, {
          anchor,
          video,
          videoKey: video.key,
          container,
          score
        });
      }
    }

    return [...byContainer.values()].flatMap((items) => [...items.values()]);
  }

  function removeStaleControls() {
    for (const host of document.querySelectorAll(`.${HOST_CLASS}`)) {
      const container = host.parentElement;
      const videoKey = host.dataset.videoKey;
      const stillPresent = [...container.querySelectorAll(VIDEO_LINK_SELECTOR)]
        .some((anchor) => identifyAnchorVideo(anchor)?.key === videoKey);
      if (!stillPresent) {
        container.classList.remove(ACTIVE_CARD_CLASS);
        host.remove();
      }
    }
  }

  function identifyAnchorVideo(anchor) {
    return RaindropVideo.identifyVideo(anchor.href, PAGE_PLATFORM);
  }

  function candidateScore(anchor) {
    let score = 0;
    if (anchor.querySelector("img, picture")) {
      score += 10;
    }
    if (anchor.getAttribute("title") || anchor.getAttribute("aria-label")) {
      score += 2;
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.width > 120 && rect.height > 70) {
      score += 4;
    }
    return score;
  }

  function hasThumbnail(anchor) {
    return Boolean(anchor.querySelector("img, picture"));
  }

  function findCardContainer(anchor) {
    const anchorRect = anchor.getBoundingClientRect();
    let visibleFallback = null;
    let node = anchor.parentElement;

    for (let depth = 0; node && node !== document.body && depth < 9; depth += 1, node = node.parentElement) {
      const isYoutubeCard = YOUTUBE_CARD_TAGS.has(node.tagName);
      const isBilibiliCard = (
        node.tagName === "LI" ||
        [...node.classList].some((className) => CARD_ROOT_CLASSES.has(className))
      );
      if (
        (PAGE_PLATFORM === "youtube" && isYoutubeCard) ||
        (PAGE_PLATFORM !== "youtube" && (isBilibiliCard || isYoutubeCard))
      ) {
        return node;
      }

      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const isLargerThanCover = (
        rect.width >= Math.max(160, anchorRect.width * 0.8) &&
        rect.height >= anchorRect.height + 24
      );
      const allowsOverflow = (
        !["hidden", "clip"].includes(style.overflow) &&
        !["hidden", "clip"].includes(style.overflowX) &&
        !["hidden", "clip"].includes(style.overflowY)
      );

      if (!visibleFallback && isLargerThanCover && allowsOverflow) {
        visibleFallback = node;
      }
    }

    // On YouTube, a generic visual ancestor can be the main player, a
    // playlist cover, or another non-card surface. Only known video card
    // components are eligible; Bilibili keeps its structural fallback.
    if (PAGE_PLATFORM === "youtube") {
      return null;
    }

    return visibleFallback || anchor.parentElement || anchor;
  }

  function isPlaylistCollectionCard(container) {
    if (PAGE_PLATFORM !== "youtube") {
      return false;
    }

    // A playlist cover often links its thumbnail to the first video's
    // /watch URL, so the video ID alone is not enough to classify the card.
    // Actual rows inside an opened playlist do not contain this collection
    // link and remain eligible.
    return Boolean(container.querySelector(
      'a[href^="/playlist?list="], a[href*="youtube.com/playlist?list="]'
    ));
  }

  function mountControl(candidate, item) {
    const { anchor, video, videoKey, container } = candidate;
    if (container.querySelector(`.${HOST_CLASS}[data-video-key="${CSS.escape(videoKey)}"]`)) {
      return;
    }

    if (getComputedStyle(container).position === "static") {
      container.style.position = "relative";
    }

    const host = document.createElement("span");
    host.className = HOST_CLASS;
    host.dataset.videoKey = videoKey;
    host.dataset.state = item ? "collected" : "uncollected";
    // Keep delegated card handlers from treating editor interactions as card
    // clicks, but preserve native defaults such as positioning a text caret.
    host.addEventListener("click", stopCardPropagation);
    host.addEventListener("mousedown", stopCardPropagation);
    host.addEventListener("pointerdown", stopCardPropagation);

    let view = null;
    const showControl = () => host.classList.add("is-visible");
    const hideControl = () => {
      if (!host.matches(":focus-within") && host.dataset.state === "uncollected") {
        host.classList.remove("is-visible");
      }
    };
    const activate = () => {
      if (host.dataset.state === "collected") {
        container.classList.add(ACTIVE_CARD_CLASS);
      }
    };
    const deactivate = () => {
      if (host.matches(":focus-within") || view.shell.classList.contains("pinned")) {
        return;
      }

      container.classList.remove(ACTIVE_CARD_CLASS);
    };

    const root = host.attachShadow({ mode: "open" });
    view = createView(root, {
      video,
      item,
      title: findVideoTitle(anchor, container, video.platform),
      onActivate: activate,
      onStateChange(nextItem) {
        host.dataset.state = "collected";
        renderView(view, nextItem);
      }
    });

    container.addEventListener("mouseenter", showControl);
    container.addEventListener("mouseleave", () => {
      hideControl();
      deactivate();
    });
    host.addEventListener("mouseenter", activate);
    host.addEventListener("mouseleave", deactivate);
    host.addEventListener("focusin", activate);
    host.addEventListener("focusout", () => queueMicrotask(deactivate));
    container.append(host);
  }

  function createView(root, context) {
    const style = document.createElement("style");
    style.textContent = shadowStyles();

    const shell = document.createElement("span");
    shell.className = "shell";

    const trigger = document.createElement("button");
    trigger.className = "trigger";
    trigger.type = "button";

    const popover = document.createElement("span");
    popover.className = "popover";

    shell.append(trigger, popover);
    root.append(style, shell);

    const view = {
      ...context,
      shell,
      trigger,
      popover,
      item: context.item
    };

    trigger.addEventListener("click", async (event) => {
      stopCardNavigation(event);
      view.onActivate();
      if (view.item) {
        view.shell.classList.toggle("pinned");
        return;
      }

      await collectVideo(view);
    });

    renderView(view, view.item);
    return view;
  }

  function renderView(view, item) {
    view.item = item;
    view.trigger.disabled = false;
    view.trigger.classList.remove("busy");
    view.popover.replaceChildren();

    if (!item) {
      view.trigger.className = "trigger add";
      view.trigger.setAttribute("aria-label", "收藏到 Raindrop");
      view.trigger.title = "收藏到 Raindrop";
      view.trigger.innerHTML = plusIcon();
      view.popover.hidden = true;
      return;
    }

    const hasNote = Boolean(item.note && item.note.trim());
    view.trigger.className = `trigger collected${hasNote ? " has-note" : ""}`;
    view.trigger.setAttribute("aria-label", hasNote ? "已收藏，有笔记" : "已收藏");
    view.trigger.title = hasNote ? "已收藏 · 有笔记" : "已收藏";
    view.trigger.innerHTML = `${checkIcon()}${hasNote ? '<i class="note-dot"></i>' : ""}`;
    view.popover.hidden = false;
    renderNotePanel(view);
  }

  function renderNotePanel(view) {
    const note = document.createElement("div");
    note.className = view.item.note && view.item.note.trim() ? "note" : "note empty";
    if (view.item.note && view.item.note.trim()) {
      renderMarkdown(note, view.item.note);
    } else {
      note.textContent = "暂无笔记";
    }

    const actions = document.createElement("span");
    actions.className = "panel-actions";

    const editNote = document.createElement("button");
    editNote.className = "edit";
    editNote.type = "button";
    editNote.textContent = view.item.note && view.item.note.trim() ? "编辑笔记" : "添加笔记";
    editNote.addEventListener("click", (event) => {
      stopCardNavigation(event);
      renderEditor(view);
    });

    actions.append(editNote);
    view.popover.replaceChildren(
      note,
      actions,
      createCollectionControl(view),
      createInlineTagControl(view)
    );
  }

  function createCollectionControl(view) {
    const button = document.createElement("button");
    button.className = "collection-button";
    button.type = "button";
    button.setAttribute("aria-label", `收藏夹：${view.item.collection.title}`);

    const icon = document.createElement("span");
    icon.className = "collection-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = folderIcon();

    const title = document.createElement("span");
    title.className = "collection-title";
    title.textContent = view.item.collection.title;

    const chevron = document.createElement("span");
    chevron.className = "collection-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "›";

    button.append(icon, title, chevron);
    button.addEventListener("click", (event) => {
      stopCardNavigation(event);
      void renderCollectionPicker(view);
    });
    return button;
  }

  async function renderCollectionPicker(view) {
    view.shell.classList.add("pinned");

    const picker = document.createElement("span");
    picker.className = "collection-picker";

    const header = document.createElement("span");
    header.className = "collection-picker-header";

    const search = document.createElement("input");
    search.className = "collection-search";
    search.type = "search";
    search.placeholder = "搜索收藏夹";
    search.setAttribute("aria-label", "搜索收藏夹");

    const close = document.createElement("button");
    close.className = "collection-close";
    close.type = "button";
    close.setAttribute("aria-label", "关闭收藏夹选择器");
    close.textContent = "×";
    close.addEventListener("click", (event) => {
      stopCardNavigation(event);
      renderNotePanel(view);
    });

    const status = document.createElement("span");
    status.className = "collection-status";
    status.textContent = "加载收藏夹…";

    const list = document.createElement("span");
    list.className = "collection-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", "收藏夹");

    header.append(search, close);
    picker.append(header, status, list);
    view.popover.replaceChildren(picker);
    queueMicrotask(() => search.focus());

    const response = await sendMessage({ type: "GET_COLLECTIONS" });
    if (!response || !response.ok) {
      status.className = "collection-status error";
      status.textContent = "无法加载收藏夹";
      return;
    }

    const collections = Array.isArray(response.collections) ? response.collections : [];
    let busy = false;
    status.remove();

    const setPickerBusy = (value) => {
      busy = value;
      picker.classList.toggle("busy", value);
      search.disabled = value;
      close.disabled = value;
      for (const candidate of list.querySelectorAll(".collection-option")) {
        const candidateCollection = collections.find(({ id }) => (
          String(id) === candidate.dataset.collectionId
        ));
        candidate.disabled = value || candidateCollection?.writable === false;
      }
    };

    const renderOptions = () => {
      const query = cleanText(search.value).toLocaleLowerCase();
      const matches = collections.filter((collection) => (
        !query || String(collection.title || "").toLocaleLowerCase().includes(query)
      ));
      list.replaceChildren();

      if (!matches.length) {
        const empty = document.createElement("span");
        empty.className = "collection-empty";
        empty.textContent = "没有匹配的收藏夹";
        list.append(empty);
        return;
      }

      let previousGroup = null;
      for (const collection of matches) {
        const group = String(collection.group || "");
        if (!query && group && group !== previousGroup) {
          const heading = document.createElement("span");
          heading.className = "collection-group";
          heading.textContent = group;
          list.append(heading);
        }
        previousGroup = group;

        const option = document.createElement("button");
        option.className = "collection-option";
        option.type = "button";
        option.dataset.collectionId = String(collection.id);
        option.dataset.depth = String(collection.depth || 0);
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(collection.id === view.item.collection.id));
        option.disabled = busy || collection.writable === false;
        option.style.setProperty("--collection-depth", String(collection.depth || 0));

        const color = document.createElement("i");
        color.className = "collection-color";
        color.style.backgroundColor = collection.color || "#8b949e";
        color.setAttribute("aria-hidden", "true");

        const label = document.createElement("span");
        label.className = "collection-option-title";
        label.textContent = collection.title;

        const selected = document.createElement("span");
        selected.className = "collection-selected";
        selected.setAttribute("aria-hidden", "true");
        selected.textContent = collection.id === view.item.collection.id ? "✓" : "";

        option.append(color, label, selected);
        option.addEventListener("click", async (event) => {
          stopCardNavigation(event);
          if (busy) {
            return;
          }
          if (collection.id === view.item.collection.id) {
            renderNotePanel(view);
            return;
          }

          setPickerBusy(true);
          option.classList.add("busy");
          selected.textContent = "…";

          const updateResponse = await sendMessage({
            type: "UPDATE_COLLECTION",
            id: view.item.id,
            video: view.video,
            collectionId: collection.id
          });
          if (!updateResponse || !updateResponse.ok) {
            option.classList.remove("busy");
            selected.textContent = "";
            setPickerBusy(false);
            let error = picker.querySelector(".collection-status.error");
            if (!error) {
              error = document.createElement("span");
              error.className = "collection-status error";
              picker.insertBefore(error, list);
            }
            error.textContent = "移动失败，请重试";
            return;
          }

          view.item = {
            ...view.item,
            collection: updateResponse.collection
          };
          renderNotePanel(view);
        });
        list.append(option);
      }
    };

    search.addEventListener("input", () => {
      if (!busy) {
        renderOptions();
      }
    });
    search.addEventListener("keydown", (event) => {
      if (busy) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        renderNotePanel(view);
      }
      if (event.key === "Enter") {
        const first = list.querySelector(".collection-option:not(:disabled)");
        if (first) {
          event.preventDefault();
          first.click();
        }
      }
    });
    renderOptions();
  }

  function createInlineTagControl(view) {
    const control = document.createElement("span");
    control.className = "tag-control";

    const chips = document.createElement("span");
    chips.className = "tag-chips";

    const combobox = document.createElement("span");
    combobox.className = "tag-combobox";

    const input = document.createElement("input");
    input.className = "tag-input";
    input.type = "text";
    input.maxLength = 100;
    input.placeholder = "添加标签…";
    input.setAttribute("aria-label", "添加标签");
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");

    const suggestions = document.createElement("span");
    suggestions.className = "tag-suggestions";
    suggestions.hidden = true;

    let catalog = [];
    let catalogLoaded = false;
    let catalogLoading = false;
    let busy = false;

    const renderSuggestions = () => {
      const matches = RaindropVideo.filterTagSuggestions(
        catalog,
        view.item.tags,
        input.value,
        8
      );
      suggestions.replaceChildren();

      if (!input.matches(":focus") || !matches.length) {
        suggestions.hidden = true;
        input.setAttribute("aria-expanded", "false");
        return;
      }

      const heading = document.createElement("span");
      heading.className = "suggestion-heading";
      heading.textContent = input.value.trim() ? "匹配标签" : "常用标签";
      suggestions.append(heading);

      for (const tag of matches) {
        const option = document.createElement("button");
        option.className = "tag-suggestion";
        option.type = "button";
        option.textContent = tag;
        option.disabled = busy;
        option.addEventListener("mousedown", (event) => event.preventDefault());
        option.addEventListener("click", (event) => {
          stopCardNavigation(event);
          void addTag(tag);
        });
        suggestions.append(option);
      }

      suggestions.hidden = false;
      input.setAttribute("aria-expanded", "true");
    };

    const loadCatalog = async () => {
      if (catalogLoaded || catalogLoading) {
        renderSuggestions();
        return;
      }

      catalogLoading = true;
      const response = await sendMessage({ type: "GET_TAGS" });
      catalogLoading = false;
      if (response && response.ok) {
        catalog = RaindropVideo.normalizeTags(response.tags);
        catalogLoaded = true;
      }
      renderSuggestions();
    };

    const setBusy = (value) => {
      busy = value;
      control.classList.toggle("busy", value);
      input.readOnly = value;
      for (const button of control.querySelectorAll("button")) {
        button.disabled = value;
      }
    };

    const renderChips = () => {
      chips.replaceChildren();
      for (const tag of RaindropVideo.normalizeTags(view.item.tags)) {
        const chip = document.createElement("button");
        chip.className = "tag-chip";
        chip.type = "button";
        chip.disabled = busy;
        chip.setAttribute("aria-label", `删除标签 ${tag}`);
        chip.title = `删除标签 ${tag}`;

        const label = document.createElement("span");
        label.textContent = tag;
        const remove = document.createElement("i");
        remove.className = "remove-tag";
        remove.setAttribute("aria-hidden", "true");
        remove.textContent = "×";
        chip.append(label, remove);

        chip.addEventListener("click", (event) => {
          stopCardNavigation(event);
          void updateTags(
            RaindropVideo.normalizeTags(view.item.tags).filter((value) => value !== tag)
          );
        });
        chips.append(chip);
      }
    };

    const updateTags = async (nextTags) => {
      if (busy) {
        return;
      }

      const previousTags = RaindropVideo.normalizeTags(view.item.tags);
      const normalizedTags = RaindropVideo.normalizeTags(nextTags);
      if (
        previousTags.length === normalizedTags.length &&
        previousTags.every((tag, index) => tag === normalizedTags[index])
      ) {
        return;
      }

      view.item = { ...view.item, tags: normalizedTags };
      renderChips();
      renderSuggestions();
      setBusy(true);

      const response = await sendMessage({
        type: "UPDATE_TAGS",
        id: view.item.id,
        video: view.video,
        tags: normalizedTags
      });

      view.item = {
        ...view.item,
        tags: response && response.ok ? response.tags : previousTags
      };
      if (response && response.ok) {
        catalog = RaindropVideo.normalizeTags([...normalizedTags, ...catalog]);
      }
      setBusy(false);
      renderChips();
      renderSuggestions();
    };

    const addTag = async (value) => {
      const tag = RaindropVideo.normalizeTags([value])[0];
      if (!tag || busy) {
        return;
      }
      input.value = "";
      await updateTags([...RaindropVideo.normalizeTags(view.item.tags), tag]);
    };

    input.addEventListener("focus", () => {
      void loadCatalog();
    });
    input.addEventListener("input", renderSuggestions);
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) {
        return;
      }
      if (event.key === "Enter" || event.key === "," || event.key === "，") {
        event.preventDefault();
        void addTag(input.value);
      }
      if (event.key === "Escape") {
        input.blur();
      }
    });
    input.addEventListener("blur", () => {
      suggestions.hidden = true;
      input.setAttribute("aria-expanded", "false");
    });

    control.addEventListener("click", (event) => {
      if (event.target === control || event.target === chips) {
        stopCardNavigation(event);
        input.focus();
      }
    });

    renderChips();
    combobox.append(input, suggestions);
    control.append(chips, combobox);
    return control;
  }

  function renderMarkdown(container, source) {
    if (!globalThis.marked || typeof globalThis.marked.parse !== "function") {
      container.textContent = source;
      return;
    }

    try {
      const template = document.createElement("template");
      template.innerHTML = globalThis.marked.parse(source, {
        async: false,
        breaks: true,
        gfm: true
      });
      sanitizeMarkdown(template.content);
      container.replaceChildren(template.content.cloneNode(true));

      for (const link of container.querySelectorAll("a")) {
        for (const eventName of ["pointerdown", "mousedown", "click"]) {
          link.addEventListener(eventName, (event) => event.stopPropagation());
        }
      }
    } catch {
      container.textContent = source;
    }
  }

  function sanitizeMarkdown(fragment) {
    for (const element of [...fragment.querySelectorAll("*")]) {
      if (!MARKDOWN_TAGS.has(element.tagName)) {
        if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED"].includes(element.tagName)) {
          element.remove();
        } else {
          element.replaceWith(...element.childNodes);
        }
        continue;
      }

      const originalHref = element.getAttribute("href");
      const originalSource = element.getAttribute("src");
      const originalAlt = element.getAttribute("alt");
      const wasChecked = element.hasAttribute("checked");

      for (const attribute of [...element.attributes]) {
        element.removeAttribute(attribute.name);
      }

      if (element.tagName === "A") {
        const href = safeMarkdownUrl(originalHref, {
          allowMailto: true
        });
        if (href) {
          element.href = href;
          element.target = "_blank";
          element.rel = "noopener noreferrer";
        } else {
          element.replaceWith(...element.childNodes);
          continue;
        }
      }

      if (element.tagName === "IMG") {
        const source = safeMarkdownUrl(originalSource);
        if (!source) {
          element.remove();
          continue;
        }
        element.src = source;
        element.alt = originalAlt || "";
        element.loading = "lazy";
        element.referrerPolicy = "no-referrer";
      }

      if (element.tagName === "INPUT") {
        element.type = "checkbox";
        element.disabled = true;
        element.checked = wasChecked;
      }
    }
  }

  function safeMarkdownUrl(value, options = {}) {
    if (!value) {
      return null;
    }

    try {
      const url = new URL(value, location.href);
      const allowedProtocols = options.allowMailto
        ? ["https:", "http:", "mailto:"]
        : ["https:", "http:"];
      return allowedProtocols.includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  }

  function renderEditor(view) {
    view.shell.classList.add("pinned");

    const textarea = document.createElement("textarea");
    textarea.className = "editor";
    textarea.maxLength = 10000;
    textarea.placeholder = "写下这段视频值得记住的地方…";
    textarea.value = view.item.note || "";

    const actions = document.createElement("span");
    actions.className = "actions";

    const cancel = document.createElement("button");
    cancel.className = "cancel";
    cancel.type = "button";
    cancel.textContent = "取消";
    cancel.addEventListener("click", (event) => {
      stopCardNavigation(event);
      view.shell.classList.remove("pinned");
      renderNotePanel(view);
    });

    const save = document.createElement("button");
    save.className = "save";
    save.type = "button";
    save.textContent = "保存";
    save.addEventListener("click", async (event) => {
      stopCardNavigation(event);
      save.disabled = true;
      save.textContent = "保存中…";

      const response = await sendMessage({
        type: "UPDATE_NOTE",
        id: view.item.id,
        video: view.video,
        note: textarea.value
      });

      if (!response || !response.ok) {
        save.disabled = false;
        save.textContent = "重试";
        return;
      }

      view.item = { ...view.item, note: response.note };
      view.shell.classList.remove("pinned");
      renderView(view, view.item);
    });

    actions.append(cancel, save);
    view.popover.replaceChildren(textarea, actions);
    queueMicrotask(() => textarea.focus());
  }

  async function collectVideo(view) {
    view.trigger.disabled = true;
    view.trigger.classList.add("busy");
    view.trigger.innerHTML = spinnerIcon();

    const response = await sendMessage({
      type: "CREATE_RAINDROP",
      video: view.video,
      title: view.title
    });

    if (!response || !response.ok) {
      renderView(view, null);
      return;
    }

    view.onStateChange(response.item);
  }

  function findVideoTitle(anchor, container, platform) {
    if (platform === "youtube") {
      const titleNode = container.querySelector([
        "#video-title",
        "#video-title-link",
        ".yt-lockup-metadata-view-model__title",
        ".yt-lockup-metadata-view-model-wiz__title",
        "h3"
      ].join(","));
      return firstMeaningfulTitle([
        titleNode?.getAttribute("title"),
        titleNode?.textContent,
        anchor.querySelector("img")?.getAttribute("alt"),
        anchor.getAttribute("aria-label"),
        anchor.getAttribute("title")
      ]);
    }

    const direct = firstMeaningfulTitle([
      anchor.getAttribute("title"),
      anchor.getAttribute("aria-label"),
      anchor.querySelector("img")?.getAttribute("alt")
    ]);
    if (direct) {
      return direct;
    }

    const titleNode = container.querySelector(
      '[title]:not(img), h3, [class*="title"], [class*="name"]'
    );
    return firstMeaningfulTitle([
      titleNode?.getAttribute("title"),
      titleNode?.textContent
    ]) || viewFallbackTitle();
  }

  function firstMeaningfulTitle(values) {
    for (const value of values) {
      const title = cleanText(value);
      if (title && !/^(?:true|false|null|undefined)$/i.test(title)) {
        return title;
      }
    }
    return "";
  }

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, 1000);
  }

  function viewFallbackTitle() {
    return cleanText(document.title
      .replace(/_哔哩哔哩.*$/, "")
      .replace(/\s*[-–—]\s*YouTube\s*$/, ""));
  }

  function stopCardNavigation(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function stopCardPropagation(event) {
    event.stopPropagation();
    event.stopImmediatePropagation();
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: "extension_unavailable" });
          return;
        }
        resolve(response);
      });
    });
  }

  function plusIcon() {
    return '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12"/></svg>';
  }

  function checkIcon() {
    return '<svg viewBox="0 0 20 20" aria-hidden="true"><path class="check" d="m4.3 10.3 3.5 3.5 7.9-8.1"/></svg>';
  }

  function spinnerIcon() {
    return '<svg class="spinner" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7"/></svg>';
  }

  function folderIcon() {
    return '<svg viewBox="0 0 20 20"><path d="M2.8 5.3c0-1 .8-1.8 1.8-1.8h3l1.6 1.8h6.2c1 0 1.8.8 1.8 1.8v7.1c0 1-.8 1.8-1.8 1.8H4.6c-1 0-1.8-.8-1.8-1.8V5.3Z"/></svg>';
  }

  function shadowStyles() {
    return `
      :host {
        color-scheme: light;
        font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
        font-size: 13px;
        line-height: 1.5;
      }
      *, *::before, *::after { box-sizing: border-box; }
      button, input, textarea { font: inherit; }
      .shell { position: relative; display: block; }
      .trigger {
        appearance: none;
        border: 0;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        height: 30px;
        min-width: 30px;
        padding: 0 9px;
        border-radius: 9px;
        color: #fff;
        background: rgba(20, 24, 30, .84);
        box-shadow: 0 5px 16px rgba(0, 0, 0, .18);
        backdrop-filter: blur(8px);
        transition: transform 120ms ease, background 120ms ease;
      }
      .trigger:hover { transform: translateY(-1px); background: #00aeec; }
      .trigger:focus-visible { outline: 3px solid rgba(0, 174, 236, .32); outline-offset: 2px; }
      .trigger:disabled { cursor: wait; opacity: .78; }
      .trigger svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
      .trigger.add {
        width: 30px;
        min-width: 30px;
        padding: 0;
      }
      .trigger.collected {
        width: 31px;
        padding: 0;
        color: #fff;
        background: #00aeec;
        border: 1px solid #00aeec;
        border-radius: 9px;
      }
      .trigger.collected:hover { color: #fff; background: #008ac5; border-color: #008ac5; }
      .trigger.collected svg { width: 19px; height: 19px; }
      .check { stroke-width: 2.4; }
      .note-dot {
        position: absolute;
        top: -2px;
        right: -2px;
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #ffd45a;
        border: 2px solid #fff;
      }
      .popover {
        position: absolute;
        top: 36px;
        left: 0;
        z-index: 20;
        display: none;
        width: 320px;
        max-width: calc(100vw - 24px);
        padding: 14px;
        color: #18191c;
        background: rgba(255, 255, 255, .98);
        border: 1px solid rgba(0, 0, 0, .08);
        border-radius: 13px;
        box-shadow: 0 14px 38px rgba(18, 22, 28, .18);
        text-align: left;
        cursor: default;
      }
      .popover::before {
        content: "";
        position: absolute;
        top: -7px;
        left: 0;
        width: 31px;
        height: 7px;
      }
      .shell:hover .popover:not([hidden]),
      .shell:focus-within .popover:not([hidden]),
      .shell.pinned .popover:not([hidden]) { display: block; }
      .note {
        display: block;
        max-height: min(420px, 60vh);
        overflow: auto;
        overflow-wrap: anywhere;
      }
      .note > :first-child { margin-top: 0; }
      .note > :last-child { margin-bottom: 0; }
      .note p { margin: .55em 0; }
      .note h1, .note h2, .note h3,
      .note h4, .note h5, .note h6 {
        margin: .85em 0 .4em;
        line-height: 1.3;
        font-weight: 700;
      }
      .note h1 { font-size: 1.28em; }
      .note h2 { font-size: 1.18em; }
      .note h3, .note h4, .note h5, .note h6 { font-size: 1.06em; }
      .note ul, .note ol { margin: .55em 0; padding-left: 1.6em; }
      .note li + li { margin-top: .2em; }
      .note blockquote {
        margin: .65em 0;
        padding: .15em 0 .15em .8em;
        border-left: 3px solid #00aeec;
        color: #61666d;
      }
      .note code {
        padding: .12em .35em;
        border-radius: 4px;
        background: #eef1f4;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: .9em;
        white-space: break-spaces;
      }
      .note pre {
        margin: .65em 0;
        padding: 10px 11px;
        overflow: auto;
        border-radius: 8px;
        background: #20252b;
        color: #f2f4f6;
      }
      .note pre code { padding: 0; background: transparent; color: inherit; white-space: pre; }
      .note a { color: #008ac5; text-decoration: underline; text-underline-offset: 2px; }
      .note hr { margin: .8em 0; border: 0; border-top: 1px solid #e3e5e7; }
      .note img { display: block; max-width: 100%; height: auto; margin: .65em 0; border-radius: 7px; }
      .note table { width: 100%; margin: .65em 0; border-collapse: collapse; font-size: .94em; }
      .note th, .note td { padding: 5px 7px; border: 1px solid #dfe2e5; text-align: left; }
      .note th { background: #f3f5f7; }
      .note input[type="checkbox"] { margin: 0 .35em 0 0; accent-color: #00aeec; }
      .note.empty { color: #9499a0; }
      .panel-actions {
        display: flex;
        align-items: center;
        gap: 14px;
        margin-top: 11px;
      }
      .edit {
        appearance: none;
        padding: 0;
        border: 0;
        color: #008ac5;
        background: transparent;
        cursor: pointer;
        font-weight: 600;
      }
      .edit:hover { color: #00aeec; }
      .collection-button {
        appearance: none;
        display: flex;
        align-items: center;
        width: 100%;
        min-height: 38px;
        margin-top: 11px;
        padding: 7px 9px;
        border: 1px solid #dfe2e5;
        border-radius: 9px;
        color: #18191c;
        background: #fafbfc;
        cursor: pointer;
        text-align: left;
      }
      .collection-button:hover,
      .collection-button:focus-visible {
        border-color: #b9ddea;
        background: #f2fafd;
      }
      .collection-button:focus-visible { outline: 3px solid rgba(0, 174, 236, .12); }
      .collection-icon {
        display: inline-flex;
        width: 18px;
        height: 18px;
        margin-right: 8px;
        color: #778089;
      }
      .collection-icon svg { width: 18px; height: 18px; fill: currentColor; }
      .collection-title {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-weight: 600;
      }
      .collection-chevron { color: #9499a0; font-size: 20px; line-height: 1; }
      .collection-picker { display: block; }
      .collection-picker-header { display: flex; align-items: center; gap: 7px; }
      .collection-search {
        display: block;
        flex: 1;
        min-width: 0;
        height: 34px;
        padding: 0 10px;
        border: 1px solid #d8dbe0;
        border-radius: 8px;
        color: #18191c;
        background: #f7f8fa;
        outline: none;
      }
      .collection-search:focus { border-color: #00aeec; box-shadow: 0 0 0 3px rgba(0,174,236,.12); }
      .collection-search:disabled { cursor: wait; opacity: .7; }
      .collection-close {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 32px;
        height: 32px;
        padding: 0;
        border: 0;
        border-radius: 7px;
        color: #777d84;
        background: transparent;
        cursor: pointer;
        font-size: 21px;
      }
      .collection-close:hover,
      .collection-close:focus-visible { color: #18191c; background: #eef1f4; }
      .collection-close:focus-visible { outline: 2px solid rgba(0, 174, 236, .25); }
      .collection-close:disabled { cursor: wait; opacity: .45; }
      .collection-status,
      .collection-empty {
        display: block;
        padding: 18px 9px 10px;
        color: #9499a0;
        text-align: center;
      }
      .collection-status.error { padding: 9px 8px 2px; color: #b34a53; }
      .collection-list {
        display: block;
        max-height: min(330px, 55vh);
        margin-top: 8px;
        padding-right: 2px;
        overflow-y: auto;
      }
      .collection-group {
        display: block;
        padding: 9px 9px 4px;
        color: #9499a0;
        font-size: 11px;
        font-weight: 650;
      }
      .collection-option {
        appearance: none;
        display: flex;
        align-items: center;
        width: 100%;
        min-height: 34px;
        padding: 5px 8px 5px calc(8px + var(--collection-depth) * 16px);
        border: 0;
        border-radius: 7px;
        color: #18191c;
        background: transparent;
        cursor: pointer;
        text-align: left;
      }
      .collection-option:hover,
      .collection-option:focus-visible { background: #edf8fc; }
      .collection-option:focus-visible { outline: 2px solid rgba(0, 174, 236, .24); }
      .collection-option[aria-selected="true"] { color: #087aa8; background: #edf8fc; }
      .collection-option:disabled { cursor: not-allowed; opacity: .48; }
      .collection-option.busy { cursor: wait; opacity: .72; }
      .collection-color {
        flex: 0 0 auto;
        width: 10px;
        height: 10px;
        margin-right: 9px;
        border-radius: 3px;
      }
      .collection-option-title {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .collection-selected { width: 18px; color: #00a4df; text-align: center; font-weight: 700; }
      .tag-control {
        position: relative;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        min-height: 40px;
        margin-top: 11px;
        padding: 7px 8px;
        border: 1px solid #dfe2e5;
        border-radius: 9px;
        background: #fafbfc;
        cursor: text;
        transition: border-color 120ms ease, box-shadow 120ms ease;
      }
      .tag-control:focus-within {
        border-color: #00aeec;
        box-shadow: 0 0 0 3px rgba(0, 174, 236, .12);
      }
      .tag-control.busy { opacity: .68; cursor: wait; }
      .tag-chips { display: contents; }
      .tag-chip {
        appearance: none;
        display: inline-flex;
        align-items: center;
        min-height: 25px;
        padding: 2px 6px 2px 9px;
        border: 1px dashed #b8c1c8;
        border-radius: 999px;
        color: #4e555b;
        background: #fff;
        cursor: pointer;
        font-size: 12px;
        line-height: 1.35;
        overflow-wrap: anywhere;
      }
      .tag-chip:hover,
      .tag-chip:focus-visible {
        border-color: #ff8b8b;
        color: #a53d45;
        background: #fff5f5;
      }
      .tag-chip:focus-visible { outline: 2px solid rgba(255, 105, 105, .2); outline-offset: 1px; }
      .tag-chip:disabled { cursor: wait; }
      .remove-tag {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 14px;
        height: 14px;
        margin-left: 3px;
        opacity: 0;
        font-size: 15px;
        font-style: normal;
        line-height: 1;
        transition: opacity 100ms ease;
      }
      .tag-chip:hover .remove-tag,
      .tag-chip:focus-visible .remove-tag { opacity: 1; }
      .tag-combobox {
        position: relative;
        display: block;
        flex: 1 1 100px;
        min-width: 88px;
      }
      .tag-input {
        display: block;
        width: 100%;
        height: 25px;
        min-width: 0;
        padding: 0 4px;
        border: 0;
        color: #18191c;
        background: transparent;
        outline: none;
        font-size: 12px;
      }
      .tag-input::placeholder { color: #9499a0; }
      .tag-input[readonly] { cursor: wait; }
      .tag-suggestions {
        position: absolute;
        top: calc(100% + 8px);
        left: -8px;
        z-index: 30;
        display: block;
        width: 230px;
        max-height: 238px;
        padding: 7px;
        overflow-y: auto;
        border: 1px solid rgba(0, 0, 0, .1);
        border-radius: 10px;
        background: #fff;
        box-shadow: 0 12px 30px rgba(18, 22, 28, .18);
      }
      .tag-suggestions[hidden] { display: none; }
      .suggestion-heading {
        display: block;
        padding: 4px 8px 6px;
        color: #9499a0;
        font-size: 11px;
        font-weight: 650;
      }
      .tag-suggestion {
        appearance: none;
        display: block;
        width: 100%;
        padding: 7px 8px;
        border: 0;
        border-radius: 7px;
        color: #18191c;
        background: transparent;
        cursor: pointer;
        text-align: left;
      }
      .tag-suggestion:hover,
      .tag-suggestion:focus-visible {
        color: #087aa8;
        background: #edf8fc;
      }
      .tag-suggestion:focus-visible { outline: 2px solid rgba(0, 174, 236, .24); }
      .editor {
        display: block;
        width: 100%;
        min-height: 112px;
        max-height: 240px;
        resize: vertical;
        padding: 10px 11px;
        border: 1px solid #d8dbe0;
        border-radius: 9px;
        color: #18191c;
        background: #f7f8fa;
        outline: none;
      }
      .editor:focus { border-color: #00aeec; box-shadow: 0 0 0 3px rgba(0,174,236,.12); }
      .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
      .actions button {
        appearance: none;
        height: 30px;
        padding: 0 13px;
        border-radius: 8px;
        cursor: pointer;
        font-weight: 600;
      }
      .cancel { border: 1px solid #d8dbe0; color: #61666d; background: #fff; }
      .save { border: 1px solid #00aeec; color: #fff; background: #00aeec; }
      .save:disabled { cursor: wait; opacity: .7; }
      .spinner { animation: re-spin .7s linear infinite; }
      .spinner circle { stroke-dasharray: 28 16; }
      @keyframes re-spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) {
        .trigger { transition: none; }
        .spinner { animation: none; }
      }
    `;
  }
})();
