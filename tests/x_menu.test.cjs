// X / Twitter custom photo context menu & batch translation helper tests: node --test tests/x_menu.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const contentSrc = fs.readFileSync(path.join(__dirname, '../content.js'), 'utf8');
const xStart = contentSrc.indexOf('function isTwitterHost(');
const xEnd = contentSrc.indexOf('const IS_X_HOST =');
assert.ok(xStart > 0 && xEnd > xStart, 'Could not locate X menu helper block in content.js');
const {
  isTwitterHost,
  isUsablePhotoImage,
  isXVideoTrigger,
  pickXPhotoAtEvent,
  pickBestXImageUrl,
  parseXPhotoMeta,
  collectXPostPhotos,
  findXMenuContext
} = vm.runInNewContext(
  contentSrc.slice(xStart, xEnd) +
    '; ({ isTwitterHost, isUsablePhotoImage, isXVideoTrigger, pickXPhotoAtEvent, pickBestXImageUrl, parseXPhotoMeta, collectXPostPhotos, findXMenuContext })',
  {}
);

const bgSrc = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');
const urlStart = bgSrc.indexOf('function isAllowedImageUrl(');
const urlEnd = bgSrc.indexOf('const activeBatches =');
assert.ok(urlStart > 0 && urlEnd > urlStart, 'Could not locate URL/batch helpers in background.js');
const { isAllowedImageUrl, clampBatchParallel, formatBatchText } = vm.runInNewContext(
  bgSrc.slice(urlStart, urlEnd) + '; ({ isAllowedImageUrl, clampBatchParallel, formatBatchText })',
  { URL }
);

const boxStart = bgSrc.indexOf('const parseObjPos=');
const boxEnd = bgSrc.indexOf('const collectClips=');
assert.ok(boxStart > 0 && boxEnd > boxStart, 'Could not locate computeLayerBox in background.js');
const { computeLayerBox } = vm.runInNewContext(
  bgSrc.slice(boxStart, boxEnd) + '; ({ computeLayerBox })',
  {}
);

function makeNode(tag, { attrs = {}, src = '', currentSrc = '', rect = { width: 400, height: 300 }, children = [] } = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    src,
    currentSrc,
    parentElement: null,
    children: [],
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    hasAttribute: (k) => k in attrs,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: rect.width, bottom: rect.height, ...rect }),
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(sel) {
      return sel.split(',').some((raw) => {
        const part = raw.trim();
        if (part === 'video') return node.tagName === 'VIDEO';
        if (part === 'img') return node.tagName === 'IMG';
        if (part === 'article') return node.tagName === 'ARTICLE';
        if (part === '[role="dialog"]') return attrs.role === 'dialog';
        if (part === '[data-slot="xds-context-menu-trigger"]') return attrs['data-slot'] === 'xds-context-menu-trigger';
        if (part === '[data-testid="tweetPhoto"]') return attrs['data-testid'] === 'tweetPhoto';
        if (part === '[data-testid="tweet"]') return attrs['data-testid'] === 'tweet';
        if (part === '[data-slot="xds-menu-item"]') return attrs['data-slot'] === 'xds-menu-item';
        if (part === '[role="menuitem"]:not([data-lmt-x-item])') return attrs.role === 'menuitem' && !('data-lmt-x-item' in attrs);
        if (part === '[data-icon="icon-clock"]') return attrs['data-icon'] === 'icon-clock';
        if (part === 'button[aria-label="Play"]') return node.tagName === 'BUTTON' && attrs['aria-label'] === 'Play';
        if (part === 'button[aria-label="Pause"]') return node.tagName === 'BUTTON' && attrs['aria-label'] === 'Pause';
        if (part === 'a[href*="/photo/"]') return node.tagName === 'A' && (attrs.href || '').includes('/photo/');
        if (part === '[class*="group/slides"]') return (attrs.class || '').includes('group/slides');
        if (part === '.scrollbar-hide') return (attrs.class || '').split(/\s+/).includes('scrollbar-hide');
        return false;
      });
    },
    closest(sel) {
      let cur = node;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) {
      for (const ch of node.children) {
        if (ch.matches(sel)) return ch;
        const deep = ch.querySelector(sel);
        if (deep) return deep;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    }
  };
  for (const ch of children) {
    ch.parentElement = node;
    node.children.push(ch);
  }
  return node;
}

