import express from 'express';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { fileURLToPath } from 'node:url';
import { changePasswordRouter, normalizeEmail, usablePassword } from './password-change.js';

export const demoAccounts = [
  { email: 'user@mail.com', password: 'Current!123' },
  { email: 'sam@example.com', password: 'Current!456' },
];

const changeSchema = new mongoose.Schema({
  id: String,
  code: String,
  expiresAt: Number,
  failedAttempts: Number,
  pendingPasswordHash: String,
  grant: String,
}, { _id: false });

export function defineUser(connection) {
  return connection.model('User', new mongoose.Schema({
    email: { type: String, required: true, unique: true },
    passwordHash: { type: String, required: true },
    change: changeSchema,
    lockedUntil: Number,
  }));
}

export async function seedDemoUsers(User) {
  for (const account of demoAccounts) {
    await User.updateOne({ email: account.email }, {
      $setOnInsert: { passwordHash: await bcrypt.hash(account.password, 10) },
    }, { upsert: true });
  }
}

export function createApp({ User, now = Date.now }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '8kb' }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.post('/login', async (req, res) => {
    const { email, password } = req.body ?? {};
    const user = await User.findOne({ email: normalizeEmail(email) });
    if (!user || !usablePassword(password) || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(400).json({ error: 'Invalid password' });
    }
    return res.json({ success: 'Login Successful' });
  });
  app.use('/change-password', changePasswordRouter({ User, now }));
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  app.use(express.static(dist));
  app.get('/sign-in', (_req, res) => res.sendFile('index.html', { root: dist }));
  app.use((error, _req, res, _next) => {
    if (error.status === 400) return res.status(400).json({ error: 'Invalid request' });
    if (error.status === 413) return res.status(413).json({ error: 'Request too large' });
    return res.status(500).json({ error: 'Server error' });
  });
  return app;
}
