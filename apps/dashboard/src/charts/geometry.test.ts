import { describe, expect, it } from 'vitest';
import { lastIndex, linePath, nearestIndex } from './geometry.js';

describe('chart geometry', () => {
  it('breaks lines at missing values', () => {
    const path = linePath(
      [1, 2, null, 4, 5],
      (index) => index * 10,
      (value) => value,
    );
    expect(path).toBe('M0.0,1.0L10.0,2.0M30.0,4.0L40.0,5.0');
    expect(
      linePath(
        [null, null],
        (i) => i,
        (v) => v,
      ),
    ).toBe('');
  });

  it('finds the last present value and the nearest sample', () => {
    expect(lastIndex([1, 2, null])).toBe(1);
    expect(lastIndex([null])).toBe(-1);
    expect(nearestIndex(0, 5, 100)).toBe(0);
    expect(nearestIndex(60, 5, 100)).toBe(2);
    expect(nearestIndex(500, 5, 100)).toBe(4);
    expect(nearestIndex(10, 1, 100)).toBe(0);
  });
});
