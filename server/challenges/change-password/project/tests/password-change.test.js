/**
 * Challenge: Change Password
 * Bug category: Credential change workflow
 * Scenarios: 6
 * Behavior: Account settings cannot consistently validate and complete a password change.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp, defineUser, seedDemoUsers } from '../server/app.js';

const email = 'user@mail.com';
const secondEmail = 'sam@example.com';
const currentPassword = 'Current!123';
const newPassword = 'New!Pass123';
const invalidCode = { error: 'Invalid or expired verification code' };
let memory, connection, User, api, clock;

beforeAll(async () => {
  memory = await MongoMemoryServer.create({ binary: { version: '8.2.6' } });
  connection = await mongoose.createConnection(memory.getUri()).asPromise();
  User = defineUser(connection);
  await User.init();
});
beforeEach(async () => {
  await User.deleteMany({});
  await seedDemoUsers(User);
  clock = 1_000_000;
  api = request(createApp({ User, now: () => clock }));
});
afterAll(async () => {
  await connection?.close();
  await memory?.stop();
});

const initiate = (fields = {}) => api.post('/change-password/initiate').send({
  email, currentPassword, newPassword, confirmPassword: newPassword, ...fields,
});
const verify = (verificationCode, account = email) => api.post('/change-password/verify').send({
  email: account, verificationCode,
});
const update = (fields = {}) => api.post('/change-password/update').send({ email, newPassword, ...fields });
const login = password => api.post('/login').send({ email, password });
const incorrect = code => code === '1000' ? '1001' : '1000';

async function codeFor(fields) {
  const response = await initiate(fields).expect(200);
  expect(response.body.verificationCode).toMatch(/^\d{4}$/);
  return response.body.verificationCode;
}
async function grantFor(code) {
  const response = await verify(code).expect(200);
  expect(response.body.verificationGrant).toEqual(expect.any(String));
  expect(response.body.verificationGrant.length).toBeGreaterThan(0);
  return response.body.verificationGrant;
}

test('rejects invalid users, current passwords, and confirmation', async () => {
  await initiate({ email: 'unknown@example.com' }).expect(400, { error: 'User does not exist' });
  await initiate({ currentPassword: 'Wrong!123' }).expect(400, { error: 'Invalid current password' });
  await initiate({ confirmPassword: 'Other!123' }).expect(400, { error: 'New passwords do not match' });
  await login(currentPassword).expect(200, { success: 'Login Successful' });
});

test('rejects passwords that miss any strength requirement', async () => {
  for (const password of ['Abc!12', 'UPPER!123', 'lower!123', 'NoDigits!', 'NoSymbol123', 'HasSpace 123', 'Valid!123'.repeat(9)]) {
    await initiate({ newPassword: password, confirmPassword: password })
      .expect(400, { error: 'Password does not meet strength requirements' });
  }
  await login(currentPassword).expect(200, { success: 'Login Successful' });
});

test('issues and verifies a four-digit code while rejecting an incorrect code', async () => {
  const response = await initiate().expect(200);
  const { verificationCode } = response.body;
  expect(verificationCode).toMatch(/^\d{4}$/);
  expect(response.body).toEqual({
    message: `Password verification code for ${email}: ${verificationCode}`,
    verificationCode,
  });
  await verify(incorrect(verificationCode)).expect(400, invalidCode);
  const verified = await verify(verificationCode).expect(200);
  expect(verified.body).toEqual({ message: 'Verification Code is valid', verificationGrant: expect.any(String) });
  await verify(verificationCode).expect(400, invalidCode);
});

test('rejects verification and password updates after the original deadline', async () => {
  const expiredCode = await codeFor();
  clock += 15_000;
  await verify(expiredCode).expect(400, invalidCode);

  const freshCode = await codeFor();
  clock += 14_999;
  const verificationGrant = await grantFor(freshCode);
  clock += 1;
  await update({ verificationGrant }).expect(400, invalidCode);
  await login(currentPassword).expect(200, { success: 'Login Successful' });
});

test('updates credentials once and preserves the login contract', async () => {
  const code = await codeFor();
  await update().expect(400, invalidCode);
  const retiredGrant = await grantFor(code);
  const verificationGrant = await grantFor(await codeFor());
  await update({ verificationGrant: retiredGrant }).expect(400, invalidCode);
  await update({ email: secondEmail, verificationGrant }).expect(400, invalidCode);
  await update({ newPassword: 'Other!123', verificationGrant }).expect(400, invalidCode);

  const attempts = await Promise.all([update({ verificationGrant }), update({ verificationGrant })]);
  expect(attempts.map(result => result.status).sort()).toEqual([200, 400]);
  expect(attempts.find(result => result.status === 200).body).toEqual({ message: 'Password changed successfully' });
  await login(currentPassword).expect(400, { error: 'Invalid password' });
  await login(newPassword).expect(200, { success: 'Login Successful' });
  const reopened = request(createApp({ User }));
  await reopened.post('/login').send({ email, password: newPassword }).expect(200, { success: 'Login Successful' });
});

test('locks only the affected account after three wrong codes and unlocks after 60 seconds', async () => {
  const firstCode = await codeFor();
  await verify(incorrect(firstCode)).expect(400, invalidCode);
  const replaced = await codeFor();
  await verify(incorrect(replaced)).expect(400, invalidCode);
  await verify(incorrect(replaced)).expect(400, invalidCode);
  await verify(replaced).expect(400, invalidCode);
  await initiate().expect(400, { error: 'Password change is unavailable' });
  const otherCode = await codeFor({ email: secondEmail, currentPassword: 'Current!456' });
  await verify(otherCode, secondEmail).expect(200);
  clock += 59_999;
  await initiate().expect(400, { error: 'Password change is unavailable' });
  clock += 1;
  const freshCode = await codeFor();
  await grantFor(freshCode);
});
