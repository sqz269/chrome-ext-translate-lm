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
  if (IS_X_HOST) handleXContextMenu(e);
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

function findImage(srcUrl, targetId) {
  if (targetId) {
    const byTarget = document.querySelector(`[data-lmt-target="${CSS.escape(targetId)}"]`);
    if (byTarget?.tagName === "IMG") return byTarget;
  }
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

async function grabImageFromPage(srcUrl, targetId) {
  const pageOrigin = location.origin;
  const img = findImage(srcUrl, targetId);

  if (img && (!img.currentSrc || img.currentSrc === srcUrl)) {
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

  if (img && img.currentSrc && img.currentSrc !== srcUrl) {
    const viaCanvas = tryCanvas(img);
    if (viaCanvas) {
      return { ok: true, dataUrl: viaCanvas, method: "canvas", pageOrigin };
    }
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
    grabImageFromPage(msg.srcUrl, msg.targetId).then(sendResponse);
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
  "TD", "TH", "SUMMARY", "CAPTION", "LEGEND", "BUTTON"
]);
const STRUCTURAL_CONTAINER_TAGS = new Set([
  "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV"
]);
const CONTAINER_TAGS = new Set([
  ...STRUCTURAL_CONTAINER_TAGS, "SPAN", "A", "LABEL"
]);

const ICON_FONT_SELECTOR =
  ".material-icons, .material-icons-outlined, .material-icons-round, .material-icons-sharp, " +
  ".material-symbols-outlined, .material-symbols-rounded, .material-symbols-sharp";

function isPageWideNoTranslate(node) {
  if (!node) return false;
  if (node === document.documentElement || node === document.body) return true;
  const bodyLen = (document.body?.textContent || "").length;
  return bodyLen > 0 && node.parentElement === document.body && (node.textContent || "").length >= bodyLen * 0.7;
}

function hasNoTranslateAncestor(el) {
  let cur = el?.closest?.('[translate="no"], .notranslate');
  while (cur) {
    if (!isPageWideNoTranslate(cur)) return true;
    cur = cur.parentElement?.closest?.('[translate="no"], .notranslate');
  }
  return false;
}

function isIgnoredSubtree(el) {
  if (!el || el.nodeType !== 1) return true;
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (el.classList?.contains("lmt-page-tl") || el.hasAttribute?.("data-lmt-ignore")) return true;
  if (el.id === "__lm_translate_overlay__" || el.id === "__lm_page_bar__") return true;
  if (el.matches?.(`rt, rp, [contenteditable="true"], ${ICON_FONT_SELECTOR}`)) return true;
  if (el.matches?.('[translate="no"], .notranslate') && !isPageWideNoTranslate(el)) return true;
  return false;
}

function isBlockLikeChild(el) {
  const disp = getComputedStyle(el).display;
  if (disp === "none") return false;
  if (disp === "inline" || disp === "contents" || disp.startsWith("ruby")) return false;
  // Treat inline-block/inline-flex spans/links as part of the surrounding sentence,
  // but structural tags (e.g. inline-block div cards) as separate child blocks.
  if (disp.startsWith("inline-")) return BLOCK_TAGS.has(el.tagName) || STRUCTURAL_CONTAINER_TAGS.has(el.tagName);
  return true;
}

function walkOwnNodes(el, directOnly, out) {
  for (const n of el.childNodes) {
    if (n.nodeType === 3) {
      out.push({ node: n, value: n.nodeValue });
    } else if (n.nodeType === 1) {
      if (n.tagName === "BR") {
        out.push({ br: true });
        continue;
      }
      if (isIgnoredSubtree(n)) continue;
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden") continue;
      if (directOnly && isBlockLikeChild(n)) continue;
      walkOwnNodes(n, directOnly, out);
    }
  }
}

function extractBlockText(el, directOnly = false) {
  const nodes = [];
  walkOwnNodes(el, directOnly, nodes);
  let raw = "";
  for (const x of nodes) raw += x.br ? " " : x.value;
  return PageTranslate.normalizeText(raw);
}

function isHiddenEl(el) {
  if (!el || !el.isConnected) return true;
  if (el.closest(`[contenteditable="true"], [data-lmt-ignore], #__lm_translate_overlay__, #__lm_page_bar__, ${ICON_FONT_SELECTOR}`)) {
    return true;
  }
  if (hasNoTranslateAncestor(el)) return true;
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return true;
  const r = el.getBoundingClientRect();
  return r.width === 0 && r.height === 0;
}

function hasDirectText(el) {
  for (const n of el.childNodes) {
    if (n.nodeType === 3 && /\S/.test(n.nodeValue || "")) return true;
  }
  return false;
}

function hasVisibleText(el) {
  if (!/\S/.test(el.textContent || "")) return false;
  for (const n of el.childNodes) {
    if (n.nodeType === 3 && /\S/.test(n.nodeValue || "")) return true;
    if (n.nodeType === 1 && !isIgnoredSubtree(n)) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden") continue;
      if (hasVisibleText(n)) return true;
    }
  }
  return false;
}

function hasNestedBlockText(el) {
  for (const child of el.children) {
    if (isIgnoredSubtree(child)) continue;
    if (!/\S/.test(child.textContent || "")) continue;
    const st = getComputedStyle(child);
    if (st.display === "none" || st.visibility === "hidden") continue;
    if (isBlockLikeChild(child)) {
      if (hasVisibleText(child)) return true;
    } else if (hasNestedBlockText(child)) {
      return true;
    }
  }
  return false;
}

function collectTranslatableElements(root) {
  const found = [];
  const chosen = new Set();
  const directChosen = new Set();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
      if (node.classList?.contains("lmt-page-tl") || node.hasAttribute?.("data-lmt-ignore")) {
        return NodeFilter.FILTER_REJECT;
      }
      if (node.id === "__lm_translate_overlay__" || node.id === "__lm_page_bar__") {
        return NodeFilter.FILTER_REJECT;
      }
      if (node.dataset?.lmtBlock) {
        return node.dataset.lmtDirect === "1" ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    }
  });
  for (let el = walker.nextNode(); el; el = walker.nextNode()) {
    const tag = el.tagName;
    if (!BLOCK_TAGS.has(tag) && !CONTAINER_TAGS.has(tag)) continue;
    if (!/\S/.test(el.textContent || "")) continue;
    if (isHiddenEl(el)) continue;
    // Avoid selecting an element inside an already-selected leaf block, or an inline
    // element whose owning block-level container was already selected in directOnly mode.
    let p = el.parentElement;
    let covered = false;
    const inlineEl = !isBlockLikeChild(el);
    let hitBlockAncestor = false;
    while (p && p !== root) {
      if (chosen.has(p) || (p.dataset?.lmtBlock && p.dataset?.lmtDirect !== "1")) { covered = true; break; }
      if (inlineEl && !hitBlockAncestor) {
        if (directChosen.has(p) || p.dataset?.lmtDirect === "1") { covered = true; break; }
        if (isBlockLikeChild(p)) hitBlockAncestor = true;
      }
      p = p.parentElement;
    }
    if (covered) continue;

    const nested = hasNestedBlockText(el);
    if (nested) {
      // Container holds nested blocks (e.g. a comment <div> with direct text plus a nested
      // reply/timestamp <div>): only claim its own direct/inline text if it actually has direct text.
      if (!hasDirectText(el)) continue;
      directChosen.add(el);
      found.push({ el, directOnly: true });
    } else {
      // Leaf block (including <div>s whose text lives inside <span>/<strong>/<a>/<ruby> etc.).
      chosen.add(el);
      found.push({ el, directOnly: false });
    }
  }
  return found;
}

