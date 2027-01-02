const express = require('express');
const router = express.Router();
const authMiddleware = require('./auth-middleware');
const {
  verifyPassword,
  hashPassword,
  generateAccessToken,
  issueRefreshSession,
  revokeAllUserRefreshTokens,
  consumeRateLimit,
  resetRateLimit,
  getClientIp,
} = require('./auth-utils');
const { createClient } = require('@supabase/supabase-js');

// Helper to get Supabase Client 2 (for user_settings and auxiliary data if configured)
function getSupabaseClient2() {
  const supabaseUrl2 = process.env.SUPABASE_URL_2 || process.env.SUPABASE_URL;
  const supabaseKey2 = process.env.SUPABASE_SECRET_KEY_2 || process.env.SUPABASE_SERVICE_ROLE_KEY_2 || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;
  if (supabaseUrl2 && supabaseKey2) {
    try {
      return createClient(supabaseUrl2, supabaseKey2);
    } catch (e) {
      console.warn('Failed to init Supabase client 2 in accountRoutes:', e.message);
    }
  }
  return null;
}

// ─── PUT /api/account/email: Change User Email ───
router.put('/email', authMiddleware, async (req, res) => {
  const { newEmail, currentPassword } = req.body;
  const supabase = req.app.locals.supabase;

  if (!newEmail || !currentPassword) {
    return res.status(400).json({ error: 'New email and current password are required.' });
  }

  const normalizedEmail = newEmail.trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Invalid email address format.' });
  }

  try {
    // 1. Fetch current user record to verify password
    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, password_hash, email')
      .eq('id', req.userId)
      .maybeSingle();

    if (userError) throw userError;
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    // 2. Verify current password
    const isMatch = await verifyPassword(currentPassword, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Incorrect current password.' });
    }

    // 3. Check if email is already in use by another user
    const { data: existingUser, error: checkError } = await supabase
      .from('users')
      .select('id')
      .eq('email', normalizedEmail)
      .neq('id', req.userId)
      .maybeSingle();

    if (checkError) throw checkError;
    if (existingUser) {
      return res.status(409).json({ error: 'Email is already registered with another account.' });
    }

    // 4. Update email
    const { data: updatedUser, error: updateError } = await supabase
      .from('users')
      .update({ email: normalizedEmail, updated_at: new Date().toISOString() })
      .eq('id', req.userId)
      .select('id, code, email, username')
      .single();

    if (updateError) throw updateError;

    await revokeAllUserRefreshTokens(supabase, req.userId);
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/api/auth'
    });

    res.json({
      success: true,
      message: 'Email updated successfully.',
      user: updatedUser
    });
  } catch (err) {
    console.error('Change email error:', err.message);
    res.status(500).json({ error: 'Failed to update email address.' });
  }
});

// ─── PUT /api/account/password: Change Password ───
router.put('/password', authMiddleware, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const supabase = req.app.locals.supabase;

  if (!currentPassword || typeof currentPassword !== 'string' || !newPassword || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'Current password and new password are required.' });
  }

  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  if (newPassword === currentPassword) {
    return res.status(400).json({ error: 'New password must be different from your current password.' });
  }

  try {
    const ip = getClientIp(req);
    const windowMs = 15 * 60 * 1000;
    const checks = [
      { key: `change-pw:ip:${ip}`, maxAttempts: 15, windowMs },
      { key: `change-pw:user:${req.userId}`, maxAttempts: 5, windowMs },
    ];

    for (const check of checks) {
      const rl = await consumeRateLimit(supabase, check);
      if (!rl.allowed) {
        if (rl.retryAfterSeconds) {
          res.setHeader('Retry-After', String(rl.retryAfterSeconds));
        }
        return res.status(429).json({
          error: 'Too many password change attempts. Please try again later.',
          retryAfterSeconds: rl.retryAfterSeconds,
        });
      }
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, code, password_hash')
      .eq('id', req.userId)
      .maybeSingle();

    if (userError) throw userError;
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const isMatch = await verifyPassword(currentPassword, user.password_hash);
    if (!isMatch) {
      return res.status(403).json({ error: 'Incorrect current password.' });
    }

    await resetRateLimit(supabase, `change-pw:user:${req.userId}`);

    const newHash = await hashPassword(newPassword);
    const { error: updateError } = await supabase
      .from('users')
      .update({ password_hash: newHash, updated_at: new Date().toISOString() })
      .eq('id', req.userId);

    if (updateError) throw updateError;

    // Revoke all existing refresh sessions (logs out other devices), then issue a fresh session for this device
    await revokeAllUserRefreshTokens(supabase, req.userId);
    const newAccessToken = generateAccessToken(user.id, user.code);
    const newRefreshToken = await issueRefreshSession(supabase, user.id, user.code);

    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/api/auth'
    });

    res.json({
      success: true,
      message: 'Password updated successfully.',
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    });
  } catch (err) {
    console.error('Change password error:', err.message);
    res.status(500).json({ error: 'Failed to update password.' });
  }
});

