import { app, BrowserWindow, dialog, ipcMain, MessageChannelMain, net, protocol, session, utilityProcess } from 'electron';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const page = 'app://ai-talk/index.html';
const partition = 'ai-talk';
const assets = new Map([
  ['/index.html', 'src/presentation/electron/index.html'],
  ['/window.css', 'src/presentation/electron/window.css'],
  ...[
    '/presentation/electron/renderer.js', '/presentation/results.js',
    '/application/contract.js', '/domain/audio.js', '/domain/directions.js',
    '/infrastructure/audio/microphone.js', '/infrastructure/audio/pcm-worklet.js',
  ].map(path => [path, `dist/src${path}`] as const),
]);

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

async function openWindow(): Promise<void> {
  const windowSession = session.fromPartition(partition, { cache: false });
  windowSession.protocol.handle('app', request => {
    const url = new URL(request.url);
    const asset = url.host === 'ai-talk' && assets.get(url.pathname);
    return asset ? net.fetch(pathToFileURL(join(app.getAppPath(), asset)).href) : new Response(null, { status: 404 });
  });
  const window = new BrowserWindow({
    title: 'AI Talk',
    width: 1024,
    height: 720,
    minWidth: 520,
    minHeight: 420,
    backgroundColor: '#f5f4fa',
    webPreferences: {
      partition,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  windowSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    contents === window.webContents && permission === 'media' && details.requestingUrl === page &&
    details.isMainFrame && details.mediaType === 'audio',
  );
  windowSession.setPermissionRequestHandler((contents, permission, respond, details) =>
    respond(contents === window.webContents && permission === 'media' && details.requestingUrl === page &&
      details.isMainFrame && 'mediaTypes' in details && details.mediaTypes?.length === 1 &&
      details.mediaTypes[0] === 'audio'),
  );
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());

  let worker: Electron.UtilityProcess | undefined;
  let workerSessionId: string | undefined;
  let closing = false;
  let canClose = false;
  let rendererGone = false;
  let confirming = false;

  function getWorker(): Electron.UtilityProcess {
    if (worker) return worker;
    const child = utilityProcess.fork(fileURLToPath(new URL('./worker.js', import.meta.url)), [], {
      serviceName: 'AI Talk Engine',
      stdio: 'ignore',
    });
    worker = child;
    child.once('exit', () => {
      if (worker !== child) return;
      worker = undefined;
      if (!window.isDestroyed()) window.webContents.send('engine:exit', workerSessionId);
    });
    return child;
  }

  function fromWindow(event: Electron.IpcMainEvent): boolean {
    return event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
      event.senderFrame?.url === page;
  }

  ipcMain.on('engine:connect', (event, sessionId: unknown) => {
    if (!fromWindow(event) || typeof sessionId !== 'string') return;
    const { port1, port2 } = new MessageChannelMain();
    try {
      workerSessionId = sessionId;
      getWorker().postMessage(sessionId, [port1]);
      window.webContents.postMessage('engine:port', sessionId, [port2]);
    } catch {
      port1.close();
      port2.close();
      window.webContents.send('engine:exit', sessionId);
    }
  });

  function closeWindow(): void {
    canClose = true;
    window.close();
  }

  ipcMain.on('window:close-ready', event => {
    if (fromWindow(event) && closing) closeWindow();
  });

  async function confirmClose(): Promise<void> {
    if (confirming) return;
    confirming = true;
    try {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        title: 'Закрыть AI Talk?',
        message: 'Необработанный звук будет потерян.',
        buttons: ['Продолжить ожидание', 'Закрыть принудительно'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 1 && !window.isDestroyed()) closeWindow();
    } finally {
      confirming = false;
    }
  }

  ipcMain.on('window:force-close', event => {
    if (fromWindow(event) && closing) void confirmClose();
  });
  window.webContents.on('render-process-gone', () => {
    rendererGone = true;
    if (closing) void confirmClose();
  });
  window.on('close', event => {
    if (canClose) return;
    event.preventDefault();
    if (rendererGone || closing) {
      void confirmClose();
      return;
    }
    closing = true;
    window.webContents.send('window:closing');
  });
  window.on('closed', () => {
    const child = worker;
    worker = undefined;
    child?.kill();
    app.quit();
  });

  await window.loadURL(page);
}

void app.whenReady().then(openWindow).catch(() => {
  dialog.showErrorBox('AI Talk', 'Не удалось открыть окно приложения.');
  app.exit(1);
});
