import { useId, useMemo, useState, type ChangeEvent } from "react";
import type { SetlistPanelState } from "../hooks/useSetlistCheck";
import { countSongLines, detectLinks } from "../lib/setlistText";
import { describeMix, type MixTone } from "../lib/songPool";
import type { SetlistCheckResponse, SetlistMissReason } from "../lib/types";
import { CheckIcon, CloseIcon } from "./icons";
import { SetlistHelp } from "./SetlistHelp";
import styles from "./SetlistPanel.module.css";

interface Props {
  value: SetlistPanelState;
  onEdit: (text: string) => void;
  onCheck: () => void;
  focusInput?: boolean;
}

function focusTextarea(input: HTMLTextAreaElement | null) {
  input?.focus();
}

const REASONS: Record<SetlistMissReason, string> = {
  not_in_catalog: "Not in the game yet",
  several_songs_share_this_name: "More than one song has this name. Add the artist.",
};

const TONE_CLASS: Record<MixTone, string | undefined> = {
  ok: undefined,
  small: styles.poolSmall,
  empty: styles.poolEmpty,
};

function count(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

export function SetlistPanel({ value, onEdit, onCheck, focusInput }: Props) {
  const inputId = useId();
  const songLines = useMemo(() => countSongLines(value.text), [value.text]);
  const links = useMemo(() => detectLinks(value.text), [value.text]);
  const linksPasted = links !== null || value.linksOnly === true;
  const [helpOpen, setHelpOpen] = useState(linksPasted);
  const [linksOnly, setLinksOnly] = useState(value.linksOnly);
  if (linksOnly !== value.linksOnly) {
    setLinksOnly(value.linksOnly);
    if (value.linksOnly) setHelpOpen(true);
  }

  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const text = e.target.value;
    if (links === null && detectLinks(text) !== null) setHelpOpen(true);
    onEdit(text);
  }

  const canCheck = !value.checking && value.check === null && songLines > 0;

  return (
    <div className={styles.panel}>
      <div className={styles.box}>
        <label htmlFor={inputId} className={styles.label}>
          Paste a list of songs
        </label>
        <textarea
          ref={focusInput ? focusTextarea : undefined}
          id={inputId}
          className={styles.input}
          value={value.text}
          onChange={handleChange}
          placeholder="One per line: Artist - Song. A film or an artist alone works too."
          rows={7}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          data-testid="setlist-input"
        />
        {songLines > 0 && value.check === null ? (
          <p className={styles.found} data-testid="setlist-found">
            Read {count(songLines, "line", "lines")}
          </p>
        ) : null}
        <button
          type="button"
          className={`btn ${styles.check}`}
          disabled={!canCheck}
          onClick={onCheck}
          data-testid="setlist-check"
        >
          {value.checking ? (
            <>
              <span className={styles.spinner} aria-hidden="true" />
              Checking your list…
            </>
          ) : (
            "Check my list"
          )}
        </button>
        <SetlistHelp
          open={helpOpen}
          onToggle={() => setHelpOpen((open) => !open)}
          linksPasted={linksPasted}
        />
      </div>
      {value.check ? <SetlistResult check={value.check} /> : null}
    </div>
  );
}

// What the check found. An edit clears the check and unmounts this card, so
// the "Show" list starts closed again for the next answer.
function SetlistResult({ check }: { check: SetlistCheckResponse }) {
  const [showMissing, setShowMissing] = useState(false);
  const missingId = useId();
  const cannotPlay = check.not_found.length;
  const pool = describeMix(check.pool_size, "game");

  return (
    <div className={styles.result} data-testid="setlist-result">
      <p className={styles.resultTitle}>Your list: {count(check.lines_total, "line", "lines")}</p>
      <ul className={styles.counts}>
        <li className={styles.count}>
          <CheckIcon className={styles.readyIcon} />
          <span>
            {count(check.list_songs, "distinct song", "distinct songs")} matched from your list
          </span>
        </li>
        {cannotPlay > 0 ? (
          <li className={styles.count}>
            <CloseIcon className={styles.cannotIcon} />
            <span>{count(cannotPlay, "unmatched line", "unmatched lines")}</span>
            <button
              type="button"
              className={styles.show}
              aria-expanded={showMissing}
              aria-controls={showMissing ? missingId : undefined}
              onClick={() => setShowMissing((shown) => !shown)}
            >
              {showMissing ? "Hide" : "Show"}
            </button>
          </li>
        ) : null}
      </ul>
      {showMissing && cannotPlay > 0 ? (
        <ul id={missingId} className={styles.missing} data-testid="setlist-missing">
          {check.not_found.map((miss, i) => (
            <li key={i} className={styles.miss}>
              <span className={styles.missLine}>{miss.line}</span>
              <span className={styles.missReason}>{REASONS[miss.reason]}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {check.same_artist_songs > 0 ? (
        <p className={styles.more}>
          + {count(check.same_artist_songs, "extra song", "extra songs")} by the same artists,
          played after your list
        </p>
      ) : null}
      <p className={`${styles.pool} ${TONE_CLASS[pool.tone] ?? ""}`} data-tone={pool.tone}>
        {pool.text}
      </p>
    </div>
  );
}
