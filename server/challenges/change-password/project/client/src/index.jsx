import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const accounts = [
  { email: 'user@mail.com', password: 'Current!123' },
  { email: 'sam@example.com', password: 'Current!456' },
];

function App() {
  const [email, setEmail] = useState(accounts[0].email);
  const [result, setResult] = useState('');
  const [grant, setGrant] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function send(event, path) {
    event.preventDefault();
    const body = { email, ...Object.fromEntries(new FormData(event.currentTarget)) };
    if (path.endsWith('/update')) body.verificationGrant = grant;
    if (path.endsWith('/initiate')) setGrant('');
    setBusy(true);
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      setError(!response.ok);
      setResult(data.message || data.success || data.error);
      if (response.ok && data.verificationGrant) setGrant(data.verificationGrant);
      if (response.ok && path.endsWith('/update')) setGrant('');
    } catch {
      setError(true);
      setResult('Could not reach the preview API.');
    } finally {
      setBusy(false);
    }
  }

  return <main>
    <header><h1>Account settings</h1><p>Change the password on a practice account, then try signing in again.</p></header>
    <label>Demo account
      <select disabled={busy} value={email} onChange={event => {
        setEmail(event.target.value);
        setGrant('');
        setResult('');
      }}>
        {accounts.map(account => <option key={account.email}>{account.email}</option>)}
      </select>
    </label>
    <p>Starting password <code>{accounts.find(account => account.email === email).password}</code></p>
    <p className={error ? 'result error' : 'result'} role="status">{result || 'Responses appear here.'}</p>
    <div className="forms" key={email}>
      <form onSubmit={event => send(event, '/change-password/initiate')}>
        <h2>1. Request a code</h2>
        <label>Current password<input type="password" name="currentPassword" autoComplete="current-password" required /></label>
        <label>New password<input type="password" name="newPassword" autoComplete="new-password" required /></label>
        <label>Confirm new password<input type="password" name="confirmPassword" autoComplete="new-password" required /></label>
        <button disabled={busy}>Request code</button>
      </form>
      <form onSubmit={event => send(event, '/change-password/verify')}>
        <h2>2. Verify the code</h2>
        <label>Verification code<input name="verificationCode" inputMode="numeric" autoComplete="one-time-code" required /></label>
        <button disabled={busy}>Verify code</button>
      </form>
      <form onSubmit={event => send(event, '/change-password/update')}>
        <h2>3. Save your password</h2>
        <label>New password<input type="password" name="newPassword" autoComplete="new-password" required /></label>
        <button disabled={busy}>Save password</button>
      </form>
      <form onSubmit={event => send(event, '/login')}>
        <h2>Test sign-in</h2>
        <label>Password<input type="password" name="password" autoComplete="current-password" required /></label>
        <button disabled={busy}>Sign in</button>
      </form>
    </div>
  </main>;
}

createRoot(document.getElementById('root')).render(<App />);
