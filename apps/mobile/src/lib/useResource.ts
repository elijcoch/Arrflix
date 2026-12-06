import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { AppState } from 'react-native';
import { ApiError, errorMessage } from './api';

export function useResource<T>(load: (signal: AbortSignal) => Promise<T>, refreshIntervalMs?: number) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useFocusEffect(useCallback(() => {
    let pending: AbortController | undefined;
    let lastAttempt = 0;
    const read = (background = false) => {
      if (pending) return;
      const controller = new AbortController();
      pending = controller;
      lastAttempt = Date.now();
      if (!background) {
        setRefreshing(true);
        setError(undefined);
      }
      void load(controller.signal).then((value) => {
        if (controller.signal.aborted) return;
        setData(value);
        setError(undefined);
      }).catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        const accessDenied = refreshIntervalMs && failure instanceof ApiError && (failure.status === 401 || failure.status === 403);
        if (accessDenied) setData(undefined);
        if (!background || accessDenied) setError(errorMessage(failure));
      }).finally(() => {
        pending = undefined;
        if (!controller.signal.aborted && !background) setRefreshing(false);
      });
    };
    read();
    if (!refreshIntervalMs) return () => pending?.abort();

    const refreshIfDue = () => {
      if (AppState.currentState === 'active' && Date.now() - lastAttempt >= refreshIntervalMs) read(true);
    };
    const timer = setInterval(refreshIfDue, refreshIntervalMs);
    const subscription = AppState.addEventListener('change', refreshIfDue);
    return () => {
      pending?.abort();
      clearInterval(timer);
      subscription.remove();
    };
  }, [load, refreshIntervalMs, revision]));

  return { data, error, refreshing, refresh };
}
