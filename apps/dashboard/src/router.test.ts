import { describe, expect, it } from 'vitest';
import { isInternal, nextPath } from './router.js';

describe('router helpers', () => {
  it('treats only same-origin paths as internal', () => {
    expect(isInternal('/app/keys')).toBe(true);
    for (const to of ['//evil.example', '/\\evil', 'https://x.y', 'app'])
      expect(isInternal(to)).toBe(false);
  });
  it('returns to an app page after sign-in, never elsewhere', () => {
    expect(nextPath('?next=%2Fapp%2Fkeys', '/app/chat')).toBe('/app/keys');
    for (const search of [
      '',
      '?next=//evil.example',
      '?next=https%3A%2F%2Fevil.example',
      '?next=/ops',
      '?next=/\\evil',
    ])
      expect(nextPath(search, '/app/chat')).toBe('/app/chat');
  });
});
