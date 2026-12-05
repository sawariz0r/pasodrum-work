// Stored colours end up in CSS backgrounds, where anything but a plain colour (url(), image-set(), escapes) makes the browser fetch.

/** D-28. Client space tile colours, in swatch order. */
export const SPACE_COLOURS = ['#2F4A6D', '#7A4B2A', '#5B3E8C', '#1F6F5C', '#9A3B3B'] as const;

/** One of the client space swatches, else undefined (the tile falls back to the colour derived from its id). */
export function spaceColourOf(value: unknown): string | undefined {
  return typeof value === 'string' ? SPACE_COLOURS.find((hex) => hex.toLowerCase() === value.toLowerCase()) : undefined;
}

/** A `#RRGGBB` colour, else undefined. */
export function hexColourOf(value: unknown): string | undefined {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}