test('isTwitterHost matches x.com and twitter.com subdomains only', () => {
  assert.equal(isTwitterHost('x.com'), true);
  assert.equal(isTwitterHost('www.x.com'), true);
  assert.equal(isTwitterHost('mobile.x.com'), true);
  assert.equal(isTwitterHost('twitter.com'), true);
  assert.equal(isTwitterHost('mobile.twitter.com'), true);
  assert.equal(isTwitterHost('X.COM'), true);

  assert.equal(isTwitterHost('notx.com'), false);
  assert.equal(isTwitterHost('x.com.evil.example'), false);
  assert.equal(isTwitterHost('example.com'), false);
  assert.equal(isTwitterHost(''), false);
});

test('pickXPhotoAtEvent resolves photo triggers and rejects video/GIF triggers', () => {
  const photoImg = makeNode('img', {
    src: 'https://pbs.twimg.com/media/ABC123?format=jpg&name=large',
    currentSrc: 'https://pbs.twimg.com/media/ABC123?format=jpg&name=small',
    attrs: { alt: 'Manga page' }
  });
  const photoLink = makeNode('a', { attrs: { href: '/u/status/1/photo/1' }, children: [photoImg] });
  const photoTrigger = makeNode('div', {
    attrs: { 'data-slot': 'xds-context-menu-trigger' },
    children: [photoLink]
  });

  assert.equal(pickXPhotoAtEvent(photoImg, { x: 100, y: 100 }, [photoImg, photoLink, photoTrigger]), photoImg);
  assert.equal(pickXPhotoAtEvent(photoLink, { x: 100, y: 100 }, [photoLink, photoImg, photoTrigger]), photoImg);
  assert.equal(pickXPhotoAtEvent(photoTrigger, null, []), photoImg);
  assert.equal(pickBestXImageUrl(photoImg), 'https://pbs.twimg.com/media/ABC123?format=jpg&name=large');

  const playBtn = makeNode('button', { attrs: { 'aria-label': 'Play' } });
  const videoThumb = makeNode('img', {
    src: 'https://pbs.twimg.com/media/VID456?format=jpg&name=medium',
    attrs: { alt: 'Video thumbnail' }
  });
  const videoTrigger = makeNode('div', {
    attrs: { 'data-slot': 'xds-context-menu-trigger' },
    children: [playBtn, videoThumb]
  });
  assert.equal(isXVideoTrigger(videoTrigger), true);
  assert.equal(pickXPhotoAtEvent(playBtn, { x: 50, y: 50 }, [playBtn, videoThumb, videoTrigger]), null);
  assert.equal(pickXPhotoAtEvent(videoThumb, { x: 50, y: 50 }, [videoThumb, videoTrigger]), null);

  const gifThumb = makeNode('img', {
    src: 'https://pbs.twimg.com/tweet_video_thumb/GIF789?format=jpg&name=large'
  });
  const gifTrigger = makeNode('div', {
    attrs: { 'data-slot': 'xds-context-menu-trigger' },
    children: [gifThumb]
  });
  assert.equal(isUsablePhotoImage(gifThumb), false);
  assert.equal(isXVideoTrigger(gifTrigger), true);
  assert.equal(pickXPhotoAtEvent(gifThumb, { x: 50, y: 50 }, [gifThumb, gifTrigger]), null);

  const hiddenImg = makeNode('img', {
    src: 'https://pbs.twimg.com/media/ZERO?format=jpg&name=large',
    rect: { width: 0, height: 0 }
  });
  assert.equal(isUsablePhotoImage(hiddenImg), false);

  const tweetText = makeNode('span');
  assert.equal(pickXPhotoAtEvent(tweetText, { x: 10, y: 10 }, [tweetText]), null);
});

