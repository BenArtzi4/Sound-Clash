// The Pick artists tab's ready sign: artist_pick_status (migration 062) for the
// artists the host has ticked, asked direct from the browser through
// lib/artists.ts.
//
// - null keys: idle, no call. The page passes null until the tab has been open
//   once.
// - The first keys ask at once (usually none: the answer still carries
//   minArtists). Every later change asks 150 ms after the last change.
// - Keys are compared as a set: a new array with the same members, in any
//   order, is not a change.
// - pending: from a change until the answer to the newest question, the wait
//   included. status: the newest answer, kept while pending and after a
//   failure. failed: the newest question failed; the next change asks again.
// - Each question belongs to the effect run that asked it. A change of the
//   keys or an unmount ends that run, so an answer to an older question is
//   dropped and nothing is set after unmount.
// - fresh: the newest answer holds for the current keys: the same set, or a
//   ready answer and a set that still holds every answered key (adding artists
//   never makes a ready choice smaller). Coming back to the answered set
//   cancels the waiting question.
// - No answers are remembered per key set. A stale answer is safe anyway:
//   POST /games checks the choice again on the server.

import { useEffect, useRef, useState } from "react";
import { fetchArtistPickStatus } from "../lib/artists";
import type { ArtistPickStatus } from "../lib/types";

const ASK_AFTER_MS = 150;

export interface ArtistPickStatusView {
  status: ArtistPickStatus | null;
  pending: boolean;
  failed: boolean;
  fresh: boolean;
}

interface Answered {
  setId: string;
  keys: ReadonlySet<string>;
  status: ArtistPickStatus;
}

interface State {
  setId: string | null; // the key set this state is for; null = idle
  answered: Answered | null; // the newest answer
  pending: boolean;
  failed: boolean;
  seen: boolean; // keys were passed before, so a change waits before it asks
  atOnce: boolean; // the first question: ask without waiting
}

const START: State = {
  setId: null,
  answered: null,
  pending: false,
  failed: false,
  seen: false,
  atOnce: false,
};

const IDLE: ArtistPickStatusView = { status: null, pending: false, failed: false, fresh: false };

// One id per set of keys, whatever the order and repeats. Also the keys the
// question sends (JSON.parse gives them back, sorted).
function keySetId(keys: readonly string[]): string {
  return JSON.stringify([...new Set(keys)].sort());
}

function stateFor(prev: State, setId: string | null): State {
  if (setId === null) return { ...prev, setId, pending: false, failed: false, atOnce: false };
  // Back to the answered set: nothing to ask.
  const back = prev.answered?.setId === setId;
  return {
    ...prev,
    setId,
    pending: !back,
    failed: false,
    seen: true,
    atOnce: !back && !prev.seen,
  };
}

function holdsFor(answered: Answered, setId: string, keys: readonly string[]): boolean {
  if (answered.setId === setId) return true;
  if (!answered.status.ready) return false;
  const current = new Set(keys);
  for (const key of answered.keys) if (!current.has(key)) return false;
  return true;
}

export function useArtistPickStatus(keys: readonly string[] | null): ArtistPickStatusView {
  const setId = keys === null ? null : keySetId(keys);
  const [stored, setStored] = useState<State>(() => stateFor(START, setId));
  let state = stored;
  if (stored.setId !== setId) {
    // A new key set is taken in during render, so the render that shows the
    // new keys already shows them as pending.
    state = stateFor(stored, setId);
    setStored(state);
  }
  const { pending, atOnce } = state;

  // The question in flight, so StrictMode's second run of the mount effect
  // waits for the same answer instead of asking twice.
  const inFlight = useRef<{ setId: string; answer: Promise<ArtistPickStatus> } | null>(null);

  useEffect(() => {
    if (setId === null || !pending) return;
    let live = true;
    const ask = () => {
      let answer = inFlight.current?.setId === setId ? inFlight.current.answer : null;
      if (!answer) {
        const started = fetchArtistPickStatus(JSON.parse(setId) as string[]);
        inFlight.current = { setId, answer: started };
        const settle = () => {
          if (inFlight.current?.answer === started) inFlight.current = null;
        };
        void started.then(settle, settle);
        answer = started;
      }
      void answer.then(
        (status) => {
          if (!live) return;
          const answered: Answered = {
            setId,
            keys: new Set(JSON.parse(setId) as string[]),
            status,
          };
          setStored((s) =>
            s.setId === setId ? { ...s, answered, pending: false, failed: false } : s,
          );
        },
        () => {
          if (!live) return;
          setStored((s) => (s.setId === setId ? { ...s, pending: false, failed: true } : s));
        },
      );
    };
    if (atOnce) {
      ask();
      return () => {
        live = false;
      };
    }
    const timer = setTimeout(ask, ASK_AFTER_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [setId, pending, atOnce]);

  if (keys === null || setId === null) return IDLE;
  const { answered } = state;
  return {
    status: answered?.status ?? null,
    pending: state.pending,
    failed: state.failed,
    fresh: answered !== null && holdsFor(answered, setId, keys),
  };
}