function collectOriginalTextNodes(el, directOnly = false) {
  const raw = [];
  walkOwnNodes(el, directOnly, raw);
  return raw.filter((x) => !x.br);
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
    delete b.el.dataset.lmtDirect;
  }
  s.barHost?.remove();
  document.getElementById("__lmt_page_style__")?.remove();
}

function applyBlockMode(b, mode) {
  if (!b.translation || !b.el.isConnected) return;
  if (!b.origNodes) b.origNodes = collectOriginalTextNodes(b.el, b.directOnly);
  if (!b.tlEl) {
    const disp = getComputedStyle(b.el).display;
    const inline = disp === "inline" || disp === "inline-block" || disp === "inline-flex";
    const span = document.createElement("span");
    span.className = inline ? "lmt-page-tl inline" : "lmt-page-tl";
    span.setAttribute("data-lmt-ignore", "1");
    span.setAttribute("translate", "no");
    span.textContent = b.translation;
    if (b.directOnly) {
      // Insert translation right after the container's own direct/inline text rather than
      // after nested child blocks (e.g. replies or timestamps).
      const last = [...b.origNodes].reverse().find((x) => /\S/.test(x.value)) || b.origNodes[b.origNodes.length - 1];
      let anchor = last?.node || null;
      while (anchor && anchor.parentNode !== b.el) anchor = anchor.parentNode;
      if (anchor?.isConnected) anchor.after(span);
      else b.el.append(span);
    } else {
      b.el.append(span);
    }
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
      const p = Math.floor(Number(msg.config.batchParallel));
      if (Number.isFinite(p) && p >= 1 && p <= 8) session.maxConcurrent = p;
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

  function registerElements(entries) {
    const extracted = entries.map(({ el, directOnly }) => ({ el, directOnly, source: extractBlockText(el, directOnly) }));
    if (!session.blocks.size) {
      session.nonLatinPage = PageTranslate.isPredominantlyNonLatin(
        extracted.map((x) => x.source),
        document.documentElement?.lang || ""
      );
    }
    for (const { el, directOnly, source } of extracted) {
      if (el.dataset.lmtBlock) continue;
      if (!PageTranslate.needsTranslation(source, { targetLang: session.targetLang, nonLatinPage: session.nonLatinPage })) {
        continue;
      }
      const id = session.nextId++;
      el.dataset.lmtBlock = String(id);
      if (directOnly) el.dataset.lmtDirect = "1";
      const cached = session.cache.get(source);
      const blk = {
        id, el, directOnly, source,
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

  // Detect in-place text updates where an SPA reuses the same DOM node (e.g. quiz questions
  // overwriting #q-intro.textContent) and reset those blocks so they re-translate cleanly.
  function pruneStaleBlocks() {
    for (const [id, blk] of session.blocks) {
      if (!blk.el.isConnected) {
        session.io?.unobserve(blk.el);
        if (blk.state === "done") session.doneCount = Math.max(0, session.doneCount - 1);
        else if (blk.state === "failed") session.failedCount = Math.max(0, session.failedCount - 1);
        session.blocks.delete(id);
        continue;
      }
      if (blk.state !== "done" && blk.state !== "failed") continue;
      const current = extractBlockText(blk.el, blk.directOnly);
      const normTl = blk.translation ? PageTranslate.normalizeText(blk.translation) : "";
      const expected = session.mode === "replace" && normTl ? normTl : blk.source;
      const wipedTl = blk.state === "done" && blk.tlEl && !blk.tlEl.isConnected;
      if (wipedTl || (current !== expected && current !== blk.source)) {
        session.io?.unobserve(blk.el);
        blk.tlEl?.remove();
        delete blk.el.dataset.lmtBlock;
        delete blk.el.dataset.lmtDirect;
        if (blk.state === "done") session.doneCount = Math.max(0, session.doneCount - 1);
        else if (blk.state === "failed") session.failedCount = Math.max(0, session.failedCount - 1);
        session.blocks.delete(id);
      }
    }
  }

  // Watch dynamically loaded or revealed content (infinite scroll, SPA navigation,
  // tabs/accordions toggling style/class/hidden, fade-in animations, text updates).
  const isOwnMutNode = (n) => {
    const el = n?.nodeType === 1 ? n : n?.parentElement;
    if (!el) return true;
    if (el.classList?.contains("lmt-page-tl") || el.hasAttribute?.("data-lmt-ignore")) return true;
    if (el.id === "__lm_page_bar__" || el.id === "__lm_translate_overlay__" || el.id === "__lmt_page_style__") return true;
    return !!el.closest?.(".lmt-page-tl, [data-lmt-ignore], #__lm_page_bar__, #__lm_translate_overlay__");
  };
  session.mo = new MutationObserver((mutations) => {
    if (session.stopped) return;
    let relevant = false;
    for (const m of mutations) {
      if (m.type === "childList") {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1 && n.nodeType !== 3) continue;
          if (n.nodeType === 3 && !/\S/.test(n.nodeValue || "")) continue;
          if (isOwnMutNode(n)) continue;
          relevant = true;
          break;
        }
        if (!relevant && m.removedNodes?.length && m.target?.dataset?.lmtBlock) {
          // e.g. SPA wiped an already-translated element's children via .textContent = ...
          relevant = true;
        }
      } else if (m.type === "attributes") {
        if (!isOwnMutNode(m.target)) relevant = true;
      } else if (m.type === "characterData") {
        const host = m.target?.parentElement;
        if (host && !isOwnMutNode(host)) {
          const blkEl = host.closest?.("[data-lmt-block]");
          if (!blkEl) {
            relevant = true;
          } else {
            const blk = session.blocks.get(Number(blkEl.dataset.lmtBlock));
            const cur = blk ? extractBlockText(blk.el, blk.directOnly) : "";
            const normTl = blk?.translation ? PageTranslate.normalizeText(blk.translation) : "";
            if (blk && cur !== blk.source && cur !== normTl) relevant = true;
          }
        }
      }
      if (relevant) break;
    }
    if (!relevant) return;
    clearTimeout(session.mutTimer);
    session.mutTimer = setTimeout(() => {
      if (pageSession !== session || session.stopped) return;
      pruneStaleBlocks();
      registerElements(collectTranslatableElements(document.body || document.documentElement));
      session.pump();
    }, 350);
  });
  session.mo.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "class", "hidden"],
    characterData: true
  });

  // Fetch target language from background before scanning.
  port.postMessage({ id: `cfg${++session.reqSeq}`, type: "config" });
}

