import ts from "typescript";
import en from "../packages/i18n/src/en.json";
import zh from "../packages/i18n/src/zh-CN.json";

const catalog: Record<string, string> = en;
const chinese: Record<string, string> = zh;
const problems: string[] = [];
const placeholder = /\{\{([a-zA-Z][\w]*)\}\}/g;
function parameters(text: string) {
	return [
		...new Set(Array.from(text.matchAll(placeholder), ([, name]) => name)),
	]
		.sort()
		.join(",");
}

for (const key of new Set([...Object.keys(catalog), ...Object.keys(chinese)])) {
	const englishText = catalog[key];
	const chineseText = chinese[key];
	if (!englishText?.trim() || !chineseText?.trim()) {
		problems.push(`Missing translation for ${key}`);
		continue;
	}
	if (parameters(englishText) !== parameters(chineseText))
		problems.push(`Translation parameters differ for ${key}`);
}

const messageProperties = new Set([
	"data",
	"description",
	"details",
	"error",
	"hint",
	"label",
	"message",
	"recommendation",
	"summary",
	"text",
	"title",
	"usage",
]);
const prose =
	/\p{Script=Han}|[a-zA-Z]{2}[.!?]?(?:[ :\t]+|\s+[(&'"]+)\{?[-A-Za-z]{2}|[a-zA-Z]{3,}: \uFFFC/u;
const comparisons = new Set([
	ts.SyntaxKind.EqualsEqualsToken,
	ts.SyntaxKind.EqualsEqualsEqualsToken,
	ts.SyntaxKind.ExclamationEqualsToken,
	ts.SyntaxKind.ExclamationEqualsEqualsToken,
	ts.SyntaxKind.InKeyword,
]);
const technicalMarker = /\/\* i18n-technical: [^*\n]+ \*\/\s*$/;

function nameOf(node: ts.Node | undefined): string | undefined {
	if (node && (ts.isIdentifier(node) || ts.isStringLiteral(node)))
		return node.text;
	if (node && ts.isPropertyAccessExpression(node)) return node.name.text;
}

function literalText(node: ts.Node): string | undefined {
	if (ts.isStringLiteralLike(node)) return node.text;
	if (ts.isTemplateExpression(node))
		return [
			node.head.text,
			...node.templateSpans.map(({ literal }) => literal.text),
		].join("\uFFFC");
}

function technical(node: ts.Expression, text: string): boolean {
	if (text === "about:blank") return true;
	const context = node.parent;
	if (
		ts.isImportDeclaration(context) ||
		ts.isExportDeclaration(context) ||
		ts.isLiteralTypeNode(context) ||
		ts.isExternalModuleReference(context) ||
		ts.isTaggedTemplateExpression(context) ||
		ts.isComputedPropertyName(context)
	)
		return true;
	if (ts.isPropertyAssignment(context))
		return context.name === node || nameOf(context.name) === "command";
	if (
		ts.isBinaryExpression(context) &&
		comparisons.has(context.operatorToken.kind)
	)
		return true;
	if (ts.isCallExpression(context)) {
		const method = nameOf(context.expression);
		if (
			method === "t" ||
			method === "Symbol" ||
			method === "includes" ||
			method === "startsWith" ||
			method === "endsWith" ||
			method === "replace" ||
			method === "replaceAll"
		)
			return true;
		if (
			context.arguments[0] === node &&
			method &&
			/^(?:local|findCommand|write(?:Result|Error|CommandResponse))$/.test(
				method,
			)
		)
			return true;
	}
	return /^[A-Z][A-Z0-9_]+$/.test(text) || /^https?:\/\/\S+$/.test(text);
}

function inMessagePosition(node: ts.Node): boolean {
	const context = node.parent;
	if (ts.isPropertyAssignment(context))
		return messageProperties.has(nameOf(context.name) ?? "");
	if (ts.isVariableDeclaration(context))
		return messageProperties.has(nameOf(context.name) ?? "");
	if (ts.isConditionalExpression(context))
		return context.condition !== node && inMessagePosition(context);
	if (ts.isBinaryExpression(context) || ts.isParenthesizedExpression(context))
		return inMessagePosition(context);
	if (ts.isCallExpression(context) || ts.isNewExpression(context)) {
		const method = nameOf(context.expression);
		const argument = (
			context.arguments as readonly ts.Node[] | undefined
		)?.indexOf(node);
		return method === "CommandError"
			? argument === 1
			: argument === 0 &&
					(/^(?:describe|Error|TypeError|warn|error|log|info|debug|success|invalidArguments)$/.test(
						method ?? "",
					) ||
						(method === "write" &&
							ts.isPropertyAccessExpression(context.expression) &&
							/^(?:stdout|stderr)$/.test(
								nameOf(context.expression.expression) ?? "",
							)));
	}
	return false;
}

function checkSource(source: ts.SourceFile) {
	function report(node: ts.Node, detail: string) {
		const { line, character } = source.getLineAndCharacterOfPosition(
			node.getStart(source),
		);
		problems.push(`${source.fileName}:${line + 1}:${character + 1}: ${detail}`);
	}
	function visit(node: ts.Node) {
		const text = literalText(node);
		if (
			text?.trim() &&
			ts.isExpressionNode(node) &&
			!technical(node, text) &&
			(prose.test(text) || (/\p{L}/u.test(text) && inMessagePosition(node))) &&
			!technicalMarker.test(
				source.text.slice(node.getFullStart(), node.getStart(source)),
			)
		)
			report(node, "Use an i18n message key for user-facing text");

		if (ts.isCallExpression(node) && nameOf(node.expression) === "t") {
			// Shared schemas outlive a request and can serve several languages.
			const parent =
				ts.isPropertyAssignment(node.parent) &&
				/^(?:error|message)$/.test(nameOf(node.parent.name) ?? "")
					? node.parent.parent.parent
					: node.parent;
			if (
				ts.isCallExpression(parent) &&
				ts.isPropertyAccessExpression(parent.expression) &&
				/^(?:array|string|number|enum|min|max|regex|refine|length|positive|int|url|email|nonempty|custom)$/.test(
					parent.expression.name.text,
				)
			)
				report(
					node,
					"Translate validation errors lazily with { error: () => t(...) }",
				);
			const [key, values] = node.arguments;
			if (key && ts.isStringLiteral(key) && !Object.hasOwn(catalog, key.text))
				report(key, `Unknown i18n message key: ${key.text}`);
			else if (key && ts.isStringLiteral(key)) {
				const expected = parameters(catalog[key.text] ?? "");
				const actual =
					values && ts.isObjectLiteralExpression(values)
						? values.properties
								.map((property) => nameOf(property.name))
								.sort()
								.join(",")
						: "";
				if (
					actual !== expected &&
					(!values || ts.isObjectLiteralExpression(values))
				)
					report(node, `Expected message parameters: ${expected || "(none)"}`);
			}
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
}

const roots = ["apps", "packages", "scripts", "examples"];
for (const root of roots) {
	for await (const entry of new Bun.Glob("**/*.{js,ts,jsx,tsx,mjs}").scan(
		root,
	)) {
		const file = `${root}/${entry}`;
		if (
			/(?:^|\/)(?:node_modules|dist|smoke)\//.test(file) ||
			file === "scripts/check-i18n.ts" ||
			file.startsWith("packages/i18n/")
		)
			continue;
		checkSource(
			ts.createSourceFile(
				file,
				await Bun.file(file).text(),
				ts.ScriptTarget.Latest,
				true,
			),
		);
	}
}
const shellStart = "    # BEGIN GENERATED I18N\n";
const shellEnd = "    # END GENERATED I18N";
const install = Bun.file("install.sh");
const shell = await install.text();
const shellCatalog = (["en", "zh-CN"] as const)
	.flatMap((locale) =>
		Object.keys(catalog)
			.filter((key) => key.startsWith("installer."))
			.sort()
			.map((key) => {
				const english = catalog[key] ?? "";
				const message = (locale === "en" ? english : chinese[key]) ?? "";
				const formats = (value: string) => value.match(/%[\s\S]?/g) ?? [];
				if (
					formats(message).join() !== formats(english).join() ||
					formats(message).some((format) => format !== "%s" && format !== "%%")
				)
					problems.push(`Invalid installer format for ${locale}:${key}`);
				const quoted = message.replaceAll("'", "'\"'\"'");
				return `    ${locale}:${key.slice("installer.".length)}) printf '%s' '${quoted}' ;;`;
			}),
	)
	.join("\n");
const start = shell.indexOf(shellStart);
const end = shell.indexOf(shellEnd);
if (start === -1 || end <= start) {
	problems.push("Missing generated i18n section in install.sh");
} else {
	const generated = `${shell.slice(0, start)}${shellStart}${shellCatalog}\n${shell.slice(end)}`;
	if (process.argv.includes("--write-shell"))
		await Bun.write(install, generated);
	else if (generated !== shell)
		problems.push(
			"Run bun run lint:i18n --write-shell to refresh installer translations",
		);
}

for (const file of ["install.sh", "setup.sh", "scripts/install-entry.sh"]) {
	const source =
		file === "install.sh"
			? shell.slice(0, Math.max(0, start)) + shell.slice(Math.max(0, end))
			: await Bun.file(file).text();
	for (const [, key] of source.matchAll(
		/\binstaller_(?:text|print|fail)\s+(\w+)\b/g,
	)) {
		if (!Object.hasOwn(catalog, `installer.${key}`))
			problems.push(`${file}: Unknown installer message ${key}`);
	}
	for (const line of source.split("\n")) {
		if (line.trimStart().startsWith("#")) continue;
		if (
			/\b(?:echo|printf|fail)\s+['"][^'"]*(?:\p{Script=Han}|[A-Za-z]{2} [A-Za-z]{2})/u.test(
				line,
			)
		)
			problems.push(
				`${file}: Use installer_print or installer_fail for user-facing text`,
			);
	}
}
if (problems.length) {
	console.error(problems.join("\n"));
	process.exitCode = 1;
}
