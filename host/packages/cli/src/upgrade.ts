import { join } from "node:path";
import { z } from "zod";
import { parse } from "./args.js";
import { UsageError } from "./deployment.js";
import { GITHUB_API } from "./github.js";
import type { Io, RunResult } from "./io.js";

/** The Kiwi project's repository, where releases are tagged `v<version>`. */
export const UPSTREAM = "cooly-me/cooly-kiwi";

/**
 * The operator CLI's package as the latest release attaches it: `npx <this URL> <command>`
 * runs it. A pre-release is run from its own tag's asset (`releases/download/<tag>/…`).
 */
export const RELEASE_TARBALL = `https://github.com/${UPSTREAM}/releases/latest/download/cooly-kiwi.tgz`;

export const UPGRADE_HELP = `kiwi upgrade: bring a newer Kiwi release into your copy of the repository

Run it in your copy (the repository the Deploy to Cloudflare button made, or your clone).
It fetches the release's tag, merges it into a new branch kiwi-upgrade/<tag>, and prints
what changed. It never deploys and never touches the deployment's data: push the branch and
merge it to deploy (Workers Builds), or rebuild and restart Node. Each release reads the
data of the one before.

A copy that shares no history with Kiwi's (one made from a release's files) is upgraded once
with --allow-unrelated-histories: the release its files are from is recorded as merged,
every file kept, so only the new release's changes are merged.

Options:
  --tag <tag>                    the release to bring in (default: the latest, vX.Y.Z)
  --repository <o/n>             where releases come from (default: ${UPSTREAM})
  --allow-unrelated-histories    connect a copy without Kiwi's history (once)`;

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

/** The version of Kiwi this copy holds: its operator CLI package's. */
async function copyVersion(io: Io): Promise<string> {
  const manifest = await io.readFile(join(io.cwd, "host", "packages", "cli", "package.json"));
  const version =
    manifest === null ? undefined : (JSON.parse(manifest) as { version?: unknown }).version;
  if (typeof version !== "string" || !TAG.test(`v${version}`)) {
    throw new UsageError("this repository holds no Kiwi version (host/packages/cli/package.json)");
  }
  return version;
}

/** Leaves a branch the upgrade made and could not finish: back where the person was. */
async function abandon(io: Io, start: string, branch: string): Promise<void> {
  await git(io, ["switch", start === "HEAD" ? "-" : start]);
  await git(io, ["branch", "-D", branch]);
}

export async function upgrade(io: Io, args: readonly string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    tag: { type: "string" },
    repository: { type: "string" },
    "allow-unrelated-histories": { type: "boolean", default: false },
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
  const upstream = `https://github.com/${repository}.git`;
  await gitOk(io, ["fetch", "--no-tags", upstream, `+${ref}:${ref}`]);
  const related = (await git(io, ["merge-base", "HEAD", ref])).code === 0;
  let since: string;
  let base: string | null = null;
  if (related) {
    if ((await git(io, ["merge-base", "--is-ancestor", ref, "HEAD"])).code === 0) {
      io.out(`Already at ${release.tag} or newer.`);
      return 0;
    }
    since = await gitOk(io, ["rev-parse", "HEAD"]);
  } else {
    // The repository shares no commit with Kiwi's: a copy made from a release's files (the
    // Deploy to Cloudflare button may copy them without their history). Its own version names
    // the release it was made from; recording that release as merged, with every file kept,
    // gives the real merge below a base, so it brings only the release's changes.
    const version = await copyVersion(io);
    const baseTag = `v${version}`;
    if (!values["allow-unrelated-histories"]) {
      io.err(
        `This repository shares no history with ${repository}: it looks like a copy of Kiwi ${baseTag}'s files. ` +
          `Run kiwi upgrade --allow-unrelated-histories once: on a new branch it records ${baseTag} as merged ` +
          `(your files stay exactly as they are), then merges ${release.tag}'s changes. Later upgrades need no flag.`,
      );
      return 2;
    }
    if (baseTag === release.tag) {
      io.err(`Already at ${release.tag}; run again once a newer release is out.`);
      return 0;
    }
    base = `refs/tags/${baseTag}`;
    await gitOk(io, ["fetch", "--no-tags", upstream, `+${base}:${base}`]);
    since = base;
  }
  const start = await gitOk(io, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const before = await gitOk(io, ["rev-parse", "HEAD"]);
  const branch = `kiwi-upgrade/${release.tag}`;
  await gitOk(io, ["switch", "-c", branch]);
  if (base !== null) {
    const recorded = await git(io, [
      "merge",
      "-s",
      "ours",
      "--allow-unrelated-histories",
      "--no-edit",
      "-m",
      `Record Kiwi ${base.slice("refs/tags/".length)} as this copy's base`,
      base,
    ]);
    if (recorded.code !== 0) {
      await abandon(io, start, branch);
      throw new Error(
        `git could not record the base: ${(recorded.stderr || recorded.stdout).trim()}`,
      );
    }
  }
  const merged = await git(io, ["merge", "--no-edit", "-m", `Merge Kiwi ${release.tag}`, ref]);
  const conflicts =
    merged.code === 0 ? "" : await gitOk(io, ["diff", "--name-only", "--diff-filter=U"]);
  if (merged.code !== 0 && conflicts === "") {
    await git(io, ["merge", "--abort"]);
    await abandon(io, start, branch);
    throw new Error(
      `git could not merge ${release.tag}: ${(merged.stderr || merged.stdout).trim()}`,
    );
  }
  const changed = await gitOk(io, ["log", "--oneline", "--no-merges", `${since}..${ref}`]);
  io.out(`Kiwi ${release.tag} (${release.url}) brings:`);
  for (const line of changed.split("\n").filter(Boolean).slice(0, 100)) {
    io.out(`  ${line}`);
  }
  if (merged.code !== 0) {
    io.err(`The merge on ${branch} stopped at conflicts in:`);
    for (const path of conflicts.split("\n").filter(Boolean)) io.err(`  ${path}`);
    io.err(
      `Resolve them and commit, then push the branch; or run git merge --abort && git switch ${start} to leave it.`,
    );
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
