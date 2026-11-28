import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { Octokit } from "octokit";
import { z } from "zod";
import { GitHubHandler } from "./github-handler";

// Context from the auth process, encrypted and stored in the auth token.
type Props = {
	login: string;
	name: string;
	email: string;
	accessToken: string;
};

// ---------------------------------------------------------------------------
// Reactor Tycoon Development MCP  -  Milestone 7: read-only project tools
//
// The ONE repository this server may read. It is never taken from tool input.
// ---------------------------------------------------------------------------
const OWNER = "ReactToFutility";
const REPO = "reactor-tycoon";

const MAX_FILE_BYTES = 100_000; // refuse to return files bigger than ~100 KB
const MAX_LIST_ENTRIES = 200; // cap directory listings

// File or folder names that are never listed or read.
const BLOCKED_NAME =
	/(secret|password|passwd|token|credential|\.env|\.pem|\.key|\.keystore|\.jks|id_rsa)/i;

// Errors we are happy to show to the user as-is.
class UserError extends Error {}

function cleanPath(input: string): string {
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
function cleanRef(ref: string): string {
	const ok =
		ref === "main" ||
		(ref.length <= 100 &&
			/^dev\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(ref) &&
			!ref.includes(".."));
	if (!ok) throw new UserError('Branch must be "main" or start with "dev/".');
	return ref;
}

function ok(text: string) {
	return { content: [{ type: "text" as const, text }] };
}

function failure(err: unknown) {
	let message = "Something went wrong.";
	if (err instanceof UserError) {
		message = err.message;
	} else {
		const status = (err as { status?: number } | null)?.status;
		if (status === 404) message = "Not found in the repository.";
		else if (status === 403 || status === 429) {
			message = "GitHub refused the request (rate limit or permissions). Try again later.";
		} else if (typeof status === "number") {
			message = `GitHub request failed (status ${status}).`;
		}
	}
	// Never include raw error objects: they could carry request details.
	return { content: [{ type: "text" as const, text: message }], isError: true };
}

function visible(name: string): boolean {
	return !name.startsWith(".") && !BLOCKED_NAME.test(name);
}

async function readTextFile(octokit: Octokit, path: string, ref: string) {
	const res = await octokit.rest.repos.getContent({ owner: OWNER, repo: REPO, path, ref });
	const data = res.data as unknown;
	if (Array.isArray(data)) throw new UserError("That path is a folder, not a file.");
	const file = data as { type?: string; size?: number; content?: string; encoding?: string };
	if (file.type !== "file") throw new UserError("That path is not a regular file.");
	const size = file.size ?? 0;
	if (size > MAX_FILE_BYTES) {
		throw new UserError(`File is too large (${size} bytes; limit ${MAX_FILE_BYTES}).`);
	}
	if (file.encoding !== "base64" || typeof file.content !== "string") {
		throw new UserError("File contents are not available.");
	}
	const binary = atob(file.content.replace(/\s/g, ""));
	const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		throw new UserError("That file is not text (binary files are not supported).");
	}
	if (text.includes("\u0000")) {
		throw new UserError("That file is not text (binary files are not supported).");
	}
	return { text, size };
}

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

