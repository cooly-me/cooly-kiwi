import { ConfigError, readConfig, type DeploymentConfig } from "@kiwi/server";

/**
 * The Worker's deployment configuration. A Worker has no file system or `git`, so a local
 * repository (`KIWI_SOURCE`) is refused here rather than when a build first reads it.
 */
export function workerConfig(vars: Readonly<Record<string, unknown>>): DeploymentConfig {
  const config = readConfig(vars);
  if (config.source !== null) {
    throw new ConfigError(
      "KIWI_SOURCE serves a local Git repository, which only the Node server reads: unset it on a Worker",
    );
  }
  return config;
}
