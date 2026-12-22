// Runs before first paint: an explicit choice wins, otherwise the OS color scheme does.
(() => {
  let stored = null;
  try {
    stored = localStorage.getItem('ctx-visor-color-scheme');
  } catch {
    // Storage is restricted: follow the OS.
  }
  const systemScheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const scheme = stored === 'light' || stored === 'dark' ? stored : systemScheme;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', scheme);
  document.documentElement.dataset.theme = scheme;
})();
