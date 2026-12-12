/**
 * `kiwi/no-module-state`: no mutable state at module scope in the server, its adapters and
 * Kiwi Connect. A Worker isolate (and a Node process) serves many corpora and requests, so
 * state lives on instances only. The contract (CONTRIBUTING.md, "What every change keeps true"):
 *
 * - Module-scope bindings are `const`; `let` and `var` are refused.
 * - A module-scope initializer (also of `export default`) is an immutable expression:
 *   a literal; a template, unary, binary, logical or conditional expression of immutable
 *   parts; an identifier or member read (an alias creates no state); a function, arrow
 *   function or class; `Object.freeze(x)` where every object or array literal inside `x`
 *   is itself frozen (so a frozen table is frozen all the way down; spreads of immutable
 *   values are allowed); a zod schema, that is a
 *   call chain rooted at the identifier `z` imported from "zod" (schemas are immutable
 *   builders); or a call of a module-local arrow function whose body is such an
 *   expression; or `new ImmutableCache(...)` of immutable arguments, `ImmutableCache`
 *   imported from "@kiwi/ports": the one cache a Worker isolate keeps across requests,
 *   which holds only frozen values derived from content-addressed inputs, filed under
 *   keys that name those inputs, and bounded in bytes. Everything else (other `new`, other
 *   calls, IIFEs, `Object.create`, bare object and array literals) is refused.
 * - In classes, static fields are `readonly` with immutable initializers, and static
 *   blocks are refused.
 */
const MESSAGE =
  "No mutable module-scope state: use an immutable expression (Object.freeze all the way down, a zod schema) or keep the state on an instance.";

function isObjectFreeze(node) {
  return (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "Object" &&
    node.callee.property.type === "Identifier" &&
    node.callee.property.name === "freeze"
  );
}

function chainRoot(node) {
  let current = node;
  for (;;) {
    if (current.type === "CallExpression") {
      current = current.callee;
    } else if (current.type === "MemberExpression") {
      current = current.object;
    } else if (current.type === "TSNonNullExpression") {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function importsCache(program) {
  return program.body.some(
    (statement) =>
      statement.type === "ImportDeclaration" &&
      statement.source.value === "@kiwi/ports" &&
      statement.importKind !== "type" &&
      statement.specifiers.some(
        (specifier) =>
          specifier.type === "ImportSpecifier" &&
          specifier.importKind !== "type" &&
          specifier.imported.name === "ImmutableCache" &&
          specifier.local.name === "ImmutableCache",
      ),
  );
}

function importsZod(program) {
  return program.body.some(
    (statement) =>
      statement.type === "ImportDeclaration" &&
      statement.source.value === "zod" &&
      statement.specifiers.some((specifier) => specifier.local.name === "z"),
  );
}

export default {
  meta: {
    type: "problem",
    docs: { description: "Refuse mutable state at module scope" },
    schema: [],
    messages: { state: MESSAGE },
  },
  create(context) {
    let zod = false;
    let cache = false;
    const localArrows = new Map();

    /** `inFreeze`: inside Object.freeze, where literals are checked, not refused. */
    function immutable(node, inFreeze, seen) {
      switch (node.type) {
        case "Literal":
        case "Identifier":
        case "ArrowFunctionExpression":
        case "FunctionExpression":
        case "ClassExpression":
        case "ThisExpression":
          return true;
        case "TemplateLiteral":
          return node.expressions.every((part) => immutable(part, false, seen));
        case "UnaryExpression":
          return immutable(node.argument, false, seen);
        case "BinaryExpression":
        case "LogicalExpression":
          return immutable(node.left, false, seen) && immutable(node.right, false, seen);
        case "ConditionalExpression":
          return (
            immutable(node.test, false, seen) &&
            immutable(node.consequent, false, seen) &&
            immutable(node.alternate, false, seen)
          );
        case "MemberExpression":
          return (
            immutable(node.object, false, seen) &&
            (!node.computed || immutable(node.property, false, seen))
          );
        case "TSAsExpression":
        case "TSSatisfiesExpression":
        case "TSNonNullExpression":
        case "TSTypeAssertion":
          return immutable(node.expression, inFreeze, seen);
        case "ObjectExpression":
          return (
            inFreeze &&
            node.properties.every((property) =>
              property.type === "SpreadElement"
                ? immutable(property.argument, false, seen)
                : property.type === "Property" &&
                  (!property.computed || immutable(property.key, false, seen)) &&
                  immutable(property.value, false, seen),
            )
          );
        case "ArrayExpression":
          return (
            inFreeze &&
            node.elements.every(
              (element) =>
                element === null ||
                immutable(
                  element.type === "SpreadElement" ? element.argument : element,
                  false,
                  seen,
                ),
            )
          );
        case "NewExpression":
          return (
            cache &&
            node.callee.type === "Identifier" &&
            node.callee.name === "ImmutableCache" &&
            node.arguments.every((argument) => immutable(argument, true, seen))
          );
        case "CallExpression": {
          if (isObjectFreeze(node)) {
            const [argument] = node.arguments;
            return argument !== undefined && immutable(argument, true, seen);
          }
          const root = chainRoot(node);
          if (zod && root.type === "Identifier" && root.name === "z") {
            return true;
          }
          if (
            node.callee.type === "Identifier" &&
            localArrows.has(node.callee.name) &&
            !seen.has(node.callee.name)
          ) {
            const arrow = localArrows.get(node.callee.name);
            const next = new Set(seen).add(node.callee.name);
            return (
              arrow.body.type !== "BlockStatement" &&
              immutable(arrow.body, false, next) &&
              node.arguments.every((argument) => immutable(argument, false, seen))
            );
          }
          return false;
        }
        default:
          return false;
      }
    }

    function checkDeclaration(declaration) {
      if (declaration.kind !== "const") {
        context.report({ node: declaration, messageId: "state" });
        return;
      }
      for (const declarator of declaration.declarations) {
        if (declarator.init !== null && !immutable(declarator.init, false, new Set())) {
          context.report({ node: declarator.init, messageId: "state" });
        }
      }
    }

    return {
      Program(program) {
        zod = importsZod(program);
        cache = importsCache(program);
        for (const statement of program.body) {
          const declaration =
            statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
          if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") {
            continue;
          }
          for (const declarator of declaration.declarations) {
            if (
              declarator.id.type === "Identifier" &&
              declarator.init?.type === "ArrowFunctionExpression"
            ) {
              localArrows.set(declarator.id.name, declarator.init);
            }
          }
        }
        for (const statement of program.body) {
          if (statement.type === "VariableDeclaration") {
            checkDeclaration(statement);
          } else if (
            statement.type === "ExportNamedDeclaration" &&
            statement.declaration?.type === "VariableDeclaration"
          ) {
            checkDeclaration(statement.declaration);
          } else if (
            statement.type === "ExportDefaultDeclaration" &&
            !statement.declaration.type.endsWith("Declaration") &&
            !immutable(statement.declaration, false, new Set())
          ) {
            context.report({ node: statement.declaration, messageId: "state" });
          }
        }
      },
      PropertyDefinition(node) {
        if (!node.static) {
          return;
        }
        if (!node.readonly || (node.value !== null && !immutable(node.value, false, new Set()))) {
          context.report({ node, messageId: "state" });
        }
      },
      StaticBlock(node) {
        context.report({ node, messageId: "state" });
      },
    };
  },
};
