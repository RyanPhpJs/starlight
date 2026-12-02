import { useEffect, useMemo, useRef } from "react";

export interface ApiRequestOptions {
  params?: Record<string, string | number | boolean | null | undefined>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  redirectOnUnauthorized?: boolean;
}

export interface ApiPromise<T> extends Promise<T> {
  abort: () => void;
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  aborted: boolean;

  constructor(message: string, status: number, data?: unknown, aborted?: boolean) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
    this.aborted = Boolean(aborted);
  }
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  var err = error as { name?: string; aborted?: boolean };
  return err.aborted === true || err.name === "AbortError";
}

function buildApiUrl(
  path: string,
  params?: Record<string, string | number | boolean | null | undefined>
): string {
  var url = path;
  if (
    url.indexOf("http://") !== 0 &&
    url.indexOf("https://") !== 0 &&
    url.indexOf("/api/") !== 0 &&
    url !== "/api"
  ) {
    if (url.charAt(0) !== "/") {
      url = "/" + url;
    }
    url = "/api" + url;
  }

  if (!params) return url;

  var parts: string[] = [];
  var keys = Object.keys(params);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var value = params[key];
    if (value !== undefined && value !== null) {
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
    }
  }

  if (parts.length === 0) return url;
  return url + (url.indexOf("?") === -1 ? "?" : "&") + parts.join("&");
}

function extractErrorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === "object") {
    var record = data as Record<string, unknown>;
    if (typeof record.error === "string" && record.error.length > 0) {
      return record.error;
    }
    if (typeof record.message === "string" && record.message.length > 0) {
      return record.message;
    }
  }
  return fallback;
}

export interface ApiClient {
  request: <T = any>(
    method: string,
    path: string,
    body?: unknown,
    options?: ApiRequestOptions
  ) => ApiPromise<T>;
  get: <T = any>(path: string, options?: ApiRequestOptions) => ApiPromise<T>;
  post: <T = any>(
    path: string,
    body?: unknown,
    options?: ApiRequestOptions
  ) => ApiPromise<T>;
  put: <T = any>(
    path: string,
    body?: unknown,
    options?: ApiRequestOptions
  ) => ApiPromise<T>;
  patch: <T = any>(
    path: string,
    body?: unknown,
    options?: ApiRequestOptions
  ) => ApiPromise<T>;
  delete: <T = any>(
    path: string,
    body?: unknown,
    options?: ApiRequestOptions
  ) => ApiPromise<T>;
  abortAll: () => void;
}

export function createApiClient(): ApiClient {
  var activeControllers = new Set<AbortController>();

  function abortAll(): void {
    activeControllers.forEach(function (controller) {
      controller.abort();
    });
    activeControllers.clear();
  }

  function request<T = any>(
    method: string,
    path: string,
    body?: unknown,
    options?: ApiRequestOptions
  ): ApiPromise<T> {
    var opts = options || {};
    var controller = new AbortController();
    activeControllers.add(controller);

    var externalSignal = opts.signal;
    function onExternalAbort() {
      controller.abort();
    }

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort);
      }
    }

    var headers: Record<string, string> = {};
    if (opts.headers) {
      var headerKeys = Object.keys(opts.headers);
      for (var i = 0; i < headerKeys.length; i++) {
        headers[headerKeys[i]] = opts.headers[headerKeys[i]];
      }
    }

    var hasBody = body !== undefined && method !== "GET" && method !== "HEAD";
    if (hasBody && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }

    var url = buildApiUrl(path, opts.params);
    var redirectOn401 = opts.redirectOnUnauthorized !== false;

    var basePromise = fetch(url, {
      method: method,
      credentials: "same-origin",
      headers: headers,
      body: hasBody ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
      .then(function (response) {
        if (response.status === 401 && redirectOn401) {
          window.location.href = "/login";
          throw new ApiError("Sessão expirada.", 401, null, false);
        }

        var contentType = response.headers.get("content-type") || "";
        var parsePromise: Promise<unknown> =
          contentType.indexOf("application/json") !== -1
            ? response.json().catch(function () {
                return null;
              })
            : response.text().catch(function () {
                return "";
              });

        return parsePromise.then(function (data) {
          if (!response.ok) {
            var message = extractErrorMessage(
              data,
              "Erro na requisição (" + response.status + ")."
            );
            throw new ApiError(message, response.status, data, false);
          }
          return data as T;
        });
      })
      .catch(function (err) {
        if (isAbortError(err)) {
          throw new ApiError("Requisição cancelada.", 0, null, true);
        }
        if (err instanceof ApiError) {
          throw err;
        }
        throw new ApiError("Não foi possível conectar ao servidor.", 0, null, false);
      })
      .then(
        function (result) {
          activeControllers.delete(controller);
          if (externalSignal) {
            externalSignal.removeEventListener("abort", onExternalAbort);
          }
          return result;
        },
        function (err) {
          activeControllers.delete(controller);
          if (externalSignal) {
            externalSignal.removeEventListener("abort", onExternalAbort);
          }
          throw err;
        }
      ) as ApiPromise<T>;

    basePromise.abort = function () {
      controller.abort();
    };

    return basePromise;
  }

  return {
    request: request,
    get: function <T = any>(path: string, options?: ApiRequestOptions) {
      return request<T>("GET", path, undefined, options);
    },
    post: function <T = any>(
      path: string,
      body?: unknown,
      options?: ApiRequestOptions
    ) {
      return request<T>("POST", path, body, options);
    },
    put: function <T = any>(
      path: string,
      body?: unknown,
      options?: ApiRequestOptions
    ) {
      return request<T>("PUT", path, body, options);
    },
    patch: function <T = any>(
      path: string,
      body?: unknown,
      options?: ApiRequestOptions
    ) {
      return request<T>("PATCH", path, body, options);
    },
    delete: function <T = any>(
      path: string,
      body?: unknown,
      options?: ApiRequestOptions
    ) {
      return request<T>("DELETE", path, body, options);
    },
    abortAll: abortAll,
  };
}

/**
 * Instância global simplificada para chamadas à API:
 *   api.get("/ping")
 *   api.post("/auth/login", { username, password })
 */
export var api: ApiClient = createApiClient();

/**
 * Hook que integra AbortController ao ciclo de vida da rota via useEffect.
 * Sempre que routeKey mudar (ou o componente desmontar), todas as chamadas
 * em andamento feitas pelo cliente retornado são abortadas automaticamente.
 */
export function useApi(routeKey?: string): ApiClient {
  var clientRef = useRef<ApiClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = createApiClient();
  }

  var client = useMemo(function () {
    return clientRef.current as ApiClient;
  }, []);

  useEffect(
    function () {
      return function () {
        client.abortAll();
      };
    },
    [client, routeKey]
  );

  return client;
}