// ─── X / Twitter custom photo context menu integration ───────────────────────
// X's web client wraps photos in Base UI's [data-slot="xds-context-menu-trigger"]
// and intercepts `contextmenu` to render its own [data-slot="xds-menu-content"]
// popover ("Copy photo link" / "Post photo"), suppressing Chrome's native context
// menu. On x.com / twitter.com we watch briefly after a photo right-click and
// inject LM Translate actions into X's menu (Shift+right-click still opens
// Chrome's native menu).

function isTwitterHost(hostname) {
  return /(^|\.)(x|twitter)\.com$/i.test(hostname || "");
}

function isUsablePhotoImage(el) {
  if (!el || el.tagName !== "IMG") return false;
  const src = el.src || el.currentSrc || "";
  if (!src) return false;
  if (/\/(tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb)\//i.test(src)) return false;
  if (el.getAttribute?.("alt") === "Video thumbnail") return false;
  if (el.getBoundingClientRect) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
  }
  return true;
}

function isXVideoTrigger(trigger) {
  if (!trigger?.querySelector) return false;
  if (trigger.querySelector("video")) return true;
  if (trigger.querySelector('button[aria-label="Play"], button[aria-label="Pause"]')) return true;
  const img = trigger.querySelector("img");
  if (
    img &&
    (img.getAttribute?.("alt") === "Video thumbnail" ||
      /\/(tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb)\//i.test(
        img.currentSrc || img.src || ""
      ))
  ) {
    return true;
  }
  return false;
}

