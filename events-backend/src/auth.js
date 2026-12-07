import jwt from "jsonwebtoken";
import { q } from "./db.js";

// Tokens are issued by the events login module (OTP/email). Payload: { sub: profileId }.
export async function requireAuth(req, res, next) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) return res.status(401).json({ error: "Please log in." });
  try {
    const t = jwt.verify(h.slice(7), process.env.EVENTS_JWT_SECRET);
    const { rows: [p] } = await q(`SELECT is_active, password_changed_at FROM profiles WHERE id=$1`, [t.sub]);
    // A paused account, or a session issued before the last password change, is no longer valid.
    if (!p || !p.is_active || (p.password_changed_at && t.iat < Math.floor(p.password_changed_at.getTime() / 1000)))
      return res.status(401).json({ error: "Session expired. Please log in again." });
    req.user = t;
    next();
  } catch {
    res.status(401).json({ error: "Session expired. Please log in again." });
  }
}

// Roles are read from the database on every request, never trusted from the token.
export const requireRole = (...roles) => async (req, res, next) => {
  const { rows } = await q(
    `SELECT r.code FROM profile_roles pr JOIN roles r ON r.id = pr.role_id WHERE pr.profile_id = $1`,
    [req.user.sub]
  );
  req.roles = rows.map((r) => r.code);
  if (!req.roles.some((r) => roles.includes(r))) return res.status(403).json({ error: "You don’t have access to this." });
  next();
};

export const isAdmin = (req) => req.roles?.some((r) => r === "admin" || r === "super_admin");

export async function audit(client, actorId, action, entity, entityId, before, after) {
  await (client || { query: q }).query(
    `INSERT INTO audit_logs(actor_id, action, entity, entity_id, before, after) VALUES ($1,$2,$3,$4,$5,$6)`,
    [actorId, action, entity, String(entityId), before ?? null, after ?? null]
  );
}
