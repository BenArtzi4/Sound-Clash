// YouTube error codes that mean this video cannot play in this host's player,
// whatever the host does: 100 (removed or private), 101 and 150 (the owner
// refuses playback on other sites, the video does not exist, or it is not
// available in the host's country: a video that plays everywhere else raises
// 150 there). No retry fixes them, so the toast sends the host to Next round
// only and the player offers no Retry playback. 2 and 5 can be a one-off
// player fault, so they keep the retry, as does any code not listed.
export const UNPLAYABLE_CODES: ReadonlySet<number> = new Set([100, 101, 150]);
