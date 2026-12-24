'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { User } from '@/types';
import { apiGet } from '@/lib/api';
import {
  AUTH_CHANGE_EVENT,
  AUTH_TOKEN_KEY,
  AUTH_USER_KEY,
  derivePermissions,
  getUser,
  getToken,
  setUser,
  logout as authLogout,
} from '@/lib/auth';

interface AuthContextType {
  user: User | null;
  token: string | null;
  isAuthenticated: boolean;
  isAdmin: boolean;
  canPut: boolean;
  canPick: boolean;
  isViewOnly: boolean;
  isLoading: boolean;
  logout: () => void | Promise<void>;
  refreshAuth: () => void;
}

export { derivePermissions };

const AuthContext = createContext<AuthContextType>({
  user: null,
  token: null,
  isAuthenticated: false,
  isAdmin: false,
  canPut: false,
  canPick: false,
  isViewOnly: true,
  isLoading: true,
  logout: () => {},
  refreshAuth: () => {},
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUserState] = useState<User | null>(null);
  const [token, setTokenState] = useState<string | null>(null);
  const [isAuth, setIsAuth] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  const refreshAuth = useCallback(() => {
    const currentToken = getToken();
    const currentUser = getUser();
    setTokenState(currentToken);
    setUserState(currentUser);
    setIsAuth(!!currentToken);
  }, []);

  useEffect(() => {
    refreshAuth();
    setIsLoading(false);

    let cancelled = false;
    const initialToken = getToken();
    const isAuthRoute =
      typeof window !== 'undefined' && window.location.pathname === '/auth';

    if (initialToken && !isAuthRoute) {
      apiGet<{ success: boolean; data: User }>('/auth/me')
        .then((res) => {
          if (cancelled || !res?.success || !res.data) return;
          const cached = getUser();
          if (JSON.stringify(cached) !== JSON.stringify(res.data)) {
            setUser(res.data);
            setUserState(res.data);
          }
        })
        .catch(() => {
          // 401 is handled centrally by apiGet; ignore transient network errors
        });
    }

    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === null || e.key === AUTH_TOKEN_KEY || e.key === AUTH_USER_KEY) {
        refreshAuth();
      }
    };
    const handleAuthChange = () => {
      refreshAuth();
    };

    window.addEventListener('storage', handleStorageChange);
    window.addEventListener(AUTH_CHANGE_EVENT, handleAuthChange);
    return () => {
      cancelled = true;
      window.removeEventListener('storage', handleStorageChange);
      window.removeEventListener(AUTH_CHANGE_EVENT, handleAuthChange);
    };
  }, [refreshAuth]);

  const { isAdmin, isViewOnly, canPut, canPick } = derivePermissions(user);

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isAuthenticated: isAuth,
        isAdmin,
        canPut,
        canPick,
        isViewOnly,
        isLoading,
        logout: authLogout,
        refreshAuth,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
