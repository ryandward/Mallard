/**
 * Compiles source strings against the library with the TypeScript compiler API, under the project's own
 * tsconfig, and reports each one's diagnostics. Each snippet is a file of its own inside the package, so it
 * imports `mallard` by name and sees only what the package exports. No snippet switches the compiler off.
 */
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export interface Snippet {
  readonly name: string;
  readonly source: string;
}

export interface Diagnosed {
  readonly name: string;
  readonly codes: readonly number[];
  readonly messages: readonly string[];
}

/** Why the harness could not check: the project's tsconfig did not parse, or a snippet's file was not in the program. */
export type HarnessIssue = { readonly issue: 'tsconfig'; readonly message: string } | { readonly issue: 'missing-file'; readonly name: string };

export type Checked = { readonly checked: 'ok'; readonly snippets: readonly Diagnosed[] } | { readonly checked: 'failed'; readonly issues: readonly HarnessIssue[] };

const pathOf = (snippet: Snippet): string => `${ROOT}test/snippets/${snippet.name}.ts`;

const messageOf = (diagnostic: ts.Diagnostic): string => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');

/** The project's compiler options, as its tsconfig states them. */
type Options = { readonly options: 'parsed'; readonly compilerOptions: ts.CompilerOptions } | { readonly options: 'unparsed'; readonly message: string };

const projectOptions = (): Options => {
  const parsed = ts.getParsedCommandLineOfConfigFile(`${ROOT}tsconfig.json`, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
  return parsed === undefined ? { options: 'unparsed', message: 'tsconfig.json did not parse' } : { options: 'parsed', compilerOptions: parsed.options };
};

/** Each snippet's diagnostics, from one program that holds them all. */
export const typecheck = (snippets: readonly Snippet[]): Checked => {
  const options = projectOptions();
  switch (options.options) {
    case 'unparsed':
      return { checked: 'failed', issues: [{ issue: 'tsconfig', message: options.message }] };
    case 'parsed':
      return checkWith(options.compilerOptions, snippets);
  }
};

/** Where a file the compiler asks for comes from: a snippet's source, or the disk. */
type Origin = { readonly origin: 'snippet'; readonly source: string } | { readonly origin: 'disk' };

const checkWith = (options: ts.CompilerOptions, snippets: readonly Snippet[]): Checked => {
  const sources = new Map(snippets.map((snippet) => [pathOf(snippet), snippet.source]));
  const originOf = (fileName: string): Origin => {
    const source = sources.get(fileName);
    return source === undefined ? { origin: 'disk' } : { origin: 'snippet', source };
  };
  const base = ts.createCompilerHost(options, true);
  const host: ts.CompilerHost = {
    ...base,
    fileExists: (fileName) => sources.has(fileName) || base.fileExists(fileName),
    readFile: (fileName) => {
      const origin = originOf(fileName);
      switch (origin.origin) {
        case 'snippet':
          return origin.source;
        case 'disk':
          return base.readFile(fileName);
      }
    },
    getSourceFile: (fileName, languageVersion) => {
      const origin = originOf(fileName);
      switch (origin.origin) {
        case 'snippet':
          return ts.createSourceFile(fileName, origin.source, languageVersion, true);
        case 'disk':
          return base.getSourceFile(fileName, languageVersion);
      }
    },
  };
  const program = ts.createProgram({ rootNames: [...sources.keys()], options, host });
  const diagnosed = snippets.map((snippet): Diagnosed | HarnessIssue => {
    const file = program.getSourceFile(pathOf(snippet));
    if (file === undefined) {
      return { issue: 'missing-file', name: snippet.name };
    }
    const diagnostics = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)];
    return { name: snippet.name, codes: [...new Set(diagnostics.map((diagnostic) => diagnostic.code))].toSorted(), messages: diagnostics.map(messageOf) };
  });
  const missing = diagnosed.flatMap((entry) => ('issue' in entry ? [entry] : []));
  return missing.length === 0 ? { checked: 'ok', snippets: diagnosed.flatMap((entry) => ('issue' in entry ? [] : [entry])) } : { checked: 'failed', issues: missing };
};
