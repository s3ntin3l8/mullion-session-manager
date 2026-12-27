#!/usr/bin/env node
// Static check for security anti-patterns that CodeQL or security scanners flag.
// Specifically targets:
// 1. Unsafe CORS credential reflection (CodeQL js/cors-misconfiguration-for-credentials):
//    - Access-Control-Allow-Credentials: true with dynamic/reflected origin or wildcard
//    - @fastify/cors configured with credentials: true and dynamic/wildcard origin
// 2. Dangerous origin reflections without validation
// 3. An undici dispatcher that may speak HTTP/2 (#3879; the reason is in the
//    header of src/services/outbound-http.ts)

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function collectSourceFiles(dir, fileList = []) {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist" && entry.name !== ".git") {
        collectSourceFiles(fullPath, fileList);
      }
    } else if (/\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      fileList.push(fullPath);
    }
  }
  return fileList;
}

// Strip single-line and multi-line comments to avoid false positives on documentation/comments.
// Preserves string literals so URLs containing '//' (e.g. "https://...") are not truncated.
function stripComments(content) {
  return content.replace(
    /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/g,
    (match, _str, comment) => {
      if (comment) {
        return match.replace(/[^\r\n]/g, " ");
      }
      return match;
    },
  );
}

// Which constructor argument holds each undici dispatcher's options.
const UNDICI_OPTIONS_INDEX = new Map([
  ["Agent", 0],
  ["ProxyAgent", 0],
  ["EnvHttpProxyAgent", 0],
  ["Pool", 1],
  ["Client", 1],
  ["BalancedPool", 1],
  ["RetryAgent", 1],
]);

// Only a literal `allowH2: false` counts, and no spread may follow to undo it.
function turnsHttp2Off(node) {
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))) {
    node = node.expression;
  }
  if (!node || !ts.isObjectLiteralExpression(node)) return false;
  let off = false;
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) off = false;
    else if (property.name?.text === "allowH2") {
      off = property.initializer?.kind === ts.SyntaxKind.FalseKeyword;
    }
  }
  return off;
}