test('collectXPostPhotos gathers all 8 carousel images in order, separates quoted tweets/replies, and supports lightbox', () => {
  assert.deepEqual({ ...parseXPhotoMeta('/karikurakura/status/2133888754121355474/photo/3') }, {
    statusId: '2133888754121355474',
    index: 3
  });

  // Build an 8-image carousel tweet mirroring https://x.com/karikurakura/status/2133888754121355474
  // including lazy unloaded off-screen images 5..8, an author avatar, a quoted tweet with 2 photos,
  // and a mixed video player.
  const mainImgs = [];
  const mainSlides = [];
  for (let i = 1; i <= 8; i++) {
    const img = makeNode('img', {
      src: `https://pbs.twimg.com/media/PAGE${i}?format=png&name=large`,
      currentSrc: i <= 4 ? `https://pbs.twimg.com/media/PAGE${i}?format=png&name=small` : '',
      rect: { left: 328 + (i - 1) * 340, top: 186, width: 335, height: 472 }
    });
    mainImgs.push(img);
    const link = makeNode('a', {
      attrs: { href: `/karikurakura/status/2133888754121355474/photo/${i}` },
      children: [img]
    });
    const trig = makeNode('div', {
      attrs: { 'data-slot': 'xds-context-menu-trigger' },
      children: [link]
    });
    mainSlides.push(trig);
  }
  const avatar = makeNode('img', {
    src: 'https://pbs.twimg.com/profile_images/1/avatar.jpg',
    rect: { width: 40, height: 40 }
  });
  const quoteImgs = [1, 2].map((i) => {
    const img = makeNode('img', {
      src: `https://pbs.twimg.com/media/QUOTE${i}?format=jpg&name=large`
    });
    const link = makeNode('a', { attrs: { href: `/other/status/99999/photo/${i}` }, children: [img] });
    return { img, node: makeNode('div', { attrs: { 'data-slot': 'xds-context-menu-trigger' }, children: [link] }) };
  });
  const vidTrigger = makeNode('div', {
    attrs: { 'data-slot': 'xds-context-menu-trigger' },
    children: [
      makeNode('button', { attrs: { 'aria-label': 'Play' } }),
      makeNode('img', { src: 'https://pbs.twimg.com/media/VID?format=jpg&name=large', attrs: { alt: 'Video thumbnail' } })
    ]
  });
  const mainArticle = makeNode('article', {
    children: [avatar, makeNode('div', { attrs: { class: 'scrollbar-hide' }, children: mainSlides }), vidTrigger, ...quoteImgs.map((q) => q.node)]
  });

  // Reply article with 1 photo must stay isolated.
  const replyImg = makeNode('img', { src: 'https://pbs.twimg.com/media/REPLY1?format=jpg&name=large' });
  const replyArticle = makeNode('article', {
    children: [
      makeNode('div', {
        attrs: { 'data-slot': 'xds-context-menu-trigger' },
        children: [makeNode('a', { attrs: { href: '/reply/status/555/photo/1' }, children: [replyImg] })]
      })
    ]
  });

  // Lightbox dialog showing only Page 3 without a /photo/ link on the img itself.
  const dialogImg = makeNode('img', { src: 'https://pbs.twimg.com/media/PAGE3?format=png&name=large' });
  const dialog = makeNode('div', {
    attrs: { role: 'dialog' },
    children: [makeNode('div', { attrs: { 'data-slot': 'xds-context-menu-trigger' }, children: [dialogImg] })]
  });
  const doc = makeNode('body', { children: [mainArticle, replyArticle, dialog] });

  // Right-clicking any of the 8 main carousel photos returns all 8 main photos in order.
  const collected = collectXPostPhotos(mainImgs[1], doc, '/karikurakura/status/2133888754121355474');
  assert.equal(collected.length, 8);
  assert.deepEqual(
    Array.from(collected, (p) => p.srcUrl),
    mainImgs.map((i) => i.src)
  );

  // Right-clicking a quoted tweet's photo collects ONLY the 2 quoted tweet photos.
  const quoted = collectXPostPhotos(quoteImgs[0].img, doc, '/karikurakura/status/2133888754121355474');
  assert.equal(quoted.length, 2);
  assert.deepEqual(
    Array.from(quoted, (p) => p.srcUrl),
    ['https://pbs.twimg.com/media/QUOTE1?format=jpg&name=large', 'https://pbs.twimg.com/media/QUOTE2?format=jpg&name=large']
  );

  // Single-photo reply returns length 1.
  const reply = collectXPostPhotos(replyImg, doc, '/karikurakura/status/2133888754121355474');
  assert.equal(reply.length, 1);

  // Lightbox dialog resolves all 8 persistent article images via pathname statusId.
  const fromDialog = collectXPostPhotos(dialogImg, doc, '/karikurakura/status/2133888754121355474/photo/3');
  assert.equal(fromDialog.length, 8);
  assert.equal(fromDialog[2].img, mainImgs[2]);
});

