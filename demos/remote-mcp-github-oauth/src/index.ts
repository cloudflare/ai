import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { Octokit } from "octokit";
import { z } from "zod";
import { GitHubHandler } from "./github-handler";
import {
	MAX_FILE_BYTES,
	UserError,
	cleanPath,
	cleanRef,
	failure,
	ok,
	visible,
} from "./guards";
import { registerWriteTools } from "./write-tools";

// Context from the auth process, encrypted and stored in the auth token.
type Props = {
	login: string;
	name: string;
	email: string;
	accessToken: string;
};

// ---------------------------------------------------------------------------
// Reactor Tycoon Development MCP  -  Milestones 7-8: read tools + controlled write tools
//
// The ONE repository this server may read. It is never taken from tool input.
// ---------------------------------------------------------------------------
const OWNER = "ReactToFutility";
const REPO = "reactor-tycoon";

const MAX_LIST_ENTRIES = 200; // cap directory listings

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
		version: "0.2.0",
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

	// Milestone 8: write tools (dev/ branches and pull requests only).
	// Secrets come from Cloudflare; if they are not set, the tools fail politely.
	const secrets = env as unknown as {
		GH_APP_ID?: string;
		GH_APP_INSTALLATION_ID?: string;
		GH_APP_PRIVATE_KEY?: string;
	};
	registerWriteTools(
		server,
		{
			owner: OWNER,
			repo: REPO,
			appId: secrets.GH_APP_ID,
			installationId: secrets.GH_APP_INSTALLATION_ID,
			privateKey: secrets.GH_APP_PRIVATE_KEY,
		},
		props.accessToken,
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
