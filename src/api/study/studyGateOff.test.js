import test from 'node:test';
import assert from 'node:assert/strict';

import { STUDY_GATE_ENABLED, getStudyStatus } from './studyStatus.js';

test('the study gate is off: every student has access, with no study records read', async () => {
  assert.equal(STUDY_GATE_ENABLED, false);
  const db = { collection() { throw new Error('the study records should not be read while the gate is off'); } };
  for (const email of ['never-consented@berkeley.edu', '']) {
    const status = await getStudyStatus(db, email);
    assert.equal(status.status, 'active');
    assert.equal(status.hasAccess, true);
  }
});
