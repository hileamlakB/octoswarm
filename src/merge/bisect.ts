/**
 * Splits `items` into those that pass together and those that fail, testing halves recursively
 * (batched merging). `test(subset)` is only called with subsets in the items' original order, each
 * being the good items found so far followed by the candidate chunk. Assumes `test(items)` failed already.
 */
export async function bisect<T>(
  items: T[],
  test: (subset: T[]) => Promise<boolean>,
): Promise<{ good: T[]; bad: T[] }> {
  if (items.length === 0) return { good: [], bad: [] };

  const good: T[] = [];
  const bad: T[] = [];

  async function recurse(chunk: T[]): Promise<void> {
    if (chunk.length === 1) {
      bad.push(chunk[0]!);
      return;
    }

    const mid = Math.floor(chunk.length / 2);
    const left = chunk.slice(0, mid);
    const right = chunk.slice(mid);

    if (await test([...good, ...left])) good.push(...left);
    else await recurse(left);

    if (await test([...good, ...right])) good.push(...right);
    else await recurse(right);
  }

  await recurse(items);
  return { good, bad };
}

/**
 * The first item at which an ordered, monotonic test starts failing (git-bisect style): everything
 * before it passes, it and everything after fail. Assumes the state before items[0] passed and the
 * last item failed (neither is tested). Returns its index and how many tests ran; undefined for no items.
 */
export async function firstBad<T>(
  items: T[],
  test: (item: T) => Promise<boolean>,
): Promise<{ index: number; tests: number } | undefined> {
  if (items.length === 0) return undefined;
  if (items.length === 1) return { index: 0, tests: 0 };

  let lo = -1;
  let hi = items.length - 1;
  let tests = 0;

  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await test(items[mid]!)) lo = mid;
    else hi = mid;
    tests++;
  }

  return { index: hi, tests };
}
