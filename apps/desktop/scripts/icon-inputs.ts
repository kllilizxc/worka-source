import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkaMark } from '../../../src/web/WorkaMark';
import theme from '../../../design/themes/light/theme.json';

// These are the actual renderer inputs; cache fingerprints must use these bytes.
export const html = `<style>html,body{margin:0;background:transparent}main{position:absolute;inset:72px;display:grid;place-items:center;border-radius:190px;background:${theme.tokens.background};color:${theme.tokens.foreground};--primary:${theme.tokens.primary}}</style><main>${renderToStaticMarkup(createElement(WorkaMark, { size: 780 }))}</main>`;
export const trayHtml = `<style>html,body{margin:0;background:transparent;color:${theme.tokens.foreground};--primary:${theme.tokens.primary}}svg{display:block;width:100vw;height:100vh}</style>${renderToStaticMarkup(createElement(WorkaMark))}`;
