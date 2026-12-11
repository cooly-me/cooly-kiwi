import { assertSecretName, requireSecret, type Secrets } from "@kiwi/ports";

interface SecretsStoreSecret {
  get(): Promise<string>;
}

function isStoreSecret(value: unknown): value is SecretsStoreSecret {
  return (
    typeof value === "object" &&
    value !== null &&
    "get" in value &&
    typeof value.get === "function" &&
    !("put" in value)
  );
}

/**
 * Secrets from the Worker's environment: `wrangler secret put` values (strings) and
 * Secrets Store bindings. Other bindings with a secret's name are not secrets.
 */
export class WorkerSecrets implements Secrets {
  constructor(readonly env: Readonly<Record<string, unknown>>) {}

  async get(name: string): Promise<string | null> {
    assertSecretName(name);
    const value = this.env[name];
    const secret =
      typeof value === "string" ? value : isStoreSecret(value) ? await value.get() : null;
    return secret === null || secret === "" ? null : secret;
  }

  require(name: string): Promise<string> {
    return requireSecret(this, name);
  }
}
