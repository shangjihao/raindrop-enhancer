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
    browser.kill();
    await rm(profileDir, { recursive: true, force: true });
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
