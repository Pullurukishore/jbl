import { getToken, clearAuth } from './auth';

export function getApiBase(): string {
  if (typeof window !== 'undefined') {
    const hostname = window.location.hostname;
    if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1') {
      return `${window.location.protocol}//${hostname}:5005/api`;
    }
  }
  return process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:5005/api';
}

export interface FetchOptions extends RequestInit {
  skipAuth?: boolean;
}

let isRedirectingToAuth = false;

async function handleUnauthorizedResponse(res: Response): Promise<never> {
  const errorData = await res.json().catch(() => ({}));
  const reason =
    (typeof errorData === 'string'
      ? errorData
      : errorData?.message || errorData?.error) || 'Session expired. Please sign in again.';

  clearAuth();
  if (typeof window !== 'undefined' && window.location.pathname !== '/auth' && !isRedirectingToAuth) {
    isRedirectingToAuth = true;
    setTimeout(() => {
      isRedirectingToAuth = false;
    }, 3000);
    const targetUrl = reason
      ? `/auth?reason=${encodeURIComponent(reason)}`
      : '/auth';
    window.location.href = targetUrl;
  }
  throw new Error(reason);
}

export async function apiFetch<T>(
  endpoint: string,
  options: FetchOptions = {}
): Promise<T> {
  const { skipAuth = false, headers: customHeaders, ...rest } = options;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((customHeaders as Record<string, string>) || {}),
  };

  if (!skipAuth) {
    const token = getToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
  }

  const res = await fetch(`${getApiBase()}${endpoint}`, {
    credentials: 'include',
    ...rest,
    headers,
  });

  if (res.status === 401 && !endpoint.includes('/auth/authenticate')) {
    return handleUnauthorizedResponse(res);
  }

  if (res.status === 403) {
    const errorData = await res.json().catch(() => ({}));
    const message = typeof errorData === 'string'
      ? errorData
      : (errorData?.error || errorData?.message || 'Access denied: You do not have permission for this action.');
    throw new Error(message);
  }

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    const message = typeof errorData === 'string'
      ? errorData
      : (errorData?.error || errorData?.message || `API Error: ${res.status}`);
    throw new Error(message);
  }

  // Handle 204 No Content
  if (res.status === 204) {
    return undefined as T;
  }

  return res.json();
}

export function apiGet<T>(endpoint: string, params?: Record<string, string>, options?: FetchOptions): Promise<T> {
  let url = endpoint;
  if (params) {
    const searchParams = new URLSearchParams(params);
    url += `?${searchParams.toString()}`;
  }
  return apiFetch<T>(url, { method: 'GET', ...options });
}

export function apiPost<T>(endpoint: string, body?: unknown, options?: FetchOptions): Promise<T> {
  return apiFetch<T>(endpoint, {
    method: 'POST',
    body: body ? JSON.stringify(body) : undefined,
    ...options,
  });
}

export function apiPut<T>(endpoint: string, body?: unknown): Promise<T> {
  return apiFetch<T>(endpoint, {
    method: 'PUT',
    body: body ? JSON.stringify(body) : undefined,
  });
}

export function apiDelete<T>(endpoint: string): Promise<T> {
  return apiFetch<T>(endpoint, { method: 'DELETE' });
}

export interface SSEConnection {
  close: () => void;
}

function streamSSE(
  endpoint: string,
  method: 'GET' | 'POST',
  body: unknown,
  onMessage: (data: unknown) => void,
  onError?: (error: Error) => void,
  onComplete?: () => void
): SSEConnection {
  const controller = new AbortController();
  const token = getToken();

  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
  };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  (async () => {
    try {
      const res = await fetch(`${getApiBase()}${endpoint}`, {
        method,
        credentials: 'include',
        headers,
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: controller.signal,
      });

      if (res.status === 401 && !endpoint.includes('/auth/authenticate')) {
        return handleUnauthorizedResponse(res);
      }

      if (res.status === 403) {
        const errorData = await res.json().catch(() => ({}));
        const message =
          typeof errorData === 'string'
            ? errorData
            : errorData?.error || errorData?.message || 'Access denied: You do not have permission for this action.';
        throw new Error(message);
      }

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        const message =
          typeof errorData === 'string'
            ? errorData
            : errorData?.error || errorData?.message || `API Error: ${res.status}`;
        throw new Error(message);
      }

      if (!res.body) {
        throw new Error('Streaming response body is unavailable.');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const dispatchFrame = (frame: string) => {
        const dataLines = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length === 0) return;

        const payload = dataLines.join('\n');
        try {
          onMessage(JSON.parse(payload));
        } catch {
          onMessage(payload);
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (frame.trim()) {
            dispatchFrame(frame);
          }
          boundary = buffer.indexOf('\n\n');
        }
      }

      const tail = buffer + decoder.decode();
      if (tail.trim()) {
        dispatchFrame(tail.replace(/\r\n/g, '\n'));
      }

      onComplete?.();
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      onError?.(error);
      onComplete?.();
    }
  })();

  return {
    close: () => controller.abort(),
  };
}

/**
 * Connect to an SSE endpoint for real-time progress updates using Authorization header.
 * Used by Put and Pick create processes.
 */
export function connectSSE(
  endpoint: string,
  onMessage: (data: unknown) => void,
  onError?: (error: Error) => void,
  onComplete?: () => void
): SSEConnection {
  return streamSSE(endpoint, 'GET', undefined, onMessage, onError, onComplete);
}

/**
 * Connect to an SSE endpoint over POST so large serial payloads stay in the request body.
 */
export function connectPostSSE(
  endpoint: string,
  body: unknown,
  onMessage: (data: unknown) => void,
  onError?: (error: Error) => void,
  onComplete?: () => void
): SSEConnection {
  return streamSSE(endpoint, 'POST', body, onMessage, onError, onComplete);
}

/**
 * Download a file from the API (for text file downloads).
 */
export async function apiDownloadFile(
  endpoint: string,
  body?: unknown
): Promise<{ blob: Blob; fileName: string }> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${getApiBase()}${endpoint}`, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401) {
    return handleUnauthorizedResponse(res);
  }

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData?.error || errorData?.message || 'Download failed');
  }

  let fileName = 'download.txt';
  const customHeader = res.headers.get('File-Name');
  if (customHeader) {
    fileName = decodeURIComponent(customHeader);
  } else {
    const disposition = res.headers.get('Content-Disposition');
    if (disposition && disposition.includes('filename=')) {
      const match = disposition.match(/filename=["']?([^"';]+)["']?/);
      if (match && match[1]) fileName = match[1].trim();
    }
  }
  const blob = await res.blob();
  return { blob, fileName };
}

/**
 * Trigger a browser file download from a Blob.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  window.URL.revokeObjectURL(url);
  document.body.removeChild(a);
}
