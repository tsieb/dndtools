import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Violation {
	file: string;
	line: number;
	message: string;
}

export interface BoundaryLintRoots {
	repoRoot: string;
	coreRoot: string;
	appRoot: string;
	exceptionsFile: string;
}

export function defaultRoots(repoRoot: string = process.cwd()): BoundaryLintRoots {
	const appRoot = path.join(repoRoot, 'apps', 'gm-react');
	return {
		repoRoot,
		coreRoot: path.join(repoRoot, 'packages', 'core'),
		appRoot,
		exceptionsFile: path.join(appRoot, 'platform-access-exceptions.json'),
	};
}

const IMPORT_PATTERN = /(?:^|\s)(?:import|export)\s+(?:[\s\S]*?)\sfrom\s+['"]([^'"]+)['"]/g;
const SIDE_EFFECT_PATTERN = /(?:^|\s)import\s+['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_PATTERN = /import\(\s*['"]([^'"]+)['"]\s*\)/g;

const CORE_FORBIDDEN_PREFIXES = [
	// Frameworks: the processing core is framework-independent and must import neither the
	// legacy Svelte surface nor the current React surface.
	'svelte',
	'@sveltejs/',
	'$app',
	'$lib',
	'$service-worker',
	'react',
	'react-dom',
	'react-router',
	'react-router-dom',
	// Platform / persistence / native primitives.
	'dexie',
	'@capacitor/',
	'electron',
	'@modelcontextprotocol/sdk',
	'fs',
	'node:',
	'path',
	'os',
];

// PLAT-006: direct platform/storage primitives that GUI components and routes must never
// reach. Persistence routes through the StoragePort named methods; capabilities route
// through the platform layer. Each entry has a regex matching direct access plus a label.
interface PrimitiveRule {
	id: string;
	pattern: RegExp;
	message: string;
	// Import-spec rules must match against the raw line because the meaningful token is the
	// quoted module specifier, which the comment/string stripper would otherwise erase.
	matchRaw?: boolean;
}

const PLATFORM_PRIMITIVE_RULES: PrimitiveRule[] = [
	{
		id: 'dexie',
		pattern: /(?:from|import\()\s*['"]dexie['"]/,
		message: 'imports Dexie directly',
		matchRaw: true,
	},
	{
		id: 'indexedDB',
		pattern: /\bindexedDB\b/,
		message: 'accesses indexedDB directly',
	},
	{
		id: 'localStorage',
		pattern: /\blocalStorage\b/,
		message: 'accesses localStorage directly',
	},
	{
		id: 'sessionStorage',
		pattern: /\bsessionStorage\b/,
		message: 'accesses sessionStorage directly',
	},
	{
		id: 'crypto',
		pattern: /\bcrypto\.(randomUUID|subtle|getRandomValues)\b/,
		message: 'uses the crypto platform primitive directly',
	},
	{
		id: 'navigator',
		pattern: /\bnavigator\.(onLine|storage|serviceWorker|clipboard)\b/,
		message: 'reads a navigator platform capability directly',
	},
	{
		id: 'caches',
		pattern: /\bcaches\.(open|match|keys|delete)\b/,
		message: 'accesses the Cache Storage API directly',
	},
	{
		id: 'electron',
		pattern: /\bwindow\.electron\b/,
		message: 'reaches the Electron bridge directly',
	},
	{
		id: 'capacitor',
		pattern: /\b(Capacitor|window\.Capacitor)\b/,
		message: 'reaches the Capacitor native bridge directly',
	},
	{
		// PLAT-001 AC2: feature components must branch on the resolved platform profile, not on
		// raw viewport width. Reading innerWidth/innerHeight/matchMedia/screen.* in a GUI or
		// route component is a violation; the platform layer probes once behind an exception.
		id: 'viewport-sniff',
		pattern:
			/\b(?:window\.)?(?:innerWidth|innerHeight|outerWidth|matchMedia)\b|\bscreen\.(?:width|height|availWidth)\b/,
		message:
			'sniffs the raw viewport (innerWidth/matchMedia/screen.*) instead of branching on the resolved platform profile (PLAT-001)',
	},
];

// MCP-012: the MCP tool/policy layer under core (`src/mcp/`) must touch NO filesystem or
// platform-service primitive directly. The few narrow filesystem operations the future MCP
// sidecar may perform are DECLARED in the MCP filesystem exception allowlist
// (`src/mcp/fs-allowlist.ts`) and gated fail-closed there — they are never reached by ad hoc
// `fs`/`node:`/`path`/`os` imports or `fs.*` calls inside MCP modules. This rule fails the
// gate when an MCP module imports a filesystem API outside the allowlist (MCP-012 AC1),
// "rather than inferred from broad runtime access" (Known Defect AUDIT-21.5-MCP-FS-EXCEPTIONS).
const MCP_DIR_NAME = 'mcp';
// Filesystem / platform-service import specifiers an MCP module must never import directly.
const MCP_FORBIDDEN_FS_IMPORT_PREFIXES = ['fs', 'node:fs', 'node:', 'path', 'os'];
// Direct filesystem / platform-service primitive ACCESS (call sites) forbidden inside MCP modules.
const MCP_FS_PRIMITIVE_RULES: PrimitiveRule[] = [
	{
		id: 'fs',
		pattern: /\b(?:fs|fsp|fsPromises)\.\w+\s*\(/,
		message: 'calls a node:fs filesystem API directly',
	},
	{
		id: 'readFileSync',
		pattern:
			/\b(?:readFileSync|writeFileSync|readFile|writeFile|openSync|mkdirSync|rmSync|unlinkSync)\s*\(/,
		message: 'calls a filesystem API directly',
	},
	{
		id: 'process',
		pattern: /\bprocess\.(?:cwd|env|chdir)\b/,
		message: 'reaches a Node process global directly',
	},
];

// PLAT-011: files under the contracts dir (or matching the contract suffix) are type-only.
// They must not export runtime values.
const CONTRACT_DIR_NAME = 'contracts';
const CONTRACT_SUFFIX = '.contract.ts';
// A runtime export begins with one of these keywords after `export`. `export type`,
// `export interface`, and `export { ... }` (re-export of types) are inspected separately.
const RUNTIME_EXPORT_PATTERN =
	/^\s*export\s+(?:default\s+)?(?:async\s+)?(const|let|var|function|class|enum)\b/;

interface AccessException {
	id: string;
	path: string;
	primitives: string[];
	owner: string;
	rationale: string;
	removalCriteria: string;
}

export function loadExceptions(exceptionsFile: string, repoRoot: string): AccessException[] {
	if (!fs.existsSync(exceptionsFile)) {
		throw new Error(
			`Platform access exception manifest missing at ${path.relative(repoRoot, exceptionsFile)}.`,
		);
	}
	const raw = JSON.parse(fs.readFileSync(exceptionsFile, 'utf8')) as { exceptions?: unknown };
	const list = Array.isArray(raw.exceptions) ? raw.exceptions : [];
	const seen = new Set<string>();
	return list.map((entry, index) => {
		const e = entry as Partial<AccessException>;
		for (const field of ['id', 'path', 'owner', 'rationale', 'removalCriteria'] as const) {
			if (typeof e[field] !== 'string' || (e[field] as string).trim() === '') {
				throw new Error(`Exception #${index} is missing required string field "${field}".`);
			}
		}
		if (!Array.isArray(e.primitives) || e.primitives.length === 0) {
			throw new Error(`Exception "${e.id}" must list at least one primitive.`);
		}
		if (seen.has(e.id as string)) {
			throw new Error(`Duplicate exception id "${e.id}".`);
		}
		seen.add(e.id as string);
		return e as AccessException;
	});
}

function walk(dir: string, files: string[] = []): string[] {
	if (!fs.existsSync(dir)) return files;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.svelte-kit')
			continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(full, files);
		} else if (/\.(tsx|ts|jsx|svelte|svelte\.ts|js|mjs)$/.test(entry.name)) {
			files.push(full);
		}
	}
	return files;
}

function checkImport(spec: string, forbidden: string[]): boolean {
	for (const prefix of forbidden) {
		if (spec === prefix) return true;
		if (spec.startsWith(prefix)) return true;
	}
	return false;
}

function lineOf(source: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index; i += 1) {
		if (source[i] === '\n') line += 1;
	}
	return line;
}

function scanFile(
	file: string,
	repoRoot: string,
	forbidden: string[],
	violations: Violation[],
	allowVoidImports: string[] = [],
): void {
	const source = fs.readFileSync(file, 'utf8');
	const patterns = [IMPORT_PATTERN, SIDE_EFFECT_PATTERN, DYNAMIC_IMPORT_PATTERN];
	for (const pattern of patterns) {
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(source))) {
			const spec = match[1];
			if (!spec) continue;
			if (allowVoidImports.includes(spec)) continue;
			if (checkImport(spec, forbidden)) {
				violations.push({
					file: path.relative(repoRoot, file),
					line: lineOf(source, match.index),
					message: `Forbidden import "${spec}"`,
				});
			}
		}
	}
}

