const HEX = /^#[0-9A-Fa-f]{6}$/;

/**
 * `value` if it is a 6-digit hex colour (#RRGGBB), else undefined. Project, space and role colours are room state that
 * anyone allowed to write it can set to any string, and a CSS background loads a url() in it from every viewer's browser.
 */
export function hexColour(value: unknown): string | undefined {
  return typeof value === 'string' && HEX.test(value) ? value : undefined;
}
