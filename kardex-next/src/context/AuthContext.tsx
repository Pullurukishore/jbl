'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { User } from '@/types';
import {
  AUTH_CHANGE_EVENT,
  AUTH_TOKEN_KEY,
  AUTH_USER_KEY,
  getUser,
  getToken,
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

const AuthContext = createContext<AuthContextType>({
  user: null,
  token: null,
  isAuthenticated: false,
  isAdmin: false,
  canPut: false,
  canPick: false,
  isViewOnly: false,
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
      window.removeEventListener('storage', handleStorageChange);
      window.removeEventListener(AUTH_CHANGE_EVENT, handleAuthChange);
    };
  }, [refreshAuth]);

  const isAdmin = user?.role === 'ADMIN';
  const accessType = user?.access_type || 'BOTH';
  const isViewOnly = !isAdmin && accessType === 'VIEW_ONLY';
  const canPut = isAdmin || accessType === 'PUT_ONLY' || accessType === 'BOTH';
  const canPick = isAdmin || accessType === 'PICK_ONLY' || accessType === 'BOTH';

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
