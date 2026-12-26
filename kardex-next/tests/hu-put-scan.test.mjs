import test from 'node:test';
import assert from 'node:assert/strict';
import { clampBinIdInput, getAutoLookupDecision, MAX_BIN_ID_LENGTH } from '../src/lib/huPutScan.mjs';

test('clampBinIdInput strictly caps Bin ID input at fixed 9 characters', () => {
  assert.equal(MAX_BIN_ID_LENGTH, 9);
  assert.equal(clampBinIdInput('BIN-00910'), 'BIN-00910');
  assert.equal(clampBinIdInput('BIN-009101234'), 'BIN-00910');
  assert.equal(clampBinIdInput('H1'), 'H1');
});

test('getAutoLookupDecision triggers automatically on complete standard BIN-XXXXX ID', () => {
  assert.deepEqual(getAutoLookupDecision('BIN-00910'), { shouldTrigger: true, delayMs: 260 });
  assert.deepEqual(getAutoLookupDecision('bin-00910 '), { shouldTrigger: true, delayMs: 260 });
});

test('getAutoLookupDecision does not trigger prematurely on partial manual typing', () => {
  assert.deepEqual(getAutoLookupDecision(''), { shouldTrigger: false, delayMs: 0 });
  assert.deepEqual(getAutoLookupDecision('BIN-'), { shouldTrigger: false, delayMs: 0 });
  assert.deepEqual(getAutoLookupDecision('BIN-0091'), { shouldTrigger: false, delayMs: 0 });
  assert.deepEqual(getAutoLookupDecision('H1'), { shouldTrigger: false, delayMs: 0 });
});

test('getAutoLookupDecision triggers faster on barcode scanner burst or paste', () => {
  assert.deepEqual(getAutoLookupDecision('H10', { rapidBurstCount: 3 }), {
    shouldTrigger: true,
    delayMs: 180,
  });
  assert.deepEqual(getAutoLookupDecision('BIN-00910', { isPasted: true }), {
    shouldTrigger: true,
    delayMs: 180,
  });
  assert.deepEqual(getAutoLookupDecision('H1', { isPasted: true }), {
    shouldTrigger: false,
    delayMs: 0,
  });
});
