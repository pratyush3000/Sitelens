import jwt from "jsonwebtoken";

const MIN_SECRET_LENGTH = 32;

// Read the JWT secret at call time. There is no fallback: a missing or weak secret is a startup error.
export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET is not set. Refusing to sign or verify tokens.");
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters long.`);
  }
  return secret;
}

// Called once at startup so the app fails fast instead of on the first login
export function assertJwtSecret() {
  getJwtSecret();
}

// Generate JWT token
export function generateToken(userId) {
  return jwt.sign({ userId }, getJwtSecret(), { expiresIn: "7d", algorithm: "HS256" });
}

function verifyToken(token, res, req, next) {
  jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] }, (err, decoded) => {
    if (err || !decoded?.userId) {
      return res.status(403).json({ success: false, message: "Invalid or expired token" });
    }
    req.userId = decoded.userId;
    next();
  });
}

// Verify JWT token middleware
export function authenticateToken(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({ success: false, message: "Access token required" });
  }

  verifyToken(token, res, req, next);
}

// Optional: verify token from cookie (for web)
export function authenticateTokenCookie(req, res, next) {
  const token = req.cookies?.token || req.headers["authorization"]?.split(" ")[1];

  if (!token) {
    return res.status(401).json({ success: false, message: "Access token required" });
  }

  verifyToken(token, res, req, next);
}
