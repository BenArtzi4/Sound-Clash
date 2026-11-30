import { useEffect, useRef, useState } from "react";
import { fetchArtistPickStatus } from "../lib/artists";
import type { ArtistPickStatus } from "../lib/types";

const ASK_AFTER_MS = 150;

export interface ArtistPickStatusView {
  status: ArtistPickStatus | null;
  pending: boolean;
  failed: boolean;
  ready: boolean;
}

interface Request {
  setId: string;
  immediate: boolean;
}

interface State {
  setId: string | null;
  status: ArtistPickStatus | null;
  request: Request | null;
  failed: boolean;
  seen: boolean;
}

const START: State = { setId: null, status: null, request: null, failed: false, seen: false };

function stateFor(prev: State, setId: string | null): State {
  if (setId === null) return { ...prev, setId, request: null, failed: false };
  return { ...prev, setId, request: { setId, immediate: !prev.seen }, failed: false, seen: true };
}

// The first artist status asks immediately. Changes are debounced, and the
// last answer remains available for the progress bars while a new check runs.
export function useArtistPickStatus(
  keys: readonly string[] | null,
): ArtistPickStatusView & { retry: () => void } {
  const setId = keys === null ? null : JSON.stringify([...new Set(keys)].sort());
  const [stored, setStored] = useState<State>(() => stateFor(START, setId));
  let state = stored;
  if (stored.setId !== setId) {
    // Show the new choice as pending in the same render that shows its ticks.
    state = stateFor(stored, setId);
    setStored(state);
  }
  const { request } = state;

  // StrictMode's second effect run can reuse the same request.
  const inFlight = useRef<{ request: Request; answer: Promise<ArtistPickStatus> } | null>(null);
  useEffect(() => {
    if (request === null) return;
    let live = true;
    const ask = () => {
      if (inFlight.current?.request !== request) {
        const answer = fetchArtistPickStatus(JSON.parse(request.setId) as string[]);
        inFlight.current = { request, answer };
        const clear = () => {
          if (inFlight.current?.request === request) inFlight.current = null;
        };
        void answer.then(clear, clear);
      }
      void inFlight.current.answer.then(
        (status) => {
          if (live) {
            setStored((s) => (s.request === request ? { ...s, status, request: null } : s));
          }
        },
        () => {
          if (live) {
            setStored((s) => (s.request === request ? { ...s, request: null, failed: true } : s));
          }
        },
      );
    };
    const timer = request.immediate ? undefined : setTimeout(ask, ASK_AFTER_MS);
    if (request.immediate) ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [request]);

  function retry() {
    setStored((s) =>
      s.setId === null || s.request
        ? s
        : {
            ...s,
            request: { setId: s.setId, immediate: true },
            failed: false,
          },
    );
  }

  const status = setId === null ? null : state.status;
  const pending = request !== null;
  const { failed } = state;
  return { status, pending, failed, ready: !pending && !failed && status?.ready === true, retry };
}
