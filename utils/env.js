// Side-effect-free helpers for reading environment variables (safe to import from tests).

// Whole number within [min, max], otherwise the fallback (so "0" stays 0, and typos do not schedule nonsense)
export function intInRange(raw, min, max, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
