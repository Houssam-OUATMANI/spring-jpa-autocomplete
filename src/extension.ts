import * as vscode from 'vscode';
import { discoverEntities, findEntityProperties, isExcludedJavaUri, WorkspaceEntityIndex } from './entityDiscovery';
import { SpringJpaDefinitionProvider } from './navigation/definitionProvider';
import { SpringJpaHoverProvider } from './navigation/hoverProvider';
import { SpringJpaCodeLensProvider } from './navigation/codeLensProvider';
import { SpringJpaCodeActionProvider } from './actions/codeActionProvider';
import { generateRepositoryMethod, RepositoryMethodKind, RepositoryQueryOperator } from './repositoryGenerator';
import { clearDialectCache, resolveSqlDialect, SQL_DIALECT_OPTIONS, setDocumentSqlDialect, SqlDialectSetting } from './jpql/sqlDialect';
import { clearMigrationSchemaCache } from './jpql/migrationSchema';
import { clearModuleCache, discoverWorkspaceModules, normalizePath } from './workspace/moduleResolver';
import { SpringJpaReferenceProvider } from './navigation/referenceProvider';
import { SpringJpaRenameProvider } from './navigation/renameProvider';
import { registerSpringJpaCompletionProvider } from './providers/completionProvider';
import {
	createDiagnosticsController,
	DiagnosticDisplayMode,
	hasJpaDiagnosticTargets,
	isJavaDocument,
	shouldDisplayDiagnostic,
} from './providers/diagnosticsController';

export { createKeywordItem, extractMethodParameterNames } from './legacyHelpers';
export { DiagnosticDisplayMode, hasJpaDiagnosticTargets, isJavaDocument, shouldDisplayDiagnostic };

const INSTALLATION_WELCOME_KEY = 'springJpa.installationWelcomeShown';
const GITHUB_REPOSITORY_URL = 'https://github.com/Houssam-OUATMANI/spring-jpa-autocomplete';

