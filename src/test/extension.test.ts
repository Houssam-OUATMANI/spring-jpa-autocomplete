import * as assert from 'assert';
import * as vscode from 'vscode';
import { createEntityLookup, discoverEntities, extractRepositoryEntityNameAt, extractRepositoryEntityNames, findEntityProperties, getIndexedEntities, isExcludedJavaUri, parseEntity, resolveEntityHierarchy, resolveEntityPropertyPath, resolveEntityPropertyPathWithOwner, WorkspaceEntityIndex } from '../entityDiscovery';
import { clearModuleCache, isSameModule, isSameOrSharedModule, normalizePath, registerModuleRoot, resolveModuleInfo } from '../workspace/moduleResolver';
import { parseEntityModel, parseEntityModels, ProjectionTypeInfo } from '../entityModel';
import { parseEntityModelAst, parseEntityModelsAst } from '../javaAstParser';
import { createQueryMethodSuggestions, extractPropertyNames, isJpaPrefix, isRepositoryDeclarationHeader, isRepositoryMethodContext, JPA_KEYWORDS, validateDerivedMethod } from '../jpaKeywords';
import { extractJpqlEntityNames, extractJpqlNamedParameters, validateJpqlQuery } from '../jpql';
import { createKeywordItem, extractMethodParameterNames, hasJpaDiagnosticTargets, shouldDisplayDiagnostic } from '../extension';
import { parseDerivedMethodName } from '../derivedQuery/queryParser';
import { validateDerivedMethodSignature } from '../derivedQuery/queryValidator';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { validateJpql } from '../jpql/jpqlValidator';
import { SpringJpaCodeActionProvider } from '../actions/codeActionProvider';
import { SpringJpaCodeLensProvider } from '../navigation/codeLensProvider';
import { SpringJpaDefinitionProvider } from '../navigation/definitionProvider';
import { createDerivedQueryCompletions } from '../derivedQuery/queryCompletion';
import { findClosestProperty } from '../propertySuggestions';
import { generateRepositoryMethod } from '../repositoryGenerator';
import { JPQL_FUNCTIONS, JPQL_KEYWORDS } from '../jpql/jpqlLanguage';
import { getJpqlDocumentation } from '../jpql/jpqlDocumentation';
import { createJpqlCompletions } from '../jpql/jpqlCompletion';
import { maskJavaSource } from '../javaParsing';
import { clearDialectCache, detectSqlDialect, isDialectConfigFile, resolveSqlDialect, setDocumentSqlDialect } from '../jpql/sqlDialect';
import { validateJpaEntities } from '../entityValidator';
import { convertDerivedQueryToJpql } from '../derivedQuery/queryToJpql';
import { convertDerivedQueryToMongoQuery } from '../derivedQuery/queryToMongo';
import { SpringJpaReferenceProvider } from '../navigation/referenceProvider';
import { SpringJpaRenameProvider } from '../navigation/renameProvider';
import { createEntityGraphCompletions, validateEntityGraphs } from '../entityGraph/entityGraphSupport';
import { createMongoQueryCompletions, createMongoTemplateCompletions, findMongoFieldAccesses, getMongoOperatorAt, getMongoRepositoryRanges, isMongoRepositoryAt, validateMongoQueries, validateMongoTemplateQueries } from '../mongoSupport';