function pickXPhotoAtEvent(target, point, elementsAtPoint) {
  const trigger = target?.closest?.('[data-slot="xds-context-menu-trigger"]') || null;
  if (trigger) {
    if (isXVideoTrigger(trigger)) return null;
    if (isUsablePhotoImage(target)) return target;
    for (const el of elementsAtPoint || []) {
      if (isUsablePhotoImage(el) && trigger.contains(el)) return el;
    }
    const img = trigger.querySelector?.("img");
    return isUsablePhotoImage(img) ? img : null;
  }

  // Fallback if X renames the trigger attribute or wraps a lightbox/tweetPhoto differently.
  // Items are still only injected if an X custom menu actually opens after the right-click.
  if (isUsablePhotoImage(target)) return target;
  const photoBox = target?.closest?.('[data-testid="tweetPhoto"]') || null;
  if (photoBox && !photoBox.querySelector?.("video")) {
    for (const el of elementsAtPoint || []) {
      if (isUsablePhotoImage(el) && photoBox.contains(el)) return el;
    }
    const img = photoBox.querySelector?.("img");
    if (isUsablePhotoImage(img)) return img;
  }
  return null;
}

function pickBestXImageUrl(img) {
  // On x.com, img.src is usually name=large (2048w) while srcset's currentSrc may be name=small (680w).
  return img?.src || img?.currentSrc || "";
}

