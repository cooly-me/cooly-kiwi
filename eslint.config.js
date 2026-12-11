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
    // No module-scope mutable state in the server and its adapters: a Worker isolate (and a
    // Node process) serves many corpora and requests, so state lives on instances only.
    files: ["host/packages/*/src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          "Program > VariableDeclaration",
          "Program > ExportNamedDeclaration > VariableDeclaration",
        ].flatMap((scope) => [
          {
            selector: `${scope}[kind!='const']`,
            message: "No module-scope `let` or `var`: keep state on an instance.",
          },
          {
            selector: `${scope} > VariableDeclarator > :matches(NewExpression, ArrayExpression, ObjectExpression)`,
            message:
              "No mutable module-scope value: wrap constants in Object.freeze() or keep state on an instance.",
          },
          {
            selector: `${scope} > VariableDeclarator > :matches(TSAsExpression, TSSatisfiesExpression) > :matches(NewExpression, ArrayExpression, ObjectExpression)`,
            message:
              "No mutable module-scope value: wrap constants in Object.freeze() or keep state on an instance.",
          },
        ]),
      ],
    },
  },
);
