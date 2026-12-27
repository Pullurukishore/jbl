import test from 'node:test';
import assert from 'node:assert/strict';

const { getMode1FetchQuantity, resolveMode1PickQuantity } = await import(
  '../src/lib/pickQuantity.ts'
);

test('getMode1FetchQuantity requests maxPickQuantity when operator has not edited quantity', () => {
  assert.equal(
    getMode1FetchQuantity({
      requestedQty: 1,
      maxPickQuantity: 1000,
      hasUserEditedQty: false,
    }),
    1000
  );
});

test('getMode1FetchQuantity honors manual operator quantity capped by maxPickQuantity', () => {
  assert.equal(
    getMode1FetchQuantity({
      requestedQty: 25,
      maxPickQuantity: 1000,
      hasUserEditedQty: true,
    }),
    25
  );
  assert.equal(
    getMode1FetchQuantity({
      requestedQty: 2500,
      maxPickQuantity: 1000,
      hasUserEditedQty: true,
    }),
    1000
  );
});

test('resolveMode1PickQuantity defaults to maxPickQuantity (1000) when model has more stock (1295)', () => {
  assert.equal(
    resolveMode1PickQuantity({
      requestedQty: 1,
      availableStock: 1295,
      maxPickQuantity: 1000,
      isFromSerial: false,
      hasUserEditedQty: false,
    }),
    1000
  );
});

test('resolveMode1PickQuantity defaults to availableStock when model has fewer units than maxPickQuantity', () => {
  assert.equal(
    resolveMode1PickQuantity({
      requestedQty: 1,
      availableStock: 240,
      maxPickQuantity: 1000,
      isFromSerial: false,
      hasUserEditedQty: false,
    }),
    240
  );
});

test('resolveMode1PickQuantity falls back to 1 when stock is 0 or when scanning a specific serial', () => {
  assert.equal(
    resolveMode1PickQuantity({
      requestedQty: 1,
      availableStock: 0,
      maxPickQuantity: 1000,
      isFromSerial: false,
      hasUserEditedQty: false,
    }),
    1
  );
  assert.equal(
    resolveMode1PickQuantity({
      requestedQty: 1,
      availableStock: 1295,
      maxPickQuantity: 1000,
      isFromSerial: true,
      hasUserEditedQty: false,
    }),
    1
  );
});

test('resolveMode1PickQuantity preserves manual quantity and clamps to available stock and maxPickQuantity', () => {
  assert.equal(
    resolveMode1PickQuantity({
      requestedQty: 50,
      availableStock: 1295,
      maxPickQuantity: 1000,
      isFromSerial: false,
      hasUserEditedQty: true,
    }),
    50
  );
  assert.equal(
    resolveMode1PickQuantity({
      requestedQty: 500,
      availableStock: 120,
      maxPickQuantity: 1000,
      isFromSerial: false,
      hasUserEditedQty: true,
    }),
    120
  );
  assert.equal(
    resolveMode1PickQuantity({
      requestedQty: 1500,
      availableStock: 2000,
      maxPickQuantity: 1000,
      isFromSerial: false,
      hasUserEditedQty: true,
    }),
    1000
  );
});
