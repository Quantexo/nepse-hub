const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const {
  generateUniqueCode,
  hashPassword,
  verifyPassword,
  generateAccessToken,
  verifyRefreshToken,
  hashToken,
  timingSafeEqualHex,
  getClientIp,
  consumeRateLimit,
  resetRateLimit,
  issueRefreshSession,
  revokeAllUserRefreshTokens,
} = require('./auth-utils');
const authMiddleware = require('./auth-middleware');
const { sendTelegramMessage } = require('./telegramBot');

const FIFTEEN_MIN_MS = 15 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_RESET_WRONG_TRIES = 5;

function extractRefreshTokenFromReq(req) {
  let refreshToken = null;
  if (req.headers.cookie) {
    const cookies = req.headers.cookie.split(';').reduce((acc, cookie) => {
      const idx = cookie.indexOf('=');
      if (idx > -1) {
        acc[cookie.slice(0, idx).trim()] = cookie.slice(idx + 1).trim();
      }
      return acc;
    }, {});
    refreshToken = cookies.refreshToken || null;
  }
  if (!refreshToken && req.body && req.body.refreshToken) {
    refreshToken = req.body.refreshToken;
  }
  return refreshToken;
}

async function enforceRateLimits(supabase, res, checks) {
  for (const check of checks) {
    const result = await consumeRateLimit(supabase, check);
    if (!result.allowed) {
      if (result.retryAfterSeconds) {
        res.setHeader('Retry-After', String(result.retryAfterSeconds));
      }
      res.status(429).json({
        error: 'Too many attempts. Please try again later.',
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return false;
    }
  }
  return true;
}

// POST /api/auth/register - Create new user with auto-generated code
router.post('/register', async (req, res) => {
  const { email, username, password } = req.body;
  const supabase = req.app.locals.supabase;

  if (!email || typeof email !== 'string' || !username || !password) {
    return res.status(400).json({ error: 'Email, username, and password required' });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Invalid email address format' });
  }

  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }

  try {
    const ip = getClientIp(req);
    const allowed = await enforceRateLimits(supabase, res, [
      { key: `register:ip:${ip}`, maxAttempts: 15, windowMs: FIFTEEN_MIN_MS },
      { key: `register:acct:${normalizedEmail}`, maxAttempts: 5, windowMs: FIFTEEN_MIN_MS },
    ]);
    if (!allowed) return;

    const { data: existingUser, error: checkError } = await supabase
      .from('users')
      .select('id')
      .ilike('email', normalizedEmail)
      .maybeSingle();

    if (checkError) throw checkError;

    if (existingUser) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    const code = await generateUniqueCode(supabase);
    const passwordHash = await hashPassword(password);

    const { data: newUser, error: insertError } = await supabase
      .from('users')
      .insert([{ code, email: normalizedEmail, username, password_hash: passwordHash, plan: 'free' }])
      .select('id, plan')
      .single();

    if (insertError) throw insertError;

    const userId = newUser.id;
    const accessToken = generateAccessToken(userId, code);
    const refreshToken = await issueRefreshSession(supabase, userId, code);

    // Set refresh token in HttpOnly cookie
    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: true, // Must be true for SameSite=None
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      path: '/api/auth'
    });

    res.status(201).json({
      success: true,
      id: userId,
      code,
      email: normalizedEmail,
      username,
      plan: newUser.plan || 'free',
      accessToken,
      refreshToken,
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Registration failed' });
  }
});

// POST /api/auth/login - Authenticate with code and password
router.post('/login', async (req, res) => {
  const { code, password } = req.body;
  const supabase = req.app.locals.supabase;

  if (!code || !password) {
    return res.status(400).json({ error: 'Code and password required' });
  }

  const cleanCode = String(code).trim();

  try {
    const ip = getClientIp(req);
    const allowed = await enforceRateLimits(supabase, res, [
      { key: `login:ip:${ip}`, maxAttempts: 15, windowMs: FIFTEEN_MIN_MS },
      { key: `login:acct:${cleanCode}`, maxAttempts: 10, windowMs: FIFTEEN_MIN_MS },
    ]);
    if (!allowed) return;

    const { data: user, error: findError } = await supabase
      .from('users')
      .select('id, code, password_hash, email, username, plan')
      .eq('code', cleanCode)
      .maybeSingle();

    if (findError) throw findError;

    if (!user) {
      return res.status(401).json({ error: 'Invalid code or password' });
    }

    const isPasswordValid = await verifyPassword(password, user.password_hash);
    if (!isPasswordValid) {
      return res.status(401).json({ error: 'Invalid code or password' });
    }

    await resetRateLimit(supabase, `login:acct:${cleanCode}`);

    const accessToken = generateAccessToken(user.id, user.code);
    const refreshToken = await issueRefreshSession(supabase, user.id, user.code);

    // Set refresh token in HttpOnly cookie
    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: true, // Must be true for SameSite=None
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      path: '/api/auth'
    });

    res.json({
      success: true,
      id: user.id,
      code: user.code,
      email: user.email,
      username: user.username,
      plan: user.plan || 'free',
      accessToken,
      refreshToken,
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// POST /api/auth/refresh - Rotate refresh token and issue new access token
router.post('/refresh', async (req, res) => {
  const refreshToken = extractRefreshTokenFromReq(req);
  const supabase = req.app.locals.supabase;

  if (!refreshToken) {
    return res.status(400).json({ error: 'Refresh token required' });
  }

  const decoded = verifyRefreshToken(refreshToken);
  if (!decoded) {
    return res.status(401).json({ error: 'Invalid or expired refresh token' });
  }

  try {
    const tokenHash = hashToken(refreshToken);
    const { data: tokenRow, error: tokenErr } = await supabase
      .from('refresh_tokens')
      .select('id, user_id, expires_at, revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (tokenErr) throw tokenErr;

    if (!tokenRow) {
      return res.status(401).json({ error: 'Invalid or revoked refresh token' });
    }

    if (tokenRow.revoked_at) {
      // Reuse of a rotated/revoked token detected — revoke all active sessions for this user
      await revokeAllUserRefreshTokens(supabase, tokenRow.user_id);
      res.clearCookie('refreshToken', { httpOnly: true, secure: true, sameSite: 'none', path: '/api/auth' });
      return res.status(401).json({ error: 'Refresh token has been revoked' });
    }

    if (new Date() > new Date(tokenRow.expires_at)) {
      return res.status(401).json({ error: 'Refresh token expired' });
    }

    const { data: user, error: findError } = await supabase
      .from('users')
      .select('id, code, plan')
      .eq('id', decoded.userId)
      .maybeSingle();

    if (findError) throw findError;

    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    const newAccessToken = generateAccessToken(user.id, user.code);
    const newRefreshToken = await issueRefreshSession(supabase, user.id, user.code);
    const newHash = hashToken(newRefreshToken);

    const { data: revokedRow, error: revokeErr } = await supabase
      .from('refresh_tokens')
      .update({
        revoked_at: new Date().toISOString(),
        replaced_by_hash: newHash,
      })
      .eq('id', tokenRow.id)
      .is('revoked_at', null)
      .select('id')
      .maybeSingle();

    if (revokeErr) throw revokeErr;

    if (!revokedRow) {
      await revokeAllUserRefreshTokens(supabase, user.id);
      res.clearCookie('refreshToken', { httpOnly: true, secure: true, sameSite: 'none', path: '/api/auth' });
      return res.status(401).json({ error: 'Refresh token already used' });
    }

    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/api/auth'
    });

    res.json({
      success: true,
      plan: user.plan || 'free',
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    });
  } catch (err) {
    console.error('Token refresh error:', err);
    res.status(500).json({ error: 'Token refresh failed' });
  }
});

// POST /api/auth/logout - Revoke refresh token(s) and clear httpOnly cookie
router.post('/logout', authMiddleware, async (req, res) => {
  const supabase = req.app.locals.supabase;
  const refreshToken = extractRefreshTokenFromReq(req);

  try {
    if (refreshToken) {
      await supabase
        .from('refresh_tokens')
        .update({ revoked_at: new Date().toISOString() })
        .eq('token_hash', hashToken(refreshToken))
        .eq('user_id', req.userId)
        .is('revoked_at', null);
    } else {
      await revokeAllUserRefreshTokens(supabase, req.userId);
    }
  } catch (err) {
    console.error('Logout token revocation error:', err);
    return res.status(500).json({ error: 'Failed to revoke session' });
  }

  res.clearCookie('refreshToken', {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    path: '/api/auth'
  });
  res.json({ success: true, message: 'Logged out successfully' });
});

// GET /api/auth/me - Get current authenticated user info
router.get('/me', authMiddleware, async (req, res) => {
  const supabase = req.app.locals.supabase;

  try {
    const { data: user, error: findError } = await supabase
      .from('users')
      .select('id, code, email, username, plan, plan_expires_at, created_at')
      .eq('id', req.userId)
      .maybeSingle();

    if (findError) throw findError;

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      success: true,
      id: user.id,
      code: user.code,
      email: user.email,
      username: user.username,
      plan: user.plan || 'free',
      planExpiresAt: user.plan_expires_at || null,
      createdAt: user.created_at,
    });
  } catch (err) {
    console.error('Get user error:', err);
    res.status(500).json({ error: 'Failed to get user info' });
  }
});

// GET /api/auth/notification-settings - Get notification preferences for logged-in user
router.get('/notification-settings', authMiddleware, async (req, res) => {
  const supabase = req.app.locals.supabase;
  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('market_summary_frequency, email_enabled, telegram_enabled, telegram_chat_id')
      .eq('id', req.userId)
      .maybeSingle();

    if (error) throw error;
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      success: true,
      settings: {
        marketSummaryFrequency: user.market_summary_frequency || 'never',
        emailEnabled: !!user.email_enabled,
        telegramEnabled: !!user.telegram_enabled,
        telegramConnected: !!user.telegram_chat_id,
      }
    });
  } catch (err) {
    console.error('Fetch notification settings error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve notification settings' });
  }
});

