import ts from "typescript";

type LocalHelper = {
  declaration: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
  returns: ts.Expression[];
};

export function createStorageLogHelperResolver(sourceFile: ts.SourceFile) {
  // Bind only this AST: lexical symbols do not require loading dependencies or
  // type-checking the application (fixtures may intentionally have no imports).
  const options: ts.CompilerOptions = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (fileName) =>
    fileName === sourceFile.fileName ? sourceFile : undefined;
  const checker = ts.createProgram([sourceFile.fileName], options, host)
    .getTypeChecker();
  const helpers = new Map<ts.Symbol, LocalHelper | undefined>();
  const reassigned = new Set<ts.Symbol>();

  function collectWrites(node: ts.Node): void {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      function collectTarget(target: ts.Node): void {
        if (ts.isIdentifier(target)) {
          const symbol = checker.getSymbolAtLocation(target);
          if (symbol) reassigned.add(symbol);
        } else {
          ts.forEachChild(target, collectTarget);
        }
      }
      collectTarget(node.left);
    }
    ts.forEachChild(node, collectWrites);
  }
  collectWrites(sourceFile);

  function resolve(expression: ts.Expression): LocalHelper | undefined {
    if (!ts.isIdentifier(expression)) return undefined;
    const symbol = checker.getSymbolAtLocation(expression);
    if (!symbol) return undefined;
    // A declaration cannot prove what a reassigned callable will return.
    // Leave it to imported-origin / opaque-call checks instead.
    if (reassigned.has(symbol)) return undefined;
    if (helpers.has(symbol)) return helpers.get(symbol);

    const binding = symbol.valueDeclaration;
    const declaration = binding && ts.isVariableDeclaration(binding)
      ? binding.initializer
      : binding;
    if (
      !declaration ||
      !(
        ts.isFunctionDeclaration(declaration) ||
        ts.isFunctionExpression(declaration) ||
        ts.isArrowFunction(declaration)
      ) ||
      !declaration.body
    ) {
      helpers.set(symbol, undefined);
      return undefined;
    }

    const body = declaration.body;
    const returns: ts.Expression[] = [];
    if (!ts.isBlock(body)) {
      returns.push(body);
    } else {
      function collectReturn(node: ts.Node): void {
        if (node !== body && ts.isFunctionLike(node)) return;
        if (ts.isReturnStatement(node) && node.expression) {
          returns.push(node.expression);
          return;
        }
        ts.forEachChild(node, collectReturn);
      }
      collectReturn(body);
    }
    const helper = { declaration, returns };
    helpers.set(symbol, helper);
    return helper;
  }

  return {
    resolve,
    getSymbol: (expression: ts.Identifier) => checker.getSymbolAtLocation(expression),
    isReassigned: (symbol: ts.Symbol) => reassigned.has(symbol),
    hasBinding: (expression: ts.Identifier) =>
      checker.getSymbolAtLocation(expression) !== undefined,
  };
}