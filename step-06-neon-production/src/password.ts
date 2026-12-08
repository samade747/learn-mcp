/**
 * Better Auth's default password hashing (scrypt) is deliberately slow —
 * that's what makes it resistant to offline cracking — but "deliberately
 * slow" is exactly what blows Cloudflare Workers' per-request CPU budget,
 * which is tight even on paid plans and very tight on the free plan this
 * bootcamp is built to run on for $0 (see docs/costs-and-cleanup.md).
 *
 * PBKDF2 via Web Crypto runs as native code inside the isolate (not
 * interpreted JS, unlike a hand-rolled scrypt), so a six-figure iteration
 * count still finishes in low single-digit milliseconds here. It's a
 * reasonable trade for a learning environment with throwaway test
 * accounts; a client-facing deployment should raise `limits.cpu_ms` (on a
 * paid plan) and/or move to a slower KDF, which is exactly the kind of
 * call the step 16 security review is for.
 */
const ITERATIONS = 100_000;
const KEY_LENGTH_BYTES = 32;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    keyMaterial,
    KEY_LENGTH_BYTES * 8
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await derive(password, salt, ITERATIONS);
  return `pbkdf2$${ITERATIONS}$${toHex(salt)}$${toHex(derived)}`;
}

export async function verifyPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
  const [scheme, iterationsStr, saltHex, expectedHex] = hash.split("$");
  if (scheme !== "pbkdf2" || !iterationsStr || !saltHex || !expectedHex) return false;
  const salt = fromHex(saltHex);
  const expected = fromHex(expectedHex);
  const actual = await derive(password, salt, Number(iterationsStr));
  if (actual.length !== expected.length) return false;
  // Constant-time comparison: a timing difference between a near-match and
  // a wildly wrong guess would itself leak information about the hash.
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}
