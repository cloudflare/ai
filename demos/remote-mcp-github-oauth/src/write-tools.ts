// ---------------------------------------------------------------------------
// Reactor Tycoon Development MCP  -  Milestone 8: controlled write tools
//
// What these tools can do:   create dev/ branches, commit text files to dev/
//                            branches, open pull requests into main.
// What they can NEVER do:    write to main, merge, delete, force-push, touch
//                            another repository, or run a free-form command.
//
// Writes use a short-lived GitHub App installation token, limited to this one
// repository and to Contents + Pull requests write. The token is created per
// call from Cloudflare secrets and is never stored or returned. Reads of pull
// requests use the signed-in user's own (read-only) token.
// ---------------------------------------------------------------------------

import type { McpServer } from "@modelcontextprotocol/server";
import { App, Octokit } from "octokit";
import { z } from "zod";
import {
	MAX_FILE_BYTES,
	UserError,
	cleanDevBranch,
	cleanPath,
	failure,
	ok,
	pemToPkcs8,
	sensitiveReasons,
	toBase64,
} from "./guards";

export type WriteConfig = {
	owner: string;
	repo: string;
	appId?: string;
	installationId?: string;
	privateKey?: string;
};

const MAX_PR_FILES = 100;
const MAX_BODY_CHARS = 5000;

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const writes = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
};

async function writeOctokit(cfg: WriteConfig): Promise<Octokit> {
	if (!cfg.appId || !cfg.installationId || !cfg.privateKey) {
		throw new UserError(
			"Write tools are not set up yet: the GitHub App secrets are missing on the server.",
		);
	}
	const app = new App({ appId: cfg.appId, privateKey: pemToPkcs8(cfg.privateKey) });
	// Narrow the token to this repository and to the two permissions we use,
	// even though the App itself may hold more.
	const res = await app.octokit.request("POST /app/installations/{installation_id}/access_tokens", {
		installation_id: Number(cfg.installationId),
		repositories: [cfg.repo],
		permissions: { contents: "write", pull_requests: "write" },
	});
	return new Octokit({ auth: res.data.token });
}

function reviewNote(reasons: string[]): string {
	return reasons.length > 0
		? `**Needs Director review:** this pull request changes ${reasons.join(", ")}.`
		: "";
}

