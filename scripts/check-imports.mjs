import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = resolve('src');
const files = ts.sys.readDirectory(root, ['.ts', '.cts']);
const layers = {
  domain: ['domain'],
  application: ['domain', 'application'],
  infrastructure: ['domain', 'application', 'infrastructure'],
  presentation: ['domain', 'application', 'presentation'],
};
const compositions = new Set([
  'cli/main.ts', 'cli/run.ts', 'cli/worker.ts',
  'electron/renderer.ts', 'electron/worker.ts',
].map(file => resolve(root, 'presentation', file)));
const tsconfig = ts.readConfigFile('tsconfig.json', ts.sys.readFile);
const compiler = ts.convertCompilerOptionsFromJson(tsconfig.config.compilerOptions, process.cwd()).options;
const layerOf = file => relative(root, file).split(sep)[0];
const errors = [];

for (const file of files) {
  const layer = layerOf(file);
  const allowed = layers[layer];
  if (!allowed) {
    errors.push(`${relative(process.cwd(), file)}: unknown source layer`);
    continue;
  }
  const source = ts.createSourceFile(file, ts.sys.readFile(file), ts.ScriptTarget.Latest, true);
  function check(specifier, node) {
    const imported = specifier && ts.isStringLiteralLike(specifier) ? specifier.text : undefined;
    let valid = false;
    if (imported) {
      const { resolvedModule } = ts.resolveModuleName(imported, file, compiler, ts.sys);
      if (resolvedModule && !resolvedModule.isExternalLibraryImport) {
        const target = layerOf(resolvedModule.resolvedFileName);
        valid = allowed.includes(target) || (target === 'infrastructure' && compositions.has(resolve(file)));
      } else {
        const canUseExternal = layer === 'infrastructure' || layer === 'presentation';
        valid = canUseExternal && (imported.startsWith('node:') || Boolean(resolvedModule?.isExternalLibraryImport));
      }
    }
    if (!valid) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      errors.push(`${relative(process.cwd(), file)}:${line + 1}: ${imported ?? '<non-literal>'} is outside ${layer} import boundaries`);
    }
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      check(node.moduleSpecifier, node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      check(node.moduleReference.expression, node);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      check(node.arguments[0], node);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      check(node.argument.literal, node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Import boundaries: ${files.length} source files checked.`);
}
