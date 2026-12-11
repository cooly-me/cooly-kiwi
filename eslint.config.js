import js from "@eslint/js";
import tseslint from "typescript-eslint";

const MUTABLE_MODULE_VALUE =
  "No mutable module-scope value: wrap constants in Object.freeze() or keep state on an instance.";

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
    // Module-scope values are literals, functions, classes or Object.freeze(...) of them.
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
            selector: `${scope} > VariableDeclarator > :matches(NewExpression, ArrayExpression, ObjectExpression, ClassExpression)`,
            message: MUTABLE_MODULE_VALUE,
          },
          {
            selector: `${scope} > VariableDeclarator > :matches(TSAsExpression, TSSatisfiesExpression) > :matches(NewExpression, ArrayExpression, ObjectExpression)`,
            message: MUTABLE_MODULE_VALUE,
          },
          {
            // Calls (factories, IIFEs, Object.create) may return shared state; only
            // Object.freeze is allowed at module scope.
            selector: `${scope} > VariableDeclarator > CallExpression:not([callee.type='MemberExpression'][callee.object.name='Object'][callee.property.name='freeze'])`,
            message: MUTABLE_MODULE_VALUE,
          },
        ]),
        {
          selector:
            "Program > ExportDefaultDeclaration > :matches(ObjectExpression, ArrayExpression, NewExpression, CallExpression)",
          message: MUTABLE_MODULE_VALUE,
        },
        {
          selector: "PropertyDefinition[static=true][readonly!=true]",
          message: "No static mutable fields: keep state on an instance.",
        },
        {
          selector:
            "PropertyDefinition[static=true] > :matches(NewExpression, ArrayExpression, ObjectExpression, CallExpression:not([callee.type='MemberExpression'][callee.object.name='Object'][callee.property.name='freeze']))",
          message: "No static mutable values: keep state on an instance.",
        },
        {
          selector: "StaticBlock",
          message: "No static initialisation blocks: keep state on an instance.",
        },
      ],
    },
  },
);
