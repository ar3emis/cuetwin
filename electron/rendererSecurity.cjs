function canonicalDocument(input) {
  try {
    const url = new URL(input);
    if (url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

function externalHttpUrl(input) {
  try {
    const url = new URL(input);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** Keep CueTwin's privileged preload attached only to its own document. */
function lockRendererNavigation(webContents, rendererUrl, openExternal) {
  const trusted = canonicalDocument(rendererUrl);
  if (!trusted) throw new Error('Invalid CueTwin renderer URL.');
  const isTrusted = url => canonicalDocument(url) === trusted;
  const openLink = url => {
    const safe = externalHttpUrl(url);
    if (safe) Promise.resolve(openExternal(safe)).catch(error => console.warn('[CueTwin] Could not open link:', error.message));
  };
  webContents.on('will-navigate', (event, url) => {
    if (isTrusted(url)) return;
    event.preventDefault();
    openLink(url);
  });
  webContents.on('will-redirect', (event, url) => { if (!isTrusted(url)) event.preventDefault(); });
  webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && !isTrusted(event.url)) event.preventDefault();
  });
  webContents.on('will-attach-webview', event => event.preventDefault());
  webContents.setWindowOpenHandler(({ url }) => {
    openLink(url);
    return { action: 'deny' };
  });
  return { isTrusted };
}

module.exports = { canonicalDocument, externalHttpUrl, lockRendererNavigation };
