import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const KEY_NAME = "claude-deck.key";
const KEY_FORMAT = /^[0-9a-f]{64}$/;
const NONCE_FORMAT = /^[0-9a-f]{32}$/;

/** Clave que comparten el plugin y el notificador. `undefined` si falta, está mal o la puede leer otro usuario. */
export async function readApprovalKey(hooksDir: string): Promise<string | undefined> {
	const file = path.join(hooksDir, KEY_NAME);
	try {
		if (process.platform !== "win32" && (await fs.stat(file)).mode & 0o077) return undefined;
		const key = (await fs.readFile(file, "utf8")).trim();
		return KEY_FORMAT.test(key) ? key : undefined;
	} catch {
		return undefined;
	}
}

/** Crea la clave si falta o no sirve. Solo la puede leer tu usuario. */
export async function ensureApprovalKey(hooksDir: string): Promise<void> {
	if (await readApprovalKey(hooksDir)) return;
	const file = path.join(hooksDir, KEY_NAME);
	const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
	await fs.writeFile(tmp, `${randomBytes(32).toString("hex")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
	await fs.rename(tmp, file);
}

export function validNonce(nonce: unknown): nonce is string {
	return typeof nonce === "string" && NONCE_FORMAT.test(nonce);
}

/** Firma "aprobado" para esta petición exacta. El notificador calcula lo mismo y descarta lo que no coincida. */
export function signApproval(key: string, nonce: string, payload: Buffer | string): string {
	return createHmac("sha256", key).update(`claude-deck allow\n${nonce}\n`).update(payload).digest("hex");
}
