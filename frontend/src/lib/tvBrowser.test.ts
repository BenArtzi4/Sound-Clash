import { afterEach, describe, expect, it } from "vitest";
import { isTvBrowser } from "./tvBrowser";

// Real user agents. The first block came from production song starts
// (Tempo game.song_start, 20 Nov to 20 Dec 2026) or from the TV makers' own
// developer docs; the second block must never be flagged, because a false
// positive would nag the phones and laptops most hosts use.
const TV_AGENTS: ReadonlyArray<[string, string]> = [
  [
    "Fire TV Stick (Silk, production)",
    "Mozilla/5.0 (Linux; Android 9; AFTSS) AppleWebKit/537.36 (KHTML, like Gecko) Silk/138.21.1 like Chrome/138.0.7204.180 Safari/537.36",
  ],
  [
    "Fire TV Stick 4K (Silk)",
    "Mozilla/5.0 (Linux; Android 7.1.2; AFTMM Build/NS6265; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/70.0.3538.110 Mobile Safari/537.36",
  ],
  [
    "Fire TV Cube",
    "Mozilla/5.0 (Linux; Android 9; AFTR) AppleWebKit/537.36 (KHTML, like Gecko) Silk/120.3.1 like Chrome/120.0.6099.230 Safari/537.36",
  ],
  [
    "LG NetCast (production)",
    "Mozilla/5.0 (Unknown; Linux armv7l) AppleWebKit/537.1+ (KHTML, like Gecko) Safari/537.1+ LG Browser/6.00.00(+mouse+3D+SCREEN+TUNER; LGE; 42LM6700-UA; 04.20.20; 0x00000001;); LG NetCast.TV-2012 0",
  ],
  [
    "LG webOS",
    "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 WebAppManager",
  ],
  [
    "LG webOS (lower-case spelling)",
    "Mozilla/5.0 (webOS; Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.128 Safari/537.36",
  ],
  [
    "Samsung Tizen (production)",
    "Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36",
  ],
  [
    "Samsung Tizen, no SMART-TV token",
    "Mozilla/5.0 (Linux; Tizen 2.3) AppleWebKit/538.1 (KHTML, like Gecko)Version/2.3 TV Safari/538.1",
  ],
  [
    "Android TV WebView, 'Smart TV' model (production)",
    "Mozilla/5.0 (Linux; Android 11; Smart TV Build/RP1A.200622.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.50 Mobile Safari/537.36",
  ],
  [
    "Samsung Orsay (SmartTV)",
    "Mozilla/5.0 (SmartHub; SMART-TV; U; Linux/SmartTV; Maple2012) AppleWebKit/534.7 (KHTML, like Gecko) SmartTV Safari/534.7",
  ],
  [
    "HbbTV set",
    "Mozilla/5.0 (Linux; U; Android 4.2.2; he-il; SmartTV Build/JDQ39) HbbTV/1.2.1 (; Philips; ; ; ; ) CE-HTML/1.0 NETTV/4.4.1",
  ],
  [
    "Sony BRAVIA (Android TV)",
    "Mozilla/5.0 (Linux; Android 10; BRAVIA 4K VH2 Build/QTG3.200305.006.S292; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.5845.163 Mobile Safari/537.36",
  ],
  [
    "NVIDIA Shield (Android TV)",
    "Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36",
  ],
  [
    "AndroidTV token",
    "Mozilla/5.0 (Linux; Android 9; AndroidTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.104 Safari/537.36",
  ],
  [
    "Google TV",
    "Mozilla/5.0 (Linux; Android 12; GoogleTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36",
  ],
  [
    "Chromecast (CrKey)",
    "Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/72.0.3626.121 Safari/537.36 CrKey/1.42.183786",
  ],
  ["Roku", "Roku/DVP-9.10 (519.10E04111A)"],
  [
    "Hisense VIDAA",
    "Mozilla/5.0 (Linux; Andr0id 9; HE55A7100EUWTS) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 VIDAA/6.0(Hisense;SmartTV;55A7100F;MTK9602/V0000.06.12A.N0616;UHD;HU55A7100F;)",
  ],
  [
    "Panasonic Viera",
    "Mozilla/5.0 (X11; FreeBSD; U; Viera; de-DE) AppleWebKit/537.11 (KHTML, like Gecko) Viera/3.10.0 Chrome/23.0.1271.97 Safari/537.11",
  ],
];

const NOT_TV_AGENTS: ReadonlyArray<[string, string]> = [
  [
    "iPhone Safari",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  ],
  [
    "iPhone Chrome",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  ],
  [
    "iPad (desktop mode, reads as a Mac)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  ],
  [
    "Pixel Chrome",
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  ],
  [
    "Samsung Galaxy, Samsung Internet",
    "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
  ],
  [
    "Galaxy Tab",
    "Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  ],
  [
    "Fire tablet (Silk, not a TV)",
    "Mozilla/5.0 (Linux; Android 11; KFTRWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/128.4.1 like Chrome/128.0.6613.187 Safari/537.36",
  ],
  [
    "Android in-app WebView",
    "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36",
  ],
  [
    "Mac Chrome",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  [
    "Mac Firefox",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
  ],
  [
    "Windows Edge",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  ],
  [
    "Windows Firefox",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  ],
  [
    "ChromeOS",
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  [
    "Linux desktop Chrome",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  [
    "Playwright headless Chromium",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/149.0.7512.0 Safari/537.36",
  ],
  [
    "Playwright WebKit",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  ],
  ["empty string", ""],
];

describe("isTvBrowser", () => {
  it.each(TV_AGENTS)("flags %s", (_name, ua) => {
    expect(isTvBrowser(ua)).toBe(true);
  });

  it.each(NOT_TV_AGENTS)("does not flag %s", (_name, ua) => {
    expect(isTvBrowser(ua)).toBe(false);
  });

  describe("default argument", () => {
    const original = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
    afterEach(() => {
      if (original) Object.defineProperty(window.navigator, "userAgent", original);
      else Reflect.deleteProperty(window.navigator, "userAgent");
    });

    it("reads navigator.userAgent when no agent is given", () => {
      Object.defineProperty(window.navigator, "userAgent", {
        configurable: true,
        get: () => TV_AGENTS[0]![1],
      });
      expect(isTvBrowser()).toBe(true);
    });

    it("is false for jsdom's own agent", () => {
      expect(isTvBrowser()).toBe(false);
    });
  });
});