export function activate(context: vscode.ExtensionContext) {
	const entityIndex = WorkspaceEntityIndex.getInstance();
	entityIndex.setStorage(context.workspaceState);
	entityIndex.setStorageUri(context.storageUri);
	const output = vscode.window.createOutputChannel('Spring Data JPA Tools');
	context.subscriptions.push(output);

	const diagnostics = vscode.languages.createDiagnosticCollection('spring-jpa-autocomplete');
	context.subscriptions.push(diagnostics);

	const diagnosticsController = createDiagnosticsController(diagnostics, entityIndex, output);
	context.subscriptions.push({ dispose: () => diagnosticsController.dispose() });

	void showInstallationWelcome(context, output);
	void entityIndex.ensureInitialized().then(() => {
		diagnosticsController.scheduleWorkspaceJavaDiagnostics();
	}).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		output.appendLine(`Could not initialize the Spring JPA entity index: ${message}`);
	});
	void discoverWorkspaceModules();

	const rebuildIndex = vscode.commands.registerCommand('springJpa.rebuildIndex', async () => {
		const started = Date.now();
		clearModuleCache();
		clearDialectCache();
		void discoverWorkspaceModules();
		entityIndex.clear(true);
		await entityIndex.ensureInitialized();
		for (const document of vscode.workspace.textDocuments) {
			if (isJavaDocument(document) && !diagnosticsController.isExcludedJavaDocument(document)) {
				await diagnosticsController.refreshJavaDiagnostics(document);
			}
		}
		vscode.window.showInformationMessage(`Spring JPA index rebuilt (${entityIndex.getAllEntities().length} entities).`);
		if (vscode.workspace.getConfiguration('springJpa').get<boolean>('enablePerformanceDiagnostics', false)) {
			output.appendLine(`Index rebuilt in ${Date.now() - started}ms.`);
		}
	});
	context.subscriptions.push(rebuildIndex);

	const selectSqlDialect = vscode.commands.registerCommand('springJpa.selectSqlDialect', async () => {
		const configuration = vscode.workspace.getConfiguration('springJpa');
		const currentDocument = vscode.window.activeTextEditor?.document;
		const currentDialect = currentDocument ? await resolveSqlDialect(currentDocument) : configuration.get<SqlDialectSetting>('sqlDialect', 'auto');
		const selected = await vscode.window.showQuickPick(
			[
				{ label: 'Workspace default', value: 'workspace' },
				...SQL_DIALECT_OPTIONS.map((option) => ({ label: option.label, value: option.value })),
			],
			{ placeHolder: currentDocument ? `Current dialect: ${currentDialect}` : 'Choose the SQL dialect for this workspace', title: 'Spring JPA: SQL dialect' },
		);
		if (!selected) {
			return;
		}
		if (currentDocument && selected.value !== 'workspace') {
			const dialect = selected.value as SqlDialectSetting;
			setDocumentSqlDialect(currentDocument, dialect);
			vscode.window.showInformationMessage(`SQL dialect set to ${selected.label} for the current file.`);
			return;
		}
		await configuration.update('sqlDialect', selected.value === 'workspace' ? 'auto' : selected.value, vscode.ConfigurationTarget.Workspace);
		vscode.window.showInformationMessage(`Workspace SQL dialect set to ${selected.label === 'Workspace default' ? 'Auto-detect' : selected.label}.`);
	});
	context.subscriptions.push(selectSqlDialect);

	context.subscriptions.push(vscode.commands.registerCommand('springJpa.openEntity', async (uri: vscode.Uri) => {
		if (uri) {
			await vscode.window.showTextDocument(uri);
		}
	}));

	context.subscriptions.push(vscode.commands.registerCommand('springJpa.openRepository', async (uri: vscode.Uri) => {
		if (uri) {
			await vscode.window.showTextDocument(uri);
		}
	}));

	const generateMethod = vscode.commands.registerCommand('springJpa.generateRepositoryMethod', async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor || !isJavaDocument(editor.document)) {
			vscode.window.showWarningMessage('Open a Java or Kotlin repository to generate a method.');
			return;
		}
		const isKotlin = editor.document.languageId === 'kotlin' || editor.document.uri.path.endsWith('.kt');
		const repositoryMatch = editor.document.getText().match(/\b(?:JpaRepository|CrudRepository|ListCrudRepository|PagingAndSortingRepository)\s*<\s*([A-Z]\w*)/);
		if (!repositoryMatch) {
			vscode.window.showWarningMessage('The active Java file is not a supported Spring Data repository.');
			return;
		}
		const entities = await discoverEntities(editor.document);
		const properties = findEntityProperties(editor.document.getText(), entities, repositoryMatch[1]);
		const selectedWord = editor.document.getText(editor.document.getWordRangeAtPosition(editor.selection.active) ?? new vscode.Range(editor.selection.active, editor.selection.active));
		const property = properties.find((candidate) => candidate.name.toLowerCase() === selectedWord.toLowerCase());
		if (!property) {
			vscode.window.showWarningMessage('Place the cursor on an entity property.');
			return;
		}
		const kind = await vscode.window.showQuickPick([
			{ label: 'find', description: 'Generate Optional<Entity> findBy...' },
			{ label: 'read', description: 'Generate readBy...' },
			{ label: 'get', description: 'Generate getBy...' },
			{ label: 'query', description: 'Generate queryBy...' },
			{ label: 'search', description: 'Generate searchBy...' },
			{ label: 'stream', description: 'Generate Stream<Entity> streamBy...' },
			{ label: 'exists', description: 'Generate boolean existsBy...' },
			{ label: 'count', description: 'Generate long countBy...' },
			{ label: 'delete', description: 'Generate void deleteBy...' },
			{ label: 'remove', description: 'Generate void removeBy...' },
		], { placeHolder: 'Choose a repository method' });
		if (!kind) {
			return;
		}
		let returnType: string | undefined;
		if (['find', 'read', 'get', 'query', 'search'].includes(kind.label)) {
			const result = await vscode.window.showQuickPick([
				{ label: 'Optional', description: `Optional<${repositoryMatch[1]}>` },
				{ label: 'List', description: `List<${repositoryMatch[1]}>` },
				{ label: 'Page', description: `Page<${repositoryMatch[1]}> with Pageable` },
				{ label: 'Slice', description: `Slice<${repositoryMatch[1]}> with Pageable` },
				{ label: 'Entity', description: repositoryMatch[1] },
			], { placeHolder: 'Choose a return type' });
			if (!result) {
				return;
			}
			returnType = result.label === 'Entity' ? repositoryMatch[1] : `${result.label}<${repositoryMatch[1]}>`;
		}
		const operator = await vscode.window.showQuickPick([
			{ label: 'Equals', description: 'Exact match' },
			{ label: 'Containing', description: 'Contains text' },
			{ label: 'StartingWith', description: 'Starts with text' },
			{ label: 'EndingWith', description: 'Ends with text' },
			{ label: 'In', description: 'Match a collection of values' },
			{ label: 'NotIn', description: 'Exclude a collection of values' },
			{ label: 'Between', description: 'Match a range' },
			{ label: 'GreaterThan', description: 'Strictly greater than' },
			{ label: 'LessThan', description: 'Strictly less than' },
			{ label: 'IsNull', description: 'Match null values' },
			{ label: 'IsNotNull', description: 'Match non-null values' },
			{ label: 'True', description: 'Match true values' },
			{ label: 'False', description: 'Match false values' },
		], { placeHolder: 'Choose a query operator' });
		if (!operator) {
			return;
		}
		const method = generateRepositoryMethod({
			entityName: repositoryMatch[1],
			propertyName: property.name,
			propertyType: property.type,
			kind: kind.label as RepositoryMethodKind,
			operator: operator.label as RepositoryQueryOperator,
			returnType,
			language: isKotlin ? 'kotlin' : 'java',
		});
		const closeBrace = editor.document.getText().lastIndexOf('}');
		if (closeBrace < 0) {
			return;
		}
		const edit = new vscode.WorkspaceEdit();
		edit.insert(editor.document.uri, editor.document.positionAt(closeBrace), `\n\t${method}\n`);
		const imports = new Set<string>();
		if (method.includes('Optional<')) {
			imports.add('java.util.Optional');
		}
		if (method.includes('Collection<')) {
			imports.add('java.util.Collection');
		}
		if (method.includes('List<')) {
			imports.add('java.util.List');
		}
		if (method.includes('Set<')) {
			imports.add('java.util.Set');
		}
		if (method.includes('Stream<')) {
			imports.add('java.util.stream.Stream');
		}
		if (method.includes('Page<')) {
			imports.add('org.springframework.data.domain.Page');
		}
		if (method.includes('Slice<')) {
			imports.add('org.springframework.data.domain.Slice');
		}
		if (method.includes('Pageable ')) {
			imports.add('org.springframework.data.domain.Pageable');
		}
		const missingImports = [...imports].filter((importName) =>
			!new RegExp(`\\bimport\\s+${importName.replaceAll('.', '\\.')}\\b`).test(editor.document.getText()),
		);
		if (missingImports.length > 0) {
			const pkgMatch = editor.document.getText().match(/^\s*package\s+[\w.]+\s*;?/m);
			const importOffset = pkgMatch ? (pkgMatch.index ?? 0) + pkgMatch[0].length : 0;
			const semi = isKotlin ? '' : ';';
			edit.insert(editor.document.uri, editor.document.positionAt(importOffset), `\n\n${missingImports.map((importName) => `import ${importName}${semi}`).join('\n')}`);
		}
		await vscode.workspace.applyEdit(edit);
	});
	context.subscriptions.push(generateMethod);

	// Incremental file watcher for Java and Kotlin files
	const watcher = vscode.workspace.createFileSystemWatcher('**/*.{java,kt}');
	const indexWatchedDocument = async (uri: vscode.Uri) => {
		if (isExcludedJavaUri(uri, vscode.workspace.getConfiguration('springJpa').get<boolean>('includeTestSources', true))) {
			return;
		}
		try {
			clearModuleCache();
			let doc: vscode.TextDocument;
			try {
				doc = await vscode.workspace.openTextDocument(uri);
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 100));
				doc = await vscode.workspace.openTextDocument(uri);
			}
			await diagnosticsController.indexJavaDocument(doc);
		} catch (error) {
			output.appendLine(`Could not index Java file ${uri.toString()}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	watcher.onDidChange(indexWatchedDocument);
	watcher.onDidCreate(indexWatchedDocument);
	watcher.onDidDelete((uri) => {
		if (isExcludedJavaUri(uri, vscode.workspace.getConfiguration('springJpa').get<boolean>('includeTestSources', true))) {
			return;
		}
		entityIndex.removeUri(uri);
		diagnostics.delete(uri);
		diagnosticsController.scheduleWorkspaceJavaDiagnostics();
	});
	context.subscriptions.push(watcher);

	// Watch build files for newly added / modified / deleted microservices
	const buildPatterns = ['**/pom.xml', '**/build.gradle', '**/build.gradle.kts', '**/settings.gradle', '**/settings.gradle.kts'];
	for (const pattern of buildPatterns) {
		const bWatcher = vscode.workspace.createFileSystemWatcher(pattern);
		bWatcher.onDidCreate(async (uri) => {
			clearModuleCache();
			void discoverWorkspaceModules();
			const normalized = normalizePath(uri);
			const lastSlash = normalized.lastIndexOf('/');
			if (lastSlash > 0) {
				const moduleDir = normalized.slice(0, lastSlash);
				await entityIndex.scanFolder(moduleDir);
			}
			diagnosticsController.scheduleWorkspaceJavaDiagnostics();
		});
		bWatcher.onDidChange(() => {
			clearModuleCache();
			clearDialectCache();
			void discoverWorkspaceModules();
			diagnosticsController.scheduleWorkspaceJavaDiagnostics();
		});
		bWatcher.onDidDelete(() => {
			clearModuleCache();
			clearDialectCache();
			void discoverWorkspaceModules();
			diagnosticsController.scheduleWorkspaceJavaDiagnostics();
		});
		context.subscriptions.push(bWatcher);
	}

	// Watch Spring configuration files for SQL dialect changes
	const configWatcher = vscode.workspace.createFileSystemWatcher('**/{application*,bootstrap*,persistence.xml,hibernate.properties}');
	const handleConfigChange = () => {
		clearDialectCache();
		diagnosticsController.scheduleWorkspaceJavaDiagnostics();
	};
	configWatcher.onDidChange(handleConfigChange);
	configWatcher.onDidCreate(handleConfigChange);
	configWatcher.onDidDelete(handleConfigChange);
	context.subscriptions.push(configWatcher);

	// Watch Flyway / Liquibase migration scripts for SQL schema changes
	const migrationWatcher = vscode.workspace.createFileSystemWatcher('**/{db/migration,db/changelog}/**/*.{sql,xml}');
	const handleMigrationChange = () => {
		clearMigrationSchemaCache();
		diagnosticsController.scheduleWorkspaceJavaDiagnostics();
	};
	migrationWatcher.onDidChange(handleMigrationChange);
	migrationWatcher.onDidCreate(handleMigrationChange);
	migrationWatcher.onDidDelete(handleMigrationChange);
	context.subscriptions.push(migrationWatcher);

	// Dynamic workspace folder addition and removal listener
	if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
		context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			clearModuleCache();
			clearDialectCache();
			void discoverWorkspaceModules();
			for (const removed of event.removed) {
				const prefix = removed.uri.toString();
				for (const [uriKey] of (entityIndex as any).entitiesByUri ?? []) {
					if (uriKey.startsWith(prefix)) {
						entityIndex.removeUri(vscode.Uri.parse(uriKey));
					}
				}
			}
			if (event.added.length > 0) {
				entityIndex.clear(false);
				void entityIndex.ensureInitialized().then(() => diagnosticsController.scheduleWorkspaceJavaDiagnostics());
			}
		}));
	}

	// Language feature providers
	const jvmSelector: vscode.DocumentSelector = [{ language: 'java', scheme: 'file' }, { language: 'kotlin', scheme: 'file' }];
	context.subscriptions.push(registerSpringJpaCompletionProvider(entityIndex));
	context.subscriptions.push(vscode.languages.registerDefinitionProvider(
		jvmSelector,
		new SpringJpaDefinitionProvider(),
	));
	context.subscriptions.push(vscode.languages.registerHoverProvider(
		jvmSelector,
		new SpringJpaHoverProvider(),
	));
	context.subscriptions.push(vscode.languages.registerCodeLensProvider(
		jvmSelector,
		new SpringJpaCodeLensProvider(),
	));
	context.subscriptions.push(vscode.languages.registerCodeActionsProvider(
		jvmSelector,
		new SpringJpaCodeActionProvider(),
		{ providedCodeActionKinds: SpringJpaCodeActionProvider.providedCodeActionKinds },
	));
	context.subscriptions.push(vscode.languages.registerReferenceProvider(
		jvmSelector,
		new SpringJpaReferenceProvider(),
	));
	context.subscriptions.push(vscode.languages.registerRenameProvider(
		jvmSelector,
		new SpringJpaRenameProvider(),
	));

	// Document lifecycle listeners
	context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((document) => {
		if (!isJavaDocument(document) || diagnosticsController.isExcludedJavaDocument(document)) {
			return;
		}
		void diagnosticsController.indexJavaDocument(document);
	}));
	context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(({ document }) => {
		if (!isJavaDocument(document) || diagnosticsController.isExcludedJavaDocument(document)) {
			return;
		}
		if (!hasJpaDiagnosticTargets(document.getText()) && !entityIndex.hasUri(document.uri)) {
			return;
		}
		diagnosticsController.scheduleJavaDiagnostics(document);
	}));
	context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((document) => {
		if (isJavaDocument(document) && !diagnosticsController.isExcludedJavaDocument(document)) {
			void diagnosticsController.indexJavaDocument(document, true);
		}
	}));
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
		if (event.affectsConfiguration('springJpa')) {
			if (event.affectsConfiguration('springJpa.includeTestSources')) {
				entityIndex.clear();
				diagnostics.clear();
				void entityIndex.ensureInitialized().then(() => diagnosticsController.scheduleWorkspaceJavaDiagnostics());
				return;
			}
			diagnosticsController.scheduleWorkspaceJavaDiagnostics();
		}
	}));

	for (const document of vscode.workspace.textDocuments) {
		if (!diagnosticsController.isExcludedJavaDocument(document)) {
			void diagnosticsController.indexJavaDocument(document);
		}
	}
}

async function showInstallationWelcome(context: vscode.ExtensionContext, output: vscode.OutputChannel): Promise<void> {
	if (context.globalState.get<boolean>(INSTALLATION_WELCOME_KEY, false)) {
		return;
	}

	try {
		await context.globalState.update(INSTALLATION_WELCOME_KEY, true);
		const action = await vscode.window.showInformationMessage(
			'Thanks for installing Spring Data JPA Tools! If you find it useful, please consider supporting the project by starring it on GitHub.',
			'⭐ Star on GitHub',
		);
		if (action === '⭐ Star on GitHub') {
			const opened = await vscode.env.openExternal(vscode.Uri.parse(GITHUB_REPOSITORY_URL));
			if (!opened) {
				vscode.window.showErrorMessage('Could not open the GitHub repository. You can find it at github.com/Houssam-OUATMANI/spring-jpa-autocomplete.');
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		output.appendLine(`Could not show the installation welcome message: ${message}`);
		vscode.window.showErrorMessage(`Could not show the Spring Data JPA Tools welcome message: ${message}`);
	}
}

export async function deactivate() {
	const index = WorkspaceEntityIndex.getInstance();
	await index.persistCache();
	index.disposeWorker();
}
