/** Build an SVG path through the points, breaking the line wherever a value is missing. */
export function linePath(
  values: ReadonlyArray<number | null>,
  x: (index: number) => number,
  y: (value: number) => number,
) {
  let path = '';
  let pen = false;
  values.forEach((value, index) => {
    if (value === null || !Number.isFinite(value)) {
      pen = false;
      return;
    }
    path += `${pen ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
    pen = true;
  });
  return path;
}

/** Index of the last present value, or -1. */
export function lastIndex(values: ReadonlyArray<number | null>) {
  for (let index = values.length - 1; index >= 0; index--)
    if (values[index] !== null && Number.isFinite(values[index])) return index;
  return -1;
}

/** Index of the sample nearest to a horizontal position. */
export function nearestIndex(position: number, count: number, width: number) {
  if (count <= 1 || width <= 0) return 0;
  const index = Math.round((position / width) * (count - 1));
  return Math.min(count - 1, Math.max(0, index));
}
