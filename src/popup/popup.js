const tokenInput = document.querySelector("#token");
const revealButton = document.querySelector("#reveal");
const saveButton = document.querySelector("#save");
const testButton = document.querySelector("#test");
const removeButton = document.querySelector("#remove");
const statusOutput = document.querySelector("#status");

void initialize();

revealButton.addEventListener("click", () => {
  const revealing = tokenInput.type === "password";
  tokenInput.type = revealing ? "text" : "password";
  revealButton.setAttribute("aria-label", revealing ? "隐藏 Token" : "显示 Token");
  revealButton.title = revealing ? "隐藏 Token" : "显示 Token";
});

saveButton.addEventListener("click", async () => {
  const token = tokenInput.value.trim();
  if (!token) {
    showStatus("请先粘贴 Token。", "error");
    tokenInput.focus();
    return;
  }

  setBusy(true);
  showStatus("正在验证并保存…");
  const response = await sendMessage({ type: "SAVE_TOKEN", token });
  setBusy(false);

  if (!response || !response.ok) {
    showStatus(errorMessage(response && response.error), "error");
    return;
  }

  tokenInput.value = "";
  tokenInput.placeholder = "已保存在本机";
  removeButton.hidden = false;
  showStatus(successMessage(response), "success");
});

testButton.addEventListener("click", async () => {
  setBusy(true);
  showStatus("正在连接 Raindrop…");
  const response = await sendMessage({
    type: "TEST_TOKEN",
    token: tokenInput.value.trim()
  });
  setBusy(false);

  if (!response || !response.ok) {
    showStatus(errorMessage(response && response.error), "error");
    return;
  }

  showStatus(`连接正常${response.user?.name ? ` · ${response.user.name}` : ""}`, "success");
});

removeButton.addEventListener("click", async () => {
  setBusy(true);
  const response = await sendMessage({ type: "CLEAR_TOKEN" });
  setBusy(false);

  if (!response || !response.ok) {
    showStatus("无法移除 Token，请重试。", "error");
    return;
  }

  tokenInput.value = "";
  tokenInput.placeholder = "粘贴 Test token";
  removeButton.hidden = true;
  showStatus("已从本机移除 Token。", "success");
});

async function initialize() {
  const response = await sendMessage({ type: "GET_CONFIG" });
  if (response && response.ok && response.hasToken) {
    tokenInput.placeholder = "已保存在本机";
    removeButton.hidden = false;
    showStatus("已配置。打开 B 站、YouTube 或 app.raindrop.io 即可使用。", "success");
  }
}

function setBusy(busy) {
  saveButton.disabled = busy;
  testButton.disabled = busy;
  removeButton.disabled = busy;
}

function showStatus(message, tone = "") {
  statusOutput.textContent = message;
  statusOutput.className = `visible ${tone}`.trim();
}

function successMessage(response) {
  return `已保存并验证${response.user?.name ? ` · ${response.user.name}` : ""}`;
}

function errorMessage(error) {
  const messages = {
    empty_token: "Token 不能为空。",
    missing_token: "尚未配置 Token。",
    invalid_token: "Token 无效，请重新复制。",
    timeout: "连接超时，请检查网络后重试。",
    request_failed: "无法连接 Raindrop，请稍后重试。"
  };
  return messages[error] || `连接失败：${error || "未知错误"}`;
}

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: "request_failed" });
        return;
      }
      resolve(response);
    });
  });
}
