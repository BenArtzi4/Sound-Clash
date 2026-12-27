import { beforeEach, describe, expect, it, vi } from "vitest";

const TRACE = (loc: string) =>
  `fl=1f1\nh=www.soundclash.org\nip=203.0.113.7\nts=1766850000.1\ncolo=FRA\nloc=${loc}\ntls=TLSv1.3\n`;

const fetchMock = vi.fn();

async function load() {
  vi.resetModules();
  return import("./hostCountry");
}

function answer(body: string, status = 200) {
  fetchMock.mockResolvedValueOnce(new Response(body, { status }));
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("hostCountry", () => {
  it("reads the two letters and nothing else, once", async () => {
    const { hostCountry, loadHostCountry } = await load();
    expect(hostCountry()).toBeNull();
    answer(TRACE("DE"));
    const both = await Promise.all([loadHostCountry(), loadHostCountry()]);
    expect(both).toEqual(["DE", "DE"]);
    expect(await loadHostCountry()).toBe("DE");
    expect(hostCountry()).toBe("DE");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/cdn-cgi/trace");
  });

  it.each([
    ["an unknown country", TRACE("XX"), 200],
    ["Tor", TRACE("T1"), 200],
    ["the app's own page (no Cloudflare)", "<!doctype html><html></html>", 200],
    ["an error answer", TRACE("DE"), 500],
  ])("is null for %s, and asks again next time", async (_name, body, status) => {
    const { hostCountry, loadHostCountry } = await load();
    answer(body, status);
    expect(await loadHostCountry()).toBeNull();
    expect(hostCountry()).toBeNull();
    answer(TRACE("FR"));
    expect(await loadHostCountry()).toBe("FR");
  });

  it("does not reject when the request fails", async () => {
    const { loadHostCountry } = await load();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await loadHostCountry()).toBeNull();
  });
});
