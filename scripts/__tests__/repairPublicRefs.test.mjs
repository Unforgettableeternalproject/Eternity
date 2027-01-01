import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';

import { buildSteps, parseTarget, TRIGGERS } from '../repair-public-refs.mjs';

const flat = (key) => buildSteps(key).map((step) => step.join(' '));

describe('repair-public-refs', () => {
  it('必須剛好指定一個目標', () => {
    expect(parseTarget([])).toBeNull();
    expect(parseTarget(['--all'])).toBeNull();
    expect(parseTarget(['--local', '--remote'])).toBeNull();
    expect(parseTarget(['--test', '--dry-run'])).toBe('test');
  });

  it.each([
    [['--test', '--dryrun']],
    [['--local', '-n']],
    [['--remote', 'extra']],
  ])('有不認得的參數就拒絕：%j', (args) => {
    expect(parseTarget(args)).toBeNull();
  });

  it('容許套件管理器傳進來的分隔符', () => {
    expect(parseTarget(['--local', '--', '--dry-run'])).toBe('local');
  });

  it('先移除的 trigger 與 migration 建立的完全一致', () => {
    const sql = readFileSync(
      'workers/content-api/migrations/0036_public_refs_invalidation.sql',
      'utf8'
    );
    const created = [...sql.matchAll(/CREATE TRIGGER IF NOT EXISTS (\w+)/g)];
    expect(created.map((m) => m[1])).toEqual(TRIGGERS);
    for (const name of TRIGGERS) {
      expect(flat('local')[0]).toContain(`DROP TRIGGER IF EXISTS ${name};`);
    }
  });

  it.each([
    ['local', 'd1 execute eternity-content --local '],
    ['test', 'd1 execute eternity-content-test --remote --env test '],
    ['remote', 'd1 execute eternity-content --remote '],
  ])('%s 只打自己的資料庫', (key, prefix) => {
    const steps = flat(key);
    for (const step of steps) expect(step.startsWith(prefix)).toBe(true);
  });

  it('清空並移除起算表、依序套用 migration、再清空', () => {
    const [before, apply, upgrade, after] = flat('local');
    expect(before).toContain('DELETE FROM public_asset_refs');
    expect(apply).toContain(
      '--file migrations/0036_public_refs_invalidation.sql'
    );
    expect(upgrade).toContain(
      '--file migrations/0037_public_refs_entrance_pages.sql'
    );
    expect(before).toContain('DROP TABLE IF EXISTS public_refs_epoch');
    expect(after).toContain('DELETE FROM public_asset_refs');
    expect(after).not.toContain('DROP');
    expect(after).not.toContain('epoch');
  });
});
