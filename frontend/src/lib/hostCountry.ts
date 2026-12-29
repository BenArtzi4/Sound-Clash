// The host's country as two letters ("DE"), or null when it is not known.
//
// Cloudflare answers /cdn-cgi/trace on our own domain with a few "key=value"
// lines about the request. One of them is the visitor's IP address, so only
// `loc` is read here: never keep, send or log the rest of the answer.
//
// Used to not draw songs whose YouTube video is blocked there (migration 067).
// Nothing waits for it and nothing depends on it: with no Cloudflare in front
// (local, e2e), offline or behind Tor the country stays null and every song
// can be drawn, as before.
let country: string | null = null;
let inflight: Promise<string | null> | null = null;

/** Read the country once per page load. A failure is not kept: the next call
 * tries again. Never rejects. */
export function loadHostCountry(): Promise<string | null> {
  if (country) return Promise.resolve(country);
  inflight ??= (async () => {
    try {
      const response = await fetch("/cdn-cgi/trace");
      if (!response.ok) return null;
      const loc = /^loc=([A-Z]{2})$/m.exec(await response.text())?.[1];
      // "XX" is Cloudflare's "unknown" (Tor is "T1", which does not match).
      country = loc && loc !== "XX" ? loc : null;
      return country;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** The country if loadHostCountry() already has it, else null. */
export function hostCountry(): string | null {
  return country;
}
