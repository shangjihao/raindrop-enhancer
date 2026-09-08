import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureUrl = pathToFileURL(path.join(__dirname, "visual-fixture.html")).href;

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

test("note popover stays open while the pointer crosses from its trigger into the panel", async (t) => {
  const chrome = findChrome();
  if (!chrome) {
    t.skip("Chrome or Chromium is required for the hover integration test");
    return;
  }

  const profileDir = await mkdtemp(path.join(tmpdir(), "raindrop-hover-test-"));
  const browser = spawn(chrome, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-sandbox",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    fixtureUrl
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let client;
  t.after(async () => {
    client?.close();
    await stopBrowser(browser);
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const browserWebSocketUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error(`Chrome did not start: ${stderr}`)), 5000);
    browser.stderr.setEncoding("utf8");
    browser.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    browser.once("error", reject);
    browser.once("exit", (code) => reject(new Error(`Chrome exited early with code ${code}`)));
  });

  client = await connectToChrome(browserWebSocketUrl);
  const { targetInfos } = await client.send("Target.getTargets");
  const target = await waitFor(async () => {
    const current = targetInfos.find(({ type, url }) => type === "page" && url === fixtureUrl);
    if (current) {
      return current;
    }
    const refreshed = await client.send("Target.getTargets");
    return refreshed.targetInfos.find(({ type, url }) => type === "page" && url === fixtureUrl);
  });
  const { sessionId } = await client.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true
  });

  const geometry = await waitFor(async () => evaluate(client, sessionId, `(() => {
    const host = document.querySelector(".raindrop-enhancer-host");
    const trigger = host?.shadowRoot?.querySelector(".trigger.has-note");
    const popover = host?.shadowRoot?.querySelector(".popover");
    if (!trigger || !popover) return null;
    const triggerRect = trigger.getBoundingClientRect();
    const shellRect = host.shadowRoot.querySelector(".shell").getBoundingClientRect();
    return {
      x: triggerRect.left + triggerRect.width / 2,
      triggerY: triggerRect.top + triggerRect.height / 2,
      gapY: shellRect.bottom + 3,
      popoverY: shellRect.top + 44
    };
  })()`));

  const movePointer = async (y) => {
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: geometry.x,
      y
    }, sessionId);
  };
  const popoverDisplay = () => evaluate(client, sessionId, `getComputedStyle(
    document.querySelector(".raindrop-enhancer-host").shadowRoot.querySelector(".popover")
  ).display`);

  await movePointer(geometry.triggerY);
  assert.equal(await waitFor(async () => (await popoverDisplay()) === "block"), true);

  await movePointer(geometry.gapY);
  assert.equal(await popoverDisplay(), "block", "popover closed in the gap below the trigger");

  await movePointer(geometry.popoverY);
  assert.equal(await popoverDisplay(), "block");
});

