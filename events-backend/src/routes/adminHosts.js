import { Router } from "express";
import { z } from "zod";
import { q, tx } from "../db.js";
import { requireAuth, requireRole, audit } from "../auth.js";
import { encryptJson, decryptJson } from "../lib/crypto.js";
import { hashPassword, passwordProblem } from "../lib/password.js";
import { usernameRule } from "./accounts.js";

const r = Router();
const admin = [requireAuth, requireRole("admin", "super_admin")];
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

// ---------- Hosts: find, view, edit ----------
r.get("/admin/hosts", ...admin, async (req, res) => {
  const like = req.query.q ? `%${String(req.query.q).slice(0, 60).replace(/[%_\\]/g, "\\$&")}%` : null;
  const { rows } = await q(
    `SELECT o.id, o.org_name, o.contact_name, o.mobile, o.email, o.status, p.username, o.created_at,
            (SELECT count(*)::int FROM events e WHERE e.organiser_id=o.id) AS events
       FROM organisers o JOIN profiles p ON p.id=o.profile_id
      WHERE o.status = coalesce($1, o.status) AND ($2::text IS NULL OR o.org_name ILIKE $2 OR o.contact_name ILIKE $2 OR o.email ILIKE $2 OR o.mobile ILIKE $2)
      ORDER BY o.created_at DESC LIMIT 200`, [req.query.status || null, like]);
  res.json({ hosts: rows });
});
r.get("/admin/hosts/:id", ...admin, async (req, res) => {
  const { rows: [h] } = await q(
    `SELECT o.id, o.org_name, o.contact_name, o.mobile, o.email, o.address, o.business_info, o.status, o.review_note, o.bank_last4, p.username, p.full_name AS login_name
       FROM organisers o JOIN profiles p ON p.id=o.profile_id WHERE o.id=$1`, [req.params.id]);
  if (!h) return res.status(404).json({ error: "Host not found." });
  res.json({ host: h });
});
const details = z.object({ org_name: z.string().trim().min(2).max(120), contact_name: z.string().trim().min(2).max(80), mobile: z.string().regex(/^[6-9]\d{9}$/, "Enter a 10-digit mobile number."),
  email: z.string().email().max(254), address: z.string().trim().min(5).max(300), business_info: z.string().trim().max(1500) }).partial().refine((o) => Object.keys(o).length > 0, "Nothing to change.");
