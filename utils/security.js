import crypto from "crypto";

// Escape text for safe insertion into HTML (element content or quoted attributes)
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Escape user input so it is matched literally inside a RegExp (prevents ReDoS / pattern injection)
export function escapeRegex(value) {
  return String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Constant-time string comparison for API keys
export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""));
  const bufB = Buffer.from(String(b ?? ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Middleware: require a shared secret header. Fails closed when the env var is not configured.
export function requireApiKey(envName, headerName) {
  return (req, res, next) => {
    const expected = process.env[envName];
    if (!expected) {
      return res.status(503).json({ success: false, error: `Endpoint disabled: ${envName} is not configured` });
    }
    if (!safeEqual(req.headers[headerName], expected)) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }
    next();
  };
}

// Build the CORS origin option from a comma-separated allowlist (empty = same-origin only)
export function parseAllowedOrigins(raw) {
  return String(raw || "")
    .split(",")
    .map(o => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}