export function registerWriteTools(
	server: McpServer,
	cfg: WriteConfig,
	userToken: string,
): void {
	const { owner, repo } = cfg;

	server.registerTool(
		"create_dev_branch",
		{
			description:
				"Create a new dev/ branch in the game repository, starting from the current main. The name must start with 'dev/'. Fails if the branch already exists.",
			inputSchema: z.object({
				branch: z.string().min(5).max(100).describe("New branch name, e.g. 'dev/add-save-system'."),
			}),
			annotations: writes,
		},
		async ({ branch }) => {
			try {
				const safeBranch = cleanDevBranch(branch);
				const octokit = await writeOctokit(cfg);
				const main = await octokit.rest.git.getRef({ owner, repo, ref: "heads/main" });
				await octokit.rest.git.createRef({
					owner,
					repo,
					ref: `refs/heads/${safeBranch}`,
					sha: main.data.object.sha,
				});
				return ok(`Created ${safeBranch} from main (${main.data.object.sha.slice(0, 7)}).`);
			} catch (err) {
				return failure(err);
			}
		},
	);

	server.registerTool(
		"write_file",
		{
			description:
				"Create or replace one text file on a dev/ branch (one commit). Never writes to main. Hidden files and folders (such as .github) and secret-looking names are refused. Max about 100 KB.",
			inputSchema: z.object({
				branch: z.string().min(5).max(100).describe("Existing dev/ branch to commit to."),
				path: z.string().min(1).max(300).describe("File path, e.g. 'game/core/save_manager.gd'."),
				content: z.string().max(MAX_FILE_BYTES).describe("Full new contents of the file (UTF-8 text)."),
				message: z.string().min(3).max(300).describe("Commit message."),
			}),
			annotations: writes,
		},
		async ({ branch, path, content, message }) => {
			try {
				const safeBranch = cleanDevBranch(branch);
				const safePath = cleanPath(path);
				if (!safePath) throw new UserError("Give a file path.");
				if (content.includes("\u0000")) throw new UserError("Binary content is not supported.");
				if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
					throw new UserError(`File is too large (limit ${MAX_FILE_BYTES} bytes).`);
				}
				const octokit = await writeOctokit(cfg);

				// If the file already exists on the branch, GitHub needs its current sha.
				let sha: string | undefined;
				try {
					const existing = await octokit.rest.repos.getContent({
						owner,
						repo,
						path: safePath,
						ref: safeBranch,
					});
					if (Array.isArray(existing.data)) {
						throw new UserError("That path is a folder, not a file.");
					}
					sha = (existing.data as { sha?: string }).sha;
				} catch (err) {
					if ((err as { status?: number } | null)?.status !== 404) throw err;
				}

				const res = await octokit.rest.repos.createOrUpdateFileContents({
					owner,
					repo,
					path: safePath,
					message: message.trim(),
					content: toBase64(content),
					branch: safeBranch,
					...(sha ? { sha } : {}),
				});
				const flags = sensitiveReasons([safePath]);
				return ok(
					`${sha ? "Updated" : "Created"} ${safePath} on ${safeBranch} ` +
						`(commit ${res.data.commit.sha?.slice(0, 7) ?? "unknown"}).` +
						(flags.length > 0 ? `\nNote: this is ${flags.join(", ")} and needs Director review.` : ""),
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	server.registerTool(
		"open_pull_request",
		{
			description:
				"Open a pull request from a dev/ branch into main. Only the Director merges. Changes to project settings, export presets, save-format code or CI are flagged in the pull request for review.",
			inputSchema: z.object({
				branch: z.string().min(5).max(100).describe("The dev/ branch to merge from."),
				title: z.string().min(3).max(200).describe("Pull request title."),
				body: z.string().max(MAX_BODY_CHARS).default("").describe("Pull request description."),
			}),
			annotations: writes,
		},
		async ({ branch, title, body }) => {
			try {
				const safeBranch = cleanDevBranch(branch);
				const octokit = await writeOctokit(cfg);
				const pr = await octokit.rest.pulls.create({
					owner,
					repo,
					title: title.trim(),
					head: safeBranch,
					base: "main",
					body,
				});
				const files = await octokit.rest.pulls.listFiles({
					owner,
					repo,
					pull_number: pr.data.number,
					per_page: MAX_PR_FILES,
				});
				const reasons = sensitiveReasons(files.data.map((f) => f.filename));
				if (reasons.length > 0) {
					await octokit.rest.pulls.update({
						owner,
						repo,
						pull_number: pr.data.number,
						body: `${reviewNote(reasons)}\n\n${body}`.trim(),
					});
				}
				return ok(
					`Opened pull request #${pr.data.number}: ${pr.data.html_url}\n` +
						(reasons.length > 0
							? `Flagged for Director review: ${reasons.join(", ")}.`
							: "No review flags."),
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	// A pull request is only visible here if it comes from a dev/ branch of this
	// same repository. Pull requests from strangers (forks) are never shown, so
	// their text cannot reach the model through this server.
	function isOurs(pr: { head: { ref: string; repo?: { full_name?: string } | null } }): boolean {
		return pr.head.ref.startsWith("dev/") && pr.head.repo?.full_name === `${owner}/${repo}`;
	}

	server.registerTool(
		"get_pull_request",
		{
			description:
				"Show one pull request that comes from a dev/ branch of the game repository: status, branches, changed files and description.",
			inputSchema: z.object({
				number: z.number().int().positive().describe("Pull request number."),
			}),
			annotations: readOnly,
		},
		async ({ number }) => {
			try {
				const octokit = new Octokit({ auth: userToken });
				const pr = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
				if (!isOurs(pr.data)) {
					throw new UserError("That pull request is not available (only dev/ branch pull requests are shown).");
				}
				const files = await octokit.rest.pulls.listFiles({
					owner,
					repo,
					pull_number: number,
					per_page: MAX_PR_FILES,
				});
				const fileLines = files.data.map((f) => `${f.status}  ${f.filename} (+${f.additions} -${f.deletions})`);
				const more =
					pr.data.changed_files > MAX_PR_FILES
						? `\n...and ${pr.data.changed_files - MAX_PR_FILES} more files not shown.`
						: "";
				const state = pr.data.merged ? "merged" : pr.data.state;
				return ok(
					[
						`#${pr.data.number} ${pr.data.title}`,
						`State: ${state}${pr.data.draft ? " (draft)" : ""}   Mergeable: ${pr.data.mergeable_state}`,
						`${pr.data.head.ref} -> ${pr.data.base.ref}`,
						pr.data.html_url,
						"",
						`Changed files (${pr.data.changed_files}):`,
						fileLines.join("\n") + more,
						"",
						"Description:",
						(pr.data.body ?? "(none)").slice(0, MAX_BODY_CHARS),
					].join("\n"),
				);
			} catch (err) {
				return failure(err);
			}
		},
	);

	server.registerTool(
		"list_pull_requests",
		{
			description:
				"List recent pull requests that come from dev/ branches of the game repository (open by default).",
			inputSchema: z.object({
				state: z.enum(["open", "closed", "all"]).default("open").describe("Which pull requests to list."),
			}),
			annotations: readOnly,
		},
		async ({ state }) => {
			try {
				const octokit = new Octokit({ auth: userToken });
				const res = await octokit.rest.pulls.list({
					owner,
					repo,
					state,
					per_page: 50,
					sort: "updated",
					direction: "desc",
				});
				const lines = res.data
					.filter((pr) => isOurs(pr))
					.map((pr) => `#${pr.number}  ${pr.state}  ${pr.head.ref}  ${pr.title}`);
				return ok(lines.join("\n") || "No matching pull requests.");
			} catch (err) {
				return failure(err);
			}
		},
	);
}
