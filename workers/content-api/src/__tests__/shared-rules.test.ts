import { describe, expect, it } from 'vitest';

import {
  EXPECTED_RULE_RESULTS,
  runRuleCases,
} from '../../../../apps/uep/src/progress/__tests__/ruleParityCases';
import * as rules from '../shared-rules';

describe('可見性規則（Worker 入口）', () => {
  it('在 Workers runtime 內與共用期望值一致', () => {
    expect(runRuleCases(rules)).toEqual(EXPECTED_RULE_RESULTS);
  });
});
