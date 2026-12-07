import crypto from "crypto";
// scrypt (built into Node): slow on purpose, salted, parameters stored with each hash so they can be raised later.
const P = { N: 16384, r: 8, p: 1 };
const derive = (pw, salt, o) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { ...o, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? rej(e) : res(k))));
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16), k = await derive(pw, salt, P);
  return `scrypt$${P.N}$${P.r}$${P.p}$${salt.toString("base64")}$${k.toString("base64")}`;
}
export async function verifyPassword(pw, stored) {
  try {
    const [, N, r, p, s, h] = String(stored).split("$"), want = Buffer.from(h, "base64");
    const got = await derive(pw, Buffer.from(s, "base64"), { N: +N, r: +r, p: +p });
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { return false; }
}
let dummy; // compared against when the username doesn't exist, so timing doesn't reveal which usernames are real
export const verifyDummy = async (pw) => verifyPassword(pw, (dummy ??= await hashPassword("not-a-real-password-0")));
export function passwordProblem(pw, username) {
  if (pw.length < 10) return "Use at least 10 characters.";
  if (pw.length > 128) return "That password is too long.";
  if (/^(.)\1+$/.test(pw)) return "Choose a less repetitive password.";
  if (username && pw.toLowerCase().includes(String(username).toLowerCase())) return "The password shouldn’t contain your username.";
  if (/^(password|12345678|qwertyuiop|queencaptivated)/i.test(pw)) return "That password is too easy to guess.";
  return null;
}