function getXPhotoLink(img) {
  const direct = img?.closest?.('a[href*="/photo/"]');
  if (direct) return direct.getAttribute("href") || "";
  const trigger = img?.closest?.('[data-slot="xds-context-menu-trigger"]');
  const slotWrap = trigger?.parentElement?.parentElement;
  const sibling = slotWrap?.querySelector?.('a[href*="/photo/"]');
  if (sibling) return sibling.getAttribute("href") || "";
  const photoBox = img?.closest?.('[data-testid="tweetPhoto"]');
  const legacy = photoBox?.closest?.('a[href*="/photo/"]');
  return legacy?.getAttribute("href") || "";
}

function parseXPhotoMeta(href) {
  const m = /\/status\/(\d+)\/photo\/(\d+)/i.exec(href || "");
  return m ? { statusId: m[1], index: Number(m[2]) } : null;
}

function isXNonPostAssetUrl(url) {
  return /\/(profile_images|profile_banners|emoji|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb)\//i.test(
    url || ""
  );
}

function collectXPostPhotos(clickedImg, doc, pathname) {
  if (!clickedImg) return [];
  const clickedSrc = pickBestXImageUrl(clickedImg);
  if (!clickedSrc) return [];

  const postScope =
    clickedImg.closest?.('article, [data-testid="tweet"], [role="dialog"]') || null;
  if (!postScope?.querySelectorAll) {
    return [{ img: clickedImg, srcUrl: clickedSrc }];
  }

  const isDialog = postScope.getAttribute?.("role") === "dialog";
  const clickedMeta =
    parseXPhotoMeta(getXPhotoLink(clickedImg)) ||
    (isDialog ? parseXPhotoMeta(pathname || "") : null);
  const rawImgs = [];

  if (clickedMeta) {
    const collectFrom = (root, skipRoot) => {
      for (const cand of root?.querySelectorAll?.("img") || []) {
        if (skipRoot?.contains?.(cand)) continue;
        if (!isUsablePhotoImage(cand)) continue;
        const trig = cand.closest?.('[data-slot="xds-context-menu-trigger"]');
        if (trig && isXVideoTrigger(trig)) continue;
        const meta = parseXPhotoMeta(getXPhotoLink(cand));
        if (meta && meta.statusId === clickedMeta.statusId) {
          rawImgs.push({ img: cand, srcUrl: pickBestXImageUrl(cand), order: meta.index });
        }
      }
    };
    collectFrom(postScope, null);
    // Lightbox dialog may render only the active slide while the underlying tweet <article>
    // still holds all N persistent photos for this statusId.
    if (isDialog && rawImgs.length < 2 && doc?.querySelectorAll) {
      rawImgs.length = 0;
      collectFrom(doc, postScope);
      if (!rawImgs.some((r) => r.srcUrl === clickedSrc)) {
        rawImgs.push({ img: clickedImg, srcUrl: clickedSrc, order: clickedMeta.index });
      }
    }
    rawImgs.sort((a, b) => a.order - b.order);
  } else {
    // Fallback when /photo/ links aren't present: stay within the closest media gallery
    // or tweet article without crossing into nested quoted tweets or video players.
    const gallery =
      clickedImg.closest?.('[class*="group/slides"], .scrollbar-hide') || postScope;
    const scope = postScope.contains?.(gallery) ? gallery : postScope;
    const ownerArticle = clickedImg.closest?.('article, [data-testid="tweet"]') || null;
    let idx = 0;
    for (const cand of scope.querySelectorAll("img")) {
      if (!isUsablePhotoImage(cand)) continue;
      const src = pickBestXImageUrl(cand);
      if (!src || isXNonPostAssetUrl(src)) continue;
      const trig = cand.closest?.('[data-slot="xds-context-menu-trigger"]');
      if (trig && isXVideoTrigger(trig)) continue;
      if (!trig && !cand.closest?.('[data-testid="tweetPhoto"]') && cand !== clickedImg) continue;
      if (ownerArticle && cand.closest?.('article, [data-testid="tweet"]') !== ownerArticle) {
        continue;
      }
      rawImgs.push({ img: cand, srcUrl: src, order: ++idx });
    }
  }

  // Deduplicate by srcUrl while preserving post order.
  const seen = new Map();
  for (const item of rawImgs) {
    if (!item.srcUrl || seen.has(item.srcUrl)) continue;
    seen.set(item.srcUrl, { img: item.img, srcUrl: item.srcUrl });
  }
  const result = [...seen.values()];
  if (!result.some((r) => r.srcUrl === clickedSrc)) {
    result.unshift({ img: clickedImg, srcUrl: clickedSrc });
  }
  return result;
}