function scanForHttp2Dispatchers(filePath, content) {
  if (!content.includes("undici")) return [];
  const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const classes = new Map(); // local name -> undici class
  const namespaces = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== "undici") continue;
    const { name, namedBindings } = statement.importClause ?? {};
    if (name) namespaces.add(name.text);
    if (!namedBindings) continue;
    if (ts.isNamespaceImport(namedBindings)) namespaces.add(namedBindings.name.text);
    else {
      for (const element of namedBindings.elements) {
        classes.set(element.name.text, (element.propertyName ?? element.name).text);
      }
    }
  }

  const findings = [];
  const visit = (node) => {
    if (ts.isNewExpression(node)) {
      const callee = node.expression;
      const undiciClass = ts.isIdentifier(callee)
        ? classes.get(callee.text)
        : ts.isPropertyAccessExpression(callee) && namespaces.has(callee.expression.getText())
          ? callee.name.text
          : undefined;
      const index = UNDICI_OPTIONS_INDEX.get(undiciClass);
      if (index !== undefined && !turnsHttp2Off(node.arguments?.[index])) {
        findings.push({
          file: filePath,
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          rule: "undici-http2-enabled",
          message: `undici ${undiciClass} needs \`allowH2: false\` in its options. HTTP/2 is off on purpose: see docs/architecture.md (src/server.ts) and src/services/outbound-http.ts`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

export function scanFileForAntipatterns(filePath, content) {
  const findings = scanForHttp2Dispatchers(filePath, content);
  const lines = content.split("\n");
  const stripped = stripComments(content);
  const strippedLines = stripped.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const strippedLine = strippedLines[i];

    // Check 1: Access-Control-Allow-Credentials: true combined with wildcard or reflected origin
    if (/access-control-allow-credentials/i.test(strippedLine)) {
      if (/['"]?true['"]?/i.test(strippedLine)) {
        // Check surrounding lines (within 10 lines) for wildcard or reflected origin
        const windowStart = Math.max(0, i - 8);
        const windowEnd = Math.min(strippedLines.length, i + 9);

        let hasWildcardOrReflectedOrigin = false;
        for (const wLine of strippedLines.slice(windowStart, windowEnd)) {
          if (/access-control-allow-origin/i.test(wLine)) {
            const afterHeader = wLine.replace(
              /^.*?access-control-allow-origin['"]?\s*[,:]?\s*/i,
              "",
            );
            const trimmed = afterHeader
              .trim()
              .replace(/[,;)]*$/, "")
              .trim();
            const quotedMatch = /^(['"`])(.*)\1$/.exec(trimmed);
            if (quotedMatch) {
              // Quoted static literal — only dangerous if wildcard
              if (quotedMatch[2] === "*") {
                hasWildcardOrReflectedOrigin = true;
                break;
              }
            } else {
              // Unquoted dynamic/reflected origin expression
              if (
                /^\*|['"]\*['"]/.test(trimmed) ||
                /\breq(\.|uest\.)headers\b/i.test(trimmed) ||
                /\bheaders\[['"]origin['"]\]/i.test(trimmed) ||
                /\breq(\.|uest\.)header\(['"]origin['"]\)/i.test(trimmed) ||
                /\b(origin|clientOrigin|requestOrigin)\b/.test(trimmed)
              ) {
                hasWildcardOrReflectedOrigin = true;
                break;
              }
            }
          }
        }

        if (hasWildcardOrReflectedOrigin && !line.includes("pragma: allowlist cors-credentials")) {
          findings.push({
            file: filePath,
            line: i + 1,
            rule: "cors-misconfiguration-for-credentials",
            message:
              "Access-Control-Allow-Credentials must not be enabled when origins are reflected or wildcard (CodeQL js/cors-misconfiguration-for-credentials)",
          });
        }
      }
    }

    // Check 2: Fastify CORS with credentials: true and origin: true / origin: '*' / regex /.*/ or callback reflection
    if (/\bcredentials:\s*true\b/.test(strippedLine)) {
      // Check surrounding lines for origin: true, origin: "*", regex, or reflection callback cb(null, true)
      const windowStart = Math.max(0, i - 8);
      const windowEnd = Math.min(strippedLines.length, i + 9);
      const windowContent = strippedLines.slice(windowStart, windowEnd).join("\n");

      const hasDangerousOrigin =
        /origin:\s*(true|\*|['"]\*['"]|\/\.\*\/)/.test(windowContent) ||
        /cb\(\s*(?:null|undefined)\s*,\s*(?:true|origin|req(\.|uest\.)headers|headers\[['"]origin['"]\]|\w*[oO]rigin)\b/i.test(
          windowContent,
        ) ||
        /origin:\s*\([^)]*\)\s*=>\s*(?:true|origin|req(\.|uest\.)headers|headers\[['"]origin['"]\]|\w*[oO]rigin)\b/i.test(
          windowContent,
        ) ||
        /origin:\s*\([^)]*origin[^)]*\)\s*=>/i.test(windowContent);

      if (hasDangerousOrigin && !line.includes("pragma: allowlist cors-credentials")) {
        findings.push({
          file: filePath,
          line: i + 1,
          rule: "cors-misconfiguration-for-credentials",
          message: "CORS credentials enabled with wildcard or unvalidated origin reflection",
        });
      }
    }
  }

  return findings;
}

export function scanDirectory(dir) {
  const files = collectSourceFiles(dir);
  const allFindings = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const findings = scanFileForAntipatterns(file, content);
    allFindings.push(...findings);
  }
  return allFindings;
}

// Direct execution
export function cli(args = process.argv.slice(2)) {
  const targetDirs =
    args.length > 0
      ? [path.resolve(args[0])]
      : [path.join(root, "src"), path.join(root, "frontend/src")];
  const findings = [];
  for (const dir of targetDirs) {
    if (existsSync(dir)) {
      findings.push(...scanDirectory(dir));
    }
  }

  if (findings.length > 0) {
    console.error(`\nSecurity anti-pattern check failed with ${findings.length} finding(s):\n`);
    for (const f of findings) {
      const relPath = path.relative(root, f.file);
      console.error(`  ${relPath}:${f.line} [${f.rule}] ${f.message}`);
    }
    console.error("");
    return 1;
  } else {
    console.log("OK — no security anti-patterns detected in source files.");
    return 0;
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  process.exit(cli());
}
