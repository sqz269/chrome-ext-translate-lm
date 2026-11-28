// LM Translate — content script
// Tracks the last right-clicked element so the background can ask for it
// when a context menu item fires.

// Hot-reload support: tear down any prior version of this script before
// installing fresh listeners. Content scripts from the same extension share
// an isolated world, so the teardown hook from a previous injection is visible
// here. This handles both the manifest/retro-inject race AND extension reloads
// during development (where the old boolean-guard pattern would block updates).
globalThis.__lmtTeardown?.();
{

let lastTarget = null;
let lastPoint = null;
let lastCanvasHint = null;

function syncCanvasMenu(target, point) {
  let visible = false;
  if (target?.tagName === "CANVAS" || document.querySelector("canvas")) {
    const els = point ? document.elementsFromPoint(point.x, point.y) : [];
    visible = !!pickCanvasAtPoint(target, point, els, document.querySelectorAll("canvas"));
  }
  if (visible === lastCanvasHint) return;
  lastCanvasHint = visible;
  chrome.runtime.sendMessage({ cmd: "lmt:canvasContext", visible }).catch(() => {});
}

const onContextMenu = (e) => {
  lastTarget = e.target;
  lastPoint = { x: e.clientX, y: e.clientY };
  syncCanvasMenu(e.target, lastPoint);
};
const onMouseDown = (e) => {
  if (e.button !== 2) return;
  lastTarget = e.target;
  lastPoint = { x: e.clientX, y: e.clientY };
  syncCanvasMenu(e.target, lastPoint);
};
const onPointerOver = (e) => {
  syncCanvasMenu(e.target, { x: e.clientX, y: e.clientY });
};
const onTabFocus = () => {
  lastCanvasHint = null;
};
// Capture phase — runs before page handlers can stopPropagation.
document.addEventListener("contextmenu", onContextMenu, true);
document.addEventListener("mousedown", onMouseDown, true);
document.addEventListener("pointerover", onPointerOver, true);
window.addEventListener("focus", onTabFocus);

// ─── Element resolution ──────────────────────────────────────────────────────
// Common "post-like" containers across social sites. Editable via settings
// later if needed; for now this covers Twitter/X, Reddit, Mastodon, HN,
// Discourse, and generic <article>/<li> patterns.
const CONTAINER_SELECTOR = [
  "article",
  '[role="article"]',
  '[data-testid="tweet"]',
  '[data-testid="tweetText"]',
  ".tweet",
  ".comment",
  ".post",
  "shreddit-comment",
  "shreddit-post",
  "li"
].join(", ");

function resolveContainer(node) {
  if (!node) return null;
  // nodeType 3 = text node; climb to its element.
  if (node.nodeType === 3) node = node.parentElement;
  if (!(node instanceof Element)) return null;

  // Try known container patterns first.
  const known = node.closest(CONTAINER_SELECTOR);
  if (known && known !== document.body && known !== document.documentElement) {
    return known;
  }

  // Fallback: walk up until we find a block with non-trivial text.
  let el = node;
  while (el && el !== document.body) {
    const style = getComputedStyle(el);
    const isBlock =
      style.display !== "inline" && style.display !== "inline-block";
    const text = el.innerText?.trim() ?? "";
    if (isBlock && text.length >= 40) return el;
    el = el.parentElement;
  }
  return node; // Last resort: return what was clicked.
}

// Strip obvious UI noise from extracted text. Crude but the LM tolerates
// leftovers — this just trims the most common junk.
function extractText(el) {
  // Clone so we can mutate without touching the live DOM.
  const clone = el.cloneNode(true);
  clone
    .querySelectorAll(
      "button, [role='button'], svg, time, [aria-hidden='true'], script, style"
    )
    .forEach((n) => n.remove());
  return (clone.innerText ?? "").trim();
}

// Brief visual feedback so the user knows which block we grabbed.
function flash(el) {
  const prev = el.style.outline;
  const prevOffset = el.style.outlineOffset;
  el.style.outline = "2px solid rgba(80, 170, 255, .9)";
  el.style.outlineOffset = "2px";
  setTimeout(() => {
    el.style.outline = prev;
    el.style.outlineOffset = prevOffset;
  }, 600);
}

// ─── Image grabbing ──────────────────────────────────────────────────────────
// Pull pixels from the already-decoded <img> instead of refetching. Avoids
// Referer checks, auth gates, anti-bot, and a redundant network round-trip.

function findImage(srcUrl) {
  return [...document.images].find(
    (i) => i.src === srcUrl || i.currentSrc === srcUrl
  );
}

function canvasToJpeg(img) {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext("2d").drawImage(img, 0, 0);
  try {
    // JPEG @ 0.92 — near-lossless, far smaller than PNG for photos.
    // Vision models don't need alpha for OCR.
    return canvas.toDataURL("image/jpeg", 0.92);
  } catch {
    // SecurityError: cross-origin image without CORS headers tainted the canvas.
    return null;
  }
}

function tryCanvas(img) {
  // Image must be fully loaded with real dimensions.
  if (!img.complete || !img.naturalWidth || !img.naturalHeight) return null;
  return canvasToJpeg(img);
}

// Re-issue the image load with crossOrigin="anonymous". If the server returns
// CORS headers (most public CDNs do, even when the page didn't ask), we get an
// untainted canvas. Browser HTTP cache usually serves the response without a
// real network round-trip. Returns null if the server refuses CORS or the
// load fails.
async function tryCanvasReload(srcUrl) {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.referrerPolicy = "no-referrer-when-downgrade";
  img.src = srcUrl;
  try {
    await img.decode();
  } catch {
    return null;
  }
  if (!img.naturalWidth || !img.naturalHeight) return null;
  return canvasToJpeg(img);
}

async function tryPageFetch(url) {
  // Runs with the page's origin → Referer + cookies are automatic.
  // CORS still applies; non-cooperating CDNs will reject this.
  try {
    const res = await fetch(url, { credentials: "include", mode: "cors" });
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => resolve(null);
      fr.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

async function grabImageFromPage(srcUrl) {
  const pageOrigin = location.origin;
  const img = findImage(srcUrl);

  if (img) {
    const viaCanvas = tryCanvas(img);
    if (viaCanvas) {
      return { ok: true, dataUrl: viaCanvas, method: "canvas", pageOrigin };
    }
  }

  // Re-fetch with crossOrigin set. Often returns from HTTP cache when the
  // server supports CORS — no real round-trip, untainted canvas.
  const viaReload = await tryCanvasReload(srcUrl);
  if (viaReload) {
    return { ok: true, dataUrl: viaReload, method: "canvas-reload", pageOrigin };
  }

  const viaFetch = await tryPageFetch(srcUrl);
  if (viaFetch) {
    return { ok: true, dataUrl: viaFetch, method: "page-fetch", pageOrigin };
  }

  return {
    ok: false,
    pageOrigin,
    error: img
      ? "Canvas tainted, CORS reload refused, page fetch CORS-blocked."
      : "Image element not found in this frame."
  };
}

// ─── Canvas grabbing & rasterization ─────────────────────────────────────────
// Many comic/manga readers and PDF/WebGL viewers draw into <canvas> instead of
// <img>, often behind an invisible click-catcher <div>. We check the clicked
// target, elementsFromPoint at the click coordinates, and finally any visible
// <canvas> whose bounding box covers the right-click point.

function isUsableCanvas(el) {
  if (!el || el.tagName !== "CANVAS") return false;
  if (!el.width || !el.height) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function pickCanvasAtPoint(target, point, elementsAtPoint, allCanvases) {
  if (isUsableCanvas(target)) return target;
  const closest = target?.closest?.("canvas");
  if (isUsableCanvas(closest)) return closest;
  if (point) {
    for (const el of elementsAtPoint || []) {
      if (isUsableCanvas(el)) return el;
    }
    let best = null;
    let bestArea = Infinity;
    for (const el of allCanvases || []) {
      if (!isUsableCanvas(el)) continue;
      const r = el.getBoundingClientRect();
      if (
        point.x >= r.left &&
        point.x <= r.right &&
        point.y >= r.top &&
        point.y <= r.bottom
      ) {
        const area = r.width * r.height;
        // Prefer the tightest canvas covering the click; break ties in favor of later DOM/paint order.
        if (area <= bestArea) {
          best = el;
          bestArea = area;
        }
      }
    }
    if (best) return best;
  }
  return null;
}

function grabCanvasFromPage() {
  const els = lastPoint ? document.elementsFromPoint(lastPoint.x, lastPoint.y) : [];
  const canvas = pickCanvasAtPoint(
    lastTarget,
    lastPoint,
    els,
    document.querySelectorAll("canvas")
  );
  if (!canvas) {
    return {
      ok: false,
      error: "No <canvas> found under the right-click position."
    };
  }

  flash(canvas);
  if (!canvas.dataset.lmtTarget) {
    canvas.dataset.lmtTarget = "c-" + Math.random().toString(36).slice(2, 10);
  }
  const targetId = canvas.dataset.lmtTarget;
  const r = canvas.getBoundingClientRect();
  const rect = { left: r.left, top: r.top, width: r.width, height: r.height };
  const viewport = { width: window.innerWidth, height: window.innerHeight };

  // Probe readability and detect cleared WebGL buffers (preserveDrawingBuffer: false)
  // via a tiny 16x16 scratch copy before encoding full resolution.
  let tainted = false;
  let hasPixels = false;
  try {
    const probe = document.createElement("canvas");
    probe.width = 16;
    probe.height = 16;
    const pctx = probe.getContext("2d", { willReadFrequently: true });
    pctx.drawImage(canvas, 0, 0, 16, 16);
    const px = pctx.getImageData(0, 0, 16, 16).data;
    for (let i = 3; i < px.length; i += 4) {
      if (px[i] > 0) {
        hasPixels = true;
        break;
      }
    }
  } catch {
    tainted = true;
  }

  if (tainted || !hasPixels) {
    return {
      ok: false,
      fallbackCapture: true,
      reason: tainted ? "tainted" : "blank-buffer",
      targetId,
      rect,
      viewport,
      dpr: window.devicePixelRatio || 1
    };
  }

  // Rasterize onto a white-backed 2D canvas so transparent canvases don't turn black in JPEG.
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, 0, 0);
  try {
    const dataUrl = out.toDataURL("image/jpeg", 0.92);
    return {
      ok: true,
      dataUrl,
      method: "canvas-el",
      targetId,
      width: canvas.width,
      height: canvas.height
    };
  } catch {
    return {
      ok: false,
      fallbackCapture: true,
      reason: "tainted",
      targetId,
      rect,
      viewport,
      dpr: window.devicePixelRatio || 1
    };
  }
}

// ─── Preemptive CORS upgrade (opt-in) ────────────────────────────────────────
// Tag cross-origin <img> elements with crossOrigin="anonymous" *before* the
// browser sends the request, so the response carries Access-Control-Allow-*
// headers and the resulting canvas is not tainted. Cost: any server that
// doesn't return CORS headers will fail the upgraded load — we listen for
// 'error' and reload without crossOrigin to recover.
//
// Bandwidth impact: on a CORS-supporting server, the first (page-initiated)
// fetch is cancelled and replaced by our CORS fetch — net 1 request. On a
// non-CORS server we issue the CORS fetch (fails), then re-fetch without
// crossOrigin — net ~2 requests. That's why this is off by default.

let preemptiveCorsObserver = null;

function upgradeImg(img) {
  const src = img.getAttribute("src");
  if (!src) return;

  // We've already handled this exact src (or we set it ourselves below).
  if (img.dataset.lmtCorsSrc === src) return;

  // Author-set crossOrigin — leave their CORS contract intact.
  if (img.crossOrigin && !img.dataset.lmtCorsSrc) return;

  // Already-clean schemes — canvas works without CORS.
  if (/^(data|blob):/i.test(src)) return;

  // Same-origin doesn't need CORS at all.
  let url;
  try { url = new URL(src, location.href); } catch { return; }
  if (url.origin === location.origin) return;

  img.dataset.lmtCorsSrc = src;
  img.dataset.lmtCors = "pending";

  const cleanup = () => {
    img.removeEventListener("load", onLoad);
    img.removeEventListener("error", onError);
  };
  const onLoad = () => {
    cleanup();
    if (img.dataset.lmtCors === "pending") img.dataset.lmtCors = "ok";
  };
  const onError = () => {
    cleanup();
    if (img.dataset.lmtCors !== "pending") return;
    img.dataset.lmtCors = "reverted";
    // Server refused CORS. Strip the attribute and re-fetch normally so the
    // page's image still shows. The MutationObserver will fire on the
    // attribute change but bail because lmtCorsSrc === src.
    img.removeAttribute("crossorigin");
    img.src = src;
  };

  img.addEventListener("load", onLoad);
  img.addEventListener("error", onError);

  img.crossOrigin = "anonymous";
  img.src = src; // Re-issue with CORS. Cancels the page's in-flight fetch.
}

function startPreemptiveCors() {
  if (preemptiveCorsObserver) return;

  for (const img of document.images) upgradeImg(img);

  preemptiveCorsObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "childList") {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === "IMG") {
            upgradeImg(node);
          } else if (node.querySelectorAll) {
            node.querySelectorAll("img").forEach(upgradeImg);
          }
        }
      } else if (
        m.type === "attributes" &&
        m.target.tagName === "IMG" &&
        m.attributeName === "src"
      ) {
        upgradeImg(m.target);
      }
    }
  });
  preemptiveCorsObserver.observe(document.documentElement || document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"]
  });
}