function findXMenuContext(menu) {
  if (!menu?.querySelector) return null;
  // Secondary guard against video menus ("Copy link at current time" uses icon-clock).
  if (menu.querySelector('[data-icon="icon-clock"]')) return null;

  const sampleItem = menu.querySelector('[data-slot="xds-menu-item"], [role="menuitem"]:not([data-lmt-x-item])');
  if (!sampleItem) return null; // Menu may still be rendering its lazy Suspense fallback.

  let listContainer = sampleItem.parentElement;
  let wrapInDiv = false;
  if (
    listContainer &&
    listContainer !== menu &&
    listContainer.parentElement &&
    listContainer.parentElement !== menu &&
    listContainer.children.length === 1
  ) {
    wrapInDiv = true;
    listContainer = listContainer.parentElement;
  }
  if (!listContainer) return null;
  return { listContainer, sampleItem, wrapInDiv };
}

const IS_X_HOST = isTwitterHost(location.hostname);

const X_ICON_TRANSLATE = [
  "m5 8 6 6",
  "m4 14 6-6 2-3",
  "M2 5h12",
  "M7 2h1",
  "m22 22-5-10-5 10",
  "M14 18h6"
];
const X_ICON_OVERLAY = [
  "M3 7V5a2 2 0 0 1 2-2h2",
  "M17 3h2a2 2 0 0 1 2 2v2",
  "M21 17v2a2 2 0 0 1-2 2h-2",
  "M7 21H5a2 2 0 0 1-2-2v-2",
  "M7 8h8",
  "M7 12h10",
  "M7 16h6"
];
const X_ICON_BATCH_TEXT = [
  "M12 2 2 7l10 5 10-5-10-5Z",
  "m2 17 10 5 10-5",
  "m2 12 10 5 10-5"
];
const X_ICON_BATCH_OVERLAY = [
  "M3 3h7v7H3z",
  "M14 3h7v7h-7z",
  "M14 14h7v7h-7z",
  "M3 14h7v7H3z"
];

let xMenuSeq = 0;
let pendingXPhoto = null;
let xMenuObserver = null;
let xMenuTimer = null;
const injectedXMenus = new WeakMap();

function disarmXPhotoMenu() {
  pendingXPhoto = null;
  clearTimeout(xMenuTimer);
  xMenuTimer = null;
  xMenuObserver?.disconnect();
  xMenuObserver = null;
}

function getOpenXMenus() {
  const nodes = document.querySelectorAll(
    '[data-slot="xds-menu-content"], [data-base-ui-portal] [role="menu"]'
  );
  const out = [];
  const seen = new Set();
  for (const el of nodes) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (el.hasAttribute("data-closed") || el.hasAttribute("data-ending-style")) continue;
    out.push(el);
  }
  return out;
}

function buildXMenuSvg(paths) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("role", "img");
  svg.style.display = "block";
  svg.style.width = "18px";
  svg.style.height = "18px";
  for (const d of paths) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

function buildXMenuItem({ label, kind, paths, sampleItem, onSelect }) {
  const item = document.createElement("div");
  item.setAttribute("role", "menuitem");
  item.setAttribute("tabindex", "0");
  item.setAttribute("data-lmt-x-item", kind);
  if (sampleItem?.className) {
    item.className = sampleItem.className;
  } else {
    Object.assign(item.style, {
      display: "flex",
      alignItems: "center",
      gap: "8px",
      padding: "6px 10px",
      borderRadius: "6px",
      cursor: "pointer",
      fontSize: "14px",
      fontWeight: "500"
    });
  }

  const iconWrap = document.createElement("span");
  const sampleIcon = sampleItem?.querySelector?.("span");
  if (sampleIcon?.className) {
    iconWrap.className = sampleIcon.className;
  } else {
    Object.assign(iconWrap.style, { display: "inline-flex", flexShrink: "0" });
  }
  iconWrap.append(buildXMenuSvg(paths));

  const labelEl = document.createElement("div");
  const sampleLabel = sampleItem?.querySelector?.("div");
  if (sampleLabel?.className) {
    labelEl.className = sampleLabel.className;
  } else {
    Object.assign(labelEl.style, { minWidth: "0", flex: "1" });
  }
  labelEl.textContent = label;

  item.append(iconWrap, labelEl);

  const setActive = (on) => {
    if (on) {
      item.setAttribute("data-highlighted", "");
      item.style.backgroundColor = "var(--x-hover-subtle, rgba(128, 128, 128, 0.14))";
    } else {
      item.removeAttribute("data-highlighted");
      item.style.backgroundColor = "";
    }
  };
  item.addEventListener("pointerenter", () => setActive(true));
  item.addEventListener("pointerleave", () => setActive(false));
  item.addEventListener("focus", () => setActive(true));
  item.addEventListener("blur", () => setActive(false));
  item.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onSelect();
  });
  item.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    e.stopPropagation();
    onSelect();
  });
  return item;
}

