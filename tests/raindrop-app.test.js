import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureUrl = pathToFileURL(path.join(__dirname, "raindrop-app-fixture.html")).href;

const chromeCandidates = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
].filter(Boolean);

function findChrome() {
  return chromeCandidates.find(existsSync);
}

async function connectToChrome(browserWebSocketUrl) {
  const socket = new WebSocket(browserWebSocketUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let requestId = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id || !pending.has(message.id)) {
      return;
    }
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) {
      reject(new Error(message.error.message));
    } else {
      resolve(message.result);
    }
  });

  return {
    close: () => socket.close(),
    send(method, params = {}, sessionId) {
      const id = ++requestId;
      socket.send(JSON.stringify({ id, method, params, sessionId }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    }
  };
}

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for browser state");
}

async function evaluate(client, sessionId, expression) {
  const response = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true
  }, sessionId);
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.text);
  }
  return response.result.value;
}

async function stopBrowser(browser) {
  if (browser.exitCode === null && browser.signalCode === null) {
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    browser.kill();
    await exited;
  }
}

test("unclamps Raindrop notes, renders full sanitized GFM Markdown, and refreshes on edit", async (t) => {
  const chrome = findChrome();
  if (!chrome) {
    t.skip("Chrome or Chromium is required for the app.raindrop.io integration test");
    return;
  }

  const profileDir = await mkdtemp(path.join(tmpdir(), "raindrop-app-test-"));
  const browser = spawn(chrome, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank"
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let client;
  try {
    const browserWebSocketUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timeout = setTimeout(() => reject(new Error(`Chrome did not start: ${stderr}`)), 5000);
      browser.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
        const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timeout);
          resolve(match[1]);
        }
      });
      browser.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Chrome exited (${code}): ${stderr}`));
      });
    });

    client = await connectToChrome(browserWebSocketUrl);
    const { targetId } = await client.send("Target.createTarget", { url: fixtureUrl });
    const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 1100,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    }, sessionId);

    // Wait for raindrop-app.js to hydrate the note with full GFM Markdown.
    const rendered = await waitFor(() => evaluate(client, sessionId, `
      (() => {
        const note = document.querySelector(".note-ij90");
        const body = note && note.querySelector(":scope > .re-rd-note-body");
        if (!body) return null;
        const style = getComputedStyle(note);
        const em = body.querySelector("em");
        const hr = body.querySelector("hr");
        const link = body.querySelector("a");
        return {
          display: style.display,
          overflow: style.overflow,
          lineClamp: style.webkitLineClamp,
          hasHeading: Boolean(body.querySelector("h3")),
          headingText: body.querySelector("h3")?.textContent || "",
          hasBlockquote: Boolean(body.querySelector("blockquote")),
          hasTaskCheckboxes: body.querySelectorAll('input[type="checkbox"]').length,
          hasTable: Boolean(body.querySelector("table")),
          hasDel: Boolean(body.querySelector("del")),
          hasCode: Boolean(body.querySelector("code")),
          hrDisplay: hr ? getComputedStyle(hr).display : "",
          emFontStyle: em ? getComputedStyle(em).fontStyle : "",
          linkHref: link ? link.href : "",
          linkCount: body.querySelectorAll("a").length,
          xssExecuted: Boolean(window.__xss)
        };
      })()
    `));

    assert.equal(rendered.display, "block");
    assert.equal(rendered.overflow, "visible");
    assert.equal(rendered.lineClamp, "none");
    assert.equal(rendered.hasHeading, true);
    assert.equal(rendered.headingText, "工作的价值感");
    assert.equal(rendered.hasBlockquote, true);
    assert.equal(rendered.hasTaskCheckboxes, 2);
    assert.equal(rendered.hasTable, true);
    assert.equal(rendered.hasDel, true);
    assert.equal(rendered.hasCode, true);
    assert.equal(rendered.hrDisplay, "block");
    assert.equal(rendered.emFontStyle, "italic");
    assert.equal(rendered.linkHref, "https://raindrop.io/");
    assert.equal(rendered.linkCount, 1);
    assert.equal(rendered.xssExecuted, false);

    // Clicking a link inside the note should not trigger Raindrop's permalink overlay.
    const permalinkClicksAfterLink = await evaluate(client, sessionId, `
      (() => {
        const link = document.querySelector(".re-rd-note-body a");
        link.addEventListener("click", (e) => e.preventDefault());
        link.click();
        return window.__permalinkClicks;
      })()
    `);
    assert.equal(permalinkClicksAfterLink, 0);

    // Simulate React updating the note after the user edits it in Raindrop's UI.
    await evaluate(client, sessionId, `
      (() => {
        window.__mockNotes["101"] = "## 更新后的标题\\n\\n新的笔记内容";
        document.querySelector(".note-ij90").innerHTML = "<p>更新后的标题</p><p>新的笔记内容</p>";
      })()
    `);

    const refreshed = await waitFor(() => evaluate(client, sessionId, `
      (() => {
        const heading = document.querySelector(".re-rd-note-body h2");
        if (!heading) return null;
        const lastMessage = window.__messageLog[window.__messageLog.length - 1];
        return {
          headingText: heading.textContent,
          forceRefresh: Boolean(lastMessage && lastMessage.forceRefresh)
        };
      })()
    `));

    assert.equal(refreshed.headingText, "更新后的标题");
    assert.equal(refreshed.forceRefresh, true);

    // Respect Raindrop's .hide-note view toggle.
    const hiddenDisplay = await evaluate(client, sessionId, `
      (() => {
        document.body.classList.add("hide-note");
        return getComputedStyle(document.querySelector(".note-ij90")).display;
      })()
    `);
    assert.equal(hiddenDisplay, "none");

    // Verify Matter-style right-side Highlights layout & top inline bookmark editor inside .svReader.
    const highlightsLayout = await waitFor(() => evaluate(client, sessionId, `
      (() => {
        const reader = document.getElementById("reader");
        const content = reader.querySelector(".content-rd01");
        const pane = reader.querySelector(".re-rd-highlights-pane");
        const editor = pane && pane.querySelector(".re-rd-bookmark-editor");
        const items = pane && pane.querySelector(".items-hl02");
        const tags = editor && [...editor.querySelectorAll(".re-rd-editor-tag")];
        if (!reader.classList.contains("re-rd-highlights-open") || !pane || !editor || !tags || tags.length < 2) {
          return null;
        }
        const readerRect = reader.getBoundingClientRect();
        const contentRect = content.getBoundingClientRect();
        const paneRect = pane.getBoundingClientRect();
        const editorRect = editor.getBoundingClientRect();
        const itemsRect = items.getBoundingClientRect();
        const firstText = pane.querySelector(".text-hl03");
        firstText.click();
        return {
          readerDisplay: getComputedStyle(reader).display,
          paneIsRightOfContent: paneRect.left >= contentRect.right - 1,
          paneFullHeight: Math.abs(paneRect.height - readerRect.height) <= 2,
          editorAboveItems: editorRect.bottom <= itemsRect.top + 1,
          tagCount: tags.length,
          highlightScrollClicks: window.__highlightScrollClicks,
          sidebarCollapseCount: document.querySelectorAll('[data-re-rd-role="sidebar-collapse"]').length,
          highlightsTogglePressed: document.querySelector('[data-re-rd-role="highlights-toggle"]')?.getAttribute("aria-pressed"),
          readerWidthBefore: readerRect.width
        };
      })()
    `));

    assert.equal(highlightsLayout.readerDisplay, "grid");
    assert.equal(highlightsLayout.paneIsRightOfContent, true);
    assert.equal(highlightsLayout.paneFullHeight, true);
    assert.equal(highlightsLayout.editorAboveItems, true);
    assert.equal(highlightsLayout.tagCount, 2);
    assert.equal(highlightsLayout.highlightScrollClicks, 1);
    assert.equal(highlightsLayout.sidebarCollapseCount, 1);
    assert.equal(highlightsLayout.highlightsTogglePressed, "true");

    // Edit & save bookmark note directly at the top of the Highlights pane.
    await evaluate(client, sessionId, `
      (() => {
        const preview = document.querySelector(".re-rd-editor-note-preview");
        preview.click();
        const textarea = document.querySelector(".re-rd-editor-textarea");
        textarea.value = "### 在右侧栏保存的新笔记\\n\\n更加方便回顾。";
        document.querySelector(".re-rd-editor-btn.is-primary").click();
      })()
    `);

    const savedInlineNote = await waitFor(() => evaluate(client, sessionId, `
      (() => {
        const previewHeading = document.querySelector(".re-rd-editor-note-preview h3");
        const listHeading = document.querySelector(".note-ij90 .re-rd-note-body h3");
        if (!previewHeading || !listHeading) return null;
        return {
          previewText: previewHeading.textContent,
          listText: listHeading.textContent
        };
      })()
    `));

    assert.equal(savedInlineNote.previewText, "在右侧栏保存的新笔记");
    assert.equal(savedInlineNote.listText, "在右侧栏保存的新笔记");

    // Collapsing the left sidebar widens .svReader for the article + highlights.
    await evaluate(client, sessionId, `
      document.querySelector('[data-re-rd-role="sidebar-collapse"]').click();
    `);

    const collapsedState = await waitFor(() => evaluate(client, sessionId, `
      (() => {
        const sidebar = document.querySelector(".svSidebar");
        const reader = document.getElementById("reader");
        if (getComputedStyle(sidebar).visibility !== "hidden") return null;
        return {
          readerWidthAfter: reader.getBoundingClientRect().width
        };
      })()
    `));

    assert.ok(collapsedState.readerWidthAfter > highlightsLayout.readerWidthBefore + 150);

    // Clicking Raindrop's native menu button restores the left sidebar.
    await evaluate(client, sessionId, `
      document.querySelector('.svSidebarShowButton [role="button"]').click();
    `);

    const restoredSidebar = await waitFor(() => evaluate(client, sessionId, `
      getComputedStyle(document.querySelector(".svSidebar")).visibility === "visible"
    `));
    assert.equal(restoredSidebar, true);

    // Clicking the reader's right-side Highlights toggle button collapses Highlights.
    await evaluate(client, sessionId, `
      document.querySelector('[data-re-rd-role="highlights-toggle"]').click();
    `);

    const collapsedHighlights = await waitFor(() => evaluate(client, sessionId, `
      (() => {
        const reader = document.getElementById("reader");
        const toggle = document.querySelector('[data-re-rd-role="highlights-toggle"]');
        if (reader.classList.contains("re-rd-highlights-open")) return null;
        if (toggle.getAttribute("aria-pressed") !== "false") return null;
        return true;
      })()
    `));
    assert.equal(collapsedHighlights, true);

    // Clicking the reader's right-side Highlights toggle button again re-expands Highlights.
    await evaluate(client, sessionId, `
      document.querySelector('[data-re-rd-role="highlights-toggle"]').click();
    `);

    const reopenedHighlights = await waitFor(() => evaluate(client, sessionId, `
      (() => {
        const reader = document.getElementById("reader");
        const toggle = document.querySelector('[data-re-rd-role="highlights-toggle"]');
        if (!reader.classList.contains("re-rd-highlights-open")) return null;
        if (toggle.getAttribute("aria-pressed") !== "true") return null;
        return true;
      })()
    `));
    assert.equal(reopenedHighlights, true);
  } finally {
    client?.close();
    await stopBrowser(browser);
    await rm(profileDir, { recursive: true, force: true });
  }
});
