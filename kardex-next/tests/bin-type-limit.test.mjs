import test from 'node:test';
import assert from 'node:assert/strict';

const {
  getSelectableBinTypes,
  isBinTypeLimitReached,
  formatBinTypeLimitError,
  validateBinCountLimitInput,
} = await import('../src/lib/binTypes.ts');

test('getSelectableBinTypes maps CON_BINC and CON_BIND, preserves custom types, and excludes legacy CON_BINA/B', () => {
  const result = getSelectableBinTypes([
    { id: 1, name: 'Type-A', compartment_count: 15, bin_name: 'CON_BINA', description: null },
    { id: 2, name: 'Type-B', compartment_count: 20, bin_name: 'CON_BINB', description: null },
    {
      id: 3,
      name: 'Type-C (30 Compartments)',
      compartment_count: 30,
      bin_name: 'CON_BINC',
      description: 'Regular',
      max_bin_count: 10,
      registered_count: 10,
    },
    {
      id: 5,
      name: 'Type-E Custom',
      compartment_count: 40,
      bin_name: 'CON_BINE',
      description: 'Custom',
      max_bin_count: 5,
      registered_count: 2,
    },
  ]);

  assert.deepEqual(
    result.map((bt) => bt.bin_name),
    ['CON_BINC', 'CON_BIND', 'CON_BINE']
  );
  assert.equal(result[0].max_bin_count, 10);
  assert.equal(result[0].registered_count, 10);
  assert.equal(result[1].max_bin_count, null);
});

test('isBinTypeLimitReached handles unlimited, below-limit, at-limit, and over-limit counts cleanly', () => {
  assert.equal(
    isBinTypeLimitReached({
      id: 3,
      name: 'Type-C',
      compartment_count: 30,
      bin_name: 'CON_BINC',
      description: null,
      max_bin_count: null,
      registered_count: 50,
    }),
    false
  );

  assert.equal(
    isBinTypeLimitReached({
      id: 3,
      name: 'Type-C',
      compartment_count: 30,
      bin_name: 'CON_BINC',
      description: null,
      max_bin_count: 10,
      registered_count: 9,
    }),
    false
  );

  assert.equal(
    isBinTypeLimitReached({
      id: 3,
      name: 'Type-C',
      compartment_count: 30,
      bin_name: 'CON_BINC',
      description: null,
      max_bin_count: 10,
      registered_count: 10,
    }),
    true
  );
});

test('formatBinTypeLimitError builds clear operator-facing creation limit message', () => {
  const msg = formatBinTypeLimitError({
    id: 3,
    name: 'Type-C (30 Compartments)',
    compartment_count: 30,
    bin_name: 'CON_BINC',
    description: null,
    max_bin_count: 10,
    registered_count: 10,
  });
  assert.match(msg, /Bin type creation limit reached for "Type-C \(30 Compartments\)" \(10\/10 bins registered\)/);
});

test('validateBinCountLimitInput blocks limits lower than already-registered bins and allows >= registered or unlimited', () => {
  const low = validateBinCountLimitInput('1', 1300, 'Type-C (30 Compartments)');
  assert.equal(low.ok, false);
  if (!low.ok) {
    assert.match(low.error, /1300 bin\(s\) are already registered.*Limit cannot be less than 1300/);
  }

  const exact = validateBinCountLimitInput('1300', 1300, 'Type-C (30 Compartments)');
  assert.deepEqual(exact, { ok: true, value: 1300 });

  const unlimited = validateBinCountLimitInput(null, 1300, 'Type-C (30 Compartments)');
  assert.deepEqual(unlimited, { ok: true, value: null });
});
