/** The fake components as a module the bundled entry loads (`KIWI_COMPONENTS`). */
import { fakeComponents } from "@kiwi/server/testing";

export default (env: Readonly<Record<string, string | undefined>>) =>
  fakeComponents(env.KIWI_CORPUS_NAME ?? "default");
