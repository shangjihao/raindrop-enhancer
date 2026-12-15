(function attachRaindropMarkdown(globalObject) {
  "use strict";

  const MARKDOWN_TAGS = new Set([
    "A", "BLOCKQUOTE", "BR", "CODE", "DEL", "EM", "H1", "H2", "H3",
    "H4", "H5", "H6", "HR", "IMG", "INPUT", "LI", "OL", "P", "PRE",
    "STRONG", "TABLE", "TBODY", "TD", "TH", "THEAD", "TR", "UL"
  ]);

  function renderMarkdown(container, source) {
    if (!globalObject.marked || typeof globalObject.marked.parse !== "function") {
      container.textContent = source;
      return;
    }

    try {
      const template = document.createElement("template");
      template.innerHTML = globalObject.marked.parse(source, {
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
      const base = typeof location !== "undefined" && location.href
        ? location.href
        : "https://app.raindrop.io/";
      const url = new URL(value, base);
      const allowedProtocols = options.allowMailto
        ? ["https:", "http:", "mailto:"]
        : ["https:", "http:"];
      return allowedProtocols.includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  }

  globalObject.RaindropMarkdown = {
    renderMarkdown,
    sanitizeMarkdown,
    safeMarkdownUrl
  };
})(globalThis);
