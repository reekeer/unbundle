import { literalKey, parseProgram, t, traverse, type NodePath } from "../unpack/ast.ts";

const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const REACT_API = ["createElement", "createContext", "isValidElement", "useEffect", "useState"];
const DEVTOOLS = "__REACT_DEVTOOLS_GLOBAL_HOOK__";

function string(node: t.Node | null | undefined): string | undefined {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
}

function memberName(node: t.MemberExpression): string | null {
  return node.computed ? string(node.property) ?? null : literalKey(node.property);
}

function devtoolsInjection(ref: NodePath): boolean {
  const call = ref.parentPath;
  if (!call?.isCallExpression() || call.node.arguments[0] !== ref.node || !t.isMemberExpression(call.node.callee) ||
    memberName(call.node.callee) !== "inject" || !t.isIdentifier(call.node.callee.object)) return false;
  const receiver = call.node.callee.object.name;
  const binding = call.scope.getBinding(receiver);
  if (!binding) return receiver === DEVTOOLS;
  // React minifies the runtime hook to a local binding before calling inject.
  return binding.constant && binding.path.isVariableDeclarator() && t.isIdentifier(binding.path.node.init, { name: DEVTOOLS }) &&
    !binding.path.scope.getBinding(DEVTOOLS);
}

/** Read the captured React package's own export and ReactDOM's renderer registration, not fingerprint versions. */
export function reactRuntimeVersions(scripts: Iterable<string>): Map<string, string> {
  const react = new Set<string>();
  const dom = new Set<string>();
  for (const code of scripts) {
    const couldBeReact = REACT_API.every((key) => code.includes(key)) && /react\.(?:transitional\.)?element/.test(code);
    const couldBeDom = code.includes(DEVTOOLS) && code.includes("rendererPackageName") && code.includes("react-dom");
    if (!couldBeReact && !couldBeDom) continue;
    const commonJs = Symbol("exports");
    const receivers = new Map<object | symbol, { keys: Set<string>; versions: Set<string> }>();
    try {
      const ast = parseProgram(code);
      if ((ast as { errors?: unknown[] }).errors?.length) continue;
      traverse(ast, {
        AssignmentExpression(path) {
          if (!couldBeReact || path.node.operator !== "=" || !t.isMemberExpression(path.node.left) || !t.isIdentifier(path.node.left.object)) return;
          const name = memberName(path.node.left);
          if (!name || name !== "version" && !REACT_API.includes(name)) return;
          const object = path.node.left.object.name;
          const binding = path.scope.getBinding(object);
          // Either a CommonJS wrapper parameter or the module's actual exports object.
          const receiver = binding?.kind === "param" ? binding : !binding && object === "exports" ? commonJs : null;
          if (!receiver) return;
          const signature = receivers.get(receiver) ?? { keys: new Set<string>(), versions: new Set<string>() };
          signature.keys.add(name);
          if (name === "version") {
            const value = string(path.node.right);
            // An unrecognized assignment can't corroborate a literal assignment on the same object.
            signature.versions.add(value && SEMVER.test(value) ? value : "");
          }
          receivers.set(receiver, signature);
        },
        VariableDeclarator(path) {
          const { id, init } = path.node;
          if (!couldBeDom || !t.isIdentifier(id) || !t.isObjectExpression(init) || path.scope.getBinding(id.name)?.path.node !== path.node) return;
          const fields = new Map<string, t.Node>();
          for (const prop of init.properties) {
            if (!t.isObjectProperty(prop) || prop.computed) return;
            const key = literalKey(prop.key);
            if (!key || fields.has(key)) return;
            fields.set(key, prop.value);
          }
          if (string(fields.get("rendererPackageName")) !== "react-dom" || !fields.has("currentDispatcherRef") ||
            !(t.isNumericLiteral(fields.get("bundleType"), { value: 0 }) || t.isNumericLiteral(fields.get("bundleType"), { value: 1 }))) return;
          const version = string(fields.get("version"));
          const binding = path.scope.getBinding(id.name);
          if (version && SEMVER.test(version) && version === string(fields.get("reconcilerVersion")) &&
            binding?.constant && binding.referencePaths.some(devtoolsInjection)) dom.add(version);
        },
      });
    } catch { continue; }
    for (const { keys, versions } of receivers.values()) {
      if (REACT_API.every((name) => keys.has(name))) for (const version of versions) react.add(version);
    }
  }
  if (react.has("") || react.size > 1 || dom.size > 1) return new Map();
  const core = react.values().next().value;
  const renderer = dom.values().next().value;
  // One generated dependency graph cannot faithfully pin two incompatible React runtimes.
  if (core && renderer && core !== renderer) return new Map();
  const versions = new Map<string, string>();
  if (core) versions.set("react", core);
  if (renderer) versions.set("react-dom", renderer);
  return versions;
}