function closeXContextMenu(menu) {
  // Base UI sets `insideReactTree = true` during capture of the click inside the
  // menu and resets it on a 0ms timer, so deferring one tick lets Base UI's own
  // outside-press handler close the menu smoothly without needing Escape (which
  // could dismiss an open photo lightbox or an existing translation overlay).
  const isStillOpen = () =>
    !!(
      menu?.isConnected &&
      menu.hasAttribute("data-open") &&
      !menu.hasAttribute("data-closed") &&
      !menu.hasAttribute("data-ending-style")
    );
  setTimeout(() => {
    if (!isStillOpen()) return;
    try {
      document.body?.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: "mouse"
        })
      );
    } catch {}
    // React commits setOpen(false) asynchronously after the native listener; check
    // after a short tick before falling back to Escape.
    setTimeout(() => {
      if (!isStillOpen()) return;
      try {
        menu.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true })
        );
      } catch {}
    }, 40);
  }, 0);
}

function ensureImageTargetId(img) {
  if (!img?.isConnected) return null;
  if (!img.dataset.lmtTarget) {
    img.dataset.lmtTarget = "i-" + Math.random().toString(36).slice(2, 10);
  }
  return img.dataset.lmtTarget;
}

function triggerXPhotoTranslate(img, srcUrl, overlay, menu) {
  closeXContextMenu(menu);
  if (!srcUrl) return;
  if (img?.isConnected) flash(img);
  const targetId = ensureImageTargetId(img);
  chrome.runtime
    .sendMessage({
      cmd: "lmt:translateImage",
      srcUrl,
      overlay: !!overlay,
      targetId
    })
    .catch(() => {});
}

function triggerXPostBatchTranslate(photos, overlay, menu) {
  closeXContextMenu(menu);
  const items = [];
  for (const p of photos || []) {
    if (!p?.srcUrl) continue;
    if (p.img?.isConnected) flash(p.img);
    items.push({
      srcUrl: p.srcUrl,
      targetId: ensureImageTargetId(p.img)
    });
  }
  if (!items.length) return;
  chrome.runtime
    .sendMessage({
      cmd: "lmt:translateImageBatch",
      overlay: !!overlay,
      items
    })
    .catch(() => {});
}

function injectXPhotoMenuItems(menu, pending) {
  const ctx = findXMenuContext(menu);
  if (!ctx) return false;

  const existing = menu.querySelector("[data-lmt-x-menu]");
  if (existing && injectedXMenus.get(menu) === pending.img) {
    return true;
  }
  existing?.remove();

  const group = document.createElement("div");
  group.setAttribute("data-lmt-x-menu", "1");
  group.setAttribute("data-lmt-ignore", "1");
  group.setAttribute("translate", "no");

  const makeSep = () => {
    const sep = document.createElement("div");
    sep.setAttribute("role", "separator");
    Object.assign(sep.style, {
      height: "1px",
      margin: "4px 6px",
      background: "var(--x-border-normal, rgba(128, 128, 128, 0.25))"
    });
    return sep;
  };
  const appendAction = (act) => {
    const item = buildXMenuItem({
      label: act.label,
      kind: act.kind,
      paths: act.paths,
      sampleItem: ctx.sampleItem,
      onSelect: act.onSelect
    });
    if (ctx.wrapInDiv) {
      const wrap = document.createElement("div");
      wrap.append(item);
      group.append(wrap);
    } else {
      group.append(item);
    }
  };

  group.append(makeSep());
  appendAction({
    label: "Translate image",
    kind: "text",
    paths: X_ICON_TRANSLATE,
    onSelect: () => triggerXPhotoTranslate(pending.img, pending.srcUrl, false, menu)
  });
  appendAction({
    label: "Translate image (hover boxes)",
    kind: "overlay",
    paths: X_ICON_OVERLAY,
    onSelect: () => triggerXPhotoTranslate(pending.img, pending.srcUrl, true, menu)
  });

  const postPhotos = pending.postPhotos || [];
  if (postPhotos.length > 1) {
    group.append(makeSep());
    appendAction({
      label: `Translate all ${postPhotos.length} images`,
      kind: "batch-text",
      paths: X_ICON_BATCH_TEXT,
      onSelect: () => triggerXPostBatchTranslate(postPhotos, false, menu)
    });
    appendAction({
      label: `Translate all ${postPhotos.length} (hover boxes)`,
      kind: "batch-overlay",
      paths: X_ICON_BATCH_OVERLAY,
      onSelect: () => triggerXPostBatchTranslate(postPhotos, true, menu)
    });
  }

  ctx.listContainer.append(group);
  injectedXMenus.set(menu, pending.img);
  return true;
}

