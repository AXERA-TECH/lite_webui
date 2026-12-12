import { describe, it, expect } from 'vitest';
import pkg from '../package.json';
import { APP_VERSION } from '../src/version.js';
import { Sidebar } from '../src/components/sidebar.js';
import { SettingsModal } from '../src/components/settings-modal.js';

describe('version display', () => {
  it('exposes the package.json version', () => {
    expect(APP_VERSION).toBe(pkg.version);
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('shows the version in the sidebar footer', () => {
    document.body.innerHTML = '';
    const sidebar = new Sidebar();
    const el = sidebar.render();
    document.body.appendChild(el);
    expect(el.textContent).toContain(`v${pkg.version}`);
  });

  it('shows the version in the settings header', () => {
    document.body.innerHTML = '';
    const modal = new SettingsModal();
    const el = modal.render();
    document.body.appendChild(el);
    expect(el.textContent).toContain(`v${pkg.version}`);
  });
});