chrome.storage.sync.get({ preemptiveCors: false }).then((cfg) => {
  if (cfg.preemptiveCors) startPreemptiveCors();
});

// React to live setting changes without forcing a page reload to start
// observing. (To *stop* still requires a reload, since we can't recover
// pages where we already double-fetched.)
const onStorageChange = (changes, area) => {
  if (area !== "sync" || !changes.preemptiveCors) return;
  if (changes.preemptiveCors.newValue && !preemptiveCorsObserver) {
    startPreemptiveCors();
  }
};
chrome.storage.onChanged.addListener(onStorageChange);

// ─── Message handler ─────────────────────────────────────────────────────────
const onMessage = (msg, _sender, sendResponse) => {
  if (msg?.cmd === "lmt:grabImage") {
    grabImageFromPage(msg.srcUrl).then(sendResponse);
    return true; // keep the message channel open for the async response
  }

  if (msg?.cmd === "lmt:grabCanvas") {
    sendResponse(grabCanvasFromPage());
    return;
  }

  if (msg?.cmd === "lmt:togglePageTranslate") {
    togglePageTranslate();
    sendResponse({ ok: true, active: !!pageSession });
    return;
  }

  if (msg?.cmd !== "lmt:extractElement") return;

  const container = resolveContainer(lastTarget);
  if (!container) {
    sendResponse({ ok: false, error: "No element captured." });
    return;
  }

  const text = extractText(container);
  if (!text) {
    sendResponse({ ok: false, error: "Element has no readable text." });
    return;
  }

  flash(container);
  sendResponse({
    ok: true,
    text,
    tag: container.tagName.toLowerCase(),
    chars: text.length
  });
};
chrome.runtime.onMessage.addListener(onMessage);

