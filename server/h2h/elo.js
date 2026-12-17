export const K_FACTOR = 32;

/** Chess-style Elo. scoreA is 1 (A won), 0.5 (draw) or 0 (A lost). Returns the new ratings. */
export function eloUpdate(ratingA, ratingB, scoreA, k = K_FACTOR) {
  const expectedA = 1 / (1 + 10 ** ((ratingB - ratingA) / 400));
  const delta = k * (scoreA - expectedA);
  return [ratingA + delta, ratingB - delta];
}
