import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StrictMode, type ComponentType, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { ReadySign } from "./ReadySign";

const sign = () => screen.getByTestId("ready-sign");
const bars = () => Array.from(sign().children);
const lit = () => bars().map((bar) => bar.getAttribute("data-lit"));

// StrictMode mounts, unmounts and re-mounts every effect and renders twice,
// the way the app's dev build does; the jump must behave the same in both.
const wrappers: [string, ComponentType<{ children: ReactNode }> | undefined][] = [
  ["plain", undefined],
  ["StrictMode", StrictMode],
];

describe("ReadySign", () => {
  it("lights as many bars as the level", () => {
    const { rerender } = render(<ReadySign level={0} levels={4} ready={false} />);
    expect(bars()).toHaveLength(4);
    expect(lit()).toEqual(["false", "false", "false", "false"]);

    rerender(<ReadySign level={1} levels={4} ready={false} />);
    expect(lit()).toEqual(["true", "false", "false", "false"]);
    rerender(<ReadySign level={2} levels={4} ready={false} />);
    expect(lit()).toEqual(["true", "true", "false", "false"]);
    rerender(<ReadySign level={3} levels={4} ready={false} />);
    expect(lit()).toEqual(["true", "true", "true", "false"]);
    rerender(<ReadySign level={4} levels={4} ready={false} />);
    expect(lit()).toEqual(["true", "true", "true", "true"]);

    // Other scales round to the nearest of the four bars.
    rerender(<ReadySign level={2} levels={8} ready={false} />);
    expect(lit()).toEqual(["true", "false", "false", "false"]);
    rerender(<ReadySign level={5} levels={8} ready={false} />);
    expect(lit()).toEqual(["true", "true", "true", "false"]);

    // A bad input never lights more than four bars, or fewer than none.
    rerender(<ReadySign level={9} levels={4} ready={false} />);
    expect(lit()).toEqual(["true", "true", "true", "true"]);
    rerender(<ReadySign level={-2} levels={4} ready={false} />);
    expect(lit()).toEqual(["false", "false", "false", "false"]);
    rerender(<ReadySign level={2} levels={0} ready={false} />);
    expect(lit()).toEqual(["false", "false", "false", "false"]);
    rerender(<ReadySign level={Number.NaN} levels={4} ready={false} />);
    expect(lit()).toEqual(["false", "false", "false", "false"]);

    // The level is never written into the markup: no number, no title.
    expect(sign().getAttributeNames().sort()).toEqual([
      "aria-hidden",
      "class",
      "data-ready",
      "data-testid",
    ]);
    for (const bar of bars()) expect(bar.getAttributeNames().sort()).toEqual(["class", "data-lit"]);
  });

  it("marks every bar ready when ready", () => {
    const { rerender } = render(<ReadySign level={3} levels={4} ready={false} />);
    expect(sign()).toHaveAttribute("data-ready", "false");

    rerender(<ReadySign level={4} levels={4} ready={true} />);
    expect(sign()).toHaveAttribute("data-ready", "true");
    expect(lit()).toEqual(["true", "true", "true", "true"]);
  });

  it.each(wrappers)(
    "jumps only when ready turns true after the first render (%s)",
    (_name, wrapper) => {
      // Already ready on the first render: no jump.
      const first = render(<ReadySign level={4} levels={4} ready={true} />, { wrapper });
      expect(sign().className).not.toMatch(/_jump_/);
      first.rerender(<ReadySign level={4} levels={4} ready={true} />);
      expect(sign().className).not.toMatch(/_jump_/);
      first.unmount();

      const { rerender } = render(<ReadySign level={2} levels={4} ready={false} />, { wrapper });
      expect(sign().className).not.toMatch(/_jump_/);
      rerender(<ReadySign level={3} levels={4} ready={false} />);
      expect(sign().className).not.toMatch(/_jump_/);

      // false -> true: the jump starts.
      rerender(<ReadySign level={4} levels={4} ready={true} />);
      expect(sign().className).toMatch(/_jump_/);

      // Re-renders while ready stays true keep the same nodes and the same
      // class, so the running animation is not restarted.
      const nodes = bars();
      const className = sign().className;
      rerender(<ReadySign level={4} levels={4} ready={true} />);
      bars().forEach((bar, i) => expect(bar).toBe(nodes[i]));
      expect(sign().className).toBe(className);

      // true -> false: no jump.
      rerender(<ReadySign level={3} levels={4} ready={false} />);
      expect(sign().className).not.toMatch(/_jump_/);

      // false -> true again: it jumps again.
      rerender(<ReadySign level={4} levels={4} ready={true} />);
      expect(sign().className).toMatch(/_jump_/);
    },
  );

  it("is hidden from screen readers", () => {
    const { container } = render(<ReadySign level={2} levels={4} ready={false} />);
    expect(sign()).toHaveAttribute("aria-hidden", "true");
    expect(sign().textContent).toBe("");
    expect(container.querySelector("[role], [tabindex], [aria-label], [title]")).toBeNull();
  });

  it("moves only colours and transform, with the site's tokens, and stops under reduced motion", () => {
    const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
    const own = strip(readFileSync(join(import.meta.dirname, "ReadySign.module.css"), "utf8"));
    const site = strip(readFileSync(join(import.meta.dirname, "..", "styles.css"), "utf8"));

    // Every token the sign uses exists on the site.
    const tokens = [...own.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]);
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of new Set(tokens)) expect(site).toMatch(new RegExp(`${token}:`));

    // One keyframe animation, and it changes only transform.
    const keyframes = [...own.matchAll(/@keyframes\s+[\w-]+\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
    expect(keyframes).toHaveLength(1);
    const props = [...(keyframes[0]?.[1] ?? "").matchAll(/([\w-]+)\s*:/g)].map((m) => m[1]);
    expect(new Set(props)).toEqual(new Set(["transform"]));

    // Transitions change only colours.
    for (const m of own.matchAll(/transition\s*:\s*([^;]+);/g)) {
      expect(m[1]).toMatch(/^background-color var\(--dur-state\) var\(--ease-move\)$/);
    }

    // The site's reduced-motion rule cuts both the jump and its stagger.
    const reduced = site.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
    expect(reduced?.[1]).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{/);
    expect(reduced?.[1]).toMatch(/animation-duration:\s*0\.01ms !important/);
    expect(reduced?.[1]).toMatch(/animation-delay:\s*0s !important/);
    expect(reduced?.[1]).toMatch(/transition-duration:\s*0\.01ms !important/);
  });
});
