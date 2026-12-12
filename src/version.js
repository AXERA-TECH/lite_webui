// Replaced at build time by Vite (`define` in vite.config.js), so the bundle
// carries the exact package.json version without importing the whole file.
// Falls back to "dev" when the constant is not defined (e.g. plain Node).
export const APP_VERSION =
  typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
