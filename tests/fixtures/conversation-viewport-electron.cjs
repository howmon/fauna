const { app, BrowserWindow } = require('electron');

let window;
app.whenReady().then(() => {
  window = new BrowserWindow({
    width: 1000,
    height: 800,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  window.loadURL('about:blank');
});
