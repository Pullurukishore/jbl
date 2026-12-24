import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
const dispatchedEvents = [];

globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => {
    store.set(k, String(v));
  },
  removeItem: (k) => {
    store.delete(k);
  },
  clear: () => {
    store.clear();
  },
};

globalThis.window = {
  dispatchEvent: (evt) => {
    dispatchedEvents.push(evt.type);
    return true;
  },
  location: { hostname: 'localhost', protocol: 'http:', pathname: '/app/dashboard', href: '' },
};

const {
  derivePermissions,
  saveAuthData,
  clearAuth,
  getToken,
  getUser,
  isAuthenticated,
  isAdmin,
  AUTH_CHANGE_EVENT,
} = await import('../src/lib/auth.ts');

test('derivePermissions fails closed when user is null', () => {
  assert.deepEqual(derivePermissions(null), {
    isAdmin: false,
    isViewOnly: true,
    canPut: false,
    canPick: false,
  });
});

test('derivePermissions maps roles and access_type accurately', () => {
  assert.deepEqual(
    derivePermissions({ id: 1, role: 'ADMIN', access_type: 'VIEW_ONLY', user_id: 'admin', first_name: 'A', last_name: 'B', email: null, created_by: 'SYS', updated_by: 'SYS', created_at: '' }),
    { isAdmin: true, isViewOnly: false, canPut: true, canPick: true }
  );

  assert.deepEqual(
    derivePermissions({ id: 2, role: 'USER', access_type: 'VIEW_ONLY', user_id: 'u1', first_name: 'U', last_name: '1', email: null, created_by: 'SYS', updated_by: 'SYS', created_at: '' }),
    { isAdmin: false, isViewOnly: true, canPut: false, canPick: false }
  );

  assert.deepEqual(
    derivePermissions({ id: 3, role: 'USER', access_type: 'PUT_ONLY', user_id: 'u2', first_name: 'U', last_name: '2', email: null, created_by: 'SYS', updated_by: 'SYS', created_at: '' }),
    { isAdmin: false, isViewOnly: false, canPut: true, canPick: false }
  );

  assert.deepEqual(
    derivePermissions({ id: 4, role: 'USER', access_type: 'PICK_ONLY', user_id: 'u3', first_name: 'U', last_name: '3', email: null, created_by: 'SYS', updated_by: 'SYS', created_at: '' }),
    { isAdmin: false, isViewOnly: false, canPut: false, canPick: true }
  );

  // Legacy cached user object without access_type retains BOTH when user is non-null
  assert.deepEqual(
    derivePermissions({ id: 5, role: 'USER', user_id: 'u4', first_name: 'U', last_name: '4', email: null, created_by: 'SYS', updated_by: 'SYS', created_at: '' }),
    { isAdmin: false, isViewOnly: false, canPut: true, canPick: true }
  );
});

test('saveAuthData and clearAuth manage storage and emit AUTH_CHANGE_EVENT', () => {
  store.clear();
  dispatchedEvents.length = 0;

  saveAuthData({
    success: true,
    data: {
      id: 10,
      first_name: 'Admin',
      last_name: 'User',
      role: 'ADMIN',
      access_type: 'BOTH',
      user_id: 'admin',
      email: null,
      created_by: 'SYSTEM',
      updated_by: 'SYSTEM',
      created_at: '',
      id_token: 'jwt-token-abc',
    },
  });

  assert.equal(getToken(), 'jwt-token-abc');
  assert.equal(getUser()?.user_id, 'admin');
  assert.equal(isAuthenticated(), true);
  assert.equal(isAdmin(), true);
  assert.deepEqual(dispatchedEvents, [AUTH_CHANGE_EVENT]);

  clearAuth();
  assert.equal(getToken(), null);
  assert.equal(getUser(), null);
  assert.equal(isAuthenticated(), false);
  assert.equal(isAdmin(), false);
  assert.deepEqual(dispatchedEvents, [AUTH_CHANGE_EVENT, AUTH_CHANGE_EVENT]);
});
