import { useLayoutEffect, useRef, useState } from "react";
import { useToast } from "../context/useToast";
import { ApiError, checkSetlist } from "../lib/api";
import type { SetlistCheckResponse } from "../lib/types";

export interface SetlistPanelState {
  text: string;
  check: SetlistCheckResponse | null;
  checking: boolean;
  linksOnly?: true;
}

const EMPTY: SetlistPanelState = { text: "", check: null, checking: false };

// The setup page owns the request so switching tabs can unmount the panel.
export function useSetlistCheck(initial: SetlistPanelState = EMPTY) {
  const [value, setValue] = useState(initial);
  const active = useRef<symbol | null>(null);
  const { toast } = useToast();

  useLayoutEffect(
    () => () => {
      active.current = null;
    },
    [],
  );

  function edit(text: string) {
    active.current = null;
    setValue({ text, check: null, checking: false });
  }

  async function check(showError = true) {
    if (active.current) return;
    const { text } = value;
    const request = Symbol();
    active.current = request;
    setValue({ text, check: null, checking: true });
    try {
      const answer = await checkSetlist(text);
      if (active.current !== request) return;
      setValue({ text, check: answer, checking: false });
    } catch (err) {
      if (active.current !== request) return;
      const linksOnly = err instanceof ApiError && err.code === "setlist_links_only";
      setValue({ text, check: null, checking: false, ...(linksOnly && { linksOnly: true }) });
      if (showError) {
        toast(err instanceof Error ? err.message : "Failed to check your list", {
          variant: "error",
        });
      }
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  return { value, edit, check };
}
