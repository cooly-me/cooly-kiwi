import { z } from "zod";
import { parse } from "./args.js";
import { UsageError } from "./deployment.js";
import { GITHUB_API } from "./github.js";
import type { Io, RunResult } from "./io.js";

/** The Kiwi project's repository, where releases are tagged `v<version>`. */
export const UPSTREAM = "cooly-me/cooly-kiwi";

export const UPGRADE_HELP = `kiwi upgrade: bring a newer Kiwi release into your copy of the repository

Run it in your copy (the repository the Deploy to Cloudflare button made, or your clone).
It fetches the release's tag, merges it into a new branch kiwi-upgrade/<tag>, and prints
what changed. It never deploys and never touches the deployment's data: push the branch and
merge it to deploy (Workers Builds), or rebuild and restart Node. Each release reads the
data of the one before.

Options:
  --tag <tag>          the release to bring in (default: the latest, vX.Y.Z)
  --repository <o/n>   where releases come from (default: ${UPSTREAM})`;

const releaseSchema = z.object({ tag_name: z.string(), html_url: z.string() });
const TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

async function git(io: Io, args: readonly string[]): Promise<RunResult> {
  return io.run("git", args, { cwd: io.cwd });
}

async function gitOk(io: Io, args: readonly string[]): Promise<string> {
  const result = await git(io, args);
  if (result.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout.trim();
}

async function latestRelease(io: Io, repository: string): Promise<{ tag: string; url: string }> {
  const response = await io.fetch(`${GITHUB_API}/repos/${repository}/releases/latest`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "kiwi-cli" },
  });
  if (!response.ok) {
    throw new Error(`GitHub has no latest release of ${repository} (${response.status})`);
  }
  const release = releaseSchema.safeParse(await response.json());
  if (!release.success) {
    throw new Error("GitHub answered the latest release with an unexpected shape");
  }
  return { tag: release.data.tag_name, url: release.data.html_url };
}

export async function upgrade(io: Io, args: readonly string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    tag: { type: "string" },
    repository: { type: "string" },
  });
  if (positionals.length > 0) throw new UsageError("usage: kiwi upgrade [--tag vX.Y.Z]");
  const repository = values.repository ?? UPSTREAM;
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository)) {
    throw new UsageError("--repository is owner/name");
  }
  if (values.tag !== undefined && !TAG.test(values.tag)) {
    throw new UsageError(`${values.tag} is not a release tag (vX.Y.Z)`);
  }
  if ((await git(io, ["rev-parse", "--is-inside-work-tree"])).stdout.trim() !== "true") {
    throw new UsageError("run kiwi upgrade in your copy of the Kiwi repository");
  }
  if ((await gitOk(io, ["status", "--porcelain"])) !== "") {
    throw new UsageError("commit or stash your changes first: the working tree is not clean");
  }
  const release =
    values.tag === undefined
      ? await latestRelease(io, repository)
      : { tag: values.tag, url: `https://github.com/${repository}/releases/tag/${values.tag}` };
  if (!TAG.test(release.tag)) {
    throw new Error(`the latest release's tag ${release.tag} is not vX.Y.Z`);
  }
  const ref = `refs/tags/${release.tag}`;
  await gitOk(io, ["fetch", "--no-tags", `https://github.com/${repository}.git`, `+${ref}:${ref}`]);
  if ((await git(io, ["merge-base", "--is-ancestor", ref, "HEAD"])).code === 0) {
    io.out(`Already at ${release.tag} or newer.`);
    return 0;
  }
  const before = await gitOk(io, ["rev-parse", "HEAD"]);
  const branch = `kiwi-upgrade/${release.tag}`;
  await gitOk(io, ["switch", "-c", branch]);
  const merged = await git(io, ["merge", "--no-edit", "-m", `Merge Kiwi ${release.tag}`, ref]);
  const changed = await gitOk(io, ["log", "--oneline", "--no-merges", `${before}..${ref}`]);
  io.out(`Kiwi ${release.tag} (${release.url}) brings:`);
  for (const line of changed.split("\n").filter(Boolean).slice(0, 100)) {
    io.out(`  ${line}`);
  }
  if (merged.code !== 0) {
    const conflicts = await gitOk(io, ["diff", "--name-only", "--diff-filter=U"]);
    io.err(`The merge on ${branch} stopped at conflicts in:`);
    for (const path of conflicts.split("\n").filter(Boolean)) io.err(`  ${path}`);
    io.err("Resolve them, commit, then push the branch.");
    return 1;
  }
  const files = await gitOk(io, ["diff", "--name-only", before, "HEAD"]);
  if (files.split("\n").includes("wrangler.jsonc")) {
    io.err(
      "The release changes wrangler.jsonc: review the diff, which keeps your variables where they differ.",
    );
  }
  io.err(
    `Merged ${release.tag} into the branch ${branch}. Push it and merge it into your production branch to deploy; on Node, rebuild and restart. No data is touched.`,
  );
  return 0;
}