// ─── Full-page web text translation (Track A) ────────────────────────────────
// Viewport-first DOM text translator: walks visible leaf blocks, strips ruby
// furigana, translates in JSON-schema batches over a long-lived port (lmt-page),
// and renders in SPA-safe Bilingual mode by default (with instant Replace and
// Original toggles plus clean restore on Close).
const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "MATH",
  "CODE", "PRE", "KBD", "SAMP", "VAR",
  "TEXTAREA", "INPUT", "SELECT", "OPTION",
  "IFRAME", "CANVAS", "AUDIO", "VIDEO", "IMG", "PICTURE",
  "HEAD", "META", "LINK", "HR", "BR"
]);
const BLOCK_TAGS = new Set([
  "P", "H1", "H2", "H3", "H4", "H5", "H6",
  "LI", "BLOCKQUOTE", "FIGCAPTION", "DT", "DD",
  "TD", "TH", "SUMMARY", "CAPTION", "LEGEND"
]);
const CONTAINER_TAGS = new Set([
  "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "SPAN", "A", "LABEL"
]);

function extractBlockText(el) {
  const clone = el.cloneNode(true);
  clone
    .querySelectorAll("script, style, noscript, svg, rt, rp, .lmt-page-tl, [data-lmt-ignore]")
    .forEach((n) => n.remove());
  return PageTranslate.normalizeText(clone.innerText ?? clone.textContent ?? "");
}

