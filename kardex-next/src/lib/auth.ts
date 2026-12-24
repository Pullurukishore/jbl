'use client';

import type { User, LoginResponse } from '@/types';

export function derivePermissions(user: User | null) {
  const isAdminUser = user?.role === 'ADMIN';
  const accessType = user ? (user.access_type || 'BOTH') : 'VIEW_ONLY';
  const isViewOnly = !user || (!isAdminUser && accessType === 'VIEW_ONLY');
  const canPut = !!user && (isAdminUser || accessType === 'PUT_ONLY' || accessType === 'BOTH');
  const canPick = !!user && (isAdminUser || accessType === 'PICK_ONLY' || accessType === 'BOTH');
  return { isAdmin: isAdminUser, isViewOnly, canPut, canPick };
}

export const AUTH_TOKEN_KEY = 'kardex_id_token';
export const AUTH_USER_KEY = 'kardex_user';
export const AUTH_CHANGE_EVENT = 'kardex-auth-changed';

function notifyAuthChange(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(AUTH_CHANGE_EVENT));
  }
}

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(AUTH_TOKEN_KEY);
}

export function setToken(token: string): void {
  localStorage.setItem(AUTH_TOKEN_KEY, token);
}

export function getUser(): User | null {
  if (typeof window === 'undefined') return null;
  const raw = localStorage.getItem(AUTH_USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as User;
  } catch {
    return null;
  }
}

export function setUser(user: User): void {
  localStorage.setItem(AUTH_USER_KEY, JSON.stringify(user));
}

export function saveAuthData(loginResponse: LoginResponse): void {
  const { id_token, ...userData } = loginResponse.data;
  setToken(id_token);
  setUser(userData as User);
  notifyAuthChange();
}

export function clearAuth(): void {
  localStorage.removeItem(AUTH_TOKEN_KEY);
  localStorage.removeItem(AUTH_USER_KEY);
  notifyAuthChange();
}

export function isAuthenticated(): boolean {
  return !!getToken();
}

export function isAdmin(): boolean {
  const user = getUser();
  return user?.role === 'ADMIN';
}

export async function logout(): Promise<void> {
  const token = getToken();
  try {
    let apiBase = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:5005/api';
    if (typeof window !== 'undefined') {
      const hostname = window.location.hostname;
      if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1') {
        apiBase = `${window.location.protocol}//${hostname}:5005/api`;
      }
    }
    await fetch(`${apiBase}/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      }
    });
  } catch (_) {
    // Non-blocking catch: proceed to clear client storage even if server is unreachable
  }
  clearAuth();
  if (typeof window !== 'undefined') {
    window.location.href = '/auth';
  }
}
