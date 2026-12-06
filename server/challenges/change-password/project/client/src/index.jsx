import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

function AccountField() {
  return <label>Email address<input type="email" name="email" autoComplete="username" required /></label>;
}

function PasswordField({ label, name, autoComplete }) {
  return <label>{label}<input type="password" name={name} autoComplete={autoComplete} required /></label>;
}

function ChangePassword() {
  const [pending, setPending] = useState(null);
  const [outcome, setOutcome] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const codeInput = useRef(null);
  const outcomeHeading = useRef(null);

  useEffect(() => {
    if (pending) codeInput.current?.focus();
    if (outcome) outcomeHeading.current?.focus();
  }, [pending, outcome]);

  async function requestCode(event) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      await post('/change-password/initiate', fields);
      setPending({ email: fields.email, newPassword: fields.newPassword });
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode(event) {
    event.preventDefault();
    const verificationCode = new FormData(event.currentTarget).get('verificationCode');
    const { email, newPassword } = pending;
    setBusy(true);
    setError('');
    try {
      const { verificationGrant } = await post('/change-password/verify', { email, verificationCode });
      try {
        await post('/change-password/update', { email, newPassword, verificationGrant });
        setOutcome({ success: true });
      } catch (error) {
        setOutcome({ success: false, message: error.message });
      } finally {
        setPending(null);
      }
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  function startOver() {
    setPending(null);
    setOutcome(null);
    setError('');
  }

  if (outcome) return <section aria-labelledby="change-result">
    <h1 id="change-result" ref={outcomeHeading} tabIndex={-1}>
      {outcome.success ? 'Password changed' : 'Couldn’t change your password'}
    </h1>
    <p className={outcome.success ? 'subtitle' : 'error'}>
      {outcome.success ? 'You can now sign in with your new password.' : outcome.message}
    </p>
    {outcome.success
      ? <a className="primary" href="/sign-in">Go to sign in</a>
      : <button className="primary" onClick={startOver}>Start over</button>}
  </section>;

  if (pending) return <section aria-labelledby="verify-title">
    <h1 id="verify-title">Verify your code</h1>
    <p className="subtitle">Enter the four-digit code to confirm your password change.</p>
    <form onSubmit={verifyCode}>
      <label>Verification code
        <input className="code-input" ref={codeInput} name="verificationCode" inputMode="numeric"
          autoComplete="one-time-code" pattern="[0-9]{4}" maxLength={4} required />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? 'Verifying…' : 'Verify code'}</button>
      <button className="secondary" type="button" onClick={startOver} disabled={busy}>Start over</button>
    </form>
  </section>;

  return <section aria-labelledby="change-title">
    <h1 id="change-title">Change your password</h1>
    <form onSubmit={requestCode}>
      <AccountField />
      <PasswordField label="Current password" name="currentPassword" autoComplete="current-password" />
      <PasswordField label="New password" name="newPassword" autoComplete="new-password" />
      <PasswordField label="Confirm new password" name="confirmPassword" autoComplete="new-password" />
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? 'Requesting…' : 'Request code'}</button>
    </form>
  </section>;
}

function SignIn() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [signedIn, setSignedIn] = useState(false);
  const successHeading = useRef(null);

  useEffect(() => {
    if (signedIn) successHeading.current?.focus();
  }, [signedIn]);

  async function signIn(event) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      await post('/login', fields);
      setSignedIn(true);
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  }

  if (signedIn) return <section aria-labelledby="signed-in-title">
    <h1 id="signed-in-title" ref={successHeading} tabIndex={-1}>You’re signed in</h1>
    <a className="primary" href="/">Account settings</a>
  </section>;

  return <section aria-labelledby="sign-in-title">
    <h1 id="sign-in-title">Sign in</h1>
    <form onSubmit={signIn}>
      <AccountField />
      <PasswordField label="Password" name="password" autoComplete="current-password" />
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
  </section>;
}

function App() {
  const signIn = location.pathname.replace(/\/$/, '') === '/sign-in';
  return <>
    <header className="topbar">
      <a className="brand" href="/">Account settings</a>
      {!signIn && <a href="/sign-in">Sign in</a>}
    </header>
    <main>{signIn ? <SignIn /> : <ChangePassword />}</main>
  </>;
}

createRoot(document.getElementById('root')).render(<App />);