function isHiddenEl(el) {
  if (!el || !el.isConnected) return true;
  if (el.closest('[translate="no"], .notranslate, [contenteditable="true"], [data-lmt-ignore], #__lm_translate_overlay__, #__lm_page_bar__')) {
    return true;
  }
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return true;
  const r = el.getBoundingClientRect();
  return r.width === 0 && r.height === 0;
}

function hasDirectText(el) {
  for (const n of el.childNodes) {
    if (n.nodeType === 3 && /\S/.test(n.nodeValue || "")) return true;
  }
  return false;
}

function hasNestedBlockText(el) {
  for (const child of el.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, div, section, article, td, th, dt, dd, figcaption")) {
    if (child === el) continue;
    if (SKIP_TAGS.has(child.tagName)) continue;
    if (child.classList.contains("lmt-page-tl") || child.hasAttribute("data-lmt-ignore")) continue;
    if (/\S/.test(child.textContent || "")) {
      const disp = getComputedStyle(child).display;
      if (disp !== "inline" && disp !== "contents") return true;
    }
  }
  return false;
}

function collectTranslatableElements(root) {
  const found = [];
  const chosen = new Set();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
      if (node.classList?.contains("lmt-page-tl") || node.hasAttribute?.("data-lmt-ignore")) {
        return NodeFilter.FILTER_REJECT;
      }
      if (node.id === "__lm_translate_overlay__" || node.id === "__lm_page_bar__") {
        return NodeFilter.FILTER_REJECT;
      }
      if (node.dataset?.lmtBlock) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  for (let el = walker.nextNode(); el; el = walker.nextNode()) {
    const tag = el.tagName;
    if (!BLOCK_TAGS.has(tag) && !CONTAINER_TAGS.has(tag)) continue;
    if (isHiddenEl(el)) continue;
    const isSemantic = BLOCK_TAGS.has(tag);
    if (!isSemantic && !hasDirectText(el)) continue;
    if (hasNestedBlockText(el)) continue;
    // Avoid selecting an element inside an already-selected block.
    let p = el.parentElement;
    let covered = false;
    while (p && p !== root) {
      if (chosen.has(p)) { covered = true; break; }
      p = p.parentElement;
    }
    if (covered) continue;
    chosen.add(el);
    found.push(el);
  }
  return found;
}

