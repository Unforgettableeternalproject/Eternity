import { describe, expect, it } from 'vitest';

import { buildSteps, parseTarget } from '../repair-public-refs.mjs';

const flat = (key) => buildSteps(key).map((step) => step.join(' '));

describe('repair-public-refs', () => {
  it('必須剛好指定一個目標', () => {
    expect(parseTarget([])).toBeNull();
    expect(parseTarget(['--all'])).toBeNull();
    expect(parseTarget(['--local', '--remote'])).toBeNull();
    expect(parseTarget(['--test', '--dry-run'])).toBe('test');
  });

  it.each([
    ['local', 'd1 execute eternity-content --local '],
    ['test', 'd1 execute eternity-content-test --remote --env test '],
    ['remote', 'd1 execute eternity-content --remote '],
  ])('%s 只打自己的資料庫', (key, prefix) => {
    const steps = flat(key);
    for (const step of steps) expect(step.startsWith(prefix)).toBe(true);
  });

  it('清空並移除起算表、套用 migration、再清空', () => {
    const [before, apply, after] = flat('local');
    expect(before).toContain('DELETE FROM public_asset_refs');
    expect(apply).toContain(
      '--file migrations/0036_public_refs_invalidation.sql'
    );
    expect(before).toContain('DROP TABLE IF EXISTS public_refs_epoch');
    expect(after).toContain('DELETE FROM public_asset_refs');
    expect(after).not.toContain('DROP');
  });
});
