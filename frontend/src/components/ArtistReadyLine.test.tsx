import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ArtistPickStatusView } from "../hooks/useArtistPickStatus";
import { ArtistReadyLine } from "./ArtistReadyLine";

// Test data for the rule: at least 5 artists, 4 levels. The page's tests walk
// every row of the bar; these pin the component's own edges and its CSS.
const READY: ArtistPickStatusView = {
  status: { ready: true, level: 4, levels: 4, minArtists: 5 },
  pending: false,
  failed: false,
  ready: true,
};

function renderLine(count: number, pick: ArtistPickStatusView, namesIn = true) {
  return render(
    <p data-testid="line">
      <ArtistReadyLine count={count} namesIn={namesIn} pick={pick} onRetry={() => undefined} />
    </p>,
  );
}

const lit = () => screen.getByTestId("ready-sign").querySelectorAll('[data-lit="true"]').length;

describe("ArtistReadyLine", () => {
  it("adds the second line below 10 artists only", () => {
    const { rerender } = renderLine(9, READY);
    expect(screen.getByTestId("line")).toHaveTextContent(/^9 artists · Game ready/);
    expect(screen.getByTestId("ready-hint")).toHaveTextContent(
      /^You can add more\. We recommend 10 or more\.$/,
    );
    rerender(
      <p data-testid="line">
        <ArtistReadyLine count={10} namesIn pick={READY} onRetry={() => undefined} />
      </p>,
    );
    expect(screen.getByTestId("line")).toHaveTextContent(/^10 artists · Game ready$/);
    expect(screen.queryByTestId("ready-hint")).not.toBeInTheDocument();
  });

  it("keeps a ready answer that no longer holds off green and below the fourth bar", () => {
    renderLine(6, { ...READY, ready: false, pending: true });
    expect(screen.getByTestId("line")).toHaveTextContent(/^Checking artists…$/);
    expect(screen.getByTestId("ready-sign")).toHaveAttribute("data-ready", "false");
    expect(lit()).toBe(3);
  });

  it("says the check failed even when no answer has come back yet", () => {
    const neverAnswered: ArtistPickStatusView = {
      status: null,
      pending: false,
      failed: true,
      ready: false,
    };
    const { rerender } = renderLine(3, neverAnswered);
    expect(screen.getByTestId("line")).toHaveTextContent(
      /^Could not check artists\.Retry artist check$/,
    );
    expect(screen.getByTestId("ready-sign")).toHaveAttribute("data-ready", "false");
    expect(lit()).toBe(0);
    expect(screen.queryByTestId("ready-hint")).not.toBeInTheDocument();

    // Before the names are in, nothing yet.
    rerender(
      <p data-testid="line">
        <ArtistReadyLine count={0} namesIn={false} pick={neverAnswered} onRetry={() => undefined} />
      </p>,
    );
    expect(screen.getByTestId("line")).toHaveTextContent(/^$/);
  });

  it("says nothing until the names and an answer are in", () => {
    renderLine(0, READY, false);
    expect(screen.getByTestId("line")).toHaveTextContent(/^$/);
    expect(lit()).toBe(0);
  });

  it("moves only opacity, transform and colour, with the site's tokens, and is instant under reduced motion", () => {
    const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
    const own = strip(
      readFileSync(join(import.meta.dirname, "ArtistReadyLine.module.css"), "utf8"),
    );
    const site = strip(readFileSync(join(import.meta.dirname, "..", "styles.css"), "utf8"));

    const tokens = [...own.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]);
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of new Set(tokens)) expect(site).toMatch(new RegExp(`${token}:`));
    // No colour literal, no keyframes: the sound bars' jump is the only one.
    expect(own).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    expect(own).not.toMatch(/@keyframes|animation/);

    const transitioned = [...own.matchAll(/transition\s*:\s*([^;]+);/g)].flatMap((m) =>
      (m[1] ?? "").split(",").map((part) => part.trim().split(/\s+/)[0]),
    );
    expect(new Set(transitioned)).toEqual(new Set(["color", "opacity", "transform", "none"]));

    // The second line enters from below with @starting-style ...
    expect(own).toMatch(
      /@starting-style\s*\{\s*\.hint\s*\{\s*opacity:\s*0;\s*transform:\s*translateY\(4px\);/,
    );
    // ... and has no delay left under reduced motion.
    expect(own).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.hint\s*\{\s*transition:\s*none;/,
    );
  });
});