function collectOriginalTextNodes(el) {
  const out = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (SKIP_TAGS.has(parent.tagName) || parent.closest(".lmt-page-tl, [data-lmt-ignore], rt, rp")) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    out.push({ node: n, value: n.nodeValue });
  }
  return out;
}

function ensurePageStyle() {
  if (document.getElementById("__lmt_page_style__")) return;
  const style = document.createElement("style");
  style.id = "__lmt_page_style__";
  style.textContent = `
    .lmt-page-tl {
      display: block;
      margin-top: 0.25em;
      padding-left: 0.55em;
      border-left: 2px solid rgba(105, 181, 255, 0.7);
      opacity: 0.92;
      font-weight: normal;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .lmt-page-tl.inline {
      display: inline;
      margin-top: 0;
      margin-left: 0.4em;
      padding-left: 0.35em;
      border-left: 2px solid rgba(105, 181, 255, 0.7);
    }
    .lmt-page-tl[hidden] { display: none !important; }
  `;
  (document.head || document.documentElement).append(style);
}

let pageSession = null;

function destroyPageSession() {
  if (!pageSession) return;
  const s = pageSession;
  pageSession = null;
  s.stopped = true;
  clearInterval(s.pingTimer);
  clearTimeout(s.mutTimer);
  s.io?.disconnect();
  s.mo?.disconnect();
  try { s.port?.postMessage({ type: "cancelAll" }); } catch {}
  try { s.port?.disconnect(); } catch {}
  for (const b of s.blocks.values()) {
    if (b.origNodes) {
      for (const { node, value } of b.origNodes) {
        if (node.isConnected) node.nodeValue = value;
      }
    }
    b.tlEl?.remove();
    delete b.el.dataset.lmtBlock;
  }
  s.barHost?.remove();
  document.getElementById("__lmt_page_style__")?.remove();
}

function applyBlockMode(b, mode) {
  if (!b.translation || !b.el.isConnected) return;
  if (!b.origNodes) b.origNodes = collectOriginalTextNodes(b.el);
  if (!b.tlEl) {
    const disp = getComputedStyle(b.el).display;
    const inline = disp === "inline" || disp === "inline-block" || disp === "inline-flex";
    const span = document.createElement("span");
    span.className = inline ? "lmt-page-tl inline" : "lmt-page-tl";
    span.setAttribute("data-lmt-ignore", "1");
    span.setAttribute("translate", "no");
    span.textContent = b.translation;
    b.el.append(span);
    b.tlEl = span;
  } else {
    b.tlEl.textContent = b.translation;
  }

  if (mode === "original") {
    b.tlEl.hidden = true;
    for (const { node, value } of b.origNodes) node.nodeValue = value;
  } else if (mode === "replace") {
    b.tlEl.hidden = true;
    const primary = b.origNodes.find((x) => /\S/.test(x.value)) || b.origNodes[0];
    if (primary) {
      for (const x of b.origNodes) x.node.nodeValue = x === primary ? b.translation : "";
    } else {
      b.tlEl.hidden = false;
    }
  } else {
    // bilingual (default, SPA-safe)
    for (const { node, value } of b.origNodes) node.nodeValue = value;
    b.tlEl.hidden = false;
  }
}

