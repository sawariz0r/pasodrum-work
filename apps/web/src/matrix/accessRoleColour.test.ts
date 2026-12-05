import { describe, expect, it } from 'vitest';
import { accessRoleOf } from './map';

/** The swatches the access-role editor offers (AccessPane). A stored colour may be one of these and nothing else. */
const SWATCHES = ['#0F766E', '#B45309', '#1D4ED8', '#7E22CE', '#BE185D', '#475569'];

const isSwatch = (colour: string) => SWATCHES.some((hex) => hex.toLowerCase() === colour.toLowerCase());

describe('accessRoleOf colour', () => {
  it('keeps a swatch and the rest of the role', () => {
    for (const hex of SWATCHES) {
      const role = accessRoleOf('role-1', { name: 'Designers', colour: hex.toLowerCase(), channels: ['!a', '!a', 'nope'], spaces: ['!s'] });
      expect(role).toMatchObject({ id: 'role-1', name: 'Designers', channels: ['!a'], spaces: ['!s'] });
      expect(isSwatch(role?.colour ?? '')).toBe(true);
      expect(role?.colour.toLowerCase()).toBe(hex.toLowerCase());
    }
  });

  it('replaces any other colour with a swatch, including a CSS url()', () => {
    const probes = [
      'url(http://127.0.0.1:9/probe)',
      'url("http://127.0.0.1:9/probe")',
      "url('http://127.0.0.1:9/probe')",
      'URL(https://evil.test/a)',
      '  url(http://127.0.0.1:9/probe)  ',
      '#0F766E url(http://127.0.0.1:9/probe)',
      '#0F766E;background:url(http://127.0.0.1:9/probe)',
      '#0F766E\nurl(http://127.0.0.1:9/probe)',
      '#0f766e/*x*/url(http://127.0.0.1:9/probe)',
      'red',
      '#fff',
      '#0F766E00',
      'rgb(15, 118, 110)',
      '  #0F766E  ',
      'expression(alert(1))',
      '',
    ];
    for (const colour of probes) {
      const role = accessRoleOf('role-1', { name: 'Probe', colour, channels: ['!a'], spaces: [] });
      expect(role?.name).toBe('Probe');
      expect(role?.channels).toEqual(['!a']);
      expect(isSwatch(role?.colour ?? ''), colour).toBe(true);
      expect(role?.colour ?? '').not.toMatch(/url\s*\(/i);
      expect(role?.colour ?? '').not.toContain('127.0.0.1');
      expect(role?.colour ?? '').not.toContain('evil.test');
    }
  });

  it('uses a swatch when the event has no colour string', () => {
    expect(isSwatch(accessRoleOf('role-1', { name: 'Probe' })?.colour ?? '')).toBe(true);
    expect(isSwatch(accessRoleOf('role-1', { name: 'Probe', colour: 12 })?.colour ?? '')).toBe(true);
  });

  it('still drops a role with no name', () => {
    expect(accessRoleOf('role-1', { colour: 'url(http://127.0.0.1:9/probe)' })).toBeNull();
    expect(accessRoleOf('role-1', {})).toBeNull();
    expect(accessRoleOf('role-1', null)).toBeNull();
  });
});
