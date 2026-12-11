import { github } from "@kiwi/connect-client";
import { z } from "zod";
import type { Io } from "./io.js";

/** GitHub's REST API; tests answer it through the `Io`'s fetch. */
export const GITHUB_API = "https://api.github.com";

const userSchema = z.object({ id: z.number().int(), login: z.string() });
const installationsSchema = z.object({
  installations: z.array(
    z.object({
      id: z.number().int().positive(),
      account: z.object({ id: z.number().int(), login: z.string(), type: z.string() }),
    }),
  ),
});
const repositoriesSchema = z.object({
  repositories: z.array(z.object({ full_name: z.string() })),
});

export interface Installation {
  readonly id: number;
  readonly account: { readonly id: number; readonly login: string };
  readonly type: "User" | "Organization";
}

const PER_PAGE = 100;
const MAX_PAGES = 10;

async function get<T>(io: Io, token: string, path: string, schema: z.ZodType<T>): Promise<T> {
  const response = await io.fetch(`${GITHUB_API}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "kiwi-cli",
      authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub refused ${path.split("?")[0]} (${response.status})`);
  }
  const parsed = schema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error(`GitHub answered ${path.split("?")[0]} with an unexpected shape`);
  }
  return parsed.data;
}

/** The signed-in person: the device flow's user. */
export function currentUser(io: Io, token: string): Promise<{ id: number; login: string }> {
  return get(io, token, "/user", userSchema);
}

/**
 * The installations of Kiwi Connect's GitHub App the person administers: their own account's,
 * and those of organisations they own (the check Connect makes at registration).
 */
export async function administeredInstallations(io: Io, token: string): Promise<Installation[]> {
  const user = await currentUser(io, token);
  const all: Installation[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { installations } = await get(
      io,
      token,
      `/user/installations?per_page=${PER_PAGE}&page=${page}`,
      installationsSchema,
    );
    for (const entry of installations) {
      all.push({
        id: entry.id,
        account: { id: entry.account.id, login: entry.account.login },
        type: entry.account.type === "Organization" ? "Organization" : "User",
      });
    }
    if (installations.length < PER_PAGE) break;
  }
  const fetch = (input: Request | string | URL, init?: RequestInit) => io.fetch(input, init);
  const administered: Installation[] = [];
  for (const installation of all) {
    if (installation.type === "User") {
      if (installation.account.id === user.id) administered.push(installation);
    } else if (
      await github.isActiveOrgOwner(
        fetch,
        { api: GITHUB_API, web: github.GITHUB_WEB },
        token,
        installation.account,
      )
    ) {
      administered.push(installation);
    }
  }
  return administered;
}

/** The repositories an installation covers, as `owner/name`. */
export async function installationRepositories(
  io: Io,
  token: string,
  installationId: number,
): Promise<string[]> {
  const names: string[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { repositories } = await get(
      io,
      token,
      `/user/installations/${installationId}/repositories?per_page=${PER_PAGE}&page=${page}`,
      repositoriesSchema,
    );
    names.push(...repositories.map((repository) => repository.full_name));
    if (repositories.length < PER_PAGE) break;
  }
  return names;
}