function exceptionKey(relFile: string, primitive: string): string {
	return `${relFile}\u0000${primitive}`;
}

// Lines that only mention a primitive in a comment or string should not trip the rule.
// Whole-line comments (JSDoc `*` continuations, `//` line comments, `/* … */` delimiters)
// carry no code, so a primitive named in prose does not count; we also strip trailing line
// comments and template/quoted strings cheaply before matching.
function codeOnly(line: string): string {
	const trimmed = line.trimStart();
	if (
		trimmed.startsWith('*') ||
		trimmed.startsWith('//') ||
		trimmed.startsWith('/*') ||
		trimmed.startsWith('*/')
	) {
		return '';
	}
	const noLineComment = line.replace(/\/\/.*$/, '');
	// Keep escapes and ordinary characters disjoint. Otherwise an unmatched quote in
	// a regex literal can backtrack exponentially over every following backslash.
	return noLineComment.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
}

/**
 * PLAT-006 / PLAT-012: scan a GUI/route/platform file for direct platform-primitive access.
 * Access is a violation unless the file is allowlisted for that primitive in the exception
 * manifest. Every allowlisted access is recorded in `exercised` (as `path` + NUL + primitive)
 * so {@link collectViolations} can fail on an exception that no longer covers any access.
 */
function scanPlatformPrimitives(
	file: string,
	repoRoot: string,
	exceptionsByPath: Map<string, Set<string>>,
	violations: Violation[],
	exercised: Set<string>,
): void {
	const relFile = path.relative(repoRoot, file).split(path.sep).join('/');
	const allowed = exceptionsByPath.get(relFile) ?? new Set<string>();
	const source = fs.readFileSync(file, 'utf8');
	const lines = source.split('\n');
	lines.forEach((rawLine, index) => {
		const line = codeOnly(rawLine);
		for (const rule of PLATFORM_PRIMITIVE_RULES) {
			rule.pattern.lastIndex = 0;
			const target = rule.matchRaw ? rawLine : line;
			if (rule.pattern.test(target)) {
				if (allowed.has(rule.id)) {
					exercised.add(exceptionKey(relFile, rule.id));
					continue;
				}
				violations.push({
					file: relFile,
					line: index + 1,
					message: `GUI/platform boundary: ${path.basename(file)} ${rule.message} (PLAT-006). Route through the storage adapter / platform layer, or add a scoped exception (PLAT-012).`,
				});
			}
		}
	});
}

