import { literalKey, t, type NodePath } from "../unpack/ast.ts";

function localClass(program: NodePath<t.Program>, name: string, runtime: ReadonlySet<t.Node>): t.Class | null {
  const binding = program.scope.getOwnBinding(name);
  if (!binding?.constant) return null;
  const node = binding.path.node;
  if (t.isClassDeclaration(node) && runtime.has(node)) return node;
  return t.isVariableDeclarator(node) && t.isClassExpression(node.init) && binding.path.parent && runtime.has(binding.path.parent) ? node.init : null;
}

function method(cls: t.Class, name: string): t.ClassMethod | undefined {
  const candidate = cls.body.body.filter((m): m is t.ClassMethod =>
    t.isClassMethod(m) && !m.static && !m.computed && !m.async && !m.generator && literalKey(m.key) === name,
  );
  return candidate.length === 1 ? candidate[0] : undefined;
}

function member(node: t.Node | null | undefined, object: string | "this", property: string): boolean {
  return t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.property, { name: property }) &&
    (object === "this" ? t.isThisExpression(node.object) : t.isIdentifier(node.object, { name: object }));
}

function storesArguments(ctor: t.ClassMethod | undefined, fields: string[]): boolean {
  return !!ctor && fields.every((property, i) => {
    const argument = ctor.params[i];
    const param = t.isAssignmentPattern(argument) ? argument.left : argument;
    return t.isIdentifier(param) && ctor.body.body.some((statement) => {
      const assignment = t.isExpressionStatement(statement) ? statement.expression : null;
      return t.isAssignmentExpression(assignment, { operator: "=" }) && member(assignment.left, "this", property) &&
        t.isIdentifier(assignment.right, { name: param.name });
    });
  });
}

function parserTakesString(parser: t.Class): boolean {
  const startsWith = method(parser, "peekStartsWith");
  const param = startsWith?.params[0];
  const body = startsWith?.body.body;
  const returned = body?.length === 1 && t.isReturnStatement(body[0]) ? body[0].argument : null;
  return storesArguments(method(parser, "constructor"), ["remaining"]) && t.isIdentifier(param) && t.isCallExpression(returned) &&
    member(t.isMemberExpression(returned.callee) ? returned.callee.object : null, "this", "remaining") &&
    t.isMemberExpression(returned.callee) && !returned.callee.computed && t.isIdentifier(returned.callee.property, { name: "startsWith" }) &&
    returned.arguments.length === 1 && t.isIdentifier(returned.arguments[0], { name: param.name });
}

function serializerContract(serializer: t.Class): boolean {
  const constructorNames = ["UrlParser", "UrlTree"];
  if (serializer.superClass || serializer.decorators?.length || serializer.id && constructorNames.includes(serializer.id.name)) return false;
  const parse = method(serializer, "parse");
  if (!parse || parse.params.length !== 1 || !t.isIdentifier(parse.params[0]) || parse.body.body.length !== 2 || constructorNames.includes(parse.params[0].name)) return false;
  const [init, returned] = parse.body.body;
  const decl = t.isVariableDeclaration(init) && init.declarations.length === 1 ? init.declarations[0] : null;
  const tree = t.isReturnStatement(returned) ? returned.argument : null;
  if (!decl || !t.isIdentifier(decl.id) || constructorNames.includes(decl.id.name) || !t.isNewExpression(decl.init) || !t.isIdentifier(decl.init.callee, { name: "UrlParser" }) ||
    decl.init.arguments.length !== 1 || !t.isIdentifier(decl.init.arguments[0], { name: parse.params[0].name }) ||
    !t.isNewExpression(tree) || !t.isIdentifier(tree.callee, { name: "UrlTree" }) || tree.arguments.length !== 3) return false;
  const parser = decl.id.name;
  if (!["parseRootSegment", "parseQueryParams", "parseFragment"].every((name, i) => {
    const call = tree.arguments[i];
    return t.isCallExpression(call) && member(call.callee, parser, name) && call.arguments.length === 0;
  })) return false;
  const serialize = method(serializer, "serialize");
  if (!serialize || serialize.params.length !== 1 || !t.isIdentifier(serialize.params[0])) return false;
  const param = serialize.params[0].name;
  const reads = new Set<string>();
  const returns: Array<t.Expression | null | undefined> = [];
  t.traverseFast(serialize.body, (node) => {
    if (t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.object, { name: param }) && t.isIdentifier(node.property)) reads.add(node.property.name);
    if (t.isReturnStatement(node)) returns.push(node.argument);
  });
  return ["root", "queryParams", "fragment"].every((key) => reads.has(key)) && returns.length === 1 &&
    (t.isTemplateLiteral(returns[0]) || t.isStringLiteral(returns[0]));
}