// PUT /api/auth/notification-settings - Update notification preferences
router.put('/notification-settings', authMiddleware, async (req, res) => {
  const { marketSummaryFrequency, emailEnabled, telegramEnabled } = req.body;
  const supabase = req.app.locals.supabase;

  try {
    const { error } = await supabase
      .from('users')
      .update({
        market_summary_frequency: marketSummaryFrequency,
        email_enabled: emailEnabled,
        telegram_enabled: telegramEnabled
      })
      .eq('id', req.userId);

    if (error) throw error;
    res.json({ success: true, message: 'Notification settings updated successfully' });
  } catch (err) {
    console.error('Update notification settings error:', err.message);
    res.status(500).json({ error: 'Failed to update notification settings' });
  }
});

// GET /api/auth/telegram-status - Check if Telegram is linked for this user
router.get('/telegram-status', authMiddleware, async (req, res) => {
  const supabase = req.app.locals.supabase;
  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('telegram_chat_id')
      .eq('id', req.userId)
      .maybeSingle();

    if (error) throw error;
    res.json({
      success: true,
      connected: !!(user && user.telegram_chat_id)
    });
  } catch (err) {
    console.error('Fetch telegram status error:', err.message);
    res.status(500).json({ error: 'Failed to fetch connection status' });
  }
});