suite('Extension Test Suite', () => {
	// ==========================================
	// 1. Tests d'extraction de propriétés & rétrocompatibilité
	// ==========================================
	test('extracts entity properties and getter properties', () => {
		const properties = extractPropertyNames('private String email; private boolean active; boolean isVerified() { return true; }');
		assert.deepStrictEqual(properties, [
			{ name: 'active', type: 'boolean' },
			{ name: 'email', type: 'String' },
			{ name: 'verified', type: 'boolean' },
		]);
	});

	test('extracts package-private, annotated, and collection fields', () => {
		const properties = extractPropertyNames('@Column private String email; List<User> users; final Instant createdAt;');
		assert.deepStrictEqual(properties, [
			{ name: 'createdAt', type: 'Instant' },
			{ name: 'email', type: 'String' },
			{ name: 'users', type: 'List<User>' },
		]);
	});

	test('recognizes method prefixes only inside a repository body', () => {
		assert.strictEqual(isRepositoryMethodContext('interface UserRepository { Optional<User> findBy'), true);
		assert.strictEqual(isRepositoryMethodContext('interface UserRepository extends JpaRepository<User, Long>'), false);
		assert.strictEqual(isRepositoryMethodContext('interface UserRepository extends JpaRepository<User, Long> {\n\tex'), true);
		assert.strictEqual(isRepositoryMethodContext('interface UserRepository {\n}\nex'), false);
		assert.strictEqual(isRepositoryMethodContext('class Service { String loadBy'), false);
	});

	test('leaves repository declaration headers to the Java language server', () => {
		assert.strictEqual(isRepositoryDeclarationHeader('interface UserRepository extends JpaRepository<User, Long>'), true);
		assert.strictEqual(isRepositoryDeclarationHeader('interface UserRepository {\n\tex'), false);
		assert.strictEqual(isRepositoryDeclarationHeader('// interface FakeRepository extends JpaRepository<User, Long>'), false);
	});

	test('recognizes Spring Data JPA prefixes', () => {
		assert.strictEqual(isJpaPrefix('find'), true);
		assert.strictEqual(isJpaPrefix('remove'), true);
		assert.strictEqual(isJpaPrefix('banana'), false);
	});

	test('filters diagnostics by category display mode', () => {
		assert.strictEqual(shouldDisplayDiagnostic('all', 'warning'), true);
		assert.strictEqual(shouldDisplayDiagnostic('errors', 'warning'), false);
		assert.strictEqual(shouldDisplayDiagnostic('warnings', 'warning'), true);
		assert.strictEqual(shouldDisplayDiagnostic('off', 'error'), false);
	});

	test('identifies files that can contain Spring JPA diagnostics', () => {
		assert.strictEqual(hasJpaDiagnosticTargets('interface UserRepository extends JpaRepository<User, Long> {}'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('@Query("select u from User u")'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('class UserService { void run() {} }'), false);
	});

	test('applies Java source exclusions consistently', () => {
		assert.strictEqual(isExcludedJavaUri(vscode.Uri.parse('file:///workspace/target/generated/User.java')), true);
		assert.strictEqual(isExcludedJavaUri(vscode.Uri.parse('file:///workspace/.vscode-test/User.java')), true);
		assert.strictEqual(isExcludedJavaUri(vscode.Uri.parse('file:///workspace/src/test/java/User.java')), false);
		assert.strictEqual(isExcludedJavaUri(vscode.Uri.parse('file:///workspace/src/test/java/User.java'), false), true);
		assert.strictEqual(isExcludedJavaUri(vscode.Uri.parse('file:///workspace/src/main/java/User.java'), false), false);
	});

	// ==========================================
	// 2. Modèle d'entités riche: MappedSuperclass, Lombok, Records, Transient
	// ==========================================
	test('discovers an entity and its properties with locations', () => {
		const entity = parseEntityModel('@Entity class User { private String email; public boolean isActive() { return true; } }', vscode.Uri.parse('file:///User.java'));
		assert.strictEqual(entity?.name, 'User');
		assert.strictEqual(entity?.properties.length, 2);
		const propNames = entity?.properties.map((p) => p.name);
		assert.deepStrictEqual(propNames, ['active', 'email']);
		assert.ok(entity?.properties[0].location !== undefined);
	});

	test('skips ordinary Java classes and keeps fully qualified JPA entity annotations', () => {
		const uri = vscode.Uri.parse('file:///User.java');
		assert.deepStrictEqual(parseEntityModels('class UserService { void run() {} }', uri), []);
		assert.strictEqual(
			parseEntityModel('@jakarta.persistence.Entity class User { private String email; }', uri)?.name,
			'User',
		);
	});

	test('converts derived paths through embedded Mongo collection elements', () => {
		const post = parseEntityModelAst(
			'package example; @Document class Post { List<Tag> tags; }',
			vscode.Uri.parse('file:///example/Post.java'),
		)!;
		const embeddedTypes: ProjectionTypeInfo[] = [];
		assert.deepStrictEqual(
			parseEntityModels('package example; class Tag { String name; }', vscode.Uri.parse('file:///example/Tag.java'), embeddedTypes),
			[],
		);
		assert.deepStrictEqual(embeddedTypes[0].properties?.map((property) => property.name), ['name']);

		const result = convertDerivedQueryToMongoQuery({
			rawText: 'List<Post> findByTagsName(String tagsName);',
			methodName: 'findByTagsName',
			returnType: 'List<Post>',
			entityName: 'Post',
			parameters: [{ name: 'tagsName', type: 'String' }],
			startOffset: 0,
			endOffset: 43,
		}, 'Post', [post], 'package example;', embeddedTypes);
		assert.strictEqual(result?.mongoQuery, "{ 'tags.name': ?0 }");
	});

	test('offers the MongoDB @Query refactoring for derived Mongo repository methods', () => {
		const source = [
			'package example;',
			'@Document class UserDocument { @Field("display_name") String displayName; }',
			'interface UserMongoRepository extends MongoRepository<UserDocument, String> {',
			'  List<UserDocument> findByDisplayName(String displayName);',
			'}',
		].join('\n');
		const uri = vscode.Uri.parse('file:///MongoRefactoringRepository.java');
		const lineStarts = [0];
		for (let index = 0; index < source.length; index++) {
			if (source[index] === '\n') {
				lineStarts.push(index + 1);
			}
		}
		const document = {
			uri,
			languageId: 'java',
			getText: () => source,
			lineAt: (line: number) => ({ text: source.split('\n')[line] }),
			offsetAt: (position: vscode.Position) => lineStarts[position.line] + position.character,
			positionAt: (offset: number) => {
				let line = 0;
				while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) {
					line++;
				}
				return new vscode.Position(line, offset - lineStarts[line]);
			},
		} as vscode.TextDocument;
		const index = WorkspaceEntityIndex.getInstance();
		index.updateDocument(document);
		try {
			const methodLine = 3;
			const range = new vscode.Range(new vscode.Position(methodLine, 2), new vscode.Position(methodLine, 6));
			const actions = new SpringJpaCodeActionProvider().provideCodeActions(
				document,
				range,
				{
					diagnostics: [],
					triggerKind: 1,
					only: undefined,
				},
				{} as vscode.CancellationToken,
			);
			const action = actions.find((candidate) => candidate.title.includes('@Query (MongoDB)'));
			assert.ok(action);
			const edits = action.edit?.entries().flatMap(([, uriEdits]) => uriEdits) ?? [];
			assert.ok(edits.some((edit) => edit.newText.includes(`@Query(value = "{ 'display_name': ?0 }")`)));
			assert.ok(edits.some((edit) => edit.newText.includes('org.springframework.data.mongodb.repository.Query')));
		} finally {
			index.removeUri(uri);
		}
	});

	test('skips classes with the word record in comments or variables without declaring a record', () => {
		const uri = vscode.Uri.parse('file:///RecordService.java');
		const code = `
			// This service handles record processing
			public class RecordService {
				private int recordCount;
				public void process() {
					String record = "data";
				}
			}
		`;
		assert.deepStrictEqual(parseEntityModels(code, uri), []);
	});

	test('indexes Mongo documents without classifying them as JPA entities', () => {
		const document = parseEntityModelAst(`
			package com.example;
			@Document(collection = "users")
			class UserDocument {
				@Id private String id;
				@Field("display_name") private String displayName;
				@Transient private String cachedValue;
			}
		`, vscode.Uri.parse('file:///UserDocument.java'));
		assert.ok(document);
		assert.strictEqual(document.isMongoDocument, true);
		assert.strictEqual(document.isEntity, undefined);
		assert.deepStrictEqual(document.properties.map((property) => property.name), ['displayName', 'id']);
		assert.strictEqual(document.properties.find((property) => property.name === 'displayName')?.mongoFieldName, 'display_name');
	});

	test('recognizes Mongo repository scopes without matching nearby JPA repositories', () => {
		const source = [
			'interface UserMongoRepository extends MongoRepository<UserDocument, String> {',
			'    @Query("{email: ?0}") List<UserDocument> findByEmail(String email);',
			'}',
			'interface UserJpaRepository extends JpaRepository<User, Long> {',
			'    @Query("select u from User u") List<User> findUsers();',
			'}',
		].join('\n');
		assert.strictEqual(isMongoRepositoryAt(source, source.indexOf('email:')), true);
		assert.strictEqual(isMongoRepositoryAt(source, source.indexOf('select u')), false);
		assert.deepStrictEqual(extractRepositoryEntityNames(source), ['UserDocument', 'User']);
	});

	test('supports Mongo repositories whose interface name does not end in Repository', () => {
		const header = 'interface UserStore extends MongoRepository<UserDocument, String>';
		assert.strictEqual(isRepositoryDeclarationHeader(header), true);
		assert.strictEqual(isRepositoryMethodContext(`${header} {\n\tfindBy`), true);
		assert.strictEqual(isRepositoryMethodContext('class UserService {\n\tfindBy'), false);
	});

	test('completes mapped Mongo fields inside @Query and diagnoses misspelled document keys', () => {
		const entity = parseEntityModelAst(
			'@Document class UserDocument { String email; @Field("display_name") String displayName; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'dis' : ?0 }") List<UserDocument> findByEmail(String email); }`;
		const document = {
			getText: () => source,
			offsetAt: (position: vscode.Position) => position.character,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as vscode.TextDocument;
		const cursor = source.indexOf("'dis") + 4;
		const completions = createMongoQueryCompletions(document, new vscode.Position(0, cursor), [entity]);
		assert.ok(completions?.some((item) => item.label === 'display_name'));
		const diagnostics = validateMongoQueries(
			source.replace("'dis'", "'emial'"),
			[entity],
		);
		assert.strictEqual(diagnostics.length, 1);
		assert.match(diagnostics[0].message, /Unknown MongoDB document field 'emial'.*email/);
		const mappedFieldSource = source.replace("'dis'", "'display_name'");
		const fieldAccess = findMongoFieldAccesses(mappedFieldSource, [entity])[0];
		assert.strictEqual(fieldAccess.property.name, 'displayName');
		assert.strictEqual(fieldAccess.entity.name, 'UserDocument');
	});

	test('completes Mongo operators with inline documentation inside field predicates', () => {
		const entity = parseEntityModelAst(
			'@Document class UserDocument { String title; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'title': { '$re': ?0 } }") List<UserDocument> search(String title); }`;
		const document = {
			getText: () => source,
			offsetAt: (position: vscode.Position) => position.character,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as vscode.TextDocument;
		const cursor = source.indexOf('$re') + '$re'.length;
		const completions = createMongoQueryCompletions(document, new vscode.Position(0, cursor), [entity]);
		const regexCompletion = completions?.find((item) => item.label === '$regex');
		assert.ok(regexCompletion);
		assert.match(regexCompletion.detail ?? '', /MongoDB Evaluation operator/);
		assert.ok(regexCompletion.documentation);

		const optionsSource = source.replace("'$re'", "'$options': 'i'");
		const optionsDocument = {
			getText: () => optionsSource,
			offsetAt: (position: vscode.Position) => position.character,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as vscode.TextDocument;
		const optionCursor = optionsSource.indexOf("'i'") + 1;
		const options = createMongoQueryCompletions(optionsDocument, new vscode.Position(0, optionCursor), [entity]);
		assert.ok(options?.some((item) => item.label === 'i'));
		assert.ok(options?.some((item) => item.label === 'm'));
	});

	test('diagnoses unknown Mongo operators and malformed query structure', () => {
		const entity = parseEntityModelAst(
			'@Document class UserDocument { String email; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const unknownOperatorSource = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'email': { '$rgex': ?0 } }") List<UserDocument> search(String email); }`;
		const operatorDiagnostic = validateMongoQueries(unknownOperatorSource, [entity])
			.find((diagnostic) => diagnostic.code === 'UNKNOWN_MONGO_OPERATOR');
		assert.ok(operatorDiagnostic);
		assert.match(operatorDiagnostic.message, /Unknown MongoDB operator '\$rgex'.*'\$regex'/);
		assert.strictEqual(
			unknownOperatorSource.slice(operatorDiagnostic.startOffset, operatorDiagnostic.endOffset),
			'$rgex',
		);

		const malformedSource = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'email': ?0") List<UserDocument> search(String email); }`;
		const structureDiagnostic = validateMongoQueries(malformedSource, [entity])
			.find((diagnostic) => diagnostic.code === 'INVALID_MONGO_QUERY');
		assert.ok(structureDiagnostic);
		assert.match(structureDiagnostic.message, /Unclosed '\{'/);

		const invalidOptionsSource = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'email': { '$regex': ?0, '$options': 'q' } }") List<UserDocument> search(String email); }`;
		const optionsDiagnostic = validateMongoQueries(invalidOptionsSource, [entity])
			.find((diagnostic) => diagnostic.message.includes('Unsupported MongoDB regex option'));
		assert.ok(optionsDiagnostic);
		assert.strictEqual(invalidOptionsSource.slice(optionsDiagnostic.startOffset, optionsDiagnostic.endOffset), 'q');
	});

	test('offers Mongo operator documentation at the operator in a repository query', () => {
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'title': { '$regex': ?0 } }") List<UserDocument> search(String title); }`;
		const offset = source.indexOf('$regex') + 2;
		assert.deepStrictEqual(
			getMongoOperatorAt(source, offset, []),
			{ name: '$regex', startOffset: source.indexOf('$regex'), endOffset: source.indexOf('$regex') + '$regex'.length },
		);
	});

	test('converts Mongo derived queries to mapped @Query filters and annotation options', () => {
		const entity = parseEntityModelAst(
			'@Document class Article { @Field("headline") String title; String content; boolean published; }',
			vscode.Uri.parse('file:///Article.java'),
		)!;
		const result = convertDerivedQueryToMongoQuery({
			rawText: 'List<Article> findByTitleContainingIgnoreCaseAndContentContainingIgnoreCase(String title, String content);',
			methodName: 'findByTitleContainingIgnoreCaseAndContentContainingIgnoreCase',
			returnType: 'List<Article>',
			entityName: 'Article',
			parameters: [{ name: 'title', type: 'String' }, { name: 'content', type: 'String' }],
			startOffset: 0,
			endOffset: 100,
		}, 'Article', [entity]);
		assert.ok(result);
		assert.strictEqual(
			result.mongoQuery,
			"{ '$and': [ { 'headline': { '$regex': ?0, '$options': 'i' } }, { 'content': { '$regex': ?1, '$options': 'i' } } ] }",
		);
		assert.ok(result.requiredImports.includes('org.springframework.data.mongodb.repository.Query'));

		const countResult = convertDerivedQueryToMongoQuery({
			rawText: 'long countByPublishedTrueOrderByTitleDesc();',
			methodName: 'countByPublishedTrueOrderByTitleDesc',
			returnType: 'long',
			entityName: 'Article',
			parameters: [],
			startOffset: 0,
			endOffset: 44,
		}, 'Article', [entity]);
		assert.deepStrictEqual(countResult?.annotationOptions, ['count = true', 'sort = "{ \'headline\': -1 }"']);
		assert.strictEqual(
			convertDerivedQueryToMongoQuery({
				rawText: 'List<Article> findTop5ByTitle(String title);',
				methodName: 'findTop5ByTitle',
				returnType: 'List<Article>',
				entityName: 'Article',
				parameters: [{ name: 'title', type: 'String' }],
				startOffset: 0,
				endOffset: 45,
			}, 'Article', [entity]),
			undefined,
		);
	});

	test('validates unquoted Mongo keys and ignores Mongo operator keys', () => {
		const entity = parseEntityModelAst(
			'@Document class UserDocument { String email; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ $and: [{ emial: ?0 }] }") List<UserDocument> findUsers(String email); }`;
		const diagnostics = validateMongoQueries(source, [entity]);
		assert.strictEqual(diagnostics.length, 1);
		assert.match(diagnostics[0].message, /Unknown MongoDB document field 'emial'.*email/);
		assert.strictEqual(diagnostics[0].startOffset, source.indexOf('emial'));
	});

	test('avoids Mongo field diagnostics when a repository document is not indexed', () => {
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'emial': ?0 }") List<UserDocument> findUsers(String email); }`;
		assert.deepStrictEqual(validateMongoQueries(source, []), []);
	});

	test('resolves mapped Mongo document fields by repository import and @Field name', () => {
		const first = parseEntityModelAst(
			'package first; @Document class UserDocument { String firstEmail; }',
			vscode.Uri.parse('file:///first/UserDocument.java'),
		)!;
		const second = parseEntityModelAst(
			'package second; @Document class UserDocument { @Field(name = "email_address") String email; }',
			vscode.Uri.parse('file:///second/UserDocument.java'),
		)!;
		const source = `package repos; import second.UserDocument; interface UserStore extends MongoRepository<UserDocument, String> { @Query("{ 'email_address': ?0 }") List<UserDocument> findUsers(String email); }`;
		const fieldAccess = findMongoFieldAccesses(source, [first, second])[0];
		assert.strictEqual(fieldAccess.entity.packageName, 'second');
		assert.strictEqual(fieldAccess.property.name, 'email');
	});

	test('completes and validates MongoTemplate Criteria fields from the template operation type', () => {
		const entity = parseEntityModelAst(
			'@Document class UserDocument { String email; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const source = [
			'class UserService {',
			'  MongoTemplate template;',
			'  List<UserDocument> findUsers() {',
			'    Query query = Query.query(Criteria.where("em"));',
			'    return template.find(query, UserDocument.class);',
			'  }',
			'}',
		].join('\n');
		const document = {
			getText: () => source,
			offsetAt: (position: vscode.Position) => source.split(/\r?\n/).slice(0, position.line).join('\n').length + (position.line > 0 ? 1 : 0) + position.character,
			positionAt: (offset: number) => new vscode.Position(3, offset - source.split(/\r?\n/).slice(0, 3).join('\n').length - 1),
		} as vscode.TextDocument;
		const cursor = source.indexOf('"em"') + 3;
		const completion = createMongoTemplateCompletions(document, document.positionAt(cursor), [entity]);
		assert.ok(completion?.some((item) => item.label === 'email'));

		const invalidSource = source.replace('"em"', '"emial"');
		const diagnostics = validateMongoTemplateQueries(invalidSource, [entity]);
		assert.strictEqual(diagnostics.length, 1);
		assert.match(diagnostics[0].message, /Unknown MongoDB document field 'emial'.*email/);
		assert.strictEqual(invalidSource.slice(diagnostics[0].startOffset, diagnostics[0].endOffset), 'emial');
	});

	test('completes and validates document fields in Mongo aggregation pipelines', () => {
		const entity = parseEntityModelAst(
			'@Document class UserDocument { String email; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Aggregation(pipeline = {"{ '$match': { 'emial': ?0 } }"}) List<UserDocument> findUsers(String email); }`;
		const diagnostics = validateMongoQueries(source, [entity]);
		assert.strictEqual(diagnostics.length, 1);
		assert.match(diagnostics[0].message, /Unknown MongoDB document field 'emial'.*email/);

		const completionSource = source.replace("'emial'", "'em'");
		const document = {
			getText: () => completionSource,
			offsetAt: (position: vscode.Position) => position.character,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as vscode.TextDocument;
		const cursor = completionSource.indexOf("'em'") + 3;
		const completions = createMongoQueryCompletions(document, new vscode.Position(0, cursor), [entity]);
		assert.ok(completions?.some((item) => item.label === 'email'));
	});

	test('completes aggregation stages with Mongo documentation', () => {
		const entity = parseEntityModelAst(
			'@Document class UserDocument { String email; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Aggregation(pipeline = {"{ '$ma': { 'email': ?0 } }"}) List<UserDocument> search(String email); }`;
		const document = {
			getText: () => source,
			offsetAt: (position: vscode.Position) => position.character,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as vscode.TextDocument;
		const cursor = source.indexOf('$ma') + '$ma'.length;
		const completions = createMongoQueryCompletions(document, new vscode.Position(0, cursor), [entity]);
		const matchStage = completions?.find((item) => item.label === '$match');
		assert.ok(matchStage);
		assert.match(matchStage.detail ?? '', /MongoDB Aggregation operator/);
		assert.ok(matchStage.documentation);
	});

	test('completes nested Mongo document paths in dotted query keys', () => {
		const user = parseEntityModelAst(
			'@Document class UserDocument { Address address; }',
			vscode.Uri.parse('file:///UserDocument.java'),
		)!;
		const address = parseEntityModelAst(
			'@Document class Address { String city; }',
			vscode.Uri.parse('file:///Address.java'),
		)!;
		const source = `interface UserMongoRepository extends MongoRepository<UserDocument, String> { @Query("{ 'address.ci' : ?0 }") List<UserDocument> findByAddressCity(String city); }`;
		const document = {
			getText: () => source,
			offsetAt: (position: vscode.Position) => position.character,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as vscode.TextDocument;
		const cursor = source.indexOf("'address.ci'") + "'address.ci".length;
		const completions = createMongoQueryCompletions(document, new vscode.Position(0, cursor), [user, address]);
		assert.ok(completions?.some((item) => item.label === 'address.city'));
	});

	test('skips repository interfaces from being treated as projections', () => {
		const uri = vscode.Uri.parse('file:///UserRepository.java');
		const code = `
			public interface UserRepository extends JpaRepository<User, Long> {
				User getUserById(Long id);
			}
		`;
		assert.deepStrictEqual(parseEntityModels(code, uri), []);
	});

	test('ignores @Transient fields and transient keyword', () => {
		const text = `
			@Entity
			public class User {
				private String email;
				@Transient
				private String secretToken;
				private transient int cacheCount;
			}
		`;
		const entity = parseEntityModel(text, vscode.Uri.parse('file:///User.java'));
		assert.ok(entity);
		const propNames = entity.properties.map((p) => p.name);
		assert.ok(propNames.includes('email'));
		assert.ok(!propNames.includes('secretToken'), 'secretToken should be excluded by @Transient');
		assert.ok(!propNames.includes('cacheCount'), 'cacheCount should be excluded by transient keyword');
	});

	test('supports Lombok @Data and @Getter without explicit getters', () => {
		const text = `
			@Entity
			@Data
			public class Customer {
				private Long id;
				private String companyName;
				private String taxNumber;
			}
		`;
		const entity = parseEntityModel(text, vscode.Uri.parse('file:///Customer.java'));
		assert.ok(entity);
		const propNames = entity.properties.map((p) => p.name);
		assert.deepStrictEqual(propNames, ['companyName', 'id', 'taxNumber']);
	});

	test('extracts JPA relation metadata and explicit target entities', () => {
		const entity = parseEntityModel(`
			@Entity
			class Order {
				@ManyToOne(targetEntity = User.class)
				private User user;
				@OneToMany
				private List<Item> items;
			}
		`, vscode.Uri.parse('file:///Order.java'))!;
		const user = entity.properties.find((property) => property.name === 'user');
		const items = entity.properties.find((property) => property.name === 'items');
		assert.strictEqual(user?.relation, 'ManyToOne');
		assert.strictEqual(user?.targetEntity, 'User');
		assert.strictEqual(items?.relation, 'OneToMany');
		assert.strictEqual(items?.isCollection, true);
	});

	test('supports Java Records as JPA / projection models', () => {
		const text = 'public record UserSummary(Long id, String username, String email) {}';
		const entity = parseEntityModel(text, vscode.Uri.parse('file:///UserSummary.java'));
		assert.ok(entity);
		assert.strictEqual(entity.name, 'UserSummary');
		assert.deepStrictEqual(entity.properties.map((p) => p.name), ['id', 'username', 'email']);
	});

	test('limits extracted entity properties to direct instance fields', () => {
		const entity = parseEntityModel('@EntityGraph class NotAnEntity {}', vscode.Uri.parse('file:///NotAnEntity.java'));
		assert.strictEqual(entity, undefined);

		const parsed = parseEntityModel(`
			package p;
			// @Entity class Fake {}
			@Entity
			class User {
				static String cache;
				String name;
				void work() { String localName = "x"; }
				class Nested { String nestedOnly; }
			}
		`, vscode.Uri.parse('file:///User.java'))!;
		assert.deepStrictEqual(parsed.properties.map((property) => property.name), ['name']);
	});

	test('associates JPA annotations with the following class declaration', () => {
		const parsed = parseEntityModel('class Helper { String helper; } @Entity class User { String email; }', vscode.Uri.parse('file:///User.java'))!;
		assert.strictEqual(parsed.name, 'User');
		assert.deepStrictEqual(parsed.properties.map((property) => property.name), ['email']);
	});

	test('parses record components with nested generic types', () => {
		const entity = parseEntityModel('record Result(Map<String, List<Long>> values, String name) {}', vscode.Uri.parse('file:///Result.java'))!;
		assert.deepStrictEqual(entity.properties.map((property) => [property.name, property.type]), [
			['values', 'Map<String, List<Long>>'],
			['name', 'String'],
		]);
	});

	test('extracts JPA metadata and fields directly from the Java AST', () => {
		const entity = parseEntityModelAst(`
			package com.example;
			@Entity(name = "Account")
			@Table(name = "account_records")
			class User extends BaseEntity {
				@Id private Long id;
				@ManyToOne(targetEntity = com.example.Team.class) @JoinColumn(name = "team_id") private Team team;
				private Map<String, List<Long>> tags;
				private String first, second;
				@Transient private String cached;
				private static String cache;
				public String getDisplayName() { return "a; } b"; }
			}
		`, vscode.Uri.parse('file:///User.java'))!;
		assert.strictEqual(entity.name, 'User');
		assert.strictEqual(entity.entityName, 'Account');
		assert.strictEqual(entity.tableName, 'account_records');
		assert.strictEqual(entity.packageName, 'com.example');
		assert.strictEqual(entity.superclassName, 'BaseEntity');
		assert.deepStrictEqual(entity.properties.map((property) => property.name), ['displayName', 'first', 'id', 'second', 'tags', 'team']);
		assert.strictEqual(entity.properties.find((property) => property.name === 'team')?.relation, 'ManyToOne');
		assert.strictEqual(entity.properties.find((property) => property.name === 'team')?.targetEntity, 'com.example.Team');
		assert.strictEqual(entity.properties.find((property) => property.name === 'team')?.columnName, 'team_id');
		assert.strictEqual(entity.properties.find((property) => property.name === 'tags')?.type, 'Map<String, List<Long>>');
	});

	test('extracts and indexes multiple top-level JPA types from one Java file', () => {
		const uri = vscode.Uri.parse('file:///models/Types.java');
		const source = 'package models; @Entity class User { String email; } @Embeddable class Address { String city; } class UserView {}';
		const parsed = parseEntityModelsAst(source, uri);
		assert.deepStrictEqual(parsed.map((entity) => entity.name), ['User', 'Address']);
		assert.strictEqual(parsed[0].isEntity, true);
		assert.strictEqual(parsed[1].isEntity, undefined);
		assert.strictEqual(parseEntityModelAst(source, uri)?.name, 'User');
		assert.deepStrictEqual(parseEntityModels(source, uri).map((entity) => entity.name), ['User', 'Address']);

		const index = new WorkspaceEntityIndex();
		const document = { languageId: 'java', uri, getText: () => source } as vscode.TextDocument;
		index.updateDocument(document);
		assert.deepStrictEqual(index.getAllEntities().map((entity) => entity.name), ['User', 'Address']);
		assert.deepStrictEqual(index.getAllProjectionTypes().map((type) => type.name), ['User', 'Address', 'UserView']);
		index.removeUri(uri);
		assert.strictEqual(index.getAllEntities().length, 0);
		assert.strictEqual(index.getAllProjectionTypes().length, 0);

		const dtoUri = vscode.Uri.parse('file:///dto/BookResponse.java');
		index.updateDocument({
			languageId: 'java',
			uri: dtoUri,
			getText: () => 'package models; class BookResponse {}',
		} as any);
		assert.deepStrictEqual(index.getAllProjectionTypes().map((type) => type.name), ['BookResponse']);
		index.removeUri(dtoUri);
		assert.strictEqual(index.getAllProjectionTypes().length, 0);
	});

	test('falls back to the base parser for incomplete Java source', () => {
		const entity = parseEntityModel('@Entity class User { String email; ??? }', vscode.Uri.parse('file:///User.java'));
		assert.deepStrictEqual(entity?.properties.map((property) => property.name), ['email']);
	});

	test('inherits properties from @MappedSuperclass', () => {
		const baseEntity = parseEntityModel(`
			@MappedSuperclass
			public abstract class BaseEntity {
				private Long id;
				private Instant createdAt;
			}
		`, vscode.Uri.parse('file:///BaseEntity.java'))!;

		const userEntity = parseEntityModel(`
			@Entity
			public class User extends BaseEntity {
				private String email;
			}
		`, vscode.Uri.parse('file:///User.java'))!;

		const entityMap = new Map([
			[baseEntity.name, baseEntity],
			[userEntity.name, userEntity],
		]);

		const resolved = resolveEntityHierarchy(userEntity, entityMap);
		const propNames = resolved.properties.map((p) => p.name);
		assert.deepStrictEqual(propNames, ['createdAt', 'email', 'id']);
	});

	test('selects properties from the repository entity generic', () => {
		const user = { name: 'User', properties: [{ name: 'email', type: 'String' }, { name: 'active', type: 'boolean' }], uri: vscode.Uri.parse('file:///User.java') };
		const order = { name: 'Order', properties: [{ name: 'createdAt', type: 'Instant' }], uri: vscode.Uri.parse('file:///Order.java') };
		assert.deepStrictEqual(extractRepositoryEntityNames('interface UserRepository extends JpaRepository<User, Long> {}'), ['User']);
		assert.deepStrictEqual(findEntityProperties('interface UserRepository extends JpaRepository<User, Long> {}', [user, order]).map((p) => p.name), [
			'active', 'email',
		]);
	});

	test('prefers the repository package when entities share a simple name', () => {
		const first = parseEntityModel('package com.first; @Entity class User { String first; }', vscode.Uri.parse('file:///first/User.java'))!;
		const second = parseEntityModel('package com.second; @Entity class User { String second; }', vscode.Uri.parse('file:///second/User.java'))!;
		const properties = findEntityProperties('package com.second; interface UserRepository extends JpaRepository<User, Long> {}', [first, second]);
		assert.deepStrictEqual(properties.map((property) => property.name), ['second']);
	});

	test('prefers an explicit entity import when repository packages differ', () => {
		const first = parseEntityModel('package com.first; @Entity class User { String first; }', vscode.Uri.parse('file:///first/User.java'))!;
		const second = parseEntityModel('package com.second; @Entity class User { String second; }', vscode.Uri.parse('file:///second/User.java'))!;
		const repository = 'package com.repository; import com.second.User; interface UserRepository extends JpaRepository<User, Long> {}';
		assert.deepStrictEqual(findEntityProperties(repository, [first, second]).map((property) => property.name), ['second']);
	});

	test('resolves an entity for CodeLens by repository package and imports', () => {
		const first = parseEntityModel('package com.first; @Entity class User { String first; }', vscode.Uri.parse('file:///first/User.java'))!;
		const second = parseEntityModel('package com.second; @Entity class User { String second; }', vscode.Uri.parse('file:///second/User.java'))!;
		const entities = createEntityLookup([first, second], 'com.repository', 'package com.repository; import com.second.User;');
		assert.strictEqual(entities.get('user'), second);
	});

	test('resolves a JPQL entity name declared with @Entity(name = ...)', () => {
		const entity = parseEntityModel('@Entity(name = "Account") class User { Long id; }', vscode.Uri.parse('file:///User.java'))!;
		const entities = createEntityLookup([entity]);
		assert.strictEqual(entities.get('account'), entity);
		const queries = extractAllJpqlQueries('@Query("SELECT a FROM Account a") List<User> findAccounts();', [entity]);
		assert.strictEqual(queries[0]?.aliases.get('a'), 'Account');
		assert.deepStrictEqual(validateJpql(queries[0], [entity]), []);
	});

	test('recognizes projection interfaces and suggests close property names', () => {
		const projection = parseEntityModel('package com.example; public interface UserView { String getEmail(); }', vscode.Uri.parse('file:///UserView.java'))!;
		assert.strictEqual(projection.isProjection, true);
		assert.deepStrictEqual(projection.properties.map((property) => property.name), ['email']);
		assert.strictEqual(findClosestProperty('emali', ['id', 'email', 'name']), 'email');
	});

	test('expands properties from related entities with camelCase and underscore', () => {
		const address = { name: 'Address', properties: [{ name: 'city', type: 'String' }], uri: vscode.Uri.parse('file:///Address.java') };
		const user = { name: 'User', properties: [{ name: 'address', type: 'Address' }], uri: vscode.Uri.parse('file:///User.java') };
		const props = findEntityProperties('interface UserRepository extends JpaRepository<User, Long> {}', [user, address]);
		const names = props.map((p) => p.name);
		assert.ok(names.includes('address'));
		assert.ok(names.includes('addressCity'));
		assert.ok(names.includes('address_city'));
	});

	// ==========================================
	// 3. Moteur grammatical des requêtes dérivées (queryParser)
	// ==========================================
	test('parses derived method with modifiers, multiple predicates, and OrderBy', () => {
		const parsed = parseDerivedMethodName('findDistinctFirst5ByEmailAndAgeGreaterThanOrderByCreatedAtDesc');
		assert.ok(parsed);
		assert.strictEqual(parsed.prefix, 'find');
		assert.ok(parsed.subjectModifiers.includes('Distinct'));
		assert.ok(parsed.subjectModifiers.includes('First5'));
		assert.strictEqual(parsed.predicates.length, 2);
		assert.strictEqual(parsed.predicates[0].propertyName, 'Email');
		assert.strictEqual(parsed.predicates[1].propertyName, 'Age');
		assert.strictEqual(parsed.predicates[1].operator, 'GreaterThan');
		assert.strictEqual(parsed.predicates[1].connector, 'And');
		assert.strictEqual(parsed.orderBy.length, 1);
		assert.strictEqual(parsed.orderBy[0].propertyName, 'CreatedAt');
		assert.strictEqual(parsed.orderBy[0].direction, 'Desc');
	});

	test('parses OrderBy without an explicit direction as ascending', () => {
		assert.deepStrictEqual(parseDerivedMethodName('findByEmailOrderByCreatedAt')?.orderBy, [
			{ propertyName: 'CreatedAt', direction: 'Asc' },
		]);
	});

	test('parses derived method with underscore property navigation', () => {
		const parsed = parseDerivedMethodName('findByAddress_CityContaining');
		assert.ok(parsed);
		assert.strictEqual(parsed.predicates.length, 1);
		assert.strictEqual(parsed.predicates[0].propertyName, 'Address_City');
		assert.strictEqual(parsed.predicates[0].operator, 'Containing');
	});

	test('parses three predicates without splitting property names at connector-like text', () => {
		const parsed = parseDerivedMethodName('findByEmailOrFirstnameOrLastname');
		assert.ok(parsed);
		assert.deepStrictEqual(parsed.predicates.map((predicate) => predicate.propertyName), ['Email', 'Firstname', 'Lastname']);
		assert.deepStrictEqual(parsed.predicates.map((predicate) => predicate.connector), [undefined, 'Or', 'Or']);
		const orderParsed = parseDerivedMethodName('findByOrderNumberOrBrandName');
		assert.deepStrictEqual(orderParsed?.predicates.map((predicate) => predicate.propertyName), ['OrderNumber', 'BrandName']);
	});

	// ==========================================
	// 4. Validation des signatures de requêtes dérivées (queryValidator)
	// ==========================================
	test('validates return type of existsBy and countBy methods', () => {
		const properties = [{ name: 'email', type: 'String' }];

		// existsBy returning String instead of boolean
		const invalidExists = validateDerivedMethodSignature({
			rawText: 'String existsByEmail(String email);',
			returnType: 'String',
			methodName: 'existsByEmail',
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 35,
		}, properties);
		assert.strictEqual(invalidExists.length, 1);
		assert.strictEqual(invalidExists[0].code, 'INVALID_RETURN_TYPE');

		// countBy returning boolean instead of long
		const invalidCount = validateDerivedMethodSignature({
			rawText: 'boolean countByEmail(String email);',
			returnType: 'boolean',
			methodName: 'countByEmail',
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 35,
		}, properties);
		assert.strictEqual(invalidCount.length, 1);
		assert.strictEqual(invalidCount[0].code, 'INVALID_RETURN_TYPE');
	});

	test('flags missing method parameters in derived queries', () => {
		const properties = [
			{ name: 'email', type: 'String' },
			{ name: 'active', type: 'boolean' },
		];
		const diags = validateDerivedMethodSignature({
			rawText: 'List<User> findByEmailAndActive(String email);',
			returnType: 'List<User>',
			methodName: 'findByEmailAndActive',
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 46,
		}, properties);

		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'MISSING_PARAMETER');
		assert.strictEqual(diags[0].missingParam?.name, 'active');
		assert.deepStrictEqual(diags[0].missingParams, [{ name: 'active', type: 'boolean' }]);
	});

	test('collects all missing parameters for multi-predicate methods', () => {
		const diagnostics = validateDerivedMethodSignature({
			rawText: 'Boolean existsByCreatedAtOrTitleOrContent();',
			returnType: 'Boolean',
			methodName: 'existsByCreatedAtOrTitleOrContent',
			parameters: [],
			startOffset: 0,
			endOffset: 45,
		}, [
			{ name: 'createdAt', type: 'Instant' },
			{ name: 'title', type: 'String' },
			{ name: 'content', type: 'String' },
		]);

		assert.deepStrictEqual(diagnostics.find((diagnostic) => diagnostic.code === 'MISSING_PARAMETER')?.missingParams, [
			{ name: 'createdAt', type: 'Instant' },
			{ name: 'title', type: 'String' },
			{ name: 'content', type: 'String' },
		]);
	});

	test('warns when Page return type lacks Pageable parameter', () => {
		const properties = [{ name: 'email', type: 'String' }];
		const diags = validateDerivedMethodSignature({
			rawText: 'Page<User> findByEmail(String email);',
			returnType: 'Page<User>',
			methodName: 'findByEmail',
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 37,
		}, properties);

		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'MISSING_PAGEABLE');
	});

	test('flags a derived query returning a different known entity while accepting projections', () => {
		const signature = {
			rawText: 'java.util.List<com.example.Order> findByEmail(String email);',
			returnType: 'java.util.List<com.example.Order>',
			methodName: 'findByEmail',
			entityName: 'User',
			knownEntityNames: ['User', 'Order'],
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 51,
		};
		const wrongEntity = validateDerivedMethodSignature(signature, [{ name: 'email', type: 'String' }]);
		assert.strictEqual(wrongEntity.find((diagnostic) => diagnostic.code === 'INVALID_RETURN_TYPE')?.expectedReturnType, 'java.util.List<User>');

		const projection = validateDerivedMethodSignature({
			...signature,
			rawText: 'List<UserView> findByEmail(String email);',
			returnType: 'List<UserView>',
			knownEntityNames: ['User', 'Order'],
		}, [{ name: 'email', type: 'String' }]);
		assert.strictEqual(projection.some((diagnostic) => diagnostic.code === 'INVALID_RETURN_TYPE'), false);
	});

	test('flags extra parameters and unknown OrderBy properties', () => {
		const diags = validateDerivedMethodSignature({
			rawText: 'List<User> findByEmailOrderByUnknownAsc(String email, String extra);',
			returnType: 'List<User>',
			methodName: 'findByEmailOrderByUnknownAsc',
			parameters: [{ name: 'email', type: 'String' }, { name: 'extra', type: 'String' }],
			startOffset: 0,
			endOffset: 69,
		}, [{ name: 'email', type: 'String' }]);

		assert.ok(diags.some((diagnostic) => diagnostic.code === 'UNKNOWN_PROPERTY'));
		assert.ok(diags.some((diagnostic) => diagnostic.code === 'EXTRA_PARAMETER'));
	});

	test('flags an incompatible derived query parameter type', () => {
		const diags = validateDerivedMethodSignature({
			rawText: 'List<User> findByEmail(Long email);',
			returnType: 'List<User>',
			methodName: 'findByEmail',
			parameters: [{ name: 'email', type: 'Long' }],
			startOffset: 0,
			endOffset: 35,
		}, [{ name: 'email', type: 'String' }]);
		assert.ok(diags.some((diagnostic) => diagnostic.code === 'INVALID_PARAMETER_TYPE'));
	});

	// ==========================================
	// 5. Moteur JPQL avancé: Text Blocks, multi-lignes, alias JOIN, paramètres
	// ==========================================
	test('parses JPQL Text Block queries and resolves JOIN aliases', () => {
		const documentText = `
			interface OrderRepository extends JpaRepository<Order, Long> {
				@Query("""
					SELECT o
					FROM Order o
					JOIN o.user u
					WHERE u.email = :userEmail
				""")
				List<Order> findByUserEmail(@Param("userEmail") String email);
			}
		`;
		const userEntity = {
			name: 'User',
			uri: vscode.Uri.parse('file:///User.java'),
			properties: [{ name: 'email', type: 'String' }],
		};
		const orderEntity = {
			name: 'Order',
			uri: vscode.Uri.parse('file:///Order.java'),
			properties: [{ name: 'user', type: 'User' }],
		};

		const queries = extractAllJpqlQueries(documentText, [userEntity, orderEntity]);
		assert.strictEqual(queries.length, 1);
		const q = queries[0];
		assert.strictEqual(q.aliases.get('o'), 'Order');
		assert.strictEqual(q.aliases.get('u'), 'User');
		assert.deepStrictEqual(q.namedParameters.map((p) => p.name), ['userEmail']);
	});

	test('validates unknown properties on specific JPQL aliases with precise diagnostics', () => {
		const documentText = `
			@Query("SELECT u FROM User u WHERE u.nonExistentProp = :id")
			User findById(@Param("id") Long id);
		`;
		const userEntity = {
			name: 'User',
			uri: vscode.Uri.parse('file:///User.java'),
			properties: [{ name: 'id', type: 'Long' }, { name: 'email', type: 'String' }],
		};

		const queries = extractAllJpqlQueries(documentText, [userEntity]);
		assert.strictEqual(queries.length, 1);
		const diags = validateJpql(queries[0], [userEntity]);
		assert.ok(diags.some((d) => d.code === 'UNKNOWN_PROPERTY' && d.message.includes('nonExistentProp')));
	});

	test('validates JPQL named parameter types against nested property types', () => {
		const category = parseEntityModel('@Entity class Category { private Long id; }', vscode.Uri.parse('file:///Category.java'))!;
		const product = parseEntityModel('@Entity class Product { private Category category; }', vscode.Uri.parse('file:///Product.java'))!;
		const documentText = '@Query("SELECT p FROM Product p WHERE p.category.id = :id") List<Product> find(@Param("id") UUID id);';
		const query = extractAllJpqlQueries(documentText, [product, category])[0];
		const diagnostics = validateJpql(query, [product, category]);

		assert.ok(diagnostics.some((diagnostic) => diagnostic.code === 'INVALID_PARAMETER_TYPE'));
		assert.ok(diagnostics.some((diagnostic) => diagnostic.message.includes("expects type 'Long'")));
	});

	test('validates JPQL selected entity against repository return type', () => {
		const documentText = `
			@Query("SELECT u FROM User u")
			String findUser();
		`;
		const userEntity = {
			name: 'User',
			uri: vscode.Uri.parse('file:///User.java'),
			properties: [{ name: 'email', type: 'String' }],
		};
		const query = extractAllJpqlQueries(documentText, [userEntity])[0];
		const diagnostics = validateJpql(query, [userEntity]);
		assert.ok(diagnostics.some((diagnostic) => diagnostic.code === 'INVALID_RETURN_TYPE'));
	});

	test('checks JPQL collection element types and constructor DTO projections', () => {
		const userEntity = parseEntityModel('@Entity class User { Long id; }', vscode.Uri.parse('file:///User.java'))!;
		const wrongCollection = extractAllJpqlQueries('@Query("SELECT u FROM User u") List<String> find();', [userEntity])[0];
		assert.ok(validateJpql(wrongCollection, [userEntity]).some((diagnostic) => diagnostic.code === 'INVALID_RETURN_TYPE'));

		const dtoQuery = extractAllJpqlQueries(
			'@Query("SELECT NEW com.example.UserView(u.id) FROM User u") List<UserView> find();',
			[userEntity],
		)[0];
		assert.strictEqual(dtoQuery.dtoProjectionType, 'com.example.UserView');
		assert.strictEqual(validateJpql(dtoQuery, [userEntity]).some((diagnostic) => diagnostic.code === 'INVALID_RETURN_TYPE'), false);
	});

	test('validates indexed JPQL positional parameters and ignores question marks in literals', () => {
		const userEntity = parseEntityModel('@Entity class User { Long id; String name; }', vscode.Uri.parse('file:///User.java'))!;
		const query = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u WHERE u.id = ?1 AND u.name = ?2 AND u.name <> \'?9:ignored\'") List<User> find(Long id, String name);',
			[userEntity],
		)[0];
		assert.deepStrictEqual(query.positionalParameters.map((parameter) => parameter.index), [1, 2]);
		assert.strictEqual(validateJpql(query, [userEntity]).length, 0);

		const mismatch = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u WHERE u.id = ?1") User find(String id);',
			[userEntity],
		)[0];
		assert.ok(validateJpql(mismatch, [userEntity]).some((diagnostic) => diagnostic.code === 'INVALID_PARAMETER_TYPE'));

		const undeclared = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u WHERE u.id = :id") User find();',
			[userEntity],
		)[0];
		assert.ok(validateJpql(undeclared, [userEntity]).some((diagnostic) => diagnostic.code === 'MISSING_METHOD_PARAM'));

		const sequential = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u WHERE u.id = ? AND u.name = ?") List<User> find(Long id, String name);',
			[userEntity],
		)[0];
		assert.deepStrictEqual(sequential.positionalParameters.map((parameter) => parameter.index), [1, 2]);
		assert.strictEqual(validateJpql(sequential, [userEntity]).length, 0);
	});

	test('respects @Param aliases and rejects mixed JPQL parameter styles', () => {
		const userEntity = parseEntityModel('@Entity class User { Long id; String name; }', vscode.Uri.parse('file:///User.java'))!;
		const aliases = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u WHERE u.id = :userId AND u.name = :displayName") User find(@Param("userId") Long id, @Param("displayName") String name);',
			[userEntity],
		)[0];
		assert.strictEqual(validateJpql(aliases, [userEntity]).length, 0);

		const mixed = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u WHERE u.id = :id AND u.name = ?2") User find(@Param("id") Long id, String name);',
			[userEntity],
		)[0];
		assert.ok(validateJpql(mixed, [userEntity]).some((diagnostic) => diagnostic.code === 'MIXED_PARAMETER_STYLE'));
	});

	test('uses imported duplicate entity and accepts fully-qualified collection return types', () => {
		const first = parseEntityModel('package com.first; @Entity class User { String first; }', vscode.Uri.parse('file:///first/User.java'))!;
		const second = parseEntityModel('package com.second; @Entity class User { String second; }', vscode.Uri.parse('file:///second/User.java'))!;
		const text = 'package com.repository; import com.second.User; @Query("SELECT u FROM User u WHERE u.second = ?1") java.util.List<User> find(String second);';
		const query = extractAllJpqlQueries(text, [first, second])[0];
		assert.strictEqual(validateJpql(query, [first, second]).length, 0);
	});

	test('keeps nested JPQL functions inside @Query and preserves the entity return type', () => {
		const documentText = `
			@Query("""
				SELECT p
				FROM Post p
				WHERE LOWER(p.title) LIKE LOWER(CONCAT('%', :term, '%'))
				   OR LOWER(p.content) LIKE LOWER(CONCAT('%', :term, '%'))
			""")
			List<Post> search(@Param("term") String term);
		`;
		const postEntity = {
			name: 'Post',
			uri: vscode.Uri.parse('file:///Post.java'),
			properties: [{ name: 'title', type: 'String' }, { name: 'content', type: 'String' }],
		};

		const query = extractAllJpqlQueries(documentText, [postEntity])[0];
		assert.strictEqual(query.selectedExpression, 'p');
		assert.strictEqual(query.selectedAlias, 'p');
		assert.deepStrictEqual(query.functions.map((fn) => fn.name), ['LOWER', 'LOWER', 'CONCAT', 'LOWER', 'LOWER', 'CONCAT']);
		assert.strictEqual(validateJpql(query, [postEntity]).some((diagnostic) => diagnostic.code === 'INVALID_RETURN_TYPE'), false);
	});

	test('parses concatenated @Query values without adding source text and preserves offsets', () => {
		const text = '@Query("SELECT u FROM User u" + " WHERE u.id = :id") User find(@Param(value = "id") Long id);';
		const user = { name: 'User', uri: vscode.Uri.parse('file:///User.java'), properties: [{ name: 'id', type: 'Long' }] };
		const query = extractAllJpqlQueries(text, [user])[0];
		assert.strictEqual(query.queryContent, 'SELECT u FROM User u WHERE u.id = :id');
		assert.strictEqual(query.methodSignature?.parameters.length, 1);
		assert.strictEqual(query.methodSignature?.parameters[0].paramName, 'id');
		assert.strictEqual(query.namedParameters[0].startOffset, text.indexOf(':id'));
	});

	test('splits generic Java parameters at top level and ignores commented @Query annotations', () => {
		const text = '// @Query("SELECT broken FROM Broken broken") User ignored();\n'
			+ '@Query("SELECT u FROM User u WHERE u.id IN :ids") User find(Map<String, Object> filters, @Param("ids") List<Long> ids);';
		const user = { name: 'User', uri: vscode.Uri.parse('file:///User.java'), properties: [{ name: 'id', type: 'Long' }] };
		const queries = extractAllJpqlQueries(text, [user]);
		assert.strictEqual(queries.length, 1);
		assert.deepStrictEqual(queries[0].methodSignature?.parameters.map((parameter) => parameter.type), ['Map<String, Object>', 'List<Long>']);
		assert.strictEqual(queries[0].methodSignature?.parameters[1].paramName, 'ids');
	});

	test('extracts JPQL method signatures that declare checked exceptions', () => {
		const user = { name: 'User', uri: vscode.Uri.parse('file:///User.java'), properties: [{ name: 'id', type: 'Long' }] };
		const query = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u WHERE u.id = :id") User find(@Param("id") Long id) throws java.io.IOException;',
			[user],
		)[0];

		assert.ok(query);
		assert.strictEqual(query.methodSignature?.methodName, 'find');
		assert.strictEqual(query.methodSignature?.parameters[0].name, 'id');
		assert.strictEqual(validateJpql(query, [user]).length, 0);
	});

	test('preserves Java source offsets after supplementary Unicode characters', () => {
		const source = '// 😀 @Query("ignored")\n@Query("SELECT u FROM User u")';
		const masked = maskJavaSource(source);
		assert.strictEqual(masked.length, source.length);
		assert.ok(!masked.slice(0, masked.indexOf('\n')).includes('@Query'));
		assert.strictEqual(masked.indexOf('@Query'), source.lastIndexOf('@Query'));
	});

	test('extracts value instead of countQuery and respects repository package for duplicate entities', () => {
		const text = 'package com.second; @Query(countQuery = "SELECT COUNT(u) FROM User u", value = "SELECT u FROM User u") User find();';
		const first = parseEntityModel('package com.first; @Entity class User { String first; }', vscode.Uri.parse('file:///first/User.java'))!;
		const second = parseEntityModel('package com.second; @Entity class User { String second; }', vscode.Uri.parse('file:///second/User.java'))!;
		const query = extractAllJpqlQueries(text, [first, second])[0];
		assert.strictEqual(query.queryContent, 'SELECT u FROM User u');
		assert.strictEqual(validateJpql(query, [first, second]).length, 0);
	});

	test('exposes the standard JPQL function vocabulary', () => {
		assert.ok(JPQL_FUNCTIONS.includes('CONCAT'));
		assert.ok(JPQL_FUNCTIONS.includes('CURRENT_TIMESTAMP'));
		assert.ok(JPQL_FUNCTIONS.includes('TREAT'));
		assert.ok(JPQL_FUNCTIONS.includes('FUNCTION'));
	});

	test('provides concise JPQL hover documentation for clauses and functions', () => {
		const selectDocumentation = getJpqlDocumentation('select');
		assert.strictEqual(selectDocumentation?.kind, 'Clause');
		assert.ok(selectDocumentation?.description.includes('values returned'));
		assert.ok(selectDocumentation?.syntax.includes('SELECT'));
		assert.ok(selectDocumentation?.useCase.includes('FROM User'));

		const upperDocumentation = getJpqlDocumentation('UPPER');
		assert.strictEqual(upperDocumentation?.kind, 'Function');
		assert.ok(upperDocumentation?.description.includes('uppercase'));
		assert.ok(upperDocumentation?.useCase.includes('UPPER'));
		assert.strictEqual(getJpqlDocumentation('unknown'), undefined);
		assert.strictEqual(getJpqlDocumentation('LOCATE')?.kind, 'Function');
		assert.strictEqual(getJpqlDocumentation('LEFT JOIN')?.title, 'LEFT JOIN');
	});

	test('documents every single-token JPQL completion keyword', () => {
		for (const keyword of JPQL_KEYWORDS.filter((value) => !value.includes(' '))) {
			assert.ok(getJpqlDocumentation(keyword), `Missing documentation for ${keyword}`);
		}
	});

	test('completes properties after a nested JPQL association path', () => {
		const category = parseEntityModel('@Entity class Category { private String name; private UUID id; }', vscode.Uri.parse('file:///Category.java'))!;
		const product = parseEntityModel('@Entity class Product { private Category category; }', vscode.Uri.parse('file:///Product.java'))!;
		const text = '@Query("SELECT p FROM Product p WHERE p.category.na") List<Product> find();';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const completionOffset = text.indexOf('na"') + 2;
		const completions = createJpqlCompletions(document, new vscode.Position(0, completionOffset), [product, category]);

		assert.ok(completions?.some((item) => item.label === 'name'));
		assert.strictEqual(completions?.find((item) => item.label === 'name')?.detail, 'Category.name : String');
	});

	test('completes the next JPQL positional parameter index', () => {
		const user = parseEntityModel('@Entity class User { Long id; }', vscode.Uri.parse('file:///User.java'))!;
		const text = '@Query("SELECT u FROM User u WHERE u.id = ?") User find(Long id);';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const position = new vscode.Position(0, text.indexOf('?') + 1);
		const completions = createJpqlCompletions(document, position, [user]);
		assert.deepStrictEqual(completions?.map((item) => item.label), ['?1']);
	});

	test('completes JPQL entities and parameters across text-block lines', () => {
		const text = 'interface UserRepository {\n'
			+ '  @Query("""\n'
			+ '    SELECT u\n'
			+ '    FROM Us\n'
			+ '    WHERE u.email = :em\n'
			+ '    """)\n'
			+ '  List<User> findByEmail(String email);\n'
			+ '}';
		const lines = text.split('\n');
		const document = {
			getText: () => text,
			lineAt: (line: number) => ({ text: lines[line] }),
			offsetAt: (position: vscode.Position) => lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character,
		} as any;
		const entity = parseEntityModel('@Entity class User { String email; }', vscode.Uri.parse('file:///User.java'))!;
		const entityPosition = new vscode.Position(3, lines[3].length);
		const entityCompletions = createJpqlCompletions(document, entityPosition, [entity]);
		assert.ok(entityCompletions?.some((item) => item.label === 'User'));

		const parameterPosition = new vscode.Position(4, lines[4].length);
		const parameterCompletions = createJpqlCompletions(document, parameterPosition, [entity]);
		assert.ok(parameterCompletions?.some((item) => item.label === 'email'));
	});

	test('completes discovered DTOs after JPQL SELECT NEW', () => {
		const user = parseEntityModel('@Entity class User { Long id; }', vscode.Uri.parse('file:///User.java'))!;
		const dto = parseEntityModel('package com.example; record UserView(Long id) {}', vscode.Uri.parse('file:///UserView.java'))!;
		const text = '@Query("SELECT NEW com.example.UserV(u.id) FROM User u") List<UserView> find();';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const position = new vscode.Position(0, text.indexOf('UserV') + 'UserV'.length);
		const completions = createJpqlCompletions(document, position, [user, dto]);
		const dtoCompletion = completions?.find((item) => item.label === 'UserView');
		assert.ok(dtoCompletion);
		assert.strictEqual(dtoCompletion?.insertText, 'com.example.UserView');
		assert.strictEqual((dtoCompletion?.range as vscode.Range | undefined)?.start.character, text.indexOf('com.example.UserV'));
	});

	test('completes ordinary classes and interfaces with fully qualified names after JPQL SELECT NEW', () => {
		const uri = vscode.Uri.parse('file:///dto/ProjectionTypes.java');
		const projectionTypes = [] as import('../entityModel').ProjectionTypeInfo[];
		const parsed = parseEntityModels(
			'package com.example.dto; class BookResponse {} interface BookView { String getTitle(); }',
			uri,
			projectionTypes,
		);
		assert.deepStrictEqual(parsed.map((type) => type.name), ['BookView']);
		assert.deepStrictEqual(projectionTypes.map((type) => [type.name, type.packageName, type.kind]), [
			['BookResponse', 'com.example.dto', 'class'],
			['BookView', 'com.example.dto', 'interface'],
		]);

		const text = '@Query("SELECT NEW BookR FROM Book b") List<BookResponse> find();';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const position = new vscode.Position(0, text.indexOf('BookR') + 'BookR'.length);
		const completions = createJpqlCompletions(document, position, [], 'generic', projectionTypes);
		const completion = completions?.find((item) => item.label === 'BookResponse');
		assert.strictEqual(completion?.insertText, 'com.example.dto.BookResponse');
	});

	test('resolves inherited and nested JPQL properties', () => {
		const base = parseEntityModel('@MappedSuperclass class Audited { private String tenantId; }', vscode.Uri.parse('file:///Audited.java'))!;
		const address = parseEntityModel('@Entity class Address { private String city; }', vscode.Uri.parse('file:///Address.java'))!;
		const user = parseEntityModel('@Entity class User extends Audited { private Address address; }', vscode.Uri.parse('file:///User.java'))!;
		const entities = [base, address, user];
		const entityMap = new Map(entities.map((entity) => [entity.name.toLowerCase(), entity]));
		const query = extractAllJpqlQueries('@Query("SELECT u FROM User u WHERE u.address.city = :city AND u.tenantId = :tenant") User find(@Param("city") String city, @Param("tenant") String tenant);', entities)[0];

		assert.ok(resolveEntityPropertyPath(user, 'address.city', entityMap));
		assert.ok(resolveEntityPropertyPath(user, 'tenantId', entityMap));
		assert.deepStrictEqual(validateJpql(query, entities), []);
	});

	test('keeps the nested property owner when resolving a JPQL path', () => {
		const category = parseEntityModel('@Entity class Category { private UUID id; }', vscode.Uri.parse('file:///Category.java'))!;
		const product = parseEntityModel('@Entity class Product { private Category category; }', vscode.Uri.parse('file:///Product.java'))!;
		const entities = [product, category];
		const entityMap = new Map(entities.map((entity) => [entity.name.toLowerCase(), entity]));
		const resolved = resolveEntityPropertyPathWithOwner(product, 'category.id', entityMap);

		assert.strictEqual(resolved?.property.type, 'UUID');
		assert.strictEqual(resolved?.owner.name, 'Category');
		assert.strictEqual(resolveEntityPropertyPath(product, 'category.id', entityMap)?.type, 'UUID');
	});

	test('keeps same-named entities from different URIs indexed independently', () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear();
		index.updateDocument({ languageId: 'java', uri: vscode.Uri.parse('file:///one/User.java'), getText: () => 'package com.one; @Entity class User { String first; }' } as any);
		index.updateDocument({ languageId: 'java', uri: vscode.Uri.parse('file:///two/User.java'), getText: () => 'package com.two; @Entity class User { String second; }' } as any);
		assert.strictEqual(index.getAllEntities().length, 2);
		assert.strictEqual(index.getEntity('User', 'com.two')?.properties[0].name, 'second');
		index.removeUri(vscode.Uri.parse('file:///two/User.java'));
		assert.strictEqual(index.getAllEntities().length, 1);
		assert.strictEqual(index.getAllEntities()[0].properties[0].name, 'first');
		index.clear();
	});

	test('serves completion entities from the current index without waiting for initialization', () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear();
		index.updateDocument({
			languageId: 'java',
			uri: vscode.Uri.parse('file:///cached/User.java'),
			getText: () => '@Entity class User { String email; }',
		} as any);
		const entities = getIndexedEntities({
			languageId: 'java',
			uri: vscode.Uri.parse('file:///cached/UserRepository.java'),
			getText: () => 'interface UserRepository extends JpaRepository<User, Long> {}',
		} as any);
		assert.strictEqual(entities[0].name, 'User');
		index.clear();
	});

	test('reuses an indexed entity when its Java source is unchanged', () => {
		const index = new WorkspaceEntityIndex();
		const document = {
			languageId: 'java',
			uri: vscode.Uri.parse('file:///cached/User.java'),
			getText: () => 'package cached; @Entity class User { String email; }',
		} as any;
		const first = index.updateDocument(document);
		const second = index.updateDocument(document);
		assert.ok(first);
		assert.strictEqual(second, first);
	});

	test('selects the repository entity nearest to the method in a multi-repository file', () => {
		const text = 'interface UserRepository extends JpaRepository<User, Long> { }\n'
			+ 'interface OrderRepository extends JpaRepository<Order, Long> { }';
		const user = { name: 'User', properties: [{ name: 'email', type: 'String' }], uri: vscode.Uri.parse('file:///User.java') };
		const order = { name: 'Order', properties: [{ name: 'number', type: 'String' }], uri: vscode.Uri.parse('file:///Order.java') };
		assert.strictEqual(extractRepositoryEntityNameAt(text, text.length), 'Order');
		assert.deepStrictEqual(findEntityProperties(text, [user, order], 'Order').map((property) => property.name), ['number']);
	});

	test('does not fall back to JPQL completion inside native queries', () => {
		const text = '@Query(value = "SELECT * FROM users", nativeQuery = true) List<User> findAll();';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const completions = createJpqlCompletions(document, new vscode.Position(0, text.indexOf('users') + 5), [{ name: 'User', properties: [], uri: vscode.Uri.parse('file:///User.java') }]);
		assert.deepStrictEqual(completions, []);
	});

	test('completes mapped SQL columns inside @NativeQuery', () => {
		const entity = parseEntityModel('@Entity @Table(name = "account_records") class Account { @Column(name = "account_id") Long id; @Column(name = "login_name") String login; }', vscode.Uri.parse('file:///Account.java'))!;
		const text = '@NativeQuery(value = "SELECT a. FROM account_records a") List<Account> findAll();';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const position = new vscode.Position(0, text.indexOf('a. FROM') + 2);
		const completions = createJpqlCompletions(document, position, [entity]);
		assert.ok(completions?.some((item) => item.label === 'account_id'));
		assert.ok(completions?.some((item) => item.label === 'login_name'));
	});

	test('completes mapped tables in @Query native SQL', () => {
		const entity = parseEntityModel('@Entity @Table(name = "account_records") class Account { Long id; }', vscode.Uri.parse('file:///Account.java'))!;
		const text = '@Query(value = "SELECT * FROM account", nativeQuery = true) List<Account> findAll();';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const position = new vscode.Position(0, text.indexOf('account"') + 'account'.length);
		const completions = createJpqlCompletions(document, position, [entity]);
		assert.ok(completions?.some((item) => item.label === 'account_records'));
	});

	test('offers dialect-specific native SQL keywords without changing JPQL', () => {
		const text = '@Query(value = "SELECT re FROM record_entries re WHERE re.", nativeQuery = true) List<RecordEntry> findAll();';
		const document = {
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
		} as any;
		const position = new vscode.Position(0, text.indexOf('re."') + 3);
		const completions = createJpqlCompletions(document, position, [], 'postgresql');
		assert.ok(completions?.some((item) => item.label === 'ILIKE'));
		assert.ok(completions?.some((item) => item.label === 'RETURNING'));
	});

	test('detects common SQL dialects from Spring settings and JDBC URLs', () => {
		assert.strictEqual(detectSqlDialect(['spring.jpa.database-platform=org.hibernate.dialect.PostgreSQLDialect']), 'postgresql');
		assert.strictEqual(detectSqlDialect(['spring.datasource.url=jdbc:sqlserver://localhost:1433/db']), 'sqlserver');
		assert.strictEqual(detectSqlDialect(['spring.datasource.url=jdbc:mariadb://localhost/db']), 'mariadb');
		assert.strictEqual(detectSqlDialect(['spring.datasource.url=jdbc:unknown://localhost/db']), undefined);
	});

	test('uses a document override before the workspace SQL dialect', async () => {
		const document = { uri: vscode.Uri.parse('file:///UserRepository.java') } as vscode.TextDocument;
		setDocumentSqlDialect(document, 'postgresql');
		assert.strictEqual(await resolveSqlDialect(document), 'postgresql');
		setDocumentSqlDialect(document, undefined);
	});

	test('prioritizes derived property suggestions over operators', () => {
		const items = createDerivedQueryCompletions('List<User> findByE', [{ name: 'email', type: 'String' }], new vscode.Position(0, 19));
		assert.ok(items.length > 0);
		assert.strictEqual(items[0].sortText, '0_Email');
	});

	test('offers Mongo-derived query operators with Mongo-specific details', () => {
		const items = createDerivedQueryCompletions(
			'List<UserDocument> findByEmailL',
			[{ name: 'email', type: 'String' }],
			new vscode.Position(0, 31),
			'mongo',
		);
		assert.ok(items.some((item) => item.label === 'LessThan'));
		assert.ok(items.some((item) => item.label === 'Like'));
		assert.ok(items.some((item) => item.detail?.includes('Spring Data MongoDB')));
	});

	// ==========================================
	// 6. Code Actions / Quick-Fixes
	// ==========================================
	test('generates Quick-Fix to change invalid return type to boolean', () => {
		const provider = new SpringJpaCodeActionProvider();
		const doc = {
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			lineAt: () => ({ text: 'String existsByEmail(String email);' }),
		} as any;

		const diagnostic = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 6)),
			"'existsByEmail' must return boolean or Boolean, but returns 'String'.",
			vscode.DiagnosticSeverity.Error,
		);
		diagnostic.source = 'spring-jpa';
		diagnostic.code = 'INVALID_RETURN_TYPE';

		const actions = provider.provideCodeActions(doc, diagnostic.range, { diagnostics: [diagnostic] } as any, {} as any);
		assert.strictEqual(actions.length, 1);
		assert.strictEqual(actions[0].title, "Change return type to 'boolean'");
	});

	test('generates Quick-Fix to add missing parameter to method signature', () => {
		const provider = new SpringJpaCodeActionProvider();
		const doc = {
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			lineAt: () => ({ text: 'List<User> findByEmailAndActive(String email);' }),
		} as any;

		const diagnostic = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 11), new vscode.Position(0, 31)),
			"Derived query method 'findByEmailAndActive' expects at least 2 parameter(s) (String email, boolean active), but found 1.",
			vscode.DiagnosticSeverity.Error,
		);
		diagnostic.source = 'spring-jpa';
		diagnostic.code = 'MISSING_PARAMETER';

		const actions = provider.provideCodeActions(doc, diagnostic.range, { diagnostics: [diagnostic] } as any, {} as any);
		assert.strictEqual(actions.length, 1);
		assert.strictEqual(actions[0].title, "Add parameter 'boolean active' to method signature");
	});

	test('uses the structured first missing parameter for three-predicate queries', () => {
		const provider = new SpringJpaCodeActionProvider();
		const doc = {
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			lineAt: () => ({ text: 'List<User> findByEmailOrFirstnameOrLastname(String email);' }),
		} as any;
		const diagnostic = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 11), new vscode.Position(0, 42)),
			"Derived query method 'findByEmailOrFirstnameOrLastname' expects at least 3 parameter(s), but found 1.",
			vscode.DiagnosticSeverity.Error,
		) as vscode.Diagnostic & { missingParam: { name: string; type: string } };
		diagnostic.source = 'spring-jpa';
		diagnostic.code = 'MISSING_PARAMETER';
		diagnostic.missingParam = { name: 'firstname', type: 'String' };

		const actions = provider.provideCodeActions(doc, diagnostic.range, { diagnostics: [diagnostic] } as any, {} as any);
		assert.strictEqual(actions[0].title, "Add parameter 'String firstname' to method signature");
	});

	test('adds every missing parameter in one Quick Fix', () => {
		const provider = new SpringJpaCodeActionProvider();
		const line = 'Boolean existsByCreatedAtOrTitleOrContent();';
		const doc = {
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			lineAt: () => ({ text: line }),
		} as any;
		const diagnostic = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 8), new vscode.Position(0, line.indexOf('('))),
			"Derived query method 'existsByCreatedAtOrTitleOrContent' expects at least 3 parameter(s), but found 0.",
			vscode.DiagnosticSeverity.Error,
		) as vscode.Diagnostic & { missingParams: { name: string; type: string }[] };
		diagnostic.source = 'spring-jpa';
		diagnostic.code = 'MISSING_PARAMETER';
		diagnostic.missingParams = [
			{ name: 'createdAt', type: 'Instant' },
			{ name: 'title', type: 'String' },
			{ name: 'content', type: 'String' },
		];

		const actions = provider.provideCodeActions(doc, diagnostic.range, { diagnostics: [diagnostic] } as any, {} as any);
		assert.strictEqual(actions.length, 1);
		assert.strictEqual(actions[0].title, 'Add 3 missing parameters to method signature');
		const edit = actions[0].edit!;
		const insertedText = edit.entries()[0][1][0].newText;
		assert.strictEqual(insertedText, 'Instant createdAt, String title, String content');
	});

	test('generates repository methods with the expected Spring Data signature', () => {
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'find' }), 'Optional<User> findByEmail(String email);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'active', propertyType: 'boolean', kind: 'exists' }), 'boolean existsByActive(boolean active);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'find', operator: 'Containing' }), 'Optional<User> findByEmailContaining(String email);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'age', propertyType: 'Integer', kind: 'find', operator: 'Between' }), 'Optional<User> findByAgeBetween(Integer ageStart, Integer ageEnd);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'id', propertyType: 'Long', kind: 'exists', operator: 'In' }), 'boolean existsByIdIn(Collection<Long> id);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'count' }), 'long countByEmail(String email);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'active', propertyType: 'boolean', kind: 'remove' }), 'void removeByActive(boolean active);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'stream' }), 'Stream<User> streamByEmail(String email);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'find', operator: 'IsNull' }), 'Optional<User> findByEmailIsNull();');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'find', returnType: 'List<User>' }), 'List<User> findByEmail(String email);');
		assert.strictEqual(generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'find', returnType: 'Page<User>' }), 'Page<User> findByEmail(String email, Pageable pageable);');
	});

	// ==========================================
	// 7. Navigation (Go to Definition - Ctrl+Click)
	// ==========================================
	test('definition provider navigates to entity property from derived method', async () => {
		const userDoc = {
			languageId: 'java',
			uri: vscode.Uri.parse('file:///User.java'),
			getText: () => '@Entity public class User { private String email; }',
		} as any;
		WorkspaceEntityIndex.getInstance().updateDocument(userDoc);

		const repoDoc = {
			languageId: 'java',
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			getText: () => 'interface UserRepository extends JpaRepository<User, Long> { List<User> findByEmail(String email); }',
			lineAt: () => ({ text: 'List<User> findByEmail(String email);' }),
			offsetAt: () => 65,
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, 17), new vscode.Position(0, 22)),
		} as any;

		const provider = new SpringJpaDefinitionProvider();
		const location = await provider.provideDefinition(repoDoc, new vscode.Position(0, 18), {} as any) as vscode.Location;
		assert.ok(location);
		assert.strictEqual(location.uri.toString(), 'file:///User.java');
	});

	test('definition provider navigates nested JPQL properties to their owning entity', async () => {
		const categoryDoc = {
			languageId: 'java',
			uri: vscode.Uri.parse('file:///Category.java'),
			getText: () => '@Entity public class Category { private Long id; }',
		} as any;
		const productDoc = {
			languageId: 'java',
			uri: vscode.Uri.parse('file:///Product.java'),
			getText: () => '@Entity public class Product { private Category category; }',
		} as any;
		const index = WorkspaceEntityIndex.getInstance();
		index.updateDocument(categoryDoc);
		index.updateDocument(productDoc);

		const text = '@Query("SELECT p FROM Product p WHERE p.category.id = :id") List<Product> find(@Param("id") Long id);';
		const idOffset = text.indexOf('category.id') + 'category.'.length;
		const repoDoc = {
			languageId: 'java',
			uri: vscode.Uri.parse('file:///ProductRepository.java'),
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: () => idOffset,
			positionAt: () => new vscode.Position(0, idOffset),
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, idOffset), new vscode.Position(0, idOffset + 2)),
		} as any;

		const location = await new SpringJpaDefinitionProvider().provideDefinition(repoDoc, new vscode.Position(0, idOffset), {} as any) as vscode.Location;
		assert.ok(location);
		assert.strictEqual(location.uri.toString(), 'file:///Category.java');
	});

	test('definition provider navigates positional JPQL parameters to method arguments', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear();
		index.updateDocument({
			languageId: 'java',
			uri: vscode.Uri.parse('file:///User.java'),
			getText: () => '@Entity class User { Long id; }',
		} as any);
		const text = '@Query("SELECT u FROM User u WHERE u.id = ?1") User find(Long id);';
		const positionOffset = text.indexOf('?1') + 1;
		const document = {
			languageId: 'java',
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			getText: () => text,
			lineAt: () => ({ text }),
			offsetAt: (position: vscode.Position) => position.character,
			positionAt: (offset: number) => new vscode.Position(0, offset),
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, positionOffset), new vscode.Position(0, positionOffset + 1)),
		} as any;
		const location = await new SpringJpaDefinitionProvider().provideDefinition(
			document,
			new vscode.Position(0, positionOffset),
			{} as any,
		) as vscode.Location;
		assert.ok(location);
		assert.strictEqual(location.range.start.character, text.indexOf('id);'));
		index.clear();
	});

	// ==========================================
	// 8. Rétrocompatibilité JPQL existante
	// ==========================================
	test('validates JPQL entities, properties, and named parameters (legacy helper)', () => {
		const properties = [{ name: 'email', type: 'String' }];
		const query = 'select u from User u where u.email = :email';
		assert.deepStrictEqual(extractJpqlEntityNames(query), ['User']);
		assert.deepStrictEqual(extractJpqlNamedParameters(query), ['email']);
		assert.deepStrictEqual(validateJpqlQuery(query, ['email'], properties, ['User']), []);
		assert.deepStrictEqual(validateJpqlQuery('select x from Account x where x.unknown = :missing', ['email'], properties, ['User']).map((result) => result.token), [
			'Account', 'missing', 'email', 'unknown',
		]);
	});

	test('extracts named parameters from generic repository signatures', () => {
		assert.deepStrictEqual(extractMethodParameterNames('@Param("id") UUID id'), ['id']);
		assert.deepStrictEqual(extractMethodParameterNames('@Param("id") UUID id, Pageable pageable'), ['id', 'pageable']);
	});

	test('replaces a typed keyword instead of appending it', () => {
		const item = createKeywordItem(JPA_KEYWORDS.find((keyword) => keyword.label === 'existsBy')!, 'ex', new vscode.Range(new vscode.Position(0, 3), new vscode.Position(0, 5)));
		const range = item.range as vscode.Range;
		assert.strictEqual(item.insertText, 'existsBy');
		assert.strictEqual(range.start.character, 3);
		assert.strictEqual(range.end.character, 5);
	});

	// ==========================================
	// 9. Inspections JPA & Modèle d'entités
	// ==========================================
	test('flags JPA entity missing @Id or @EmbeddedId', () => {
		const entity = {
			name: 'NoIdUser',
			isEntity: true,
			uri: vscode.Uri.parse('file:///NoIdUser.java'),
			properties: [{ name: 'email', type: 'String' }],
		} as any;
		const diags = validateJpaEntities([entity], [entity], '@Entity class NoIdUser { String email; }');
		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'MISSING_ID_ANNOTATION');
	});

	test('accepts JPA entity with @Id or @EmbeddedId or inherited from @MappedSuperclass', () => {
		const baseEntity = {
			name: 'BaseEntity',
			isMappedSuperclass: true,
			uri: vscode.Uri.parse('file:///BaseEntity.java'),
			properties: [{ name: 'id', type: 'Long', isId: true }],
		} as any;
		const user = {
			name: 'UserWithSuper',
			isEntity: true,
			superclassName: 'BaseEntity',
			uri: vscode.Uri.parse('file:///UserWithSuper.java'),
			properties: [{ name: 'email', type: 'String' }],
		} as any;
		const diags = validateJpaEntities([user], [baseEntity, user], '@Entity class UserWithSuper extends BaseEntity { String email; }');
		assert.strictEqual(diags.length, 0);
	});

	test('flags invalid mappedBy referencing unknown attribute on target entity', () => {
		const author = {
			name: 'Author',
			isEntity: true,
			uri: vscode.Uri.parse('file:///Author.java'),
			properties: [{ name: 'id', type: 'Long', isId: true }, { name: 'name', type: 'String' }],
		} as any;
		const book = {
			name: 'Book',
			isEntity: true,
			uri: vscode.Uri.parse('file:///Book.java'),
			properties: [
				{ name: 'id', type: 'Long', isId: true },
				{ name: 'author', type: 'Author', relation: 'OneToMany', mappedBy: 'unknownField', targetEntity: 'Author' },
			],
		} as any;
		const diags = validateJpaEntities([book], [author, book], '@Entity class Book { @OneToMany(mappedBy = "unknownField") Author author; }');
		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'INVALID_MAPPED_BY');
	});

	test('flags final entity class as warning', () => {
		const entity = {
			name: 'FinalUser',
			isEntity: true,
			isFinal: true,
			uri: vscode.Uri.parse('file:///FinalUser.java'),
			properties: [{ name: 'id', type: 'Long', isId: true }],
		} as any;
		const diags = validateJpaEntities([entity], [entity], 'final @Entity class FinalUser { @Id Long id; }');
		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'FINAL_ENTITY_CLASS');
		assert.strictEqual(diags[0].severity, 'warning');
	});

	test('warns when FetchType.EAGER is used on collection relationships', () => {
		const entity = {
			name: 'Order',
			isEntity: true,
			uri: vscode.Uri.parse('file:///Order.java'),
			properties: [
				{ name: 'id', type: 'Long', isId: true },
				{ name: 'items', type: 'List<Item>', relation: 'OneToMany', fetchType: 'EAGER' },
			],
		} as any;
		const diags = validateJpaEntities([entity], [entity], '@Entity class Order { @OneToMany(fetch = FetchType.EAGER) List<Item> items; }');
		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'EAGER_COLLECTION_FETCH');
	});

	// ==========================================
	// 10. Inspection @Modifying & requêtes UPDATE / DELETE
	// ==========================================
	test('flags UPDATE/DELETE queries missing @Modifying annotation', () => {
		const queries = extractAllJpqlQueries('@Query("UPDATE User u SET u.active = false") int deactivateAll();', []);
		assert.strictEqual(queries.length, 1);
		assert.strictEqual(queries[0].isUpdateOrDelete, true);
		assert.strictEqual(queries[0].isModifying, false);

		const diags = validateJpql(queries[0], []);
		const modifyingDiag = diags.find((d) => d.code === 'MISSING_MODIFYING_ANNOTATION');
		assert.ok(modifyingDiag);
	});

	test('flags modifying queries returning non-numeric non-void types', () => {
		const queries = extractAllJpqlQueries('@Modifying @Query("DELETE FROM User u WHERE u.active = false") User deleteInactive();', []);
		assert.strictEqual(queries.length, 1);
		assert.strictEqual(queries[0].isModifying, true);

		const diags = validateJpql(queries[0], []);
		const retDiag = diags.find((d) => d.code === 'INVALID_RETURN_TYPE');
		assert.ok(retDiag);
	});

	test('accepts modifying queries with @Modifying and int/void return type', () => {
		const queries = extractAllJpqlQueries('@Modifying @Query("UPDATE User u SET u.active = false") int deactivateAll();', []);
		const diags = validateJpql(queries[0], []);
		assert.strictEqual(diags.length, 0);
	});

	test('generates Quick-Fix to add @Modifying annotation', () => {
		const provider = new SpringJpaCodeActionProvider();
		const doc = {
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			lineAt: () => ({ text: '@Query("UPDATE User u SET u.active = false")' }),
			getText: () => 'interface UserRepository { @Query("UPDATE User u SET u.active = false") int deactivate(); }',
		} as any;
		const diagnostic = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 10)),
			"Modifying query ('UPDATE' or 'DELETE') requires '@Modifying' annotation.",
			vscode.DiagnosticSeverity.Error,
		);
		diagnostic.source = 'spring-jpa';
		diagnostic.code = 'MISSING_MODIFYING_ANNOTATION';

		const actions = provider.provideCodeActions(doc, diagnostic.range, { diagnostics: [diagnostic] } as any, {} as any);
		assert.ok(actions.some((a) => a.title.includes("@Modifying")));
	});

	// ==========================================
	// 11. Autoboxing dans les types de paramètres JPQL
	// ==========================================
	test('accepts primitive long for boxed Long entity property in JPQL parameter validation', () => {
		const user = {
			name: 'User',
			isEntity: true,
			uri: vscode.Uri.parse('file:///User.java'),
			properties: [{ name: 'id', type: 'Long', isId: true }],
		} as any;
		const query = extractAllJpqlQueries('@Query("SELECT u FROM User u WHERE u.id = :id") Optional<User> findById(@Param("id") long id);', [user])[0];
		assert.ok(query);
		const diags = validateJpql(query, [user]);
		assert.strictEqual(diags.filter((d) => d.code === 'INVALID_PARAMETER_TYPE').length, 0);
	});

	// ==========================================
	// 12. Conversion Méthode Dérivée vers @Query JPQL
	// ==========================================
	test('converts complex derived query method to equivalent JPQL @Query', () => {
		const result = convertDerivedQueryToJpql({
			rawText: 'List<User> findByEmailAndActiveOrderByCreatedAtDesc(String email, boolean active);',
			methodName: 'findByEmailAndActiveOrderByCreatedAtDesc',
			returnType: 'List<User>',
			entityName: 'User',
			parameters: [{ name: 'email', type: 'String' }, { name: 'active', type: 'boolean' }],
			startOffset: 0,
			endOffset: 80,
		}, 'User');

		assert.ok(result);
		assert.strictEqual(
			result.jpqlQuery,
			'SELECT u FROM User u WHERE u.email = :email AND u.active = :active ORDER BY u.createdAt DESC',
		);
		assert.strictEqual(result.isModifying, false);
		assert.ok(result.requiredImports.includes('org.springframework.data.jpa.repository.Query'));
	});

	test('converts camelCase nested derived properties to JPQL association paths', () => {
		const uri = vscode.Uri.parse('file:///User.java');
		const entities = [
			{
				name: 'User',
				uri,
				isEntity: true,
				properties: [
					{ name: 'username', type: 'String' },
					{ name: 'books', type: 'List<Book>', relation: 'OneToMany' as const },
				],
			},
			{
				name: 'Book',
				uri: vscode.Uri.parse('file:///Book.java'),
				isEntity: true,
				properties: [{ name: 'description', type: 'String' }],
			},
		];
		const result = convertDerivedQueryToJpql({
			rawText: 'Optional<User> findByUsernameOrBooksDescription(String username, String booksDescription);',
			methodName: 'findByUsernameOrBooksDescription',
			returnType: 'Optional<User>',
			entityName: 'User',
			parameters: [{ name: 'username', type: 'String' }, { name: 'booksDescription', type: 'String' }],
			startOffset: 0,
			endOffset: 90,
		}, 'User', entities);

		assert.ok(result);
		assert.strictEqual(
			result.jpqlQuery,
			'SELECT u FROM User u WHERE u.username = :username OR u.books.description = :booksDescription',
		);
	});

	test('converts underscore nested derived properties to JPQL association paths', () => {
		const uri = vscode.Uri.parse('file:///User.java');
		const entities = [
			{
				name: 'User',
				uri,
				isEntity: true,
				properties: [{ name: 'books', type: 'List<Book>', relation: 'OneToMany' as const }],
			},
			{
				name: 'Book',
				uri: vscode.Uri.parse('file:///Book.java'),
				isEntity: true,
				properties: [{ name: 'description', type: 'String' }],
			},
		];
		const result = convertDerivedQueryToJpql({
			rawText: 'Optional<User> findByBooks_Description(String booksDescription);',
			methodName: 'findByBooks_Description',
			returnType: 'Optional<User>',
			entityName: 'User',
			parameters: [{ name: 'booksDescription', type: 'String' }],
			startOffset: 0,
			endOffset: 63,
		}, 'User', entities);

		assert.ok(result);
		assert.strictEqual(result.jpqlQuery, 'SELECT u FROM User u WHERE u.books.description = :booksDescription');
	});

	test('converts deleteBy derived query method to modifying JPQL @Query', () => {
		const result = convertDerivedQueryToJpql({
			rawText: 'void deleteByEmail(String email);',
			methodName: 'deleteByEmail',
			returnType: 'void',
			entityName: 'User',
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 33,
		}, 'User');

		assert.ok(result);
		assert.strictEqual(result.jpqlQuery, 'DELETE FROM User u WHERE u.email = :email');
		assert.strictEqual(result.isModifying, true);
		assert.ok(result.requiredImports.includes('org.springframework.data.jpa.repository.Modifying'));
	});

	// ==========================================
	// 13. ReferenceProvider & RenameProvider
	// ==========================================
	test('ReferenceProvider finds property references in JPQL queries and derived methods', async () => {
		const userUri = vscode.Uri.parse('file:///User.java');
		const repoUri = vscode.Uri.parse('file:///UserRepository.java');
		const userText = 'package com.example; @Entity class User { @Id Long id; String email; }';
		const repoText = 'package com.example; interface UserRepository extends JpaRepository<User, Long> {\n'
			+ '  List<User> findByEmail(String email);\n'
			+ '  @Query("SELECT u FROM User u WHERE u.email = :email")\n'
			+ '  List<User> searchByEmail(@Param("email") String email);\n'
			+ '}';

		const userDoc = {
			uri: userUri,
			languageId: 'java',
			getText: (range?: vscode.Range) => range ? 'email' : userText,
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, userText.indexOf('email')), new vscode.Position(0, userText.indexOf('email') + 5)),
		} as any;
		const repoDoc = {
			uri: repoUri,
			languageId: 'java',
			getText: () => repoText,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as any;

		(vscode.workspace as any).textDocuments = [userDoc, repoDoc];
		const index = WorkspaceEntityIndex.getInstance();
		index.updateDocument(userDoc);

		const refProvider = new SpringJpaReferenceProvider();
		const references = await refProvider.provideReferences(
			userDoc,
			new vscode.Position(0, userText.indexOf('email')),
			{} as any,
			{} as any,
		);

		assert.ok(references.length >= 2);
		index.clear();
	});

	test('RenameProvider renames entity property across derived methods and JPQL queries', async () => {
		const userUri = vscode.Uri.parse('file:///User.java');
		const repoUri = vscode.Uri.parse('file:///UserRepository.java');
		const userText = 'package com.example; @Entity class User { @Id Long id; String email; }';
		const repoText = 'package com.example; interface UserRepository extends JpaRepository<User, Long> {\n'
			+ '  List<User> findByEmail(String email);\n'
			+ '  @Query("SELECT u FROM User u WHERE u.email = :email")\n'
			+ '  List<User> searchByEmail(@Param("email") String email);\n'
			+ '}';

		const userDoc = {
			uri: userUri,
			languageId: 'java',
			getText: (range?: vscode.Range) => range ? 'email' : userText,
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, userText.indexOf('email')), new vscode.Position(0, userText.indexOf('email') + 5)),
		} as any;
		const repoDoc = {
			uri: repoUri,
			languageId: 'java',
			getText: () => repoText,
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as any;

		(vscode.workspace as any).textDocuments = [userDoc, repoDoc];
		const index = WorkspaceEntityIndex.getInstance();
		index.updateDocument(userDoc);

		const renameProvider = new SpringJpaRenameProvider();
		const edit = await renameProvider.provideRenameEdits(
			userDoc,
			new vscode.Position(0, userText.indexOf('email')),
			'contactEmail',
			{} as any,
		);

		assert.ok(edit);
		const entries = new Map(edit.entries().map(([u, edits]) => [u.toString(), edits]));
		assert.ok(entries.has(userUri.toString()));
		assert.ok(entries.has(repoUri.toString()));
		index.clear();
	});

	// ==========================================
	// Tests: JPA annotations sans @Entity (cas Book)
	// ==========================================
	test('indexes class with @Id and @ManyToOne but without @Entity as an entity (resilient mode)', () => {
		// Simule exactement la classe Book de l'utilisateur : @Getter @Setter mais PAS @Entity
		const bookSrc = `
package com.example;

import jakarta.persistence.*;
import java.math.BigDecimal;
import java.util.UUID;

@Getter @Setter @AllArgsConstructor @NoArgsConstructor @Builder
public class Book {

  @Id
  @GeneratedValue(strategy = GenerationType.UUID)
  private UUID id;
  private String title;
  private String author;
  private BigDecimal price;
  private String language;
  private Integer pageCount;

  @ManyToOne
  @JoinColumn(name = "category_id")
  private Category category;
}`;
		const uri = vscode.Uri.parse('file:///src/Book.java');
		const entities = parseEntityModels(bookSrc, uri);
		// Doit être indexé malgré l'absence de @Entity
		assert.strictEqual(entities.length, 1, 'Book should be indexed');
		const book = entities[0];
		assert.strictEqual(book.name, 'Book');
		assert.strictEqual(book.isEntity, true, 'isEntity should be true via JPA marker inference');
		assert.strictEqual(book.hasEntityAnnotation, false, 'hasEntityAnnotation should be false (missing @Entity)');
		// Les propriétés doivent être extraites
		const propNames = book.properties.map((p) => p.name);
		assert.ok(propNames.includes('price'), `price property must be indexed, got: ${propNames.join(',')}`);
		assert.ok(propNames.includes('title'), 'title property must be indexed');
		assert.ok(propNames.includes('category'), 'category (ManyToOne) property must be indexed');
		// La propriété id doit être marquée comme @Id
		const idProp = book.properties.find((p) => p.name === 'id');
		assert.ok(idProp?.isId, 'id property must be flagged isId=true');
	});

	test('MISSING_ENTITY_ANNOTATION diagnostic is raised for Book without @Entity', () => {
		const uri = vscode.Uri.parse('file:///src/Book.java');
		const book = {
			name: 'Book',
			uri,
			isEntity: true as const,
			hasEntityAnnotation: false,
			properties: [
				{ name: 'id', type: 'UUID', isId: true as const },
				{ name: 'price', type: 'BigDecimal' },
			],
			location: { line: 7, character: 13, length: 4 },
		};
		const diags = validateJpaEntities([book], [book], '@Id UUID id; BigDecimal price;');
		const missing = diags.filter((d) => d.code === 'MISSING_ENTITY_ANNOTATION');
		assert.strictEqual(missing.length, 1, 'Should have exactly one MISSING_ENTITY_ANNOTATION diagnostic');
		assert.ok(missing[0].message.includes('Book'), 'Diagnostic message should name the class');
		assert.strictEqual(missing[0].severity, 'error');
	});

	test('MISSING_ENTITY_ANNOTATION is NOT raised for class with @Entity', () => {
		const uri = vscode.Uri.parse('file:///src/User.java');
		const user = {
			name: 'User',
			uri,
			isEntity: true as const,
			hasEntityAnnotation: true,
			properties: [{ name: 'id', type: 'Long', isId: true as const }],
			location: { line: 2, character: 13, length: 4 },
		};
		const diags = validateJpaEntities([user], [user], '@Entity class User { @Id Long id; }');
		const missing = diags.filter((d) => d.code === 'MISSING_ENTITY_ANNOTATION');
		assert.strictEqual(missing.length, 0, 'No MISSING_ENTITY_ANNOTATION for properly annotated entity');
	});

	test('derived query findByPrice works on Book indexed without @Entity', () => {
		const bookSrc = `
package com.example;
import jakarta.persistence.*;
import java.math.BigDecimal;
import java.util.UUID;
@Getter @Setter
public class Book {
  @Id private UUID id;
  private String title;
  private BigDecimal price;
  @ManyToOne @JoinColumn(name="category_id") private Category category;
}`;
		const uri = vscode.Uri.parse('file:///src/Book.java');
		const entities = parseEntityModels(bookSrc, uri);
		assert.strictEqual(entities.length, 1);
		const repoText = 'interface BookRepository extends JpaRepository<Book, UUID> {}';
		const properties = findEntityProperties(repoText, entities, 'Book');
		const propNames = properties.map((p) => p.name);
		assert.ok(propNames.includes('price'), `findByPrice should work — price must be in props: ${propNames.join(',')}`);
		assert.ok(propNames.includes('title'), 'findByTitle should work');
	});

	test('validateJpql does not report unknown entity on JOIN FETCH association path', () => {
		const userEntity = {
			name: 'User',
			uri: vscode.Uri.parse('file:///User.java'),
			isEntity: true as const,
			properties: [
				{ name: 'id', type: 'UUID', isId: true as const },
				{ name: 'books', type: 'List<Book>', relation: 'OneToMany' as const },
			],
		};
		const queries = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u LEFT JOIN FETCH u.books WHERE u.id = :id") Optional<User> findByIdWithBooks(@Param("id") UUID id);',
			[userEntity],
		);
		assert.strictEqual(queries.length, 1);
		const diags = validateJpql(queries[0], [userEntity]);
		const unknownEntities = diags.filter((d) => d.code === 'UNKNOWN_ENTITY');
		assert.strictEqual(unknownEntities.length, 0, 'Should not report u as an unknown JPA entity');
	});

	test('validateJpaEntities resolves Book as target entity for List<Book> books even if a List entity exists', () => {
		const listEntity = {
			name: 'List',
			uri: vscode.Uri.parse('file:///List.java'),
			isEntity: true as const,
			properties: [{ name: 'id', type: 'Long', isId: true as const }],
		};
		const bookEntity = {
			name: 'Book',
			uri: vscode.Uri.parse('file:///Book.java'),
			isEntity: true as const,
			properties: [
				{ name: 'id', type: 'UUID', isId: true as const },
				{ name: 'user', type: 'User' },
			],
		};
		const userEntity = {
			name: 'User',
			uri: vscode.Uri.parse('file:///User.java'),
			isEntity: true as const,
			properties: [
				{ name: 'id', type: 'UUID', isId: true as const },
				{ name: 'books', type: 'List<Book>', relation: 'OneToMany' as const, mappedBy: 'user' },
			],
		};
		const diags = validateJpaEntities([userEntity], [listEntity, bookEntity, userEntity], '');
		const mappedByErrors = diags.filter((d) => d.code === 'INVALID_MAPPED_BY');
		assert.strictEqual(mappedByErrors.length, 0, 'Target attribute user exists in Book, must not resolve to List');
	});

	test('validateJpql flags unknown aliases and suggests declared alias', () => {
		const userEntity = {
			name: 'User',
			uri: vscode.Uri.parse('file:///User.java'),
			isEntity: true as const,
			properties: [
				{ name: 'id', type: 'UUID', isId: true as const },
				{ name: 'books', type: 'List<Book>', relation: 'OneToMany' as const },
			],
		};
		const queries = extractAllJpqlQueries(
			'@Query("SELECT u FROM User u1 LEFT JOIN FETCH u.books WHERE u.id = :id") Optional<User> findByIdWithBooks(@Param("id") UUID id);',
			[userEntity],
		);
		assert.strictEqual(queries.length, 1);
		const diags = validateJpql(queries[0], [userEntity]);
		const unknownAliasDiags = diags.filter((d) => d.code === 'UNKNOWN_ALIAS');
		assert.strictEqual(unknownAliasDiags.length, 3, 'Should report UNKNOWN_ALIAS for SELECT u, u.books, and u.id');
		for (const diag of unknownAliasDiags) {
			assert.strictEqual(diag.unknownAlias, 'u');
			assert.strictEqual(diag.suggestedAlias, 'u1');
			assert.ok(diag.message.includes("Unknown alias 'u'. Did you mean 'u1'?"));
		}
	});

	test('SpringJpaCodeActionProvider generates Quick-Fix to change unknown alias to declared alias', () => {
		const provider = new SpringJpaCodeActionProvider();
		const doc = {
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			lineAt: () => ({ text: '@Query("SELECT u FROM User u1 LEFT JOIN FETCH u.books WHERE u.id = :id")' }),
		} as any;

		const d1 = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 15), new vscode.Position(0, 16)),
			"Unknown alias 'u'. Did you mean 'u1'?",
			vscode.DiagnosticSeverity.Error,
		) as vscode.Diagnostic & { suggestedAlias: string; unknownAlias: string };
		d1.source = 'spring-jpa';
		d1.code = 'UNKNOWN_ALIAS';
		d1.suggestedAlias = 'u1';
		d1.unknownAlias = 'u';

		const d2 = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 46), new vscode.Position(0, 47)),
			"Unknown alias 'u'. Did you mean 'u1'?",
			vscode.DiagnosticSeverity.Error,
		) as vscode.Diagnostic & { suggestedAlias: string; unknownAlias: string };
		d2.source = 'spring-jpa';
		d2.code = 'UNKNOWN_ALIAS';
		d2.suggestedAlias = 'u1';
		d2.unknownAlias = 'u';

		const d3 = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 60), new vscode.Position(0, 61)),
			"Unknown alias 'u'. Did you mean 'u1'?",
			vscode.DiagnosticSeverity.Error,
		) as vscode.Diagnostic & { suggestedAlias: string; unknownAlias: string };
		d3.source = 'spring-jpa';
		d3.code = 'UNKNOWN_ALIAS';
		d3.suggestedAlias = 'u1';
		d3.unknownAlias = 'u';

		const actions = provider.provideCodeActions(doc, d1.range, { diagnostics: [d1, d2, d3] } as any, {} as any);
		assert.ok(actions.some((a) => a.title === "Change alias to 'u1'"));
		assert.ok(actions.some((a) => a.title === "Change all 3 occurrences of alias to 'u1'"));
	});

	test('RenameProvider, ReferenceProvider and CodeLensProvider discover closed repository files from index', async () => {
		const userUri = vscode.Uri.parse('file:///User.java');
		const repoUri = vscode.Uri.parse('file:///UserRepository.java');
		const userText = `
package com.example;
@Entity
public class User {
	@Id
	private Long id;
	private String email;
}
`;
		const repoText = `
package com.example;
public interface UserRepository extends JpaRepository<User, Long> {
	User findByEmail(String email);
	@Query("SELECT u FROM User u WHERE u.email = :email")
	User searchByEmail(@Param("email") String email);
}
`;
		const userDoc = {
			uri: userUri,
			languageId: 'java',
			getText: (range?: vscode.Range) => range ? 'email' : userText,
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, userText.indexOf('email')), new vscode.Position(0, userText.indexOf('email') + 5)),
			lineAt: () => ({ text: userText }),
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as any;
		const repoDoc = {
			uri: repoUri,
			languageId: 'java',
			getText: () => repoText,
			positionAt: (offset: number) => new vscode.Position(0, offset),
			lineAt: () => ({ text: repoText }),
		} as any;

		const index = WorkspaceEntityIndex.getInstance();
		index.clear();
		index.updateDocument(userDoc);
		index.updateDocument(repoDoc);

		// SIMULATE: UserRepository is CLOSED in editor tabs (only User.java is open in textDocuments)
		(vscode.workspace as any).textDocuments = [userDoc];
		const originalOpen = vscode.workspace.openTextDocument;
		(vscode.workspace as any).openTextDocument = async (u: any) => {
			if (u.toString() === repoUri.toString()) {
				return repoDoc;
			}
			return userDoc;
		};

		// 1. CodeLens check
		const codeLensProvider = new SpringJpaCodeLensProvider();
		const lenses = await codeLensProvider.provideCodeLenses(userDoc, {} as any);
		assert.ok(lenses.some((l: vscode.CodeLens) => l.command?.title === 'Spring Data: UserRepository'));

		// 2. Rename check
		const renameProvider = new SpringJpaRenameProvider();
		const edit = await renameProvider.provideRenameEdits(
			userDoc,
			new vscode.Position(0, userText.indexOf('email')),
			'contactEmail',
			{} as any,
		);
		assert.ok(edit);
		const entries = new Map(edit.entries().map(([u, edits]) => [u.toString(), edits]));
		assert.ok(entries.has(userUri.toString()), 'User.java must be edited');
		assert.ok(entries.has(repoUri.toString()), 'UserRepository.java must be edited even if closed');

		// 3. Reference check
		const refProvider = new SpringJpaReferenceProvider();
		const refs = await refProvider.provideReferences(
			userDoc,
			new vscode.Position(0, userText.indexOf('email')),
			{} as any,
			{} as any,
		);
		assert.ok(refs.some((r) => r.uri.toString() === repoUri.toString()), 'References must include closed UserRepository');

		// Cleanup
		(vscode.workspace as any).openTextDocument = originalOpen;
		index.clear();
	});

	test('WorkspaceEntityIndex persists and rehydrates cache from storage', async () => {
		const storageMap = new Map<string, any>();
		const mockStorage = {
			get: <T>(key: string): T | undefined => storageMap.get(key),
			update: async (key: string, value: any): Promise<void> => {
				if (value === undefined) {
					storageMap.delete(key);
				} else {
					storageMap.set(key, value);
				}
			},
		};

		const userUri = vscode.Uri.parse('file:///CachedUser.java');
		const userText = `
package com.example;
@Entity
public class CachedUser {
	@Id
	private Long id;
	private String username;
}
interface CachedUserView {
	String getUsername();
}
`;
		const userDoc = {
			uri: userUri,
			languageId: 'java',
			getText: () => userText,
		} as any;

		const index = WorkspaceEntityIndex.getInstance();
		index.clear(true);
		index.setStorage(mockStorage);
		index.updateDocument(userDoc);

		// Persist cache
		await index.persistCache();
		assert.ok(storageMap.has('springJpa.workspaceEntityCache'), 'Cache must be persisted to storage');

		// Clear in-memory index without clearing disk
		index.clear(false);
		assert.strictEqual(index.getAllEntities().length, 0);

		// Mock workspace.findFiles and fs.readFile to trigger scanWorkspace with cache hit
		const originalFindFiles = vscode.workspace.findFiles;
		const originalReadFile = (vscode.workspace as any).fs?.readFile;
		(vscode.workspace as any).findFiles = async () => [userUri];
		if (!(vscode.workspace as any).fs) {
			(vscode.workspace as any).fs = {};
		}
		(vscode.workspace as any).fs.readFile = async () => Buffer.from(userText, 'utf8');

		await index.ensureInitialized();

		const loadedEntity = index.getEntity('CachedUser');
		assert.ok(loadedEntity, 'Entity must be rehydrated from cache');
		assert.strictEqual(loadedEntity?.name, 'CachedUser');
		assert.ok(loadedEntity?.properties.some((p) => p.name === 'username'));
		const cachedProjection = index.getAllProjectionTypes().find((projection) => projection.name === 'CachedUserView');
		assert.ok(cachedProjection?.properties?.some((property) => property.name === 'username'));

		// Cleanup
		index.clear(true);
		index.setStorage(undefined);
		(vscode.workspace as any).findFiles = originalFindFiles;
		if (originalReadFile) {
			(vscode.workspace as any).fs.readFile = originalReadFile;
		}
	});

	test('createEntityGraphCompletions provides entity attribute suggestions inside attributePaths', () => {
		const userEntity: any = {
			name: 'User',
			uri: vscode.Uri.parse('file:///User.java'),
			properties: [
				{ name: 'id', type: 'Long', isId: true },
				{ name: 'email', type: 'String' },
				{ name: 'orders', type: 'List<Order>', relation: 'OneToMany', targetEntity: 'Order' },
			],
		};
		const orderEntity: any = {
			name: 'Order',
			uri: vscode.Uri.parse('file:///Order.java'),
			properties: [
				{ name: 'id', type: 'Long', isId: true },
				{ name: 'totalAmount', type: 'BigDecimal' },
			],
		};

		const repoSrc = `
package com.example;
public interface UserRepository extends JpaRepository<User, Long> {
	@EntityGraph(attributePaths = {"ord"})
	List<User> findActive();
}
`;
		const doc = {
			getText: () => repoSrc,
			offsetAt: () => repoSrc.indexOf('"ord"') + 4,
			lineAt: () => ({ text: '\t@EntityGraph(attributePaths = {"ord"})' }),
		} as any;

		const completions = createEntityGraphCompletions(doc, new vscode.Position(3, 36), [userEntity, orderEntity]);
		assert.ok(completions && completions.length > 0);
		assert.ok(completions.some((c) => c.label === 'orders'));
	});

	test('validateEntityGraphs validates attribute paths and catches typos', () => {
		const userEntity: any = {
			name: 'User',
			isEntity: true,
			uri: vscode.Uri.parse('file:///User.java'),
			properties: [
				{ name: 'id', type: 'Long', isId: true },
				{ name: 'email', type: 'String' },
				{ name: 'orders', type: 'List<Order>', relation: 'OneToMany', targetEntity: 'Order' },
			],
		};
		const repoSrc = `
package com.example;
public interface UserRepository extends JpaRepository<User, Long> {
	@EntityGraph(attributePaths = {"emial", "orders"})
	List<User> findActive();
}
`;
		const diags = validateEntityGraphs(repoSrc, [userEntity]);
		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'UNKNOWN_ATTRIBUTE_PATH');
		assert.strictEqual(diags[0].suggestedProperty, 'email');
		assert.ok(diags[0].message.includes("Unknown attribute path 'emial'"));
	});

	test('POTENTIAL_N_PLUS_ONE detects collection joins without FETCH', () => {
		const userEntity: any = {
			name: 'User',
			isEntity: true,
			uri: vscode.Uri.parse('file:///User.java'),
			properties: [
				{ name: 'id', type: 'Long', isId: true },
				{ name: 'orders', type: 'List<Order>', relation: 'OneToMany', targetEntity: 'Order' },
			],
		};
		const orderEntity: any = {
			name: 'Order',
			isEntity: true,
			uri: vscode.Uri.parse('file:///Order.java'),
			properties: [
				{ name: 'id', type: 'Long', isId: true },
			],
		};

		// 1. Without FETCH -> Warning
		const queryWithNPlusOne = `
package com.example;
public interface UserRepository extends JpaRepository<User, Long> {
	@Query("SELECT u FROM User u JOIN u.orders o WHERE o.id = :id")
	List<User> findWithOrders(@Param("id") Long id);
}
`;
		const queries1 = extractAllJpqlQueries(queryWithNPlusOne, [userEntity, orderEntity]);
		assert.strictEqual(queries1.length, 1);
		const diags1 = validateJpql(queries1[0], [userEntity, orderEntity]);
		assert.ok(diags1.some((d) => d.code === 'POTENTIAL_N_PLUS_ONE'), 'Should detect N+1 warning');

		// 2. With JOIN FETCH -> No warning
		const queryWithFetch = `
package com.example;
public interface UserRepository extends JpaRepository<User, Long> {
	@Query("SELECT u FROM User u JOIN FETCH u.orders o WHERE o.id = :id")
	List<User> findWithOrders(@Param("id") Long id);
}
`;
		const queries2 = extractAllJpqlQueries(queryWithFetch, [userEntity, orderEntity]);
		const diags2 = validateJpql(queries2[0], [userEntity, orderEntity]);
		assert.ok(!diags2.some((d) => d.code === 'POTENTIAL_N_PLUS_ONE'), 'Should NOT detect N+1 when JOIN FETCH is used');

		// 3. Quick-Fix test
		const provider = new SpringJpaCodeActionProvider();
		const doc = {
			uri: vscode.Uri.parse('file:///UserRepository.java'),
			getText: () => 'JOIN u.orders',
		} as any;
		const n1Diag = new vscode.Diagnostic(
			new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 13)),
			'Potential N+1 query',
			vscode.DiagnosticSeverity.Warning,
		);
		n1Diag.source = 'spring-jpa';
		n1Diag.code = 'POTENTIAL_N_PLUS_ONE';
		const actions = provider.provideCodeActions(doc, n1Diag.range, { diagnostics: [n1Diag] } as any, {} as any);
		assert.ok(actions.some((a) => a.title === "Convert to 'JOIN FETCH'"));
	});

	test('WorkspaceEntityIndex fast-paths cache rehydration using fs.stat without calling readFile', async () => {
		const storageMap = new Map<string, any>();
		const mockStorage = {
			get: <T>(key: string): T | undefined => storageMap.get(key),
			update: async (key: string, value: any): Promise<void> => {
				if (value === undefined) {
					storageMap.delete(key);
				} else {
					storageMap.set(key, value);
				}
			},
		};

		const userUri = vscode.Uri.parse('file:///StatUser.java');
		const userText = `
package com.example;
@Entity
public class StatUser {
	@Id
	private Long id;
	private String name;
}
`;
		const userDoc = {
			uri: userUri,
			languageId: 'java',
			getText: () => userText,
		} as any;

		const index = WorkspaceEntityIndex.getInstance();
		index.clear(true);
		index.setStorage(mockStorage);

		// Seed cache with mock stat
		const originalStat = (vscode.workspace as any).fs?.stat;
		const originalReadFile = (vscode.workspace as any).fs?.readFile;
		const originalFindFiles = vscode.workspace.findFiles;

		(vscode.workspace as any).fs = {
			stat: async () => ({ mtime: 99999, size: userText.length }),
			readFile: async () => Buffer.from(userText, 'utf8'),
		};
		(vscode.workspace as any).findFiles = async () => [userUri];

		index.updateDocument(userDoc);
		// Force fileStat entry for userUri
		(index as any).fileStats.set(userUri.toString(), { mtime: 99999, size: userText.length });
		await index.persistCache();

		// Clear memory index
		index.clear(false);
		assert.strictEqual(index.getAllEntities().length, 0);

		// Now test fast path: readFile should NOT be invoked
		let readFileInvoked = false;
		(vscode.workspace as any).fs.readFile = async () => {
			readFileInvoked = true;
			return Buffer.from(userText, 'utf8');
		};

		await index.ensureInitialized();

		assert.strictEqual(readFileInvoked, false, 'fs.readFile should not be called when fs.stat matches cache');
		const loadedEntity = index.getEntity('StatUser');
		assert.ok(loadedEntity, 'StatUser should be rehydrated from cache via stat fast-path');
		assert.strictEqual(loadedEntity?.name, 'StatUser');

		// Cleanup
		index.clear(true);
		index.setStorage(undefined);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).fs.stat = originalStat;
		(vscode.workspace as any).fs.readFile = originalReadFile;
	});

	test('WorkspaceEntityIndex accurately flags structural vs non-structural edits', () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(true);

		const entityUri = vscode.Uri.parse('file:///StructuralTest.java');
		const docV1 = {
			uri: entityUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class Item { @Id private Long id; }',
		} as any;

		index.updateDocument(docV1);
		assert.strictEqual(index.didLastUpdateCauseStructuralChange(), true, 'Initial registration is structural');

		// Non-structural edit: add comment inside class
		const docV2 = {
			uri: entityUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class Item { @Id private Long id; /* comment */ }',
		} as any;

		index.updateDocument(docV2);
		assert.strictEqual(index.didLastUpdateCauseStructuralChange(), false, 'Adding comment should be non-structural');

		// Structural edit: add new property
		const docV3 = {
			uri: entityUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class Item { @Id private Long id; private String sku; }',
		} as any;

		index.updateDocument(docV3);
		assert.strictEqual(index.didLastUpdateCauseStructuralChange(), true, 'Adding property should be structural');
	});

	test('WorkspaceEntityIndex parses document updates on its worker thread', async () => {
		const index = new WorkspaceEntityIndex();
		const uri = vscode.Uri.parse('file:///WorkerIndexed.java');
		const document = {
			uri,
			languageId: 'java',
			getText: () => '@Entity class WorkerIndexed { @Id Long id; String name; }',
		} as vscode.TextDocument;
		let indexingFinished = false;
		try {
			const indexing = index.updateDocumentAsync(document).then((changed) => {
				indexingFinished = true;
				return changed;
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.strictEqual(indexingFinished, false, 'Parsing must not run synchronously on the extension thread');
			assert.strictEqual(await indexing, true);
			assert.strictEqual(index.getEntity('WorkerIndexed')?.uri.toString(), uri.toString());
			assert.strictEqual(await index.updateDocumentAsync(document), false, 'Unchanged sources should reuse the worker result');
			index.removeUri(uri);
			assert.strictEqual(await index.updateDocumentAsync(document), true, 'Removed sources must be indexed again');
			index.clear();
			assert.strictEqual(await index.updateDocumentAsync(document), true, 'Cleared indexes must not reuse stale worker results');
		} finally {
			index.disposeWorker();
		}
	});

	test('parseEntityModels fast-path extracts projectionTypes for non-entity classes without AST', () => {
		const serviceSrc = `
package com.example.service;
public class OrderService {
	public void process() {}
}
`;
		const projectionTypes: ProjectionTypeInfo[] = [];
		const entities = parseEntityModels(serviceSrc, vscode.Uri.parse('file:///OrderService.java'), projectionTypes);
		assert.strictEqual(entities.length, 0, 'Service class has no entities');
		assert.strictEqual(projectionTypes.length, 1);
		assert.strictEqual(projectionTypes[0].name, 'OrderService');
		assert.strictEqual(projectionTypes[0].packageName, 'com.example.service');
		assert.strictEqual(projectionTypes[0].kind, 'class');
	});

	test('getMongoRepositoryRanges caches repository ranges for identical text', () => {
		const repoSrc = `
package com.example;
import org.springframework.data.mongodb.repository.MongoRepository;
public interface UserRepository extends MongoRepository<User, String> {
    void findByName(String name);
}
`;
		const ranges1 = getMongoRepositoryRanges(repoSrc);
		const ranges2 = getMongoRepositoryRanges(repoSrc);
		assert.strictEqual(ranges1, ranges2, 'Should return cached range array reference');
		assert.strictEqual(ranges1.length, 1);
		assert.strictEqual(isMongoRepositoryAt(repoSrc, ranges1[0].start + 5), true);
		assert.strictEqual(isMongoRepositoryAt(repoSrc, 0), false);
	});

	test('Mongo template queries handle unclosed braces and malformed methods without hanging', () => {
		const malformedSrc = `
package com.example;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
public class CustomService {
    private MongoTemplate mongoTemplate;
    public void unclosedMethod( {
        mongoTemplate.find(Query.query(Criteria.where("test")), User.class);
`;
		const start = Date.now();
		const diags = validateMongoTemplateQueries(malformedSrc, []);
		const elapsed = Date.now() - start;
		assert.ok(elapsed < 200, `Parsing should be instantaneous (<200ms), took ${elapsed}ms`);
		assert.ok(Array.isArray(diags));
	});

	test('ModuleResolver identifies Maven/Gradle microservices and shared modules from URI paths', () => {
		clearModuleCache();
		const authUserUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/User.java');
		const authRepoUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java');
		const orderUserUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/User.java');
		const commonBaseUri = vscode.Uri.parse('file:///workspace/common-lib/src/main/java/com/example/common/BaseEntity.java');

		const authMod = resolveModuleInfo(authUserUri);
		assert.strictEqual(authMod.name, 'auth-service');
		assert.strictEqual(authMod.isShared, false);

		const orderMod = resolveModuleInfo(orderUserUri);
		assert.strictEqual(orderMod.name, 'order-service');
		assert.strictEqual(orderMod.isShared, false);

		const commonMod = resolveModuleInfo(commonBaseUri);
		assert.strictEqual(commonMod.name, 'common-lib');
		assert.strictEqual(commonMod.isShared, true);

		assert.strictEqual(isSameModule(authUserUri, authRepoUri), true);
		assert.strictEqual(isSameModule(authUserUri, orderUserUri), false);
		assert.strictEqual(isSameOrSharedModule(commonBaseUri, authUserUri), true);
		assert.strictEqual(isSameOrSharedModule(orderUserUri, authUserUri), false);
	});

	test('WorkspaceEntityIndex isolates microservice entities with identical names and inherits shared modules', () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		// Microservice 1: auth-service has User (id, email)
		const authUserUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/User.java');
		const authUserDoc = {
			uri: authUserUri,
			languageId: 'java',
			getText: () => 'package com.example.auth; @Entity public class User { @Id private Long id; private String email; }',
		} as any;
		index.updateDocument(authUserDoc);

		// Microservice 2: order-service has User (id, customerName)
		const orderUserUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/User.java');
		const orderUserDoc = {
			uri: orderUserUri,
			languageId: 'java',
			getText: () => 'package com.example.order; @Entity public class User { @Id private Long id; private String customerName; }',
		} as any;
		index.updateDocument(orderUserDoc);

		// Shared lib: common-lib has BaseEntity
		const commonBaseUri = vscode.Uri.parse('file:///workspace/common-lib/src/main/java/com/example/common/BaseEntity.java');
		const commonBaseDoc = {
			uri: commonBaseUri,
			languageId: 'java',
			getText: () => 'package com.example.common; @MappedSuperclass public class BaseEntity { @Id private Long id; private String createdBy; }',
		} as any;
		index.updateDocument(commonBaseDoc);

		// Document in auth-service querying entities
		const authRepoUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java');
		const authRepoDoc = { uri: authRepoUri, languageId: 'java', getText: () => 'package com.example.auth; public interface UserRepository extends JpaRepository<User, Long> {}' } as any;

		const authEntities = index.getEntitiesForDocument(authRepoDoc);
		const userEntityInAuth = authEntities.find((e) => e.name === 'User');
		assert.ok(userEntityInAuth, 'User entity should be found in auth-service');
		assert.strictEqual(userEntityInAuth?.uri.toString(), authUserUri.toString());
		assert.ok(userEntityInAuth?.properties.some((p) => p.name === 'email'), 'Should resolve auth-service User with email');
		assert.strictEqual(userEntityInAuth?.properties.some((p) => p.name === 'customerName'), false, 'Should not leak order-service customerName');

		// BaseEntity from common-lib should be visible in auth-service
		const baseEntityInAuth = authEntities.find((e) => e.name === 'BaseEntity');
		assert.ok(baseEntityInAuth, 'BaseEntity from common-lib should be accessible in auth-service');

		// Document in order-service querying entities
		const orderRepoUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/OrderRepository.java');
		const orderRepoDoc = { uri: orderRepoUri, languageId: 'java', getText: () => 'package com.example.order; public interface OrderRepository extends JpaRepository<User, Long> {}' } as any;

		const orderEntities = index.getEntitiesForDocument(orderRepoDoc);
		const userEntityInOrder = orderEntities.find((e) => e.name === 'User');
		assert.ok(userEntityInOrder, 'User entity should be found in order-service');
		assert.strictEqual(userEntityInOrder?.uri.toString(), orderUserUri.toString());
		assert.ok(userEntityInOrder?.properties.some((p) => p.name === 'customerName'), 'Should resolve order-service User with customerName');
		assert.strictEqual(userEntityInOrder?.properties.some((p) => p.name === 'email'), false, 'Should not leak auth-service email');

		index.clear(false);
	});

	test('getRepositoriesForEntity scopes CodeLens and repository links to the calling microservice', () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		// auth-service UserRepository
		const authRepoUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java');
		index.updateDocument({
			uri: authRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.auth; public interface UserRepository extends JpaRepository<User, Long> {}',
		} as any);

		// order-service UserRepository
		const orderRepoUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/UserRepository.java');
		index.updateDocument({
			uri: orderRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.order; public interface UserRepository extends JpaRepository<User, Long> {}',
		} as any);

		// CodeLens in auth-service User.java
		const authUserUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/User.java');
		const authRepos = index.getRepositoriesForEntity('User', authUserUri);
		assert.strictEqual(authRepos.length, 1);
		assert.strictEqual(authRepos[0].uri.toString(), authRepoUri.toString());

		// CodeLens in order-service User.java
		const orderUserUri = vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/User.java');
		const orderRepos = index.getRepositoriesForEntity('User', orderUserUri);
		assert.strictEqual(orderRepos.length, 1);
		assert.strictEqual(orderRepos[0].uri.toString(), orderRepoUri.toString());

		index.clear(false);
	});

	test('detectSqlDialect detects dialects from Spring profiles, r2dbc, and driver class names', () => {
		// application-dev.yml with Postgres
		assert.strictEqual(detectSqlDialect(['spring:\n  datasource:\n    url: jdbc:postgresql://localhost:5432/mydb']), 'postgresql');
		// application-prod.properties with r2dbc mysql
		assert.strictEqual(detectSqlDialect(['spring.r2dbc.url=r2dbc:mysql://localhost:3306/proddb']), 'mysql');
		// driver-class-name oracle
		assert.strictEqual(detectSqlDialect(['spring.datasource.driver-class-name: oracle.jdbc.OracleDriver']), 'oracle');
		// database-platform sqlserver
		assert.strictEqual(detectSqlDialect(['spring.jpa.database-platform=org.hibernate.dialect.SQLServer2012Dialect']), 'sqlserver');
		// isDialectConfigFile matching
		assert.strictEqual(isDialectConfigFile('auth-service/src/main/resources/application-dev.yml'), true);
		assert.strictEqual(isDialectConfigFile('order-service/src/main/resources/application.properties'), true);
		assert.strictEqual(isDialectConfigFile('service/src/main/resources/bootstrap.yml'), true);
		assert.strictEqual(isDialectConfigFile('service/src/main/java/com/example/User.java'), false);
	});

	test('resolveSqlDialect scopes SQL dialect detection per microservice', async () => {
		clearModuleCache();
		clearDialectCache();

		const authConfigUri = vscode.Uri.parse('file:///workspace/auth-service/src/main/resources/application-dev.yml');
		const orderConfigUri = vscode.Uri.parse('file:///workspace/order-service/src/main/resources/application.properties');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async () => [authConfigUri, orderConfigUri];
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('auth-service')) {
				return { getText: () => 'spring.datasource.url=jdbc:postgresql://localhost:5432/auth' };
			}
			if (uriStr.includes('order-service')) {
				return { getText: () => 'spring.datasource.url=jdbc:mysql://localhost:3306/orders' };
			}
			return { getText: () => '' };
		};

		const authDoc = { uri: vscode.Uri.parse('file:///workspace/auth-service/src/main/java/com/example/auth/UserRepository.java') } as any;
		const orderDoc = { uri: vscode.Uri.parse('file:///workspace/order-service/src/main/java/com/example/order/OrderRepository.java') } as any;

		const authDialect = await resolveSqlDialect(authDoc);
		assert.strictEqual(authDialect, 'postgresql', 'auth-service should detect postgresql from its local configuration');

		const orderDialect = await resolveSqlDialect(orderDoc);
		assert.strictEqual(orderDialect, 'mysql', 'order-service should detect mysql from its local configuration');

		// Cleanup
		clearModuleCache();
		clearDialectCache();
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('normalizePath standardizes Windows drive letters, slashes, and decodes URI components (%3A)', () => {
		assert.strictEqual(normalizePath('D:\\Labo\\service\\User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('file:///d%3A/Labo/service/User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('file:///D:/Labo/service/User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('/d:/Labo/service/User.java'), 'd:/Labo/service/User.java');
		assert.strictEqual(normalizePath('/workspace/service/User.java'), '/workspace/service/User.java');
	});

	test('discoverEntities on-demand discovers and indexes missing entities in new microservices without IDE restart', async () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const paymentEntityUri = vscode.Uri.parse('file:///workspace/payment-service/src/main/java/com/example/payment/Payment.java');
		const paymentRepoUri = vscode.Uri.parse('file:///workspace/payment-service/src/main/java/com/example/payment/PaymentRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async (pattern: any) => {
			const patStr = typeof pattern === 'string' ? pattern : pattern?.pattern ?? '';
			if (patStr.includes('Payment.java')) {
				return [paymentEntityUri];
			}
			return [];
		};
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('Payment.java')) {
				return {
					uri: paymentEntityUri,
					languageId: 'java',
					getText: () => 'package com.example.payment; @Entity public class Payment { @Id private Long id; private String status; }',
				};
			}
			return { getText: () => '' };
		};

		const repoDoc = {
			uri: paymentRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.payment; public interface PaymentRepository extends JpaRepository<Payment, Long> {}',
		} as any;

		// Before discoverEntities, Payment is NOT in memory
		assert.strictEqual(index.getAllEntities().length, 0);

		// Calling discoverEntities triggers on-demand auto-discovery of Payment
		const discovered = await discoverEntities(repoDoc);
		assert.ok(discovered.some((e) => e.name === 'Payment'), 'Payment should be automatically discovered on-demand');
		assert.strictEqual(index.getAllEntities().some((e) => e.name === 'Payment'), true, 'Payment entity should be indexed in memory');

		// Cleanup
		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('scanFolder indexes all files in a newly created microservice folder', async () => {
		clearModuleCache();
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const invoiceEntityUri = vscode.Uri.parse('file:///workspace/invoice-service/src/main/java/com/example/invoice/Invoice.java');
		const invoiceRepoUri = vscode.Uri.parse('file:///workspace/invoice-service/src/main/java/com/example/invoice/InvoiceRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async () => [invoiceEntityUri, invoiceRepoUri];
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('Invoice.java')) {
				return {
					uri: invoiceEntityUri,
					languageId: 'java',
					getText: () => 'package com.example.invoice; @Entity public class Invoice { @Id private Long id; private Double total; }',
				};
			}
			if (uriStr.includes('InvoiceRepository.java')) {
				return {
					uri: invoiceRepoUri,
					languageId: 'java',
					getText: () => 'package com.example.invoice; public interface InvoiceRepository extends JpaRepository<Invoice, Long> {}',
				};
			}
			return { getText: () => '' };
		};

		// Scan the newly added microservice folder
		await index.scanFolder('file:///workspace/invoice-service');

		const entities = index.getAllEntities();
		assert.strictEqual(entities.length, 1);
		assert.strictEqual(entities[0].name, 'Invoice');
		assert.strictEqual(index.getAllRepositories().length, 1);
		assert.strictEqual(index.getAllRepositories()[0].name, 'InvoiceRepository');

		// Cleanup
		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('SpringJpaCodeLensProvider discovers missing entity and renders CodeLens even when index already has unrelated entities', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);
		clearModuleCache();

		// Pre-populate index with an unrelated entity from 'other-service'
		const otherEntityUri = vscode.Uri.parse('file:///workspace/other-service/src/main/java/com/example/other/Other.java');
		const otherDoc = {
			uri: otherEntityUri,
			languageId: 'java',
			getText: () => 'package com.example.other; @Entity public class Other { @Id private Long id; }',
		} as any;
		index.updateDocument(otherDoc);
		assert.strictEqual(index.getAllEntities().length, 1);

		// Now test user-service with User and UserRepository
		const userEntityUri = vscode.Uri.parse('file:///workspace/user-service/src/main/java/com/example/user/User.java');
		const userRepoUri = vscode.Uri.parse('file:///workspace/user-service/src/main/java/com/example/user/UserRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async (pattern: string) => {
			if (pattern.includes('User.java')) {
				return [userEntityUri];
			}
			return [];
		};
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('User.java')) {
				return {
					uri: userEntityUri,
					languageId: 'java',
					getText: () => 'package com.example.user; @Entity public class User { @Id private java.util.UUID id; private String username; private String email; }',
				};
			}
			return { getText: () => '' };
		};

		const userRepoDoc = {
			uri: userRepoUri,
			languageId: 'java',
			getText: () => 'package com.example.user; public interface UserRepository extends JpaRepository<User, UUID> {}',
			positionAt: (offset: number) => new vscode.Position(0, offset),
		} as any;

		const codeLensProvider = new SpringJpaCodeLensProvider();
		const lenses = await codeLensProvider.provideCodeLenses(userRepoDoc, {} as any);

		assert.strictEqual(lenses.length, 1, 'CodeLens must be provided for UserRepository');
		assert.ok(lenses[0].command?.title.includes("Managed Entity 'User' (3 properties)"), `CodeLens title was: ${lenses[0].command?.title}`);

		// Also check that findEntityProperties resolves User's 3 properties
		const resolvedEntities = index.getEntitiesForDocument(userRepoDoc);
		const properties = findEntityProperties(userRepoDoc.getText(), resolvedEntities, 'User', userRepoUri);
		assert.strictEqual(properties.length, 3, 'User entity should have 3 properties resolved');
		assert.deepStrictEqual(properties.map((p) => p.name).sort(), ['email', 'id', 'username']);

		// Cleanup
		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('discoverMissingEntity recursively discovers related @ManyToOne entities in the same module', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);
		clearModuleCache();

		const orderUri = vscode.Uri.parse('file:///workspace/billing-service/src/main/java/com/example/billing/Order.java');
		const customerUri = vscode.Uri.parse('file:///workspace/billing-service/src/main/java/com/example/billing/Customer.java');
		const repoUri = vscode.Uri.parse('file:///workspace/billing-service/src/main/java/com/example/billing/OrderRepository.java');

		const originalFindFiles = vscode.workspace.findFiles;
		const originalOpenTextDocument = vscode.workspace.openTextDocument;

		(vscode.workspace as any).findFiles = async (pattern: string) => {
			if (pattern.includes('Order.java')) {
				return [orderUri];
			}
			if (pattern.includes('Customer.java')) {
				return [customerUri];
			}
			return [];
		};
		(vscode.workspace as any).openTextDocument = async (uri: any) => {
			const uriStr = uri?.toString?.() ?? '';
			if (uriStr.includes('Order.java')) {
				return {
					uri: orderUri,
					languageId: 'java',
					getText: () => 'package com.example.billing; @Entity public class Order { @Id private Long id; @ManyToOne private Customer customer; }',
				};
			}
			if (uriStr.includes('Customer.java')) {
				return {
					uri: customerUri,
					languageId: 'java',
					getText: () => 'package com.example.billing; @Entity public class Customer { @Id private Long id; private String email; }',
				};
			}
			return { getText: () => '' };
		};

		const repoDoc = {
			uri: repoUri,
			languageId: 'java',
			getText: () => 'package com.example.billing; public interface OrderRepository extends JpaRepository<Order, Long> {}',
		} as any;

		const entities = await discoverEntities(repoDoc);
		const properties = findEntityProperties(repoDoc.getText(), entities, 'Order', repoUri);
		assert.ok(properties.some((p) => p.name === 'customerEmail'), 'Nested relation property customerEmail should be discovered immediately');

		clearModuleCache();
		index.clear(false);
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.workspace as any).openTextDocument = originalOpenTextDocument;
	});

	test('WorkspaceEntityIndex persists to storageUri file cache and prunes stale files on scan', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);

		const storageDir = vscode.Uri.parse('file:///workspace/.vscode-storage');
		const activeUri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/ActiveEntity.java');
		const staleUri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/StaleEntity.java');

		const writtenFiles = new Map<string, Uint8Array>();
		const originalFs = vscode.workspace.fs;
		const originalFindFiles = vscode.workspace.findFiles;
		const originalJoinPath = vscode.Uri.joinPath;

		(vscode.Uri as any).joinPath = (base: vscode.Uri, ...segments: string[]) =>
			vscode.Uri.parse(`${base.toString().replace(/\/$/, '')}/${segments.join('/')}`);

		(vscode.workspace as any).fs = {
			...originalFs,
			createDirectory: async () => undefined,
			writeFile: async (uri: vscode.Uri, content: Uint8Array) => {
				writtenFiles.set(uri.toString(), content);
			},
			readFile: async (uri: vscode.Uri) => {
				const found = writtenFiles.get(uri.toString());
				if (found) {
					return found;
				}
				if (uri.toString() === activeUri.toString()) {
					return Buffer.from('package com.example; @Entity public class ActiveEntity { @Id private Long id; }', 'utf8');
				}
				throw new Error('File not found');
			},
			stat: async () => ({ mtime: 100, size: 75 }),
			delete: async (uri: vscode.Uri) => {
				writtenFiles.delete(uri.toString());
			},
		};

		index.setStorageUri(storageDir);
		index.updateDocument({
			uri: activeUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class ActiveEntity { @Id private Long id; }',
		} as any);
		index.updateDocument({
			uri: staleUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class StaleEntity { @Id private Long id; }',
		} as any);

		await index.persistCache();
		const cacheUriStr = `${storageDir.toString()}/entity-index-cache.json`;
		assert.ok(writtenFiles.has(cacheUriStr), 'Cache should be written to entity-index-cache.json under storageUri');

		// Reset in-memory state while keeping file cache, and simulate StaleEntity.java deleted on disk
		index.clear(false);
		index.setStorageUri(storageDir);
		(vscode.workspace as any).findFiles = async () => [activeUri];
		await index.ensureInitialized();

		assert.ok(index.getEntity('ActiveEntity'), 'ActiveEntity should be rehydrated');
		assert.strictEqual(index.getEntity('StaleEntity'), undefined, 'StaleEntity missing from workspace should be pruned');

		index.setStorageUri(undefined);
		index.clear(false);
		(vscode.workspace as any).fs = originalFs;
		(vscode.workspace as any).findFiles = originalFindFiles;
		(vscode.Uri as any).joinPath = originalJoinPath;
	});

	test('hasJpaDiagnosticTargets recognizes @Document, @MappedSuperclass, @Embeddable, @Id, and MongoTemplate', () => {
		assert.strictEqual(hasJpaDiagnosticTargets('@Document("users") public class UserDoc {}'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('@MappedSuperclass public class BaseEntity {}'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('@Embeddable public class Address {}'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('public class Book { @Id private Long id; }'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('mongoTemplate.find(Query.query(Criteria.where("name").is("a")), User.class);'), true);
		assert.strictEqual(hasJpaDiagnosticTargets('public class PlainDto { private String name; }'), false);
	});

	test('validateJpql uses contextUri to resolve homonymous entities across microservices', () => {
		const serviceAUserUri = vscode.Uri.parse('file:///workspace/service-a/src/main/java/com/example/a/User.java');
		const serviceBUserUri = vscode.Uri.parse('file:///workspace/service-b/src/main/java/com/example/b/User.java');
		const serviceBRepoUri = vscode.Uri.parse('file:///workspace/service-b/src/main/java/com/example/b/UserRepository.java');

		const entities = [
			parseEntity('package com.example.a; @Entity public class User { @Id private Long id; private String serviceAOnly; }', serviceAUserUri)!,
			parseEntity('package com.example.b; @Entity public class User { @Id private Long id; private String serviceBOnly; }', serviceBUserUri)!,
		];
		const repoSource = [
			'package com.example.b;',
			'public interface UserRepository extends JpaRepository<User, Long> {',
			'  @Query("SELECT u.serviceBOnly FROM User u")',
			'  List<String> findServiceBValues();',
			'}',
		].join('\n');

		const queries = extractAllJpqlQueries(repoSource, entities, serviceBRepoUri);
		assert.strictEqual(queries.length, 1);
		const diagnostics = validateJpql(queries[0], entities);
		assert.strictEqual(diagnostics.length, 0, 'service-b UserRepository should resolve service-b User via contextUri');
	});
});