function makePageBar(session) {
  const host = document.createElement("div");
  host.id = "__lm_page_bar__";
  host.setAttribute("data-lmt-ignore", "1");
  const reset = {
    all: "initial", position: "fixed", inset: "0", width: "auto", height: "100dvh",
    margin: "0", padding: "0", border: "0", background: "transparent",
    "pointer-events": "none", "z-index": "2147483646", "color-scheme": "dark"
  };
  for (const [k, v] of Object.entries(reset)) host.style.setProperty(k, v, "important");
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host{all:initial;color-scheme:dark}*{box-sizing:border-box}
    .bar{position:fixed;right:12px;bottom:12px;display:flex;flex-wrap:wrap;gap:6px;align-items:center;
      max-width:calc(100vw - 24px);padding:7px 10px;border-radius:10px;background:#172131;
      border:1px solid #486079;color:#edf2fa;font:12px/1.3 system-ui,-apple-system,Segoe UI,sans-serif;
      box-shadow:0 6px 24px #0008;pointer-events:auto}
    .status{color:#b5c4d7;margin-right:4px;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .status.err{color:#ffb8b8}
    .seg{display:inline-flex}
    button{appearance:none;font:600 12px/1.2 system-ui;color:#edf2fa;background:#27364b;
      border:1px solid #486079;border-radius:6px;padding:4px 8px;cursor:pointer;white-space:nowrap}
    button:hover{background:#364b66}
    .seg button{border-radius:0;margin-left:-1px}
    .seg button:first-child{border-radius:6px 0 0 6px;margin-left:0}
    .seg button:last-child{border-radius:0 6px 6px 0}
    button[aria-pressed="true"]{background:#2f5d8a;border-color:#69b5ff}
  `;
  root.append(style);
  const bar = document.createElement("div");
  bar.className = "bar";
  const status = document.createElement("span");
  status.className = "status";
  status.textContent = "Scanning page…";
  const seg = document.createElement("div");
  seg.className = "seg";
  const modeBtns = {};
  for (const [m, label] of [["bilingual", "Bilingual"], ["replace", "Replace"], ["original", "Original"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.setAttribute("aria-pressed", String(session.mode === m));
    b.onclick = () => {
      session.mode = m;
      for (const [k, btn] of Object.entries(modeBtns)) btn.setAttribute("aria-pressed", String(k === m));
      for (const blk of session.blocks.values()) applyBlockMode(blk, m);
    };
    modeBtns[m] = b;
    seg.append(b);
  }
  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.textContent = "Stop";
  stopBtn.onclick = () => {
    if (session.stopped) {
      session.stopped = false;
      stopBtn.textContent = "Stop";
      session.pump();
    } else {
      session.stopped = true;
      try { session.port?.postMessage({ type: "cancelAll" }); } catch {}
      stopBtn.textContent = "Resume";
      session.updateBar();
    }
  };
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = "×";
  closeBtn.title = "Close and restore original page";
  closeBtn.onclick = destroyPageSession;
  bar.append(status, seg, stopBtn, closeBtn);
  root.append(bar);
  document.documentElement.append(host);
  try { host.popover = "manual"; host.showPopover(); } catch {}
  session.barHost = host;
  session.barStatus = status;
  session.stopBtn = stopBtn;
}

function togglePageTranslate() {
  if (pageSession) {
    destroyPageSession();
    return;
  }
  ensurePageStyle();
  const session = {
    mode: "bilingual",
    stopped: false,
    nextId: 1,
    reqSeq: 0,
    inFlight: 0,
    maxConcurrent: 2,
    doneCount: 0,
    failedCount: 0,
    lastModel: null,
    lastError: null,
    targetLang: "English",
    nonLatinPage: false,
    blocks: new Map(),       // id -> { id, el, source, translation, state, visible, tlEl, origNodes }
    cache: new Map(),        // normalized source -> translation
    pending: new Map(),      // reqId -> { resolve, reject }
    port: null,
    io: null,
    mo: null,
    pingTimer: null,
    mutTimer: null,
    updateBar() {
      const total = session.blocks.size;
      if (!session.barStatus) return;
      if (session.lastError && !session.doneCount && !session.inFlight) {
        session.barStatus.textContent = session.lastError;
        session.barStatus.classList.add("err");
        return;
      }
      session.barStatus.classList.remove("err");
      if (!total) {
        session.barStatus.textContent = "No translatable text found.";
        return;
      }
      const parts = [];
      if (session.stopped) parts.push(`Paused ${session.doneCount}/${total}`);
      else if (session.doneCount + session.failedCount < total) parts.push(`Translating ${session.doneCount}/${total}…`);
      else parts.push(`Translated ${session.doneCount}/${total}`);
      if (session.failedCount) parts.push(`${session.failedCount} failed`);
      if (session.lastModel) parts.push(session.lastModel.replace(/^gemini-/, ""));
      session.barStatus.textContent = parts.join(" · ");
      if (session.stopBtn) {
        const unfinished = session.doneCount + session.failedCount < total;
        session.stopBtn.hidden = !unfinished && !session.stopped;
      }
    },
    pump() {
      if (session.stopped || !session.port) return;
      while (session.inFlight < session.maxConcurrent) {
        const queued = [...session.blocks.values()].filter((b) => b.state === "queued" && b.el.isConnected);
        if (!queued.length) break;
        // Prioritize blocks currently near/in the viewport, ordered top-to-bottom.
        queued.sort((a, b) => (b.visible ? 1 : 0) - (a.visible ? 1 : 0) || a.id - b.id);
        const [batch] = PageTranslate.batchBlocks(queued.map((b) => ({ id: b.id, text: b.source })), { maxItems: 12, maxChars: 2200 });
        if (!batch?.length) break;
        for (const item of batch) {
          const blk = session.blocks.get(item.id);
          if (blk) blk.state = "running";
        }
        session.inFlight++;
        session.updateBar();
        const reqId = `p${++session.reqSeq}`;
        session.pending.set(reqId, { batch });
        try {
          session.port.postMessage({ id: reqId, type: "translateBatch", items: batch, title: document.title });
        } catch (err) {
          session.inFlight--;
          session.pending.delete(reqId);
          for (const item of batch) {
            const blk = session.blocks.get(item.id);
            if (blk) { blk.state = "failed"; session.failedCount++; }
          }
          session.lastError = err.message || "Lost connection to extension.";
          session.updateBar();
          break;
        }
      }
    }
  };
  pageSession = session;
  makePageBar(session);

  const port = chrome.runtime.connect({ name: "lmt-page" });
  session.port = port;
  session.pingTimer = setInterval(() => {
    if (session.inFlight > 0) {
      try { port.postMessage({ type: "ping" }); } catch {}
    }
  }, 10000);

  port.onDisconnect.addListener(() => {
    if (pageSession !== session) return;
    session.port = null;
    session.stopped = true;
    session.lastError = "Disconnected from extension. Reload tab and try again.";
    session.updateBar();
  });

  port.onMessage.addListener((msg) => {
    if (pageSession !== session) return;
    if (msg.type === "config" && msg.config) {
      session.targetLang = msg.config.targetLang || "English";
      registerElements(collectTranslatableElements(document.body || document.documentElement));
      session.pump();
      return;
    }
    const entry = session.pending.get(msg.id);
    if (!entry) return;
    if (msg.type === "note") {
      if (session.barStatus) session.barStatus.textContent = msg.note;
      return;
    }
    session.pending.delete(msg.id);
    session.inFlight = Math.max(0, session.inFlight - 1);
    if (msg.type === "result") {
      if (msg.model) session.lastModel = msg.model;
      const got = new Map((msg.translations || []).map((t) => [t.id, t.text]));
      for (const item of entry.batch) {
        const blk = session.blocks.get(item.id);
        if (!blk) continue;
        const text = got.get(item.id);
        if (text) {
          blk.translation = text;
          blk.state = "done";
          session.cache.set(blk.source, text);
          session.doneCount++;
          applyBlockMode(blk, session.mode);
          // Also satisfy any queued duplicate blocks with identical text immediately.
          for (const other of session.blocks.values()) {
            if (other.state === "queued" && other.source === blk.source) {
              other.translation = text;
              other.state = "done";
              session.doneCount++;
              applyBlockMode(other, session.mode);
            }
          }
        } else {
          blk.state = "failed";
          session.failedCount++;
        }
      }
    } else if (msg.type === "error") {
      const cancelled = /^Cancelled/i.test(msg.error || "");
      for (const item of entry.batch) {
        const blk = session.blocks.get(item.id);
        if (!blk || blk.state !== "running") continue;
        if (cancelled) {
          blk.state = "queued";
        } else {
          blk.state = "failed";
          session.failedCount++;
        }
      }
      if (!cancelled) session.lastError = msg.error || "Translation failed.";
    }
    session.updateBar();
    session.pump();
  });

  session.io = new IntersectionObserver(
    (entries) => {
      let changed = false;
      for (const e of entries) {
        const id = Number(e.target.dataset?.lmtBlock);
        const blk = session.blocks.get(id);
        if (blk) {
          blk.visible = e.isIntersecting;
          if (e.isIntersecting) changed = true;
        }
      }
      if (changed) session.pump();
    },
    { rootMargin: "600px 0px 800px 0px" }
  );

  function registerElements(elements) {
    const extracted = elements.map((el) => ({ el, source: extractBlockText(el) }));
    if (!session.blocks.size) {
      session.nonLatinPage = PageTranslate.isPredominantlyNonLatin(
        extracted.map((x) => x.source),
        document.documentElement?.lang || ""
      );
    }
    for (const { el, source } of extracted) {
      if (el.dataset.lmtBlock) continue;
      if (!PageTranslate.needsTranslation(source, { targetLang: session.targetLang, nonLatinPage: session.nonLatinPage })) {
        continue;
      }
      const id = session.nextId++;
      el.dataset.lmtBlock = String(id);
      const cached = session.cache.get(source);
      const blk = {
        id, el, source,
        translation: cached || null,
        state: cached ? "done" : "queued",
        visible: false,
        tlEl: null,
        origNodes: null
      };
      session.blocks.set(id, blk);
      if (cached) {
        session.doneCount++;
        applyBlockMode(blk, session.mode);
      } else {
        session.io.observe(el);
      }
    }
    session.updateBar();
  }

  // Watch dynamically loaded content (infinite scroll, SPA navigation, expanded comments).
  session.mo = new MutationObserver((mutations) => {
    if (session.stopped) return;
    let relevant = false;
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList?.contains("lmt-page-tl") || n.hasAttribute?.("data-lmt-ignore")) continue;
        if (n.id === "__lm_page_bar__" || n.id === "__lm_translate_overlay__" || n.id === "__lmt_page_style__") continue;
        relevant = true;
        break;
      }
      if (relevant) break;
    }
    if (!relevant) return;
    clearTimeout(session.mutTimer);
    session.mutTimer = setTimeout(() => {
      if (pageSession !== session || session.stopped) return;
      registerElements(collectTranslatableElements(document.body || document.documentElement));
      session.pump();
    }, 350);
  });
  session.mo.observe(document.body || document.documentElement, { childList: true, subtree: true });

  // Fetch target language from background before scanning.
  port.postMessage({ id: `cfg${++session.reqSeq}`, type: "config" });
}

// ─── e-hentai gallery pages: entry point for the translated reader ───────────
// Adds one link to the gallery's action list (next to "Archive Download"). The reader runs in an extension
// tab; nothing on this page changes otherwise.
let readerLink = null;
function addReaderLink() {
  if (location.origin !== "https://e-hentai.org" || !/^\/g\/\d+\/[0-9a-f]{10}\/?$/.test(location.pathname)) return;
  const list = document.getElementById("gd5");
  if (!list || readerLink?.isConnected) return;
  const a = document.createElement("a");
  a.href = "#";
  a.textContent = "Translated reader (LM Translate)";
  a.addEventListener("click", (e) => {
    e.preventDefault();
    chrome.runtime.sendMessage({ cmd: "lmt:openReader", url: location.href }).catch(() => {});
  });
  readerLink = document.createElement("p");
  readerLink.className = "g2 gsp";
  readerLink.append(a);
  list.prepend(readerLink);
}
if (window === window.top) {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addReaderLink, { once: true });
  else addReaderLink();
}

// Register teardown so the next injection can cleanly replace this one.
globalThis.__lmtTeardown = () => {
  destroyPageSession();
  readerLink?.remove();
  readerLink = null;
  document.removeEventListener("DOMContentLoaded", addReaderLink);
  document.removeEventListener("contextmenu", onContextMenu, true);
  document.removeEventListener("mousedown", onMouseDown, true);
  document.removeEventListener("pointerover", onPointerOver, true);
  window.removeEventListener("focus", onTabFocus);
  chrome.runtime.onMessage.removeListener(onMessage);
  chrome.storage.onChanged.removeListener(onStorageChange);
  preemptiveCorsObserver?.disconnect();
  preemptiveCorsObserver = null;
};

console.debug("[LM Translate] content script loaded");

} // end block scope
