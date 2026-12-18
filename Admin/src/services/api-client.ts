import { adminEnv } from '../config/env';
import { readAdminAccessToken } from '../features/auth/admin-session-storage';

export type ApiClient = {
  delete<T>(path: string, init?: RequestInit): Promise<T>;
  get<T>(path: string, init?: RequestInit): Promise<T>;
  getBlob(path: string, init?: RequestInit, accept?: string): Promise<Blob>;
  post<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  postForm<T>(path: string, body: FormData, init?: RequestInit): Promise<T>;
  patch<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  put<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  putForm<T>(path: string, body: FormData, init?: RequestInit): Promise<T>;
};

type AuthExpiredListener = (failedAccessToken: string) => void;
const authExpiredListeners = new Set<AuthExpiredListener>();

export function subscribeAdminSessionExpired(listener: AuthExpiredListener): () => void {
  authExpiredListeners.add(listener);
  return () => authExpiredListeners.delete(listener);
}

function notifyAdminSessionExpired(failedAccessToken: string) {
  for (const listener of authExpiredListeners) listener(failedAccessToken);
}

export class ApiRequestError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(`Request failed with HTTP ${status}`);
    this.name = 'ApiRequestError';
  }
}

async function readPublicErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as unknown;
    if (
      typeof body === 'object' &&
      body !== null &&
      'code' in body &&
      typeof body.code === 'string'
    ) {
      return body.code;
    }
  } catch {
    // Some endpoints return an empty or non-JSON error body. The HTTP status is
    // still useful to callers in that case.
  }
  return undefined;
}

export function createApiClient(baseUrl = adminEnv.apiBaseUrl): ApiClient {
  async function send(
    method: string,
    path: string,
    body: BodyInit | undefined,
    init: RequestInit | undefined,
    accept: string,
  ): Promise<Response> {
    const resolvedBaseUrl = baseUrl || window.location.origin;
    const requestUrl = new URL(path, resolvedBaseUrl);
    // The admin Bearer is scoped to the auth origin. If a mis-configured
    // VITE_API_BASE_URL resolves cross-origin, refuse to send the request
    // rather than leak the token to another host.
    if (requestUrl.origin !== window.location.origin) {
      throw new Error('Cross-origin admin API requests are not permitted');
    }
    const headers = new Headers(init?.headers);
    const accessToken = headers.has('Authorization') ? null : readAdminAccessToken();
    headers.set('Accept', accept);
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);

    const response = await fetch(requestUrl, {
      ...init,
      body,
      headers,
      method,
    });

    if (!response.ok) {
      const code = await readPublicErrorCode(response);
      // Reserve global sign-out for invalid/expired sessions; step-up 401s
      // (e.g. BILLING_CREDIT_GRANT_FRESH_SESSION_REQUIRED) stay scoped to their caller.
      if (response.status === 401 && accessToken && !code?.endsWith('_FRESH_SESSION_REQUIRED')) {
        notifyAdminSessionExpired(accessToken);
      }
      throw new ApiRequestError(response.status, code);
    }

    return response;
  }

  async function request<T>(method: string, path: string, body?: unknown, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await send(
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
      { ...init, headers },
      'application/json',
    );

    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  async function requestForm<T>(method: string, path: string, body: FormData, init?: RequestInit) {
    const response = await send(method, path, body, init, 'application/json');
    return response.json() as Promise<T>;
  }

  return {
    async delete<T>(path: string, init?: RequestInit) {
      return request<T>('DELETE', path, undefined, init);
    },
    async get<T>(path: string, init?: RequestInit) {
      return request<T>('GET', path, undefined, init);
    },
    async getBlob(path: string, init?: RequestInit, accept = 'application/pdf') {
      const response = await send('GET', path, undefined, init, accept);
      return response.blob();
    },
    async post<T>(path: string, body?: unknown, init?: RequestInit) {
      return request<T>('POST', path, body, init);
    },
    async postForm<T>(path: string, body: FormData, init?: RequestInit) {
      return requestForm<T>('POST', path, body, init);
    },
    async patch<T>(path: string, body?: unknown, init?: RequestInit) {
      return request<T>('PATCH', path, body, init);
    },
    async put<T>(path: string, body?: unknown, init?: RequestInit) {
      return request<T>('PUT', path, body, init);
    },
    async putForm<T>(path: string, body: FormData, init?: RequestInit) {
      return requestForm<T>('PUT', path, body, init);
    },
  };
}
