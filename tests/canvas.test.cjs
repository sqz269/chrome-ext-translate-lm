// Canvas hit-testing and viewport-crop coordinate remapping tests: node --test tests/canvas.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const contentSrc = fs.readFileSync(path.join(__dirname, '../content.js'), 'utf8');
const pickStart = contentSrc.indexOf('function isUsableCanvas(');
const pickEnd = contentSrc.indexOf('function grabCanvasFromPage(');
const { pickCanvasAtPoint } = vm.runInNewContext(
  contentSrc.slice(pickStart, pickEnd) + '; ({ pickCanvasAtPoint })',
  {}
);

const bgSrc = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');
const cropStart = bgSrc.indexOf('function visibleCropRect(');
const cropEnd = bgSrc.indexOf('async function blobToDataUrl(');
const { visibleCropRect, remapRegions } = vm.runInNewContext(
  bgSrc.slice(cropStart, cropEnd) + '; ({ visibleCropRect, remapRegions })',
  {}
);

function fakeCanvas(rect, { width = 800, height = 1200, id = 'c' } = {}) {
  return {
    id,
    tagName: 'CANVAS',
    width,
    height,
    getBoundingClientRect: () => ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height
    })
  };
}

test('pickCanvasAtPoint finds directly clicked canvas, overlay-covered canvas, and tightest covering canvas', () => {
  const big = fakeCanvas({ left: 0, top: 0, width: 1000, height: 1000 }, { id: 'big' });
  const small = fakeCanvas({ left: 100, top: 100, width: 400, height: 600 }, { id: 'small' });
  const zero = fakeCanvas({ left: 100, top: 100, width: 400, height: 600 }, { width: 0, height: 0, id: 'zero' });
  const shield = { tagName: 'DIV', closest: () => null };

  // Direct click on canvas
  assert.equal(pickCanvasAtPoint(small, { x: 200, y: 200 }, [], []), small);

  // Invisible click-shield div sitting on top of canvas (elementsFromPoint order)
  assert.equal(pickCanvasAtPoint(shield, { x: 200, y: 200 }, [shield, zero, small, big], []), small);

  // Fallback bounding-rect scan picks tightest canvas under cursor, ignoring zero-size canvases
  assert.equal(pickCanvasAtPoint(shield, { x: 200, y: 200 }, [shield], [big, zero, small]), small);

  // Click outside all canvases returns null
  assert.equal(pickCanvasAtPoint(shield, { x: 1200, y: 200 }, [shield], [big, small]), null);
});

test('visibleCropRect and remapRegions preserve full-canvas coordinates when canvas is partially scrolled', () => {
  // Canvas is 600x1000 CSS px, scrolled 200px above the top of an 800x600 viewport -> visible slice is y=[200..800] (60% of height)
  const crop = visibleCropRect({ left: 100, top: -200, width: 600, height: 1000 }, { width: 800, height: 600 });
  assert.ok(crop);
  assert.equal(crop.left, 100);
  assert.equal(crop.top, 0);
  assert.equal(crop.width, 600);
  assert.equal(crop.height, 600);
  assert.equal(crop.ox, 0);
  assert.equal(crop.oy, 0.2);
  assert.equal(crop.sx, 1);
  assert.equal(crop.sy, 0.6);

  // A box at the top half of the visible slice [0, 100, 500, 900] maps to [200, 100, 500, 900] on the full canvas.
  const remapped = remapRegions([{ box: [0, 100, 500, 900], translated: 'Hello' }], crop);
  assert.deepEqual([...remapped[0].box], [200, 100, 500, 900]);
  assert.equal(remapped[0].translated, 'Hello');

  // Fully visible canvas is an identity transform
  const full = visibleCropRect({ left: 10, top: 10, width: 400, height: 500 }, { width: 800, height: 600 });
  const same = [{ box: [120, 230, 340, 450], translated: 'Hi' }];
  assert.strictEqual(remapRegions(same, full), same);

  // Completely off-screen canvas returns null
  assert.equal(visibleCropRect({ left: 0, top: -1200, width: 400, height: 500 }, { width: 800, height: 600 }), null);
});
