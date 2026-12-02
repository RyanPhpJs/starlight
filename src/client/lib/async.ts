import { useState, useEffect, useCallback, useRef } from 'react';

export type AsyncStatus = 'initial' | 'pending' | 'fulfilled' | 'rejected';

export interface AsyncContext {
  signal: AbortSignal;
}

export interface UseAsyncOptions<
  TData,
  TArgs extends unknown[] = [],
  TError = Error,
> {
  promiseFn?: (context: AsyncContext) => Promise<TData>;
  deferFn?: (...args: [...TArgs, AsyncContext]) => Promise<TData>;
  initialValue?: TData;
  onResolve?: (data: TData) => void;
  onReject?: (error: TError) => void;
  watch?: unknown | unknown[];
}

interface AsyncState<TData, TError> {
  status: AsyncStatus;
  data: TData | undefined;
  error: TError | undefined;
}

export interface UseAsyncReturn<
  TData,
  TArgs extends unknown[] = [],
  TError = Error,
> {
  data: TData | undefined;
  error: TError | undefined;
  status: AsyncStatus;
  isInitial: boolean;
  isPending: boolean;
  isLoading: boolean;
  isFulfilled: boolean;
  isRejected: boolean;
  isSettled: boolean;
  run: (...args: TArgs) => Promise<TData | undefined>;
  reload: () => Promise<TData | undefined>;
  cancel: () => void;
  setData: (data: TData | ((prev: TData | undefined) => TData)) => void;
}

export function useAsync<
  TData = unknown,
  TArgs extends unknown[] = [],
  TError = Error,
>(
  options: UseAsyncOptions<TData, TArgs, TError> = {}
): UseAsyncReturn<TData, TArgs, TError> {
  const { promiseFn, deferFn, initialValue, onResolve, onReject, watch = [] } =
    options;

  const [state, setState] = useState<AsyncState<TData, TError>>({
    status: initialValue !== undefined ? 'fulfilled' : 'initial',
    data: initialValue,
    error: undefined,
  });

  const abortControllerRef = useRef<AbortController | null>(null);
  const callbacksRef = useRef({ promiseFn, deferFn, onResolve, onReject });
  callbacksRef.current = { promiseFn, deferFn, onResolve, onReject };

  const cancel = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  const execute = useCallback(
    async <TExecArgs extends unknown[]>(
      fn: ((...args: [...TExecArgs, AsyncContext]) => Promise<TData>) | undefined,
      ...args: TExecArgs
    ): Promise<TData | undefined> => {
      if (!fn) return undefined;

      cancel();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setState((prev) => ({
        ...prev,
        status: 'pending',
        error: undefined,
      }));

      try {
        const data = await fn(...args, { signal: controller.signal });
        if (controller.signal.aborted) return undefined;

        setState({ status: 'fulfilled', data, error: undefined });
        callbacksRef.current.onResolve?.(data);
        return data;
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return undefined;
        }

        const error = err as TError;
        setState((prev) => ({ ...prev, status: 'rejected', error }));
        callbacksRef.current.onReject?.(error);
        return undefined;
      }
    },
    [cancel]
  );

  const run = useCallback(
    (...args: TArgs) => execute(callbacksRef.current.deferFn, ...args),
    [execute]
  );

  const reload = useCallback(
    () => execute(callbacksRef.current.promiseFn),
    [execute]
  );

  const setData = useCallback(
    (data: TData | ((prev: TData | undefined) => TData)) => {
      setState((prev) => ({
        ...prev,
        status: 'fulfilled',
        data:
          typeof data === 'function'
            ? (data as (prev: TData | undefined) => TData)(prev.data)
            : data,
      }));
    },
    []
  );

  const watchDeps = Array.isArray(watch) ? watch : [watch];

  useEffect(() => {
    if (callbacksRef.current.promiseFn) {
      reload();
    }
    return cancel;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload, cancel, ...watchDeps]);

  const { status, data, error } = state;

  return {
    data,
    error,
    status,
    isInitial: status === 'initial',
    isPending: status === 'pending',
    isLoading: status === 'pending',
    isFulfilled: status === 'fulfilled',
    isRejected: status === 'rejected',
    isSettled: status === 'fulfilled' || status === 'rejected',
    run,
    reload,
    cancel,
    setData,
  };
}