/**
 * PLAT-011: a type-only contract module must not export runtime values. Flags any
 * `export const|let|var|function|class|enum`.
 */
function scanTypeOnlyModule(file: string, repoRoot: string, violations: Violation[]): void {
	const source = fs.readFileSync(file, 'utf8');
	source.split('\n').forEach((rawLine, index) => {
		const line = codeOnly(rawLine);
		if (RUNTIME_EXPORT_PATTERN.test(line)) {
			violations.push({
				file: path.relative(repoRoot, file).split(path.sep).join('/'),
				line: index + 1,
				message: `Type-only contract module exports a runtime value (PLAT-011). Move runtime constructors/validators to a non-contract module.`,
			});
		}
	});
}

function isContractModule(file: string, coreRoot: string): boolean {
	const rel = path.relative(coreRoot, file).split(path.sep).join('/');
	return rel.startsWith(`src/${CONTRACT_DIR_NAME}/`) || file.endsWith(CONTRACT_SUFFIX);
}

function isMcpModule(file: string, coreRoot: string): boolean {
	const rel = path.relative(coreRoot, file).split(path.sep).join('/');
	return rel.startsWith(`src/${MCP_DIR_NAME}/`);
}

/**
 * MCP-012: an MCP core module must not import a filesystem/platform-service API or call a
 * filesystem primitive directly. Filesystem access is allowed only through the DECLARED MCP
 * filesystem exception allowlist (gated fail-closed in `src/mcp/fs-allowlist.ts`), never ad
 * hoc. Flags forbidden `fs`/`node:`/`path`/`os` imports and direct `fs.*`/readFile/etc. calls.
 */
function scanMcpFilesystem(file: string, repoRoot: string, violations: Violation[]): void {
	const source = fs.readFileSync(file, 'utf8');
	const relFile = path.relative(repoRoot, file).split(path.sep).join('/');

	// 1. No filesystem/platform-service IMPORTS outside the allowlist.
	const patterns = [IMPORT_PATTERN, SIDE_EFFECT_PATTERN, DYNAMIC_IMPORT_PATTERN];
	for (const pattern of patterns) {
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(source))) {
			const spec = match[1];
			if (!spec) continue;
			if (checkImport(spec, MCP_FORBIDDEN_FS_IMPORT_PREFIXES)) {
				violations.push({
					file: relFile,
					line: lineOf(source, match.index),
					message: `MCP module imports a filesystem API "${spec}" outside the allowlist (MCP-012). Declare and gate it through src/mcp/fs-allowlist.ts.`,
				});
			}
		}
	}

	// 2. No direct filesystem-primitive CALL SITES inside an MCP module.
	source.split('\n').forEach((rawLine, index) => {
		const line = codeOnly(rawLine);
		for (const rule of MCP_FS_PRIMITIVE_RULES) {
			rule.pattern.lastIndex = 0;
			if (rule.pattern.test(line)) {
				violations.push({
					file: relFile,
					line: index + 1,
					message: `MCP module ${rule.message} (MCP-012). Route filesystem access through the declared MCP filesystem exception allowlist.`,
				});
			}
		}
	});
}

