// Use Node for Playwright's Electron transport; the Electron child only paints.
if (process.versions.electron) {
  const { app, BrowserWindow } = require('electron');
  app.whenReady().then(() => {
    const window = new BrowserWindow({ width: 1024, height: 1024, useContentSize: true, show: false, transparent: true, frame: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
    void window.loadURL('about:blank');
  });
} else {
  const { _electron } = require('playwright');
  const { resolve } = require('node:path');
  (async () => {
    const app = await _electron.launch({ executablePath: require('electron'), args: [__filename, '--force-color-profile=srgb'] });
    try {
      const page = await app.firstWindow();
      await page.setViewportSize({ width: 1024, height: 1024 });
      await page.setContent(process.argv[2]);
      await page.screenshot({ path: resolve(__dirname, '../dist/icon.png'), omitBackground: true, scale: 'css' });
      await page.setContent(process.argv[3]);
      await page.screenshot({ path: resolve(__dirname, '../dist/window-icon.png'), omitBackground: true, scale: 'css' });
      for (const [size, name] of [[18, 'tray.png'], [36, 'tray@2x.png']]) {
        await page.setViewportSize({ width: size, height: size });
        await page.screenshot({ path: resolve(__dirname, '../dist', name), omitBackground: true, scale: 'css' });
      }
    } finally { await app.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
