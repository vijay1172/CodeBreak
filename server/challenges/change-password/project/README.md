# Change Password

## Product context

Two demo users can sign in to an account settings app. The app should let a user replace their password after confirming their existing credentials and verifying a short-lived code.

## How to reproduce

Use `user@mail.com` with the starting password `Current!123`. The second demo account is `sam@example.com` with `Current!456`.

1. Open **Sign in** and confirm the starting credentials work. Return to **Account settings**.
2. Enter the email and current password, then enter `New!Pass123` in both new password fields. Click **Request code**.
3. Open **Network Inspector**, select `POST /change-password/initiate`, and copy `verificationCode` from the response. Return to the preview and click **Verify code** within 15 seconds of requesting it. The app should change the password automatically, but reports that password change is unavailable.
4. Open **Sign in** to check the result. The old password still works and the new one fails.
5. Back in **Account settings**, request a code with `weakpass` in both new password fields. The app advances to verification even though it should reject the password.

## Expected behavior

Use JSON request bodies. Successful responses use the envelopes below. A workflow validation error returns HTTP `400` with `{ "error": string }`.

| Method and path | Request fields | HTTP 200 response |
| --- | --- | --- |
| `POST /change-password/initiate` | `email`, `currentPassword`, `newPassword`, `confirmPassword` | `{ "message": "Password verification code for user@mail.com: <verificationCode>", "verificationCode": string }` |
| `POST /change-password/verify` | `email`, `verificationCode` | `{ "message": "Verification Code is valid", "verificationGrant": string }` |
| `POST /change-password/update` | `email`, `newPassword`, `verificationGrant` | `{ "message": "Password changed successfully" }` |
| `POST /login` | `email`, `password` | `{ "success": "Login Successful" }` |

All request fields are strings. Initiation rejects an unknown user, wrong current password, mismatched confirmation, or weak new password. Passwords must have at least eight characters and include lowercase, uppercase, a digit, and a special character. Accept up to 72 UTF-8 bytes so bcrypt never silently truncates a password.

Each code is a random four-digit string that expires 15 seconds after issuance. Incorrect, expired, reused, and locked verification requests return `{ "error": "Invalid or expired verification code" }`. Three consecutive wrong guesses against an active code lock password changes for that account for 60 seconds. Asking for another code does not bypass the lock or clear failed attempts. Successful verification clears the attempt count.

The grant belongs to one account and one password change. Use it once, with the original new password, before the code's original deadline. A replacement request invalidates the previous verification. After a successful update, the old password returns HTTP `400` with `{ "error": "Invalid password" }` and the new password signs in successfully.

## Constraints

Use the existing Express routes and MongoDB model. Use regular expressions for strength rules and bcrypt for password comparisons and storage. Keep the login contract and tests intact. The returned verification code is for the isolated demo. Use only the supplied practice accounts and sample passwords.

## Success criteria

1. Rejects invalid users, current passwords, and confirmation.
2. Rejects passwords that miss any strength requirement.
3. Issues and verifies a four-digit code while rejecting an incorrect code.
4. Rejects verification and password updates after the original deadline.
5. Updates credentials once and preserves the login contract.
6. Locks only the affected account after three wrong codes and unlocks after 60 seconds.
