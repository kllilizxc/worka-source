import { expect, test } from 'bun:test';
import { isAbortedDesktopNavigation } from '../src/navigation-error';

test('only an aborted navigation is ignored by desktop recovery',()=>{
  expect(isAbortedDesktopNavigation(Object.assign(new Error('canceled'),{code:'ERR_ABORTED'}))).toBe(true);
  expect(isAbortedDesktopNavigation(Object.assign(new Error('canceled'),{errno:-3}))).toBe(true);
  expect(isAbortedDesktopNavigation(new Error("ERR_ABORTED (-3) loading 'http://127.0.0.1:123/workbench/'"))).toBe(true);
  expect(isAbortedDesktopNavigation(Object.assign(new Error('connection failed'),{code:'ERR_CONNECTION_REFUSED',errno:-102}))).toBe(false);
  expect(isAbortedDesktopNavigation(new Error('Unexpected ERR_ABORTED while opening desktop'))).toBe(false);
});