function armXPhotoMenu(img) {
  const srcUrl = pickBestXImageUrl(img);
  if (!srcUrl) {
    disarmXPhotoMenu();
    return;
  }
  disarmXPhotoMenu();
  const seq = ++xMenuSeq;
  const existingMenus = new Set(getOpenXMenus());
  const postPhotos = collectXPostPhotos(img, document, location.pathname);
  pendingXPhoto = { seq, img, srcUrl, postPhotos, ts: Date.now(), existingMenus };

  const tryInject = () => {
    const cur = pendingXPhoto;
    if (!cur || cur.seq !== seq) return;
    if (Date.now() - cur.ts > 3000) {
      disarmXPhotoMenu();
      return;
    }
    const openMenus = getOpenXMenus();
    const freshMenu = openMenus.find((m) => !cur.existingMenus.has(m));
    if (freshMenu) {
      if (injectXPhotoMenuItems(freshMenu, cur)) disarmXPhotoMenu();
      return;
    }
    // If the user re-right-clicked the same photo while its menu stayed mounted in place,
    // keep its existing injected items valid (or inject if missing), without stealing focus
    // from a different photo's menu that is about to unmount.
    const sameMenu = openMenus.find((m) => injectedXMenus.get(m) === cur.img);
    if (sameMenu && !sameMenu.querySelector("[data-lmt-x-menu]")) {
      if (injectXPhotoMenuItems(sameMenu, cur)) disarmXPhotoMenu();
    }
  };

  xMenuObserver = new MutationObserver(tryInject);
  xMenuObserver.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true
  });
  xMenuTimer = setTimeout(disarmXPhotoMenu, 3000);
  queueMicrotask(tryInject);
}

function handleXContextMenu(e) {
  // Shift+right-click intentionally bypasses X's custom menu for Chrome's native menu.
  if (e.shiftKey && (e.clientX !== 0 || e.clientY !== 0)) {
    disarmXPhotoMenu();
    return;
  }
  const hasPoint = e.clientX !== 0 || e.clientY !== 0;
  const els = hasPoint ? document.elementsFromPoint(e.clientX, e.clientY) : [];
  const img = pickXPhotoAtEvent(e.target, hasPoint ? { x: e.clientX, y: e.clientY } : null, els);
  if (img) armXPhotoMenu(img);
  else disarmXPhotoMenu();
}

const onXPointerDown = (e) => {
  if (e.button !== 0) return;
  if (e.target?.closest?.("[data-lmt-x-menu]")) return;
  disarmXPhotoMenu();
};
if (IS_X_HOST) {
  document.addEventListener("pointerdown", onXPointerDown, true);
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
  disarmXPhotoMenu();
  document.querySelectorAll("[data-lmt-x-menu]").forEach((n) => n.remove());
  readerLink?.remove();
  readerLink = null;
  document.removeEventListener("DOMContentLoaded", addReaderLink);
  document.removeEventListener("contextmenu", onContextMenu, true);
  document.removeEventListener("mousedown", onMouseDown, true);
  document.removeEventListener("pointerover", onPointerOver, true);
  document.removeEventListener("pointerdown", onXPointerDown, true);
  window.removeEventListener("focus", onTabFocus);
  chrome.runtime.onMessage.removeListener(onMessage);
  chrome.storage.onChanged.removeListener(onStorageChange);
  preemptiveCorsObserver?.disconnect();
  preemptiveCorsObserver = null;
};

console.debug("[LM Translate] content script loaded");

} // end block scope
