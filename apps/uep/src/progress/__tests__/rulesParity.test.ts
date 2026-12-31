import { describe, expect, it } from 'vitest';

import {
  applyRevisions,
  resolveDossierGroups,
} from '../../components/concepts/revision';
import { evaluateGate, parseGateCondition } from '../gating';
import { createInitialState } from '../types';

import { EXPECTED_RULE_RESULTS, runRuleCases } from './ruleParityCases';

describe('可見性規則（前端入口）', () => {
  it('與共用期望值一致', () => {
    expect(
      runRuleCases({
        evaluateGate,
        parseGateCondition,
        applyRevisions,
        resolveDossierGroups,
        createInitialState,
      })
    ).toEqual(EXPECTED_RULE_RESULTS);
  });
});
