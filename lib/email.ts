// One spelling per address: every sign-up, sign-in, reset and OAuth lookup goes
// through this, and the DB rejects anything else (CHECK "User_email_lowercase",
// scripts/migrate-email-role.ts). Without it `ADMIN@x` and `admin@x` were two accounts.
export const normalizeEmail = (email: string) => email.trim().toLowerCase()