test('findXMenuContext handles wrapped items, single-item photo menus, Suspense fallback, and video menus', () => {
  const item1 = makeNode('div', { attrs: { role: 'menuitem', 'data-slot': 'xds-menu-item' } });
  const item2 = makeNode('div', { attrs: { role: 'menuitem', 'data-slot': 'xds-menu-item' } });
  const list1 = makeNode('div', { children: [makeNode('div', { children: [item1] }), makeNode('div', { children: [item2] })] });
  const menu1 = makeNode('div', { attrs: { role: 'menu', 'data-slot': 'xds-menu-content' }, children: [list1] });
  const ctx1 = findXMenuContext(menu1);
  assert.ok(ctx1);
  assert.equal(ctx1.listContainer, list1);
  assert.equal(ctx1.sampleItem, item1);
  assert.equal(ctx1.wrapInDiv, true);

  const soloItem = makeNode('div', { attrs: { role: 'menuitem', 'data-slot': 'xds-menu-item' } });
  const soloList = makeNode('div', { children: [makeNode('div', { children: [soloItem] })] });
  const soloMenu = makeNode('div', { attrs: { role: 'menu', 'data-slot': 'xds-menu-content' }, children: [soloList] });
  const ctxSolo = findXMenuContext(soloMenu);
  assert.ok(ctxSolo);
  assert.equal(ctxSolo.listContainer, soloList);
  assert.equal(ctxSolo.wrapInDiv, true);

  const flatItem = makeNode('div', { attrs: { role: 'menuitem', 'data-slot': 'xds-menu-item' } });
  const flatList = makeNode('div', { children: [flatItem] });
  const flatMenu = makeNode('div', { attrs: { role: 'menu', 'data-slot': 'xds-menu-content' }, children: [flatList] });
  const ctxFlat = findXMenuContext(flatMenu);
  assert.ok(ctxFlat);
  assert.equal(ctxFlat.listContainer, flatList);
  assert.equal(ctxFlat.wrapInDiv, false);

  const spinnerMenu = makeNode('div', {
    attrs: { role: 'menu', 'data-slot': 'xds-menu-content' },
    children: [makeNode('div', { children: [makeNode('svg')] })]
  });
  assert.equal(findXMenuContext(spinnerMenu), null);

  const clockIcon = makeNode('svg', { attrs: { 'data-icon': 'icon-clock' } });
  const vItem = makeNode('div', { attrs: { role: 'menuitem', 'data-slot': 'xds-menu-item' }, children: [clockIcon] });
  const vMenu = makeNode('div', {
    attrs: { role: 'menu', 'data-slot': 'xds-menu-content' },
    children: [makeNode('div', { children: [makeNode('div', { children: [vItem] })] })]
  });
  assert.equal(findXMenuContext(vMenu), null);
});

