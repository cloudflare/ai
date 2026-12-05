// ---------------------------------------------------------------------------
// Reactor Tycoon Development MCP - shared guards and helpers.
//
// Pure functions only (no Cloudflare or network imports), so they can be unit
// tested in plain Node. Everything that decides what the server may touch
// lives here: path rules, branch rules, size limits, review flags.
// ---------------------------------------------------------------------------

export const MAX_FILE_BYTES = 100_000; // largest file we read or write (~100 KB)

// File or folder names that are never listed, read or written.
export const BLOCKED_NAME =
	/(secret|password|passwd|token|credential|\.env|\.pem|\.key|\.keystore|\.jks|id_rsa)/i;

// Errors we are happy to show to the user as-is.
export class UserError extends Error {}

export function cleanPath(input: string): string {
	if (input.length > 300) throw new UserError("Path is too long.");
	if (/[\u0000-\u001f\\%]/.test(input)) {
		throw new UserError("Path contains invalid characters.");
	}
	if (input.startsWith("/")) {
		throw new UserError("Use a path relative to the repository root.");
	}
	const parts = input.split("/").filter((p) => p.length > 0);
	for (const part of parts) {
		if (part === "." || part === "..") {
			throw new UserError("Path may not contain '.' or '..' segments.");
		}
		if (part.startsWith(".")) {
			throw new UserError("Hidden files and folders are not available.");
		}
		if (BLOCKED_NAME.test(part)) {
			throw new UserError("That file name is not available.");
		}
	}
	return parts.join("/");
}

// Reads are allowed from main and from dev/ branches only.
export function cleanRef(ref: string): string {
	const ok =
		ref === "main" ||
		(ref.length <= 100 &&
			/^dev\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(ref) &&
			!ref.includes(".."));
	if (!ok) throw new UserError('Branch must be "main" or start with "dev/".');
	return ref;
}

// Writes are allowed on dev/ branches only. Stricter than cleanRef: every
// segment must start with a letter or digit, and "main" is never accepted.
export function cleanDevBranch(branch: string): string {
	const ok =
		branch.length <= 100 &&
		/^dev\/[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(branch) &&
		!branch.includes("..") &&
		!branch.endsWith(".lock") &&
		!branch.endsWith(".");
	if (!ok) {
		throw new UserError(
			'Branch must start with "dev/" and use only letters, digits, ".", "_" and "-" (for example dev/add-save-system).',
		);
	}
	return branch;
}

export function visible(name: string): boolean {
	return !name.startsWith(".") && !BLOCKED_NAME.test(name);
}

export function ok(text: string) {
	return { content: [{ type: "text" as const, text }] };
}

export function failure(err: unknown) {
	let message = "Something went wrong.";
	if (err instanceof UserError) {
		message = err.message;
	} else {
		const status = (err as { status?: number } | null)?.status;
		if (status === 404) message = "Not found in the repository.";
		else if (status === 403 || status === 429) {
			message = "GitHub refused the request (rate limit or permissions). Try again later.";
		} else if (status === 409) {
			message = "The file or branch changed while saving. Read it again and retry.";
		} else if (status === 422) {
			message =
				"GitHub rejected the request (for example: the branch already exists, there are no changes, or a pull request is already open).";
		} else if (typeof status === "number") {
			message = `GitHub request failed (status ${status}).`;
		}
	}
	// Never include raw error objects: they could carry request details.
	return { content: [{ type: "text" as const, text: message }], isError: true };
}

// UTF-8 text -> base64 (safe for large strings).
export function toBase64(text: string): string {
	return bytesToBase64(new TextEncoder().encode(text));
}

export function bytesToBase64(bytes: Uint8Array): string {
	let bin = "";
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
	}
	return btoa(bin);
}

// Files that always need the Director's explicit review. Returned as short
// human-readable reasons; an empty list means nothing special.
export function sensitiveReasons(paths: string[]): string[] {
	const reasons = new Set<string>();
	for (const p of paths) {
		const lower = p.toLowerCase();
		if (lower === "project.godot" || lower.endsWith("/project.godot")) {
			reasons.add("project settings (project.godot)");
		}
		if (lower === "export_presets.cfg" || lower.endsWith("/export_presets.cfg")) {
			reasons.add("export presets (export_presets.cfg)");
		}
		if (/(^|\/)[^/]*save[^/]*\.gd$/.test(lower) || /(^|\/)saves?\//.test(lower)) {
			reasons.add("save-format code");
		}
		if (lower.startsWith(".github/")) {
			reasons.add("CI workflows (.github/)");
		}
	}
	return [...reasons];
}

// ---------------------------------------------------------------------------
// GitHub App private key handling.
//
// GitHub gives a PKCS#1 key ("BEGIN RSA PRIVATE KEY"), but the Workers
// WebCrypto API only accepts PKCS#8 ("BEGIN PRIVATE KEY"). This wraps the
// PKCS#1 bytes in the standard PKCS#8 envelope, so the .pem file from GitHub
// can be stored as a Cloudflare secret exactly as downloaded.
// ---------------------------------------------------------------------------

function derLength(n: number): number[] {
	if (n < 0x80) return [n];
	const bytes: number[] = [];
	let v = n;
	while (v > 0) {
		bytes.unshift(v & 0xff);
		v = Math.floor(v / 256);
	}
	return [0x80 | bytes.length, ...bytes];
}

function wrapPkcs1(pkcs1: Uint8Array): Uint8Array {
	const version = [0x02, 0x01, 0x00];
	// AlgorithmIdentifier: rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters
	const algorithm = [
		0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
	];
	const octetHeader = [0x04, ...derLength(pkcs1.length)];
	const innerLength = version.length + algorithm.length + octetHeader.length + pkcs1.length;
	const header = [0x30, ...derLength(innerLength)];
	const out = new Uint8Array(header.length + innerLength);
	let offset = 0;
	for (const part of [header, version, algorithm, octetHeader]) {
		out.set(part, offset);
		offset += part.length;
	}
	out.set(pkcs1, offset);
	return out;
}

function base64ToBytes(b64: string): Uint8Array {
	const bin = atob(b64);
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function toPem(b64: string): string {
	const lines = b64.match(/.{1,64}/g) ?? [];
	return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----`;
}

export function pemToPkcs8(pem: string): string {
	// Tolerate keys stored with literal "\n" sequences or odd whitespace.
	const text = pem.replace(/\\n/g, "\n").trim();
	const isPkcs1 = text.includes("-----BEGIN RSA PRIVATE KEY-----");
	const isPkcs8 = text.includes("-----BEGIN PRIVATE KEY-----");
	if (!isPkcs1 && !isPkcs8) {
		throw new UserError("The GitHub App private key on the server is not in a supported format.");
	}
	const b64 = text.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
	if (isPkcs8) return toPem(b64);
	return toPem(bytesToBase64(wrapPkcs1(base64ToBytes(b64))));
}