// ─── GET /api/account/export: Export All User Data (JSON or CSV) ───
router.get('/export', authMiddleware, async (req, res) => {
  const supabase = req.app.locals.supabase;
  const supabase2 = getSupabaseClient2() || supabase;
  const format = (req.query.format || 'json').toLowerCase();

  try {
    // Fetch all user data in parallel
    const [
      userRes,
      vaultsRes,
      watchlistRes,
      transactionsRes,
      tradePlansRes,
      notificationsRes,
      settingsRes
    ] = await Promise.all([
      supabase.from('users').select('id, code, username, email, created_at').eq('id', req.userId).maybeSingle(),
      supabase.from('vaults').select('*').eq('user_id', req.userId).order('created_at', { ascending: true }),
      supabase.from('watchlist').select('*').eq('user_id', req.userId),
      supabase.from('transactions').select('*').eq('user_id', req.userId).order('transaction_date', { ascending: false }),
      supabase.from('trade_plans').select('*').eq('user_id', req.userId),
      supabase.from('notifications').select('*').eq('user_id', req.userId).order('created_at', { ascending: false }),
      supabase2.from('user_settings').select('*').eq('user_id', String(req.userId)).maybeSingle()
    ]);

    const exportData = {
      exported_at: new Date().toISOString(),
      user: userRes.data || {},
      settings: settingsRes.data?.preferences || {},
      vaults: vaultsRes.data || [],
      watchlist: watchlistRes.data || [],
      transactions: transactionsRes.data || [],
      trade_plans: tradePlansRes.data || [],
      notifications: notificationsRes.data || []
    };

    if (format === 'csv') {
      const sanitizeCsvCell = (raw) => {
        let val = raw ?? '';
        if (typeof val === 'object') val = JSON.stringify(val);
        val = String(val);
        const isPlainNumber = /^[+-]?\d+(?:\.\d+)?$/.test(val.trim());
        if (!isPlainNumber && /^[=+\-@]/.test(val)) {
          val = `'${val}`;
        }
        if (val.includes(',') || val.includes('"') || val.includes('\n') || val.includes('\r')) {
          val = `"${val.replace(/"/g, '""')}"`;
        }
        return val;
      };

      const mergeColumns = (baseCols, rows) => {
        const seen = new Set(baseCols);
        const cols = [...baseCols];
        for (const r of rows || []) {
          for (const k of Object.keys(r || {})) {
            if (!seen.has(k)) {
              seen.add(k);
              cols.push(k);
            }
          }
        }
        return cols;
      };

      const helperToCSV = (data, columns) => {
        if (!data || data.length === 0) return 'No records found\n';
        const header = columns.map(sanitizeCsvCell).join(',');
        const rows = data.map(row =>
          columns.map(col => sanitizeCsvCell(row[col])).join(',')
        );
        return [header, ...rows].join('\n') + '\n';
      };

      const vaultCols = mergeColumns(
        ['id', 'name', 'boid', 'broker', 'description', 'color', 'is_default', 'created_at', 'updated_at'],
        exportData.vaults
      );
      const txCols = mergeColumns(
        [
          'id', 'vault_id', 'symbol', 'type', 'quantity', 'price', 'transaction_date',
          'broker_commission', 'sebon_fee', 'dp_charge', 'total_amount', 'wacc',
          'profit_loss', 'capital_gain_tax', 'stop_loss', 'source', 'notes',
          'created_at', 'updated_at'
        ],
        exportData.transactions
      );

      let csv = `\uFEFFNEPSTRAT USER DATA EXPORT\n`;
      csv += `Exported At: ${exportData.exported_at}\n`;
      csv += `User: ${exportData.user.username || ''} (${exportData.user.code || ''}) | Email: ${exportData.user.email || ''}\n\n`;

      csv += `=== VAULTS ===\n`;
      csv += helperToCSV(exportData.vaults, vaultCols);

      csv += `\n=== TRANSACTIONS ===\n`;
      csv += helperToCSV(exportData.transactions, txCols);

      csv += `\n=== WATCHLIST ===\n`;
      csv += helperToCSV(exportData.watchlist, ['symbol', 'target_buy', 'target_sell', 'notes', 'created_at']);

      csv += `\n=== TRADE PLANS ===\n`;
      csv += helperToCSV(exportData.trade_plans, ['symbol', 'entry_price', 'target_price', 'stop_loss', 'quantity', 'status', 'notes', 'created_at']);

      csv += `\n=== NOTIFICATIONS ===\n`;
      csv += helperToCSV(exportData.notifications, ['type', 'symbol', 'title', 'message', 'is_read', 'created_at']);

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=nepsehub_export_${Date.now()}.csv`);
      return res.send(csv);
    }

    // Default JSON
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=nepsehub_export_${Date.now()}.json`);
    return res.json(exportData);

  } catch (err) {
    console.error('Account export error:', err.message);
    res.status(500).json({ error: 'Failed to export account data' });
  }
});