// ── Email Reset Sender Helper (Brevo HTTPS API — no SMTP port needed) ──
async function sendResetCodeEmail(email, code) {
  if (!process.env.BREVO_API_KEY) {
    // Fallback: print to console for local development
    console.log('\n==================================================');
    console.log('📬 [SIMULATED EMAIL — BREVO_API_KEY not set]');
    console.log(`To: ${email}`);
    console.log(`Verification Code: ${code}`);
    console.log('==================================================\n');
    return;
  }

  const senderName = process.env.BREVO_SENDER_NAME || 'NEPSTRAT';
  const senderEmail = process.env.BREVO_SENDER_EMAIL || 'nepstrat@gmail.com';

  console.log(`[Brevo] Sending password reset code email to: ${email}`);

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
    body: JSON.stringify({
      sender: { name: senderName, email: senderEmail },
      to: [{ email }],
      subject: 'NEPSTRAT - Password Reset Verification Code',
      htmlContent: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
          <h2 style="color: #10b981; text-align: center;">NEPSTRAT</h2>
          <p>Hello,</p>
          <p>We received a request to reset the password for your NEPSTRAT account. Your password reset verification code is:</p>
          <div style="text-align: center; margin: 30px 0;">
            <span style="background-color: #f1f5f9; color: #0f172a; padding: 12px 28px; font-size: 28px; font-weight: bold; letter-spacing: 4px; border-radius: 8px; border: 1px solid #cbd5e1; display: inline-block;">${code}</span>
          </div>
          <p style="color: #64748b; font-size: 13px;">This code will expire in 15 minutes. If you did not request a password reset, please ignore this email.</p>
          <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
          <p style="color: #94a3b8; font-size: 11px; text-align: center;">NEPSTRAT &copy; 2026. All rights reserved.</p>
        </div>
      `,
    }),
  });

  const result = await response.json();

  if (!response.ok) {
    console.error('[Brevo] Email send failed:', JSON.stringify(result));
    throw new Error(`Brevo API error: ${result.message || JSON.stringify(result)}`);
  }

  console.log(`[Brevo] Email sent successfully. messageId: ${result.messageId}`);
}

// POST /api/auth/forgot-password
router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  const supabase = req.app.locals.supabase;

  if (!email || typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({ error: 'Email is required' });
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const ip = getClientIp(req);
    const allowed = await enforceRateLimits(supabase, res, [
      { key: `forgot:ip:${ip}`, maxAttempts: 5, windowMs: ONE_HOUR_MS },
      { key: `forgot:acct:${normalizedEmail}`, maxAttempts: 5, windowMs: ONE_HOUR_MS },
    ]);
    if (!allowed) return;

    const { data: user, error: findError } = await supabase
      .from('users')
      .select('id, email, telegram_chat_id')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (findError) throw findError;

    // Standard security: don't leak account existence
    if (!user) {
      return res.json({
        success: true,
        message: 'If the email exists, a password reset code has been sent.',
      });
    }

    const resetCode = crypto.randomInt(100000, 1000000).toString();
    const resetTokenHash = hashToken(resetCode);
    const resetTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    const { error: updateError } = await supabase
      .from('users')
      .update({
        reset_token: resetTokenHash,
        reset_token_expiry: resetTokenExpiry.toISOString(),
        reset_attempts: 0,
      })
      .eq('id', user.id);

    if (updateError) throw updateError;

    const isTelegramLinked = !!(user.telegram_chat_id && String(user.telegram_chat_id).trim());

    if (isTelegramLinked) {
      const messageText = `🔑 *NEPSTRAT Password Reset*\n\nYour 6-digit verification code is: *${resetCode}*\n\nThis code will expire in 15 minutes. Do not share this code with anyone.`;
      await sendTelegramMessage(user.telegram_chat_id, messageText);
      return res.json({
        success: true,
        channel: 'telegram',
        message: 'Verification code sent to your linked Telegram account.',
      });
    } else {
      await sendResetCodeEmail(user.email, resetCode);
      return res.json({
        success: true,
        channel: 'email',
        message: 'Verification code sent to your email address.',
      });
    }
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ error: 'Failed to process password reset request' });
  }
});

// POST /api/auth/reset-password
router.post('/reset-password', async (req, res) => {
  const { code, password, email } = req.body;
  const supabase = req.app.locals.supabase;

  if (!email || typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({ error: 'Email address is required' });
  }

  if (!code || !password) {
    return res.status(400).json({ error: 'Verification code and new password are required' });
  }

  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const cleanCode = String(code).trim();

  try {
    const ip = getClientIp(req);
    const allowed = await enforceRateLimits(supabase, res, [
      { key: `reset:ip:${ip}`, maxAttempts: 10, windowMs: ONE_HOUR_MS },
      { key: `reset:acct:${normalizedEmail}`, maxAttempts: 10, windowMs: ONE_HOUR_MS },
    ]);
    if (!allowed) return;

    const { data: user, error: findError } = await supabase
      .from('users')
      .select('id, reset_token, reset_token_expiry, reset_attempts')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (findError) throw findError;

    if (!user || !user.reset_token || !user.reset_token_expiry) {
      return res.status(400).json({ error: 'Invalid verification code or email' });
    }

    const now = new Date();
    const expiry = new Date(user.reset_token_expiry);
    if (now > expiry) {
      await supabase
        .from('users')
        .update({ reset_token: null, reset_token_expiry: null, reset_attempts: 0 })
        .eq('id', user.id);
      return res.status(400).json({ error: 'Verification code has expired. Please request a new code.' });
    }

    const providedHash = hashToken(cleanCode);
    if (!timingSafeEqualHex(providedHash, user.reset_token)) {
      const nextAttempts = (user.reset_attempts || 0) + 1;
      if (nextAttempts >= MAX_RESET_WRONG_TRIES) {
        await supabase
          .from('users')
          .update({ reset_token: null, reset_token_expiry: null, reset_attempts: 0 })
          .eq('id', user.id);
        return res.status(400).json({ error: 'Too many wrong attempts. Verification code has been cancelled. Please request a new code.' });
      }
      await supabase
        .from('users')
        .update({ reset_attempts: nextAttempts })
        .eq('id', user.id);
      return res.status(400).json({ error: 'Invalid verification code or email' });
    }

    const passwordHash = await hashPassword(password);
    const { error: updateError } = await supabase
      .from('users')
      .update({
        password_hash: passwordHash,
        reset_token: null,
        reset_token_expiry: null,
        reset_attempts: 0,
      })
      .eq('id', user.id);

    if (updateError) throw updateError;

    await revokeAllUserRefreshTokens(supabase, user.id);
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/api/auth'
    });

    res.json({ success: true, message: 'Password has been reset successfully' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// PATCH /api/auth/plan - Admin-only: update a user's plan
// Requires ADMIN_SECRET header matching env var ADMIN_SECRET
router.patch('/plan', async (req, res) => {
  const adminSecret = req.headers['x-admin-secret'];
  if (!adminSecret || adminSecret !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: 'Forbidden: invalid admin secret' });
  }

  const { userId, plan, planExpiresAt } = req.body;
  const supabase = req.app.locals.supabase;

  const allowedPlans = ['free', 'premium', 'pro'];
  if (!userId || !plan || !allowedPlans.includes(plan)) {
    return res.status(400).json({ error: `userId and plan (${allowedPlans.join(' | ')}) are required` });
  }

  try {
    const updatePayload = { plan };
    if (planExpiresAt !== undefined) {
      updatePayload.plan_expires_at = planExpiresAt || null;
    }

    const { data, error } = await supabase
      .from('users')
      .update(updatePayload)
      .eq('id', userId)
      .select('id, email, plan, plan_expires_at')
      .single();

    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'User not found' });

    res.json({ success: true, user: data });
  } catch (err) {
    console.error('Plan update error:', err.message);
    res.status(500).json({ error: 'Failed to update plan' });
  }
});

module.exports = router;