// PLAT-006 applies to the React app's GUI surface: screens (route views), the app shell /
// builders, and the design-system component library. These must route persistence and
// capability access through the runtime/dispatch + storage adapter, or declare a scoped
// exception. The platform/transport layer (src/platform, src/runtime, src/cloud, src/net)
// is where primitive access legitimately lives, so it is out of the GUI boundary.
function isGuiOrRouteFile(file: string, appRoot: string): boolean {
	const rel = path.relative(appRoot, file).split(path.sep).join('/');
	if (rel.startsWith('src/screens/')) return true;
	if (rel.startsWith('src/app/')) return true;
	if (rel.startsWith('src/ds/')) return true;
	return false;
}

function main(): Violation[] {
	return collectViolations(defaultRoots());
}

/**
 * Run every boundary rule against the given roots and return all violations. Exported so
 * regression tests can point it at a temp fixture tree with planted violations and assert
 * the rules actually fire (PLAT-006/011/012 enforcement is mechanical, not convention).
 */
export function collectViolations(roots: BoundaryLintRoots): Violation[] {
	const { repoRoot, coreRoot, appRoot, exceptionsFile } = roots;
	const violations: Violation[] = [];

	// Core production source must have zero GUI/platform/v1 dependencies.
	// Tests intentionally use Node APIs (fs/path) to scan source files, so they are excluded.
	for (const file of walk(path.join(coreRoot, 'src'))) {
		scanFile(file, repoRoot, CORE_FORBIDDEN_PREFIXES, violations);
	}

	// PLAT-011: type-only contract modules export no runtime values.
	// MCP-012: MCP modules touch no filesystem/platform-service primitive outside the allowlist.
	for (const file of walk(path.join(coreRoot, 'src'))) {
		if (isContractModule(file, coreRoot)) {
			scanTypeOnlyModule(file, repoRoot, violations);
		}
		if (isMcpModule(file, coreRoot)) {
			scanMcpFilesystem(file, repoRoot, violations);
		}
	}

	// PLAT-006 / PLAT-012: app GUI/route/platform files must not reach platform primitives
	// except where an explicit, owned exception is recorded.
	const exceptions = loadExceptions(exceptionsFile, repoRoot);
	const exceptionsByPath = new Map<string, Set<string>>();
	for (const exc of exceptions) {
		exceptionsByPath.set(exc.path.split(path.sep).join('/'), new Set(exc.primitives));
	}

	const exercised = new Set<string>();
	for (const file of walk(path.join(appRoot, 'src'))) {
		if (isGuiOrRouteFile(file, appRoot)) {
			scanPlatformPrimitives(file, repoRoot, exceptionsByPath, violations, exercised);
		}
	}

	// PLAT-012: an exception is a scoped waiver, so one that no longer covers a real access is a
	// silent hole (the file may start using the primitive again without review). Fail on every
	// listed primitive that the scan did not see under that path: the file was removed, moved out
	// of the GUI scope, or stopped using the primitive. Delete or narrow the entry.
	const manifestRel = path.relative(repoRoot, exceptionsFile).split(path.sep).join('/');
	const manifestLines = fs.readFileSync(exceptionsFile, 'utf8').split('\n');
	for (const exc of exceptions) {
		const excPath = exc.path.split(path.sep).join('/');
		for (const primitive of exc.primitives) {
			if (exercised.has(exceptionKey(excPath, primitive))) continue;
			const idLine = manifestLines.findIndex((line) => line.includes(`"${exc.id}"`));
			violations.push({
				file: manifestRel,
				line: idLine === -1 ? 1 : idLine + 1,
				message: `Stale platform-access exception "${exc.id}": ${excPath} no longer uses "${primitive}" in GUI/route code (PLAT-012). Remove the primitive from the entry, or the entry itself.`,
			});
		}
	}

	return violations;
}

function runCli(): void {
	const violations = main();
	if (violations.length > 0) {
		console.error('boundary lint failed:');
		for (const v of violations) {
			console.error(`  ${v.file}:${v.line} — ${v.message}`);
		}
		process.exit(1);
	}
	console.log('boundary lint passed');
}

// Run only when invoked directly as a CLI, not when imported by tests.
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
	runCli();
}
