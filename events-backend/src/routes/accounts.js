import { Router } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { q } from "../db.js";
import { requireAuth, audit } from "../auth.js";
import { hashPassword, verifyPassword, verifyDummy, passwordProblem } from "../lib/password.js";
import { checkOtp } from "../otp.js";

const r = Router();
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const token = (id) => jwt.sign({ sub: id }, process.env.EVENTS_JWT_SECRET, { expiresIn: "30d" });
export const usernameRule = z.string().trim().regex(/^[A-Za-z0-9_.]{3,30}$/, "Username: 3 to 30 letters, numbers, dot or underscore.");

// Username + password login (works for admin, host and customer accounts that have set a password).
r.post("/auth/login", async (req, res, next) => {
  try {
    const b = z.object({ username: z.string().trim().min(3).max(60), password: z.string().min(1).max(128) }).parse(req.body);
    const { rows: [p] } = await q(`SELECT id, full_name, password_hash, locked_until, is_active FROM profiles WHERE username=$1`, [b.username]);
    const fail = () => res.status(401).json({ error: "Incorrect username or password." });
    if (!p || !p.password_hash) { await verifyDummy(b.password); return fail(); }
    if (p.locked_until && p.locked_until > new Date()) return res.status(429).json({ error: "Too many wrong attempts. Please try again in 15 minutes, or log in with an email code." });
    if (!p.is_active || !(await verifyPassword(b.password, p.password_hash))) {
      if (p.is_active) await q(`UPDATE profiles SET failed_logins = CASE WHEN failed_logins + 1 >= 5 THEN 0 ELSE failed_logins + 1 END,
                                 locked_until = CASE WHEN failed_logins + 1 >= 5 THEN now() + interval '15 minutes' ELSE locked_until END WHERE id=$1`, [p.id]);
      return fail();
    }
    await q(`UPDATE profiles SET failed_logins=0, locked_until=NULL WHERE id=$1`, [p.id]);
    res.json({ token: token(p.id), profile: { id: p.id, full_name: p.full_name } });
  } catch (e) { next(e); }
});

r.patch("/me/profile", requireAuth, async (req, res, next) => {
  try {
    const { full_name } = z.object({ full_name: z.string().trim().min(2).max(80) }).parse(req.body);
    await q(`UPDATE profiles SET full_name=$2 WHERE id=$1`, [req.user.sub, full_name]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Change your own username and/or password. You must prove it's you:
// with your current password, or (first time, no password yet) with a code emailed to you.
r.post("/me/credentials", requireAuth, async (req, res, next) => {
  try {
    const b = z.object({ username: usernameRule.optional(), new_password: z.string().max(128).optional(), current_password: z.string().max(128).optional(), code: z.string().regex(/^\d{6}$/).optional() }).parse(req.body);
    if (!b.username && !b.new_password) throw bad("Enter a new username or a new password.");
    const { rows: [p] } = await q(`SELECT id, email, username, password_hash FROM profiles WHERE id=$1`, [req.user.sub]);
    if (p.password_hash) {
      // Prove it's you with the current password, or (if forgotten) with a code emailed to you.
      const byPw = !!b.current_password && (await verifyPassword(b.current_password, p.password_hash));
      const byCode = !byPw && !!b.code && !!p.email && (await checkOtp(q, p.email, b.code));
      if (!byPw && !byCode) throw bad("Enter your current password, or the code we emailed you if you forgot it.", 403);
    } else {
      if (!p.email) throw bad("Add an email address to your account first.");
      if (!b.code || !(await checkOtp(q, p.email, b.code))) throw bad("Enter the 6-digit code we emailed you (request one first).", 403);
    }
    const finalUser = b.username || p.username;
    if (b.new_password) {
      if (!finalUser) throw bad("Choose a username as well, so you can log in with it.");
      const prob = passwordProblem(b.new_password, finalUser); if (prob) throw bad(prob);
    }
    const hash = b.new_password ? await hashPassword(b.new_password) : null;
    try {
      await q(`UPDATE profiles SET username=coalesce($2,username), password_hash=coalesce($3,password_hash), password_changed_at=CASE WHEN $3::text IS NULL THEN password_changed_at ELSE now() END, failed_logins=0, locked_until=NULL WHERE id=$1`, [p.id, b.username ?? null, hash]);
    } catch (e) { if (e.code === "23505") throw bad("That username is already taken.", 409); throw e; }
    await audit(null, p.id, "account.credentials", "profile", p.id, null, { username_changed: !!b.username, password_changed: !!b.new_password });
    res.json({ ok: true, token: token(p.id) }); // other sessions are signed out; this one continues
  } catch (e) { next(e); }
});
export default r;
