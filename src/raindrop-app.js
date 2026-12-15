(function startRaindropAppEnhancer() {
  "use strict";

  const NOTE_ENHANCED_CLASS = "re-rd-note";
  const NOTE_BODY_CLASS = "re-rd-note-body";
  const HIGHLIGHTS_OPEN_CLASS = "re-rd-highlights-open";
  const HIGHLIGHTS_PANE_CLASS = "re-rd-highlights-pane";
  const NOTEBOOK_PANE_CLASS = "re-rd-notebook-pane";
  const BOOKMARK_EDITOR_CLASS = "re-rd-bookmark-editor";
  const SIDEBAR_TOGGLE_CLASS = "re-rd-sidebar-toggle";
  const HIGHLIGHTS_TOGGLE_CLASS = "re-rd-highlights-toggle";
  const ITEM_SELECTOR = 'article[role="listitem"][data-id]';
  const AUTH_ERROR_COOLDOWN_MS = 30 * 1000;
  const SCAN_DEBOUNCE_MS = 120;

  let scanTimer = 0;
  let layoutFrame = 0;
  let scanInFlight = false;
  let scanAgain = false;
  let isRendering = false;
  let authBlockedUntil = 0;
  let standaloneNotebookOpen = false;
  let lastReaderItemId = null;

  const observer = new MutationObserver((mutations) => {
    if (isRendering) {
      return;
    }
    scheduleLayoutSync();
    if (mutations.some((mutation) => mutation.type === "childList")) {
      scheduleScan();
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "data-fullscreen"]
  });

  window.addEventListener("pageshow", () => {
    scheduleLayoutSync();
    scheduleScan();
  });
  window.addEventListener("popstate", () => {
    scheduleLayoutSync();
    scheduleScan();
  });
  scheduleLayoutSync();
  scheduleScan();

  function scheduleLayoutSync() {
    if (layoutFrame) {
      return;
    }
    layoutFrame = window.requestAnimationFrame(() => {
      layoutFrame = 0;
      syncLayoutEnhancements();
    });
  }

  function syncLayoutEnhancements() {
    isRendering = true;
    try {
      syncReaderHighlightsLayout();
      syncSidebarToggleControls();
    } finally {
      isRendering = false;
    }
  }

  function syncReaderHighlightsLayout() {
    const reader = document.querySelector(".svReader");
    if (!reader) {
      standaloneNotebookOpen = false;
      lastReaderItemId = null;
      return;
    }

    const itemId = findCurrentReaderItemId(reader);
    if (itemId !== lastReaderItemId) {
      lastReaderItemId = itemId;
    }

    const highlightsWrap = findExpandedHighlightsPane(reader);
    const collapsedFooter = findCollapsedHighlightsFooter(reader);
    const existingNotebook = reader.querySelector(`:scope > .${NOTEBOOK_PANE_CLASS}`);

    if (highlightsWrap) {
      if (existingNotebook) {
        existingNotebook.remove();
      }
      standaloneNotebookOpen = false;
      reader.classList.add(HIGHLIGHTS_OPEN_CLASS);
      highlightsWrap.classList.add(HIGHLIGHTS_PANE_CLASS);
      ensureBookmarkEditor(highlightsWrap, itemId);
    } else if (collapsedFooter) {
      if (existingNotebook) {
        existingNotebook.remove();
      }
      standaloneNotebookOpen = false;
      reader.classList.remove(HIGHLIGHTS_OPEN_CLASS);
    } else if (standaloneNotebookOpen) {
      let notebook = existingNotebook;
      if (!notebook) {
        notebook = createStandaloneNotebookPane();
        reader.append(notebook);
      }
      reader.classList.add(HIGHLIGHTS_OPEN_CLASS);
      ensureBookmarkEditor(notebook, itemId);
    } else {
      if (existingNotebook) {
        existingNotebook.remove();
      }
      reader.classList.remove(HIGHLIGHTS_OPEN_CLASS);
    }

    syncHighlightsToggleControl(reader, Boolean(highlightsWrap || standaloneNotebookOpen));
  }

  function findExpandedHighlightsPane(reader) {
    for (const child of reader.children) {
      if (child.tagName !== "DIV" || child.classList.contains(NOTEBOOK_PANE_CLASS)) {
        continue;
      }
      if (!hasClassPrefix(child, "wrap")) {
        continue;
      }
      for (const grandChild of child.children) {
        if (hasClassPrefix(grandChild, "items")) {
          return child;
        }
      }
    }
    return null;
  }

  function findCollapsedHighlightsFooter(reader) {
    for (const child of reader.children) {
      if (child.tagName === "FOOTER" || hasClassPrefix(child, "footer")) {
        return child;
      }
    }
    return null;
  }

  function syncHighlightsToggleControl(reader, isOpen) {
    const readerHeader = reader.querySelector(".svReaderHeader");
    if (!readerHeader) {
      return;
    }

    const label = isOpen ? "收起 Highlights" : "展开 Highlights";
    let button = readerHeader.querySelector(`.${HIGHLIGHTS_TOGGLE_CLASS}`);
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.className = `${SIDEBAR_TOGGLE_CLASS} ${HIGHLIGHTS_TOGGLE_CLASS}`;
      button.dataset.reRdRole = "highlights-toggle";
      button.innerHTML = highlightsToggleIcon();
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleHighlightsPane();
      });
      readerHeader.append(button);
    }

    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(isOpen));
  }

  function toggleHighlightsPane() {
    const reader = document.querySelector(".svReader");
    if (!reader) {
      return;
    }

    const expandedPane = findExpandedHighlightsPane(reader);
    if (expandedPane) {
      const closeButton = findHighlightsCloseButton(expandedPane);
      if (closeButton) {
        closeButton.click();
        window.setTimeout(scheduleLayoutSync, 60);
      }
      return;
    }

    const collapsedFooter = findCollapsedHighlightsFooter(reader);
    if (collapsedFooter) {
      const expandButton = collapsedFooter.querySelector('[role="button"], button, a');
      if (expandButton) {
        expandButton.click();
        window.setTimeout(scheduleLayoutSync, 60);
      }
      return;
    }

    standaloneNotebookOpen = !standaloneNotebookOpen;
    scheduleLayoutSync();
  }

  function findHighlightsCloseButton(pane) {
    const header = pane.querySelector(
      ':scope > [class^="header-"], :scope > [class*=" header-"], :scope > header'
    );
    if (!header) {
      return null;
    }
    const buttons = [...header.querySelectorAll('[role="button"], button, a')];
    return buttons.length ? buttons[buttons.length - 1] : null;
  }

  function createStandaloneNotebookPane() {
    const pane = document.createElement("div");
    pane.className = `${HIGHLIGHTS_PANE_CLASS} ${NOTEBOOK_PANE_CLASS}`;

    const header = document.createElement("div");
    header.className = "re-rd-notebook-header";

    const title = document.createElement("span");
    title.className = "re-rd-notebook-title";
    title.textContent = "Notebook";

    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = SIDEBAR_TOGGLE_CLASS;
    closeButton.title = "关闭";
    closeButton.setAttribute("aria-label", "关闭");
    closeButton.innerHTML = closeIcon();
    closeButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      standaloneNotebookOpen = false;
      scheduleLayoutSync();
    });

    header.append(title, closeButton);

    const empty = document.createElement("div");
    empty.className = "re-rd-notebook-empty";
    empty.textContent = "这篇文章还没有 Highlights";

    pane.append(header, empty);
    return pane;
  }

  function ensureBookmarkEditor(pane, itemId) {
    let editor = pane.querySelector(`:scope > .${BOOKMARK_EDITOR_CLASS}`);
    if (!itemId) {
      if (editor) {
        editor.remove();
      }
      return;
    }

    if (editor && Number(editor.dataset.reRdItemId) === itemId) {
      return;
    }

    if (editor) {
      editor.remove();
    }

    editor = createBookmarkEditor(itemId);
    pane.append(editor);
  }

  function createBookmarkEditor(itemId) {
    const section = document.createElement("section");
    section.className = BOOKMARK_EDITOR_CLASS;
    section.dataset.reRdItemId = String(itemId);

    let currentNote = "";
    let currentTags = [];
    let editingNote = false;
    let saving = false;

    // Stop keyboard shortcuts from bubbling to Raindrop's global handlers
    for (const eventName of ["keydown", "keyup"]) {
      section.addEventListener(eventName, (event) => {
        if (event.target.matches("textarea, input")) {
          event.stopPropagation();
        }
      });
    }

    const noteBox = document.createElement("div");
    noteBox.className = "re-rd-editor-note-box";

    const notePreview = document.createElement("div");
    notePreview.className = "re-rd-editor-note-preview is-empty";
    notePreview.setAttribute("role", "button");
    notePreview.setAttribute("tabindex", "0");
    notePreview.textContent = "加载笔记中…";

    const noteForm = document.createElement("div");
    noteForm.className = "re-rd-editor-note-form";
    noteForm.hidden = true;

    const textarea = document.createElement("textarea");
    textarea.className = "re-rd-editor-textarea";
    textarea.placeholder = "为这篇文章添加笔记…（支持 Markdown）";
    textarea.rows = 3;

    const noteActions = document.createElement("div");
    noteActions.className = "re-rd-editor-actions";

    const status = document.createElement("span");
    status.className = "re-rd-editor-status";

    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "re-rd-editor-btn";
    cancelButton.textContent = "取消";

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "re-rd-editor-btn is-primary";
    saveButton.textContent = "保存";

    noteActions.append(status, cancelButton, saveButton);
    noteForm.append(textarea, noteActions);
    noteBox.append(notePreview, noteForm);

    const tagsRow = document.createElement("div");
    tagsRow.className = "re-rd-editor-tags";

    const tagChips = document.createElement("div");
    tagChips.className = "re-rd-editor-tag-chips";

    const tagInput = document.createElement("input");
    tagInput.type = "text";
    tagInput.className = "re-rd-editor-tag-input";
    tagInput.placeholder = "+ 添加标签";
    tagInput.autocomplete = "off";
    tagInput.spellcheck = false;

    tagsRow.append(tagChips, tagInput);
    section.append(noteBox, tagsRow);

    function renderNotePreview() {
      const trimmed = currentNote.trim();
      notePreview.classList.toggle("is-empty", !trimmed);
      if (!trimmed) {
        notePreview.textContent = "为这篇文章添加笔记…（支持 Markdown）";
        return;
      }
      if (globalThis.RaindropMarkdown && typeof globalThis.RaindropMarkdown.renderMarkdown === "function") {
        globalThis.RaindropMarkdown.renderMarkdown(notePreview, currentNote);
      } else {
        notePreview.textContent = currentNote;
      }
    }

    function openNoteEditor() {
      if (editingNote || saving) {
        return;
      }
      editingNote = true;
      textarea.value = currentNote;
      notePreview.hidden = true;
      noteForm.hidden = false;
      status.textContent = "⌘/Ctrl + Enter 保存";
      status.classList.remove("is-error");
      autoResizeTextarea(textarea);
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }

    function closeNoteEditor() {
      editingNote = false;
      noteForm.hidden = true;
      notePreview.hidden = false;
      renderNotePreview();
    }

    async function saveNote() {
      if (saving) {
        return;
      }
      const nextNote = textarea.value;
      if (nextNote === currentNote) {
        closeNoteEditor();
        return;
      }

      saving = true;
      saveButton.disabled = true;
      cancelButton.disabled = true;
      status.textContent = "保存中…";
      status.classList.remove("is-error");

      const response = await sendMessage({
        type: "UPDATE_NOTE",
        id: itemId,
        note: nextNote
      });

      saving = false;
      saveButton.disabled = false;
      cancelButton.disabled = false;

      if (!response || !response.ok) {
        status.textContent = response && response.error === "missing_token"
          ? "请先在扩展中配置 Token"
          : "保存失败，请重试";
        status.classList.add("is-error");
        return;
      }

      currentNote = typeof response.note === "string" ? response.note : nextNote;
      closeNoteEditor();
      syncListItemNote(itemId, currentNote);
    }

    function renderTags() {
      tagChips.replaceChildren();
      for (const tag of currentTags) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "re-rd-editor-tag";
        chip.title = `移除标签 #${tag}`;
        chip.append(document.createTextNode(`#${tag}`));
        const remove = document.createElement("span");
        remove.className = "re-rd-editor-tag-x";
        remove.textContent = "×";
        chip.append(remove);
        chip.addEventListener("click", () => {
          void saveTags(currentTags.filter((item) => item !== tag));
        });
        tagChips.append(chip);
      }
    }

    async function saveTags(nextTags) {
      const normalized = [];
      const seen = new Set();
      for (const raw of nextTags) {
        const cleaned = String(raw || "").trim().replace(/^#+/, "");
        if (!cleaned) {
          continue;
        }
        const key = cleaned.toLowerCase();
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        normalized.push(cleaned);
      }

      tagInput.disabled = true;
      const response = await sendMessage({
        type: "UPDATE_TAGS",
        id: itemId,
        tags: normalized
      });
      tagInput.disabled = false;

      if (response && response.ok && Array.isArray(response.tags)) {
        currentTags = response.tags;
        renderTags();
      }
    }

    notePreview.addEventListener("click", (event) => {
      if (event.target.closest("a")) {
        return;
      }
      openNoteEditor();
    });
    notePreview.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openNoteEditor();
      }
    });

    textarea.addEventListener("input", () => autoResizeTextarea(textarea));
    textarea.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        void saveNote();
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeNoteEditor();
      }
    });

    cancelButton.addEventListener("click", closeNoteEditor);
    saveButton.addEventListener("click", () => {
      void saveNote();
    });

    tagInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === ",") {
        event.preventDefault();
        const value = tagInput.value.trim();
        if (value) {
          tagInput.value = "";
          void saveTags([...currentTags, value]);
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        tagInput.blur();
      }
    });

    void loadItem();

    async function loadItem() {
      const response = await sendMessage({
        type: "GET_RAINDROP_ITEM",
        id: itemId
      });

      if (!section.isConnected || Number(section.dataset.reRdItemId) !== itemId) {
        return;
      }

      if (!response || !response.ok || !response.item) {
        if (response && (response.error === "missing_token" || response.error === "invalid_token")) {
          notePreview.textContent = "配置 Raindrop Token 后可在此编辑笔记与标签";
          tagsRow.hidden = true;
        } else {
          notePreview.textContent = "为这篇文章添加笔记…（支持 Markdown）";
        }
        return;
      }

      currentNote = response.item.note || "";
      currentTags = Array.isArray(response.item.tags) ? response.item.tags : [];
      tagsRow.hidden = false;
      if (!editingNote) {
        renderNotePreview();
      }
      renderTags();
    }

    return section;
  }

  function autoResizeTextarea(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(260, Math.max(76, textarea.scrollHeight))}px`;
  }

  function syncListItemNote(itemId, rawNote) {
    const article = document.querySelector(`article[role="listitem"][data-id="${itemId}"]`);
    if (!article) {
      return;
    }
    const noteEl = findNoteElement(article);
    if (!noteEl) {
      return;
    }
    isRendering = true;
    try {
      if (rawNote.trim()) {
        renderNote(noteEl, itemId, rawNote);
      } else {
        noteEl.replaceChildren();
      }
    } finally {
      isRendering = false;
    }
  }

  function findCurrentReaderItemId(reader) {
    const pathMatch = String(location.pathname || "").match(/\/item\/(\d+)(?:\/|$)/);
    if (pathMatch) {
      const id = Number(pathMatch[1]);
      if (Number.isSafeInteger(id) && id > 0) {
        return id;
      }
    }

    const attrId = Number(reader && reader.getAttribute("data-item-id"));
    if (Number.isSafeInteger(attrId) && attrId > 0) {
      return attrId;
    }

    const activeArticle = document.querySelector(
      'article[role="listitem"][data-id][class*="active-"], article[role="listitem"][data-id].active'
    );
    const activeId = Number(activeArticle && activeArticle.getAttribute("data-id"));
    return Number.isSafeInteger(activeId) && activeId > 0 ? activeId : null;
  }

  function highlightsToggleIcon() {
    return (
      '<svg viewBox="0 0 20 20" aria-hidden="true">' +
      '<rect x="2.5" y="3.5" width="15" height="13" rx="2.2"/>' +
      '<path d="M12.5 3.5v13"/>' +
      "</svg>"
    );
  }

  function closeIcon() {
    return (
      '<svg viewBox="0 0 20 20" aria-hidden="true">' +
      '<path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/>' +
      "</svg>"
    );
  }

  function syncSidebarToggleControls() {
    const sidebarHeader = findSidebarHeader();
    if (sidebarHeader && !sidebarHeader.querySelector(`.${SIDEBAR_TOGGLE_CLASS}`)) {
      const button = createSidebarToggleButton("sidebar-collapse", "折叠左侧栏");
      sidebarHeader.append(button);
    }
  }

  function findSidebarHeader() {
    const closeWrap = document.querySelector(".svSidebarCloseButton");
    if (closeWrap && closeWrap.parentElement) {
      return closeWrap.parentElement;
    }
    return document.querySelector(
      '.svSidebar > [class^="header-"], .svSidebar > [class*=" header-"], .svSidebar > header'
    );
  }

  function createSidebarToggleButton(role, label) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = SIDEBAR_TOGGLE_CLASS;
    button.dataset.reRdRole = role;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = sidebarToggleIcon();
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleRaindropSidebar();
    });
    return button;
  }

  function toggleRaindropSidebar() {
    const nativeToggle = findNativeSidebarToggle();
    if (!nativeToggle) {
      return;
    }
    nativeToggle.click();
  }

  function findNativeSidebarToggle() {
    return document.querySelector([
      '.svSidebarCloseButton [role="button"]',
      '.svSidebarShowButton [role="button"]',
      ".svSidebarCloseButton button",
      ".svSidebarShowButton button",
      ".svSidebarCloseButton a",
      ".svSidebarShowButton a"
    ].join(", "));
  }

  function sidebarToggleIcon() {
    return (
      '<svg viewBox="0 0 20 20" aria-hidden="true">' +
      '<rect x="2.5" y="3.5" width="15" height="13" rx="2.2"/>' +
      '<path d="M7.5 3.5v13"/>' +
      "</svg>"
    );
  }

  function hasClassPrefix(element, prefix) {
    if (!element || !element.classList) {
      return false;
    }
    for (const className of element.classList) {
      if (className === prefix || className.startsWith(`${prefix}-`)) {
        return true;
      }
    }
    return false;
  }

  function scheduleScan() {
    window.clearTimeout(scanTimer);
    scanTimer = window.setTimeout(scanPage, SCAN_DEBOUNCE_MS);
  }

  async function scanPage() {
    if (scanInFlight) {
      scanAgain = true;
      return;
    }

    scanInFlight = true;
    try {
      const pending = collectPendingNotes();
      if (!pending.length) {
        return;
      }

      if (Date.now() < authBlockedUntil) {
        return;
      }

      const collectionId = parseCollectionId(location.pathname);
      const normalEntries = pending.filter((entry) => !entry.forceRefresh);
      const refreshEntries = pending.filter((entry) => entry.forceRefresh);

      if (normalEntries.length) {
        await hydrateEntries(normalEntries, collectionId, false);
      }
      if (refreshEntries.length && Date.now() >= authBlockedUntil) {
        await hydrateEntries(refreshEntries, collectionId, true);
      }
    } finally {
      scanInFlight = false;
      if (scanAgain) {
        scanAgain = false;
        scheduleScan();
      }
    }
  }

  function collectPendingNotes() {
    const entries = [];
    const articles = document.querySelectorAll(ITEM_SELECTOR);

    for (const article of articles) {
      const id = Number(article.getAttribute("data-id"));
      if (!Number.isSafeInteger(id) || id <= 0) {
        continue;
      }

      const noteEl = findNoteElement(article);
      if (!noteEl) {
        continue;
      }

      if (!noteEl.classList.contains(NOTE_ENHANCED_CLASS)) {
        noteEl.classList.add(NOTE_ENHANCED_CLASS);
      }

      const existingBody = noteEl.querySelector(`:scope > .${NOTE_BODY_CLASS}`);
      if (existingBody && existingBody.dataset.reRdId === String(id)) {
        continue;
      }

      // If we previously rendered this note node for the same bookmark ID and
      // React replaced its innerHTML, the note was edited in Raindrop's UI.
      const forceRefresh = noteEl.dataset.reRdRenderedId === String(id);
      entries.push({ id, article, noteEl, forceRefresh });
    }

    return entries;
  }

  function findNoteElement(article) {
    const description = article.querySelector('[class^="description-"], [class*=" description-"]');
    const scope = description || article;
    for (const child of scope.children) {
      if (hasNoteClass(child)) {
        return child;
      }
    }
    return article.querySelector('[class^="note-"], [class*=" note-"]');
  }

  function hasNoteClass(element) {
    return hasClassPrefix(element, "note");
  }

  async function hydrateEntries(entries, collectionId, forceRefresh) {
    const response = await sendMessage({
      type: "GET_RAINDROP_NOTES",
      ids: entries.map(({ id }) => id),
      collectionId,
      forceRefresh
    });

    if (!response || !response.ok) {
      if (response && (response.error === "missing_token" || response.error === "invalid_token")) {
        authBlockedUntil = Date.now() + AUTH_ERROR_COOLDOWN_MS;
      }
      return;
    }

    const notes = response.notes || {};
    isRendering = true;
    try {
      for (const { id, article, noteEl } of entries) {
        if (!noteEl.isConnected || !article.isConnected) {
          continue;
        }
        if (Number(article.getAttribute("data-id")) !== id) {
          continue;
        }
        const rawNote = notes[id];
        if (typeof rawNote !== "string" || !rawNote.trim()) {
          continue;
        }
        renderNote(noteEl, id, rawNote);
      }
    } finally {
      isRendering = false;
    }
  }

  function renderNote(noteEl, id, rawNote) {
    const body = document.createElement("div");
    body.className = NOTE_BODY_CLASS;
    body.dataset.reRdId = String(id);

    if (globalThis.RaindropMarkdown && typeof globalThis.RaindropMarkdown.renderMarkdown === "function") {
      globalThis.RaindropMarkdown.renderMarkdown(body, rawNote);
    } else {
      body.textContent = rawNote;
    }

    noteEl.dataset.reRdRenderedId = String(id);
    noteEl.replaceChildren(body);
  }

  function parseCollectionId(pathname) {
    const match = String(pathname || "").match(/^\/my\/(-?\d+)(?:\/|$)/);
    if (!match) {
      return null;
    }
    const id = Number(match[1]);
    return Number.isSafeInteger(id) ? id : null;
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
})();
