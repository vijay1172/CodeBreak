import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { Router } from 'express';
import bcrypt from 'bcryptjs';

const CODE_LIFETIME = 60_000;
const LOCK_DURATION = 60_000;
const ATTEMPT_LIMIT = 5;
const invalidCode = 'Invalid or expired verification code';

export const normalizeEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const usablePassword = value => typeof value === 'string' && Buffer.byteLength(value) <= 72;
const strongPassword = value => usablePassword(value) && value.length >= 8;
const digest = value => createHash('sha256').update(value).digest('hex');

export function changePasswordRouter({ User, now }) {
  const router = Router();
  const reject = (res, error = invalidCode) => res.status(400).json({ error });

  router.post('/initiate', async (req, res) => {
    const { email, currentPassword, newPassword, confirmPassword } = req.body ?? {};
    const user = await User.findOne({ email: normalizeEmail(email) });
    if (!user) return reject(res, 'User does not exist');
    if (!usablePassword(currentPassword) || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return reject(res, 'Invalid current password');
    }
    if (newPassword !== confirmPassword) return reject(res, 'New passwords do not match');
    if (!strongPassword(newPassword)) return reject(res, 'Password does not meet strength requirements');
    const pendingPasswordHash = await bcrypt.hash(newPassword, 10);
    const verificationCode = String(randomInt(1000, 10_000));
    const startedAt = now();
    const result = await User.updateOne({
      _id: user.id,
      passwordHash: user.passwordHash,
      $or: [{ lockedUntil: { $exists: false } }, { lockedUntil: { $lte: startedAt } }],
    }, {
      $set: {
        'change.id': randomUUID(),
        'change.code': verificationCode,
        'change.expiresAt': startedAt + CODE_LIFETIME,
        'change.pendingPasswordHash': pendingPasswordHash,
      },
      $unset: { 'change.grant': '' },
    });
    if (!result.matchedCount) return reject(res, 'Password change is unavailable');
    return res.set('Cache-Control', 'no-store').json({
      message: `Password verification code for ${user.email}: ${verificationCode}`,
      verificationCode,
    });
  });

  router.post('/verify', async (req, res) => {
    const { email, verificationCode } = req.body ?? {};
    const account = normalizeEmail(email);
    for (;;) {
      const user = await User.findOne({ email: account });
      const change = user?.change;
      const time = now();
      if (!change || user.lockedUntil > time || change.expiresAt <= time || change.grant) return reject(res);
      const filter = {
        _id: user.id,
        'change.id': change.id,
        'change.failedAttempts': change.failedAttempts ?? { $exists: false },
        'change.expiresAt': { $gt: time },
        'change.grant': { $exists: false },
      };
      if (change.code !== verificationCode) {
        const failedAttempts = (change.failedAttempts ?? 0) + 1;
        const changes = { 'change.failedAttempts': failedAttempts };
        if (failedAttempts >= ATTEMPT_LIMIT) {
          changes.lockedUntil = time + LOCK_DURATION;
          changes['change.failedAttempts'] = 0;
        }
        if (!(await User.updateOne(filter, { $set: changes })).matchedCount) continue;
        return reject(res);
      }
      const grant = randomBytes(32).toString('base64url');
      if (!(await User.updateOne(filter, {
        $set: { 'change.grant': digest(grant), 'change.failedAttempts': 0 },
        $unset: { 'change.code': '' },
      })).matchedCount) continue;
      return res.set('Cache-Control', 'no-store').json({ message: 'Verification Code is valid', verificationGrant: grant });
    }
  });

  router.post('/update', (_req, res) => reject(res, 'Password change is unavailable'));

  return router;
}
