-- 004: username/password login, account lockout, platform bank details. Additive.
BEGIN;
SET search_path = qc_events, public;
ALTER TABLE profiles ADD COLUMN username CITEXT;
CREATE UNIQUE INDEX uq_profiles_username ON profiles (username) WHERE username IS NOT NULL;
ALTER TABLE profiles ADD COLUMN failed_logins INT NOT NULL DEFAULT 0;
ALTER TABLE profiles ADD COLUMN locked_until TIMESTAMPTZ;
ALTER TABLE profiles ADD COLUMN password_changed_at TIMESTAMPTZ;   -- sessions issued before this are rejected
-- The platform's own bank account for receiving payments (account number stored AES-256-GCM encrypted).
CREATE TABLE platform_bank_details (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  account_holder TEXT NOT NULL, bank_name TEXT NOT NULL,
  account_enc TEXT NOT NULL, account_last4 TEXT NOT NULL, ifsc TEXT NOT NULL,
  show_to_customers BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by UUID REFERENCES profiles(id), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMIT;
