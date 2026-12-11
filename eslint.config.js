import noModuleState from "./eslint/no-module-state.js";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "target/**",
      "**/*.generated.*",
      "**/.wrangler/**",
      "host/packages/engine-wasm/wasm/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      "no-console": "error",
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // No module-scope mutable state (eslint/no-module-state.js states the contract).
    files: ["host/packages/*/src/**/*.ts", "apps/*/src/**/*.ts"],
    plugins: { kiwi: { rules: { "no-module-state": noModuleState } } },
    rules: { "kiwi/no-module-state": "error" },
  },
);
