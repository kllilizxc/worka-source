import { expect, test } from 'bun:test';
import { CanvasHoverIntent } from '../../../src/native-client/canvas-hover';

test('a stationary leave caused by a canvas slide keeps peek until a real move leaves its region', () => {
  let leaves = 0;
  const hover = new CanvasHoverIntent(() => leaves++), rect = { left: 100, top: 100, right: 300, bottom: 160 };
  hover.inside(200, 130, rect);
  hover.pointerLeave(true, 200, 130); // The iframe moved, the pointer did not.
  expect(leaves).toBe(0);
  hover.canvasMove(220, 140); // Real movement inside the original composer.
  expect(leaves).toBe(0);
  hover.canvasMove(301, 140);
  expect(leaves).toBe(1);
  hover.canvasMove(350, 140);
  expect(leaves).toBe(1);
});

test('a real leave or a non-canvas leave still dismisses immediately', () => {
  let leaves = 0;
  const hover = new CanvasHoverIntent(() => leaves++), rect = { left: 0, top: 0, right: 50, bottom: 50 };
  hover.inside(25, 25, rect); hover.pointerLeave(true, 55, 25);
  expect(leaves).toBe(1);
  hover.inside(25, 25, rect); hover.pointerLeave(false, 25, 25);
  expect(leaves).toBe(2);
});

test('losing the canvas or window clears only a suspended hover', () => {
  let leaves = 0;
  const hover = new CanvasHoverIntent(() => leaves++), rect = { left: 0, top: 0, right: 50, bottom: 50 };
  hover.cancelSuspended(); expect(leaves).toBe(0);
  hover.inside(25, 25, rect); hover.pointerLeave(true, 25, 25);
  hover.cancelSuspended(); expect(leaves).toBe(1);
  hover.cancelSuspended(); expect(leaves).toBe(1);
});

test('slide completion checks the latest pointer against the final region', () => {
  let leaves = 0;
  const hover = new CanvasHoverIntent(() => leaves++), initial = { left: 0, top: 0, right: 100, bottom: 100 };
  hover.inside(50, 50, initial); hover.pointerLeave(true, 50, 50);
  hover.canvasMove(70, 50); // A real movement still inside the original region.
  hover.finish({ left: 0, top: 0, right: 60, bottom: 100 });
  expect(leaves).toBe(1); // The final region no longer covers the pointer.
  hover.inside(50, 50, initial); hover.pointerLeave(true, 50, 50);
  hover.finish({ left: 40, top: 40, right: 80, bottom: 80 });
  expect(leaves).toBe(1); // Pointer remains over the settled composer.
  hover.canvasMove(200, 200); // It is no longer suspended.
  expect(leaves).toBe(1);
  hover.inside(50, 50, initial); hover.pointerLeave(true, 50, 50); hover.finish();
  expect(leaves).toBe(2); // The region was removed.
});
