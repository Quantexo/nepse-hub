const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const crypto = require("crypto");

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function timingSafeEqualHex(a, b) {
  if (!a || !b || typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function getClientIp(req) {
  if (req && req.ip) return String(req.ip).trim();
  const xff = req?.headers?.["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return String(req?.socket?.remoteAddress || "unknown").trim();
}

async function consumeRateLimit(supabase, { key, maxAttempts, windowMs }) {
  const now = new Date();
  const nowIso = now.toISOString();

  const { data: existing, error: fetchErr } = await supabase
    .from("auth_rate_limits")
    .select("rate_key, attempts, window_start, blocked_until")
    .eq("rate_key", key)
    .maybeSingle();

  if (fetchErr) throw fetchErr;

  if (!existing) {
    const { error: insErr } = await supabase.from("auth_rate_limits").insert([
      {
        rate_key: key,
        attempts: 1,
        window_start: nowIso,
        blocked_until: null,
        updated_at: nowIso,
      },
    ]);
    if (insErr) throw insErr;
    return { allowed: true, remaining: Math.max(0, maxAttempts - 1) };
  }

  if (existing.blocked_until) {
    const blockedUntil = new Date(existing.blocked_until);
    if (blockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((blockedUntil - now) / 1000)),
      };
    }
  }

  const windowStart = new Date(existing.window_start);
  if (isNaN(windowStart.getTime()) || now.getTime() - windowStart.getTime() >= windowMs) {
    const { error: resetErr } = await supabase
      .from("auth_rate_limits")
      .update({
        attempts: 1,
        window_start: nowIso,
        blocked_until: null,
        updated_at: nowIso,
      })
      .eq("rate_key", key);
    if (resetErr) throw resetErr;
    return { allowed: true, remaining: Math.max(0, maxAttempts - 1) };
  }

  const nextAttempts = (existing.attempts || 0) + 1;
  if (nextAttempts > maxAttempts) {
    const blockEnd = new Date(windowStart.getTime() + windowMs);
    const { error: blockErr } = await supabase
      .from("auth_rate_limits")
      .update({
        attempts: nextAttempts,
        blocked_until: blockEnd.toISOString(),
        updated_at: nowIso,
      })
      .eq("rate_key", key);
    if (blockErr) throw blockErr;
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((blockEnd - now) / 1000)),
    };
  }

  const { error: updErr } = await supabase
    .from("auth_rate_limits")
    .update({
      attempts: nextAttempts,
      updated_at: nowIso,
    })
    .eq("rate_key", key);
  if (updErr) throw updErr;

  return { allowed: true, remaining: Math.max(0, maxAttempts - nextAttempts) };
}

async function resetRateLimit(supabase, key) {
  if (!key) return;
  await supabase.from("auth_rate_limits").delete().eq("rate_key", key);
}

async function issueRefreshSession(supabase, userId, code) {
  const refreshToken = generateRefreshToken(userId, code);
  const decoded = verifyRefreshToken(refreshToken);
  const expiresAt = decoded?.exp
    ? new Date(decoded.exp * 1000).toISOString()
    : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const { error } = await supabase.from("refresh_tokens").insert([
    {
      user_id: userId,
      token_hash: hashToken(refreshToken),
      expires_at: expiresAt,
    },
  ]);
  if (error) throw error;
  return refreshToken;
}

async function revokeAllUserRefreshTokens(supabase, userId) {
  if (!userId) return;
  const { error } = await supabase
    .from("refresh_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("user_id", userId)
    .is("revoked_at", null);
  if (error) throw error;
}

// Generate user code in format YYYYMMDDNNN
// Count existing users registered today, then increment
async function generateUniqueCode(supabase) {
  const today = new Date();
  const year = today.getFullYear();
  const month = String(today.getMonth() + 1).padStart(2, "0");
  const day = String(today.getDate()).padStart(2, "0");
  const datePrefix = `${year}${month}${day}`;

  // Count users registered today with this date prefix in Supabase
  const { count, error } = await supabase
    .from("users")
    .select("*", { count: "exact", head: true })
    .like("code", `${datePrefix}%`);

  if (error) {
    console.error("Error generating unique code:", error);
    throw new Error("Failed to generate unique code: " + error.message);
  }

  const userCount = (count || 0) + 1;
  const sequentialNumber = String(userCount).padStart(3, "0");
  const code = `${datePrefix}${sequentialNumber}`;

  return code;
}

// Hash password using bcrypt
async function hashPassword(password) {
  const saltRounds = 10;
  return await bcrypt.hash(password, saltRounds);
}

// Compare password with hashed password
async function verifyPassword(password, hash) {
  return await bcrypt.compare(password, hash);
}

// Generate JWT token
function generateAccessToken(userId, code) {
  const token = jwt.sign({ userId, code }, process.env.JWT_SECRET, {
    expiresIn: process.env.ACCESS_TOKEN_EXPIRY || "60m",
  });
  return token;
}

// Generate refresh token with unique jti for rotation tracking
function generateRefreshToken(userId, code) {
  const token = jwt.sign(
    { userId, code, jti: crypto.randomUUID() },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: process.env.REFRESH_TOKEN_EXPIRY || "7d" }
  );
  return token;
}

// Verify JWT token
function verifyAccessToken(token) {
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    return decoded;
  } catch (err) {
    return null;
  }
}

// Verify refresh token
function verifyRefreshToken(token) {
  try {
    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    return decoded;
  } catch (err) {
    return null;
  }
}

// Extract token from Authorization header
function extractToken(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  return authHeader.substring(7);
}

module.exports = {
  generateUniqueCode,
  hashPassword,
  verifyPassword,
  generateAccessToken,
  generateRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  extractToken,
  hashToken,
  timingSafeEqualHex,
  getClientIp,
  consumeRateLimit,
  resetRateLimit,
  issueRefreshSession,
  revokeAllUserRefreshTokens,
};
