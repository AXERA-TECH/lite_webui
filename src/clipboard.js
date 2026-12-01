/**
 * Copy text to the clipboard with a legacy fallback.
 *
 * navigator.clipboard only exists in secure contexts (HTTPS or localhost).
 * LiteWebUI is usually opened over plain HTTP on a LAN address, where the
 * modern API is undefined, so fall back to a hidden textarea + execCommand.
 *
 * @returns {Promise<boolean>} true when the text was copied.
 */
export async function copyToClipboard(text) {
  const value = String(text ?? '');
  if (!value) return false;

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Permission denied or insecure context: fall through to execCommand.
    }
  }

  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.left = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