test("collection picker shows hierarchy, filters, and moves the bookmark", async (t) => {
  const chrome = findChrome();
  if (!chrome) {
    t.skip("Chrome or Chromium is required for the collection picker integration test");
    return;
  }

  const profileDir = await mkdtemp(path.join(tmpdir(), "raindrop-collection-test-"));
  const browser = spawn(chrome, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-sandbox",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    fixtureUrl
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let client;
  t.after(async () => {
    client?.close();
    await stopBrowser(browser);
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const browserWebSocketUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error(`Chrome did not start: ${stderr}`)), 5000);
    browser.stderr.setEncoding("utf8");
    browser.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    browser.once("error", reject);
    browser.once("exit", (code) => reject(new Error(`Chrome exited early with code ${code}`)));
  });

  client = await connectToChrome(browserWebSocketUrl);
  const { targetInfos } = await client.send("Target.getTargets");
  const target = await waitFor(async () => {
    const current = targetInfos.find(({ type, url }) => type === "page" && url === fixtureUrl);
    if (current) return current;
    const refreshed = await client.send("Target.getTargets");
    return refreshed.targetInfos.find(({ type, url }) => type === "page" && url === fixtureUrl);
  });
  const { sessionId } = await client.send("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true
  });

  const initialTitle = await waitFor(async () => evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host')?.shadowRoot;
    return root?.querySelector('.collection-title')?.textContent?.trim() || null;
  })()`));
  assert.equal(initialTitle, "阅读");

  const opened = await evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host').shadowRoot;
    root.querySelector('.collection-button').click();
    return true;
  })()`);
  assert.equal(opened, true);

  const pickerState = await waitFor(async () => evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host')?.shadowRoot;
    const input = root?.querySelector('.collection-search');
    const options = [...(root?.querySelectorAll('.collection-option') || [])];
    if (!input || options.length !== 5) return null;
    return options.map((option) => ({
      id: Number(option.dataset.collectionId),
      depth: Number(option.dataset.depth),
      selected: option.getAttribute('aria-selected') === 'true',
      disabled: option.disabled
    }));
  })()`));
  assert.deepEqual(pickerState, [
    { id: -1, depth: 0, selected: false, disabled: false },
    { id: 20, depth: 0, selected: false, disabled: false },
    { id: 10, depth: 0, selected: false, disabled: false },
    { id: 11, depth: 1, selected: true, disabled: false },
    { id: 30, depth: 0, selected: false, disabled: true }
  ]);

  const filteredTitles = await evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host').shadowRoot;
    const input = root.querySelector('.collection-search');
    input.value = '工作';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return [...root.querySelectorAll('.collection-option')].map((option) => option.textContent.trim());
  })()`);
  assert.deepEqual(filteredTitles, ["工作"]);

  await evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host').shadowRoot;
    root.querySelector('.collection-option[data-collection-id="20"]').click();
  })()`);

  const moved = await waitFor(async () => evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host')?.shadowRoot;
    const title = root?.querySelector('.collection-title')?.textContent?.trim();
    if (title !== '工作') return null;
    return {
      title,
      message: globalThis.__collectionUpdates?.[0]
    };
  })()`));
  assert.equal(moved.title, "工作");
  assert.equal(moved.message.type, "UPDATE_COLLECTION");
  assert.equal(moved.message.id, 42);
  assert.equal(moved.message.collectionId, 20);

  await evaluate(client, sessionId, `(() => {
    globalThis.__fixtureSendMessage = chrome.runtime.sendMessage;
    globalThis.__delayedCollectionMessages = [];
    chrome.runtime.sendMessage = (message, callback) => {
      if (message.type === 'UPDATE_COLLECTION') {
        globalThis.__delayedCollectionMessages.push(message);
        globalThis.__pendingCollectionUpdate = callback;
        return;
      }
      globalThis.__fixtureSendMessage(message, callback);
    };
    const root = document.querySelector('.raindrop-enhancer-host').shadowRoot;
    root.querySelector('.collection-button').click();
  })()`);
  await waitFor(async () => evaluate(client, sessionId, `Boolean(
    document.querySelector('.raindrop-enhancer-host')?.shadowRoot?.querySelector(
      '.collection-option[data-collection-id="11"]'
    )
  )`));
  const busyState = await evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host').shadowRoot;
    root.querySelector('.collection-option[data-collection-id="11"]').click();
    const search = root.querySelector('.collection-search');
    search.value = '个人';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    root.querySelector('.collection-option[data-collection-id="10"]')?.click();
    return {
      searchDisabled: search.disabled,
      closeDisabled: root.querySelector('.collection-close').disabled,
      allOptionsDisabled: [...root.querySelectorAll('.collection-option')]
        .every((option) => option.disabled),
      requestCount: globalThis.__delayedCollectionMessages.length
    };
  })()`);
  assert.deepEqual(busyState, {
    searchDisabled: true,
    closeDisabled: true,
    allOptionsDisabled: true,
    requestCount: 1
  });
  await evaluate(client, sessionId, `globalThis.__pendingCollectionUpdate({
    ok: true,
    collection: { id: 11, title: '阅读' }
  })`);
  await waitFor(async () => evaluate(client, sessionId, `(
    document.querySelector('.raindrop-enhancer-host')?.shadowRoot
      ?.querySelector('.collection-title')?.textContent?.trim() === '阅读'
  )`));

  await evaluate(client, sessionId, `(() => {
    chrome.runtime.sendMessage = globalThis.__fixtureSendMessage;
    const originalSendMessage = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message, callback) => {
      if (message.type === 'UPDATE_COLLECTION') {
        callback({ ok: false, error: 'request_failed' });
        return;
      }
      originalSendMessage(message, callback);
    };
    const root = document.querySelector('.raindrop-enhancer-host').shadowRoot;
    root.querySelector('.collection-button').click();
  })()`);

  await waitFor(async () => evaluate(client, sessionId, `Boolean(
    document.querySelector('.raindrop-enhancer-host')?.shadowRoot?.querySelector(
      '.collection-option[data-collection-id="20"]'
    )
  )`));
  await evaluate(client, sessionId, `document.querySelector(
    '.raindrop-enhancer-host'
  ).shadowRoot.querySelector('.collection-option[data-collection-id="20"]').click()`);

  const failedMove = await waitFor(async () => evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host')?.shadowRoot;
    const error = root?.querySelector('.collection-status.error')?.textContent;
    if (!error) return null;
    return {
      error,
      retryEnabled: !root.querySelector('.collection-option[data-collection-id="20"]').disabled
    };
  })()`));
  assert.equal(failedMove.error, "移动失败，请重试");
  assert.equal(failedMove.retryEnabled, true);
  const titleAfterFailure = await evaluate(client, sessionId, `(() => {
    const root = document.querySelector('.raindrop-enhancer-host').shadowRoot;
    root.querySelector('.collection-close').click();
    return root.querySelector('.collection-title').textContent.trim();
  })()`);
  assert.equal(titleAfterFailure, "阅读");
});