// ─── DELETE /api/account: Wipe All User Data & Delete Account ───
router.delete('/', authMiddleware, async (req, res) => {
  const supabase = req.app.locals.supabase;
  const supabase2 = getSupabaseClient2() || supabase;
  const userId = req.userId;
  const password = req.body?.currentPassword ?? req.body?.password;

  if (!password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Password is required to delete your account.' });
  }

  try {
    // 1. Fetch user and verify password
    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, password_hash')
      .eq('id', userId)
      .maybeSingle();

    if (userError) throw userError;
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const isMatch = await verifyPassword(password, user.password_hash);
    if (!isMatch) {
      return res.status(403).json({ error: 'Incorrect password.' });
    }

    // 2. Delete associated data across all DB tables (including vaults, refresh_tokens, suggestions) and check every result
    const deleteSteps = [
      { table: 'watchlist', res: await supabase.from('watchlist').delete().eq('user_id', userId) },
      { table: 'transactions', res: await supabase.from('transactions').delete().eq('user_id', userId) },
      { table: 'trade_plans', res: await supabase.from('trade_plans').delete().eq('user_id', userId) },
      { table: 'notifications', res: await supabase.from('notifications').delete().eq('user_id', userId) },
      { table: 'vaults', res: await supabase.from('vaults').delete().eq('user_id', userId) },
      { table: 'refresh_tokens', res: await supabase.from('refresh_tokens').delete().eq('user_id', userId) },
      { table: 'suggestions', res: await supabase.from('suggestions').delete().eq('user_id', userId) },
      { table: 'user_settings', res: await supabase2.from('user_settings').delete().eq('user_id', String(userId)) }
    ];

    const failedSteps = deleteSteps.filter(s => s.res && s.res.error);
    if (failedSteps.length > 0) {
      throw new Error(`Failed to delete ${failedSteps.map(s => s.table).join(', ')}: ${failedSteps[0].res.error.message}`);
    }

    // 3. Delete user account record
    const { error: deleteUserError } = await supabase
      .from('users')
      .delete()
      .eq('id', userId);

    if (deleteUserError) throw deleteUserError;

    // 4. Clear auth cookies
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/api/auth'
    });

    res.json({
      success: true,
      message: 'Account and all associated records permanently deleted.'
    });
  } catch (err) {
    console.error('Delete account error:', err.message);
    res.status(500).json({ error: 'Failed to completely delete account.' });
  }
});

module.exports = router;