test('isAllowedImageUrl and formatBatchText validate URLs and format text/overlay batch summaries', () => {
  assert.equal(isAllowedImageUrl('https://pbs.twimg.com/media/ABC?format=jpg&name=large'), true);
  assert.equal(isAllowedImageUrl('http://127.0.0.1:8080/img.png'), true);
  assert.equal(isAllowedImageUrl('blob:https://x.com/1234-5678'), true);
  assert.equal(isAllowedImageUrl('data:image/jpeg;base64,AAAA'), true);
  assert.equal(isAllowedImageUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isAllowedImageUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedImageUrl('file:///C:/Windows/win.ini'), false);
  assert.equal(isAllowedImageUrl('chrome-extension://abcdef/popup.html'), false);

  const entries = [
    { num: 1, state: 'done', text: 'Page one line', regions: [{ translated: 'Page one line' }] },
    { num: 2, state: 'done', text: '', regions: [] },
    { num: 3, state: 'error', error: 'Blocked by policy', regions: null }
  ];
  const txt = formatBatchText(entries, false, false);
  assert.match(txt, /── Image 1 \/ 3 ──\nPage one line/);
  assert.match(txt, /── Image 2 \/ 3 ──\n\(No text found\)/);
  assert.match(txt, /── Image 3 \/ 3 ──\n\(Failed: Blocked by policy\)/);

  const ov = formatBatchText(entries, true, true);
  assert.match(ov, /2 of 3 images translated · 1 region · 1 failed · cancelled/);
  assert.match(ov, /Image 3: Blocked by policy/);

  assert.equal(clampBatchParallel(undefined), 2);
  assert.equal(clampBatchParallel('bad'), 2);
  assert.equal(clampBatchParallel(0), 1);
  assert.equal(clampBatchParallel(-5), 1);
  assert.equal(clampBatchParallel(1), 1);
  assert.equal(clampBatchParallel(4), 4);
  assert.equal(clampBatchParallel('6'), 6);
  assert.equal(clampBatchParallel(12), 8);
});

test('computeLayerBox clips horizontal carousels and aligns object-fit cover/contain images', () => {
  const carouselClip = [{ left: 311, top: 183, right: 909, bottom: 661, clipX: true, clipY: true }];

  // Partially clipped carousel Image 2 (667..1002 inside carousel 311..909; 427x600 has ~0.5px horizontal cover bleed)
  const img2 = computeLayerBox(
    { left: 667, top: 186, right: 1002, bottom: 658, width: 335, height: 472 },
    427,
    600,
    'cover',
    '50% 50%',
    carouselClip
  );
  assert.ok(img2);
  assert.match(img2.clipPath, /^inset\(0\.0px 93\.5px 0\.0px 0\.5px\)$/);

  // Completely off-screen carousel Image 3 (1009..1345 past 909) is hidden
  const img3 = computeLayerBox(
    { left: 1009, top: 186, right: 1345, bottom: 658, width: 336, height: 472 },
    427,
    600,
    'cover',
    '50% 50%',
    carouselClip
  );
  assert.equal(img3, null);

  // Cropped object-fit: cover portrait (800x1200) inside 280x160 grid tile
  const cropped = computeLayerBox(
    { left: 100, top: 200, right: 380, bottom: 360, width: 280, height: 160 },
    800,
    1200,
    'cover',
    '50% 50%',
    []
  );
  assert.ok(cropped);
  assert.equal(Math.round(cropped.height), 420);
  assert.equal(Math.round(cropped.top), 70);
  assert.equal(cropped.clipPath, 'inset(130.0px 0.0px 130.0px 0.0px)');

  // Letterboxed object-fit: contain portrait (800x1200) inside 1200x800 lightbox
  const contained = computeLayerBox(
    { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 },
    800,
    1200,
    'contain',
    '50% 50%',
    []
  );
  assert.ok(contained);
  assert.equal(Math.round(contained.width), 533);
  assert.equal(Math.round(contained.left), 333);
  assert.equal(contained.clipPath, 'none');
});