r.patch("/admin/hosts/:id", ...admin, async (req, res, next) => {
  try {
    const b = details.parse(req.body);
    const { rows: [before] } = await q(`SELECT org_name, contact_name, mobile, email, address, business_info FROM organisers WHERE id=$1`, [req.params.id]);
    if (!before) throw bad("Host not found.", 404);
    await q(`UPDATE organisers SET org_name=coalesce($2,org_name), contact_name=coalesce($3,contact_name), mobile=coalesce($4,mobile), email=coalesce($5,email), address=coalesce($6,address), business_info=coalesce($7,business_info) WHERE id=$1`,
      [req.params.id, b.org_name ?? null, b.contact_name ?? null, b.mobile ?? null, b.email ?? null, b.address ?? null, b.business_info ?? null]);
    await audit(null, req.user.sub, "host.edit", "organiser", req.params.id, before, b);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Payout (bank) details of a host: stored encrypted; the audit log records only the last 4 digits.
r.patch("/admin/hosts/:id/bank", ...admin, async (req, res, next) => {
  try {
    const b = z.object({ bank_holder: z.string().trim().min(2).max(80), bank_account: z.string().regex(/^\d{9,18}$/, "Account number must be 9 to 18 digits."), bank_ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "Enter a valid IFSC code.") }).parse(req.body);
    const { rowCount } = await q(`UPDATE organisers SET bank_account_ref=$2, bank_last4=$3 WHERE id=$1`, [req.params.id, encryptJson({ holder: b.bank_holder, account: b.bank_account, ifsc: b.bank_ifsc }), b.bank_account.slice(-4)]);
    if (!rowCount) throw bad("Host not found.", 404);
    await audit(null, req.user.sub, "host.edit_bank", "organiser", req.params.id, null, { last4: b.bank_account.slice(-4) });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Admin sets a host's login username and/or a new password (their old sessions stop working).
r.post("/admin/hosts/:id/credentials", ...admin, async (req, res, next) => {
  try {
    const b = z.object({ username: usernameRule.optional(), new_password: z.string().max(128).optional() }).parse(req.body);
    if (!b.username && !b.new_password) throw bad("Enter a new username or password.");
    const { rows: [t] } = await q(`SELECT p.id, p.username FROM organisers o JOIN profiles p ON p.id=o.profile_id WHERE o.id=$1`, [req.params.id]);
    if (!t) throw bad("Host not found.", 404);
    const { rows: roles } = await q(`SELECT r.code FROM profile_roles pr JOIN roles r ON r.id=pr.role_id WHERE pr.profile_id=$1`, [t.id]);
    if (roles.some((x) => /admin/.test(x.code))) throw bad("Administrator accounts are managed by a super admin (Admin dashboard, Admins tab).", 403);
    const finalUser = b.username || t.username;
    if (b.new_password) { if (!finalUser) throw bad("Set a username too."); const prob = passwordProblem(b.new_password, finalUser); if (prob) throw bad(prob); }
    const hash = b.new_password ? await hashPassword(b.new_password) : null;
    try {
      await q(`UPDATE profiles SET username=coalesce($2,username), password_hash=coalesce($3,password_hash), password_changed_at=CASE WHEN $3::text IS NULL THEN password_changed_at ELSE now() END, failed_logins=0, locked_until=NULL WHERE id=$1`, [t.id, b.username ?? null, hash]);
    } catch (e) { if (e.code === "23505") throw bad("That username is already taken.", 409); throw e; }
    await audit(null, req.user.sub, "host.set_credentials", "organiser", req.params.id, null, { username_changed: !!b.username, password_reset: !!b.new_password });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
r.post("/admin/hosts/:id/status", ...admin, async (req, res, next) => {
  try {
    const { status } = z.object({ status: z.enum(["approved", "suspended"]) }).parse(req.body);
    const { rowCount } = await q(`UPDATE organisers SET status=$2 WHERE id=$1 AND status IN ('approved','suspended')`, [req.params.id, status]);
    if (!rowCount) throw bad("Only approved or paused hosts can be changed here.", 409);
    await audit(null, req.user.sub, "host.status", "organiser", req.params.id, null, { status });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- Administrator accounts: a super admin can set the username/password of ordinary admins ----------
const superOnly = [requireAuth, requireRole("super_admin")];
r.get("/admin/admins", ...superOnly, async (_req, res) => {
  const { rows } = await q(
    `SELECT p.id, p.full_name, p.email, p.username, (p.password_hash IS NOT NULL) AS has_password, array_agg(DISTINCT r.code ORDER BY r.code) AS roles
       FROM profiles p JOIN profile_roles pr ON pr.profile_id=p.id JOIN roles r ON r.id=pr.role_id
      WHERE r.code IN ('admin','super_admin') GROUP BY p.id ORDER BY p.full_name`);
  res.json({ admins: rows });
});
r.post("/admin/admins/:id/credentials", ...superOnly, async (req, res, next) => {
  try {
    const b = z.object({ username: usernameRule.optional(), new_password: z.string().max(128).optional() }).parse(req.body);
    if (!b.username && !b.new_password) throw bad("Enter a new username or password.");
    const { rows: roles } = await q(`SELECT r.code FROM profile_roles pr JOIN roles r ON r.id=pr.role_id WHERE pr.profile_id=$1`, [req.params.id]);
    if (!roles.some((x) => /admin/.test(x.code))) throw bad("Administrator not found.", 404);
    if (roles.some((x) => x.code === "super_admin") && req.params.id !== req.user.sub) throw bad("A super admin account can only be changed by its owner (Admin dashboard, My login).", 403);
    const { rows: [t] } = await q(`SELECT username FROM profiles WHERE id=$1`, [req.params.id]);
    const finalUser = b.username || t.username;
    if (b.new_password) { if (!finalUser) throw bad("Set a username too."); const prob = passwordProblem(b.new_password, finalUser); if (prob) throw bad(prob); }
    const hash = b.new_password ? await hashPassword(b.new_password) : null;
    try {
      await q(`UPDATE profiles SET username=coalesce($2,username), password_hash=coalesce($3,password_hash), password_changed_at=CASE WHEN $3::text IS NULL THEN password_changed_at ELSE now() END, failed_logins=0, locked_until=NULL WHERE id=$1`, [req.params.id, b.username ?? null, hash]);
    } catch (e) { if (e.code === "23505") throw bad("That username is already taken.", 409); throw e; }
    await audit(null, req.user.sub, "admin.set_credentials", "profile", req.params.id, null, { username_changed: !!b.username, password_reset: !!b.new_password });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- The platform's own bank account (for receiving payments) ----------
r.get("/admin/bank", ...admin, async (_req, res) => {
  const { rows: [b] } = await q(`SELECT account_holder, bank_name, account_last4, ifsc, show_to_customers, updated_at FROM platform_bank_details WHERE id=1`);
  res.json({ bank: b || null });
});
r.put("/admin/bank", ...admin, async (req, res, next) => {
  try {
    const b = z.object({ account_holder: z.string().trim().min(2).max(80), bank_name: z.string().trim().min(2).max(80), account_number: z.string().regex(/^\d{9,18}$/, "Account number must be 9 to 18 digits."),
      ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "Enter a valid IFSC code."), show_to_customers: z.boolean().default(false) }).parse(req.body);
    await q(`INSERT INTO platform_bank_details(id, account_holder, bank_name, account_enc, account_last4, ifsc, show_to_customers, updated_by) VALUES (1,$1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (id) DO UPDATE SET account_holder=$1, bank_name=$2, account_enc=$3, account_last4=$4, ifsc=$5, show_to_customers=$6, updated_by=$7, updated_at=now()`,
      [b.account_holder, b.bank_name, encryptJson({ account: b.account_number }), b.account_number.slice(-4), b.ifsc, b.show_to_customers, req.user.sub]);
    await audit(null, req.user.sub, "platform_bank.update", "platform_bank", "1", null, { last4: b.account_number.slice(-4), show_to_customers: b.show_to_customers });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
r.get("/admin/bank/full", requireAuth, requireRole("super_admin"), async (req, res) => {
  const { rows: [b] } = await q(`SELECT account_holder, bank_name, account_enc, ifsc FROM platform_bank_details WHERE id=1`);
  if (!b) return res.status(404).json({ error: "No bank details saved yet." });
  await audit(null, req.user.sub, "platform_bank.view_full", "platform_bank", "1");
  res.set("Cache-Control", "no-store").json({ bank: { account_holder: b.account_holder, bank_name: b.bank_name, ifsc: b.ifsc, account_number: decryptJson(b.account_enc).account } });
});
export default r;
