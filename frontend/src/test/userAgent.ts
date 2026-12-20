// Pretend to be another browser in a test: replaces navigator.userAgent and
// returns a function that puts jsdom's own agent back.
export const FIRE_TV_AGENT =
  "Mozilla/5.0 (Linux; Android 9; AFTSS) AppleWebKit/537.36 (KHTML, like Gecko) Silk/138.21.1 like Chrome/138.0.7204.180 Safari/537.36";

export function setUserAgent(ua: string): () => void {
  const own = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
  Object.defineProperty(window.navigator, "userAgent", { configurable: true, get: () => ua });
  return () => {
    if (own) Object.defineProperty(window.navigator, "userAgent", own);
    else Reflect.deleteProperty(window.navigator, "userAgent");
  };
}