function factoryToken(statement: t.Node, program: NodePath<t.Program>): t.ClassDeclaration | null {
  if (!t.isVariableDeclaration(statement) || statement.declarations.length !== 1) return null;
  const iife = statement.declarations[0]?.init;
  if (!t.isCallExpression(iife) || iife.arguments.length || !(t.isArrowFunctionExpression(iife.callee) || t.isFunctionExpression(iife.callee)) ||
    iife.callee.params.length || !t.isBlockStatement(iife.callee.body) || iife.callee.body.body.length !== 2) return null;
  const [cls, last] = iife.callee.body.body;
  if (!t.isClassDeclaration(cls) || !cls.id || cls.superClass || cls.decorators?.length || cls.body.body.length !== 2 ||
    !t.isReturnStatement(last) || !t.isIdentifier(last.argument, { name: cls.id.name })) return null;
  const props = cls.body.body.filter((m): m is t.ClassProperty => t.isClassProperty(m) && m.static && !m.computed);
  const factory = props.find((m) => literalKey(m.key) === "ɵfac");
  const service = props.find((m) => literalKey(m.key) === "ɵprov")?.value;
  if (!t.isFunctionExpression(factory?.value) || !t.isCallExpression(service) || !t.isIdentifier(service.callee) || service.arguments.length !== 1) return null;
  const binding = program.scope.getOwnBinding(service.callee.name);
  if (!t.isImportSpecifier(binding?.path.node) || literalKey(binding.path.node.imported) !== "ɵɵdefineService" ||
    !t.isImportDeclaration(binding.path.parent) || binding.path.parent.source.value !== "@angular/core") return null;
  // The token body may shadow the external API or captured class.
  const contracts = [service.callee.name, "DefaultUrlSerializer", "UrlTree", "InstanceType"];
  if (contracts.includes(cls.id.name) || t.isFunctionExpression(iife.callee) && iife.callee.id && contracts.includes(iife.callee.id.name)) return null;
  const opts = service.arguments[0];
  if (!t.isObjectExpression(opts) || opts.properties.length !== 2 || !opts.properties.every((prop) => t.isObjectProperty(prop) && !prop.computed)) return null;
  const value = (name: string) => opts.properties.find((prop): prop is t.ObjectProperty => t.isObjectProperty(prop) && literalKey(prop.key) === name)?.value;
  const creator = value("factory");
  const ctor = t.isArrowFunctionExpression(creator) && !creator.async && creator.params.length === 0 ? creator.body : null;
  return t.isIdentifier(value("token"), { name: cls.id.name }) && t.isNewExpression(ctor) &&
    t.isIdentifier(ctor.callee, { name: "DefaultUrlSerializer" }) && ctor.arguments.length === 0 ? cls : null;
}

function declaredMethod(name: string, parameter: string, argument: t.TSType, result: t.TSType): t.ClassProperty {
  const param = t.identifier(parameter);
  param.typeAnnotation = t.tsTypeAnnotation(argument);
  const type = t.tsFunctionType(null, [param], t.tsTypeAnnotation(result));
  const field = t.classProperty(t.identifier(name), null, t.tsTypeAnnotation(type));
  field.declare = true;
  return field;
}

// Angular's compiled UrlSerializer token no longer declares its abstract methods.
// Recover only the witnessed public contract. No constructor, factory or import moves.
export function restoreAngularRuntimeTypes(program: NodePath<t.Program>, runtime: ReadonlySet<t.Node>): void {
  if (program.scope.hasBinding("InstanceType", { noGlobals: true })) return;
  const parser = localClass(program, "UrlParser", runtime);
  const tree = localClass(program, "UrlTree", runtime);
  const serializer = localClass(program, "DefaultUrlSerializer", runtime);
  if (!parser || !tree || !serializer || !parserTakesString(parser) ||
    !storesArguments(method(tree, "constructor"), ["root", "queryParams", "fragment"]) || !serializerContract(serializer)) return;
  const tokens = [...runtime].flatMap((node) => factoryToken(node, program) ?? []);
  if (tokens.length !== 1) return;
  const urlTree = () => t.tsTypeReference(t.identifier("InstanceType"), t.tsTypeParameterInstantiation([t.tsTypeQuery(t.identifier("UrlTree"))]));
  tokens[0]!.body.body.unshift(
    declaredMethod("parse", "url", t.tsStringKeyword(), urlTree()),
    declaredMethod("serialize", "tree", urlTree(), t.tsStringKeyword()),
  );
}