function createServer() {
	const server = new McpServer({
		name: "Reactor Tycoon Development MCP",
		version: "0.1.0",
	});
	const props = getMcpAuthContext()?.props as Props | undefined;

	// Fail closed: with no authenticated user, expose no tools at all.
	if (!props) return server;

	server.registerTool(
		"project_overview",
		{
			description:
				"Summarize the Reactor Tycoon game repository: default branch, last push, top-level contents, and docs/PROJECT_STATE.md.",
			annotations: readOnly,
		},
		async () => {
			try {
				const octokit = new Octokit({ auth: props.accessToken });
				const [repo, root, state] = await Promise.all([
					octokit.rest.repos.get({ owner: OWNER, repo: REPO }),
					octokit.rest.repos.getContent({ owner: OWNER, repo: REPO, path: "" }),
					readTextFile(octokit, "docs/PROJECT_STATE.md", "main").catch(() => null),
				]);
				const names = (Array.isArray(root.data) ? root.data : [])
					.filter((e) => visible(e.name))
					.map((e) => (e.type === "dir" ? `${e.name}/` : e.name));
				const lines = [
					`Repository: ${OWNER}/${REPO}`,
					`Default branch: ${repo.data.default_branch}`,
					`Last push: ${repo.data.pushed_at ?? "unknown"}`,
					`Top level: ${names.join(", ") || "(empty)"}`,
					"",
					state
						? `--- docs/PROJECT_STATE.md ---\n${state.text}`
						: "docs/PROJECT_STATE.md was not found.",
				];
				return ok(lines.join("\n"));
			} catch (err) {
				return failure(err);
			}
		},
	);

	server.registerTool(
		"list_project_files",
		{
			description:
				"List the files and folders in one directory of the game repository (not recursive). Leave path empty for the root.",
			inputSchema: z.object({
				path: z.string().max(300).default("").describe("Folder path, e.g. 'docs' or 'game/core'."),
				ref: z.string().max(100).default("main").describe("Branch: 'main' or a 'dev/...' branch."),
			}),
			annotations: readOnly,
		},
		async ({ path, ref }) => {
			try {
				const safePath = cleanPath(path);
				const safeRef = cleanRef(ref);
				const octokit = new Octokit({ auth: props.accessToken });
				const res = await octokit.rest.repos.getContent({
					owner: OWNER,
					repo: REPO,
					path: safePath,
					ref: safeRef,
				});
				if (!Array.isArray(res.data)) {
					throw new UserError("That path is a file. Use read_project_file instead.");
				}
				const entries = res.data
					.filter((e) => visible(e.name))
					.sort((a, b) =>
						a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1,
					);
				const shown = entries.slice(0, MAX_LIST_ENTRIES).map((e) =>
					e.type === "dir" ? `dir   ${e.name}/` : `file  ${e.name} (${e.size} bytes)`,
				);
				const more =
					entries.length > MAX_LIST_ENTRIES
						? `\n...and ${entries.length - MAX_LIST_ENTRIES} more entries not shown.`
						: "";
				return ok(
					`${OWNER}/${REPO} @ ${safeRef}  /${safePath}\n` +
						(shown.join("\n") || "(empty folder)") +
						more,
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	server.registerTool(
		"read_project_file",
		{
			description:
				"Read one text file from the game repository (up to about 100 KB). Binary files are not supported.",
			inputSchema: z.object({
				path: z.string().min(1).max(300).describe("File path, e.g. 'project.godot' or 'docs/DECISIONS.md'."),
				ref: z.string().max(100).default("main").describe("Branch: 'main' or a 'dev/...' branch."),
			}),
			annotations: readOnly,
		},
		async ({ path, ref }) => {
			try {
				const safePath = cleanPath(path);
				if (!safePath) throw new UserError("Give a file path.");
				const safeRef = cleanRef(ref);
				const octokit = new Octokit({ auth: props.accessToken });
				const { text, size } = await readTextFile(octokit, safePath, safeRef);
				return ok(`File: ${safePath} @ ${safeRef} (${size} bytes)\n\n${text}`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	return server;
}

const mcpHandler = createMcpHandler(createServer);
const apiHandler = {
	fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
		return mcpHandler(request, bindings, ctx);
	},
} satisfies ExportedHandler<Env>;

export default new OAuthProvider<Env>({
	apiHandler,
	apiRoute: "/mcp",
	authorizeEndpoint: "/authorize",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GitHubHandler as any,
	tokenEndpoint: "/token",
	// The URL MCP clients connect to. Every token is bound to it.
	resourceMetadata: { resource: env.MCP_RESOURCE },
});
