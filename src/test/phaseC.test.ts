import * as assert from 'assert';
import * as vscode from 'vscode';
import { extractRepositoryInfos, findEntityProperties, parseEntity, WorkspaceEntityIndex } from '../entityDiscovery';
import { validateDerivedMethodSignature } from '../derivedQuery/queryValidator';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { validateJpql } from '../jpql/jpqlValidator';
import { validateJpaEntities } from '../entityValidator';
import { SpringJpaHoverProvider } from '../navigation/hoverProvider';
import { parseMigrationSchemas } from '../jpql/migrationSchema';
import { validateNativeSqlColumns } from '../jpql/nativeSqlValidator';
import { isRepositoryMethodContext } from '../jpaKeywords';
import { generateRepositoryMethod } from '../repositoryGenerator';
import { SpringJpaCodeActionProvider } from '../actions/codeActionProvider';

suite('Phase C Features Test Suite', () => {
	const userProperties = [
		{ name: 'id', type: 'Long', isId: true },
		{ name: 'email', type: 'String', columnName: 'user_email' },
		{ name: 'age', type: 'Integer' },
		{ name: 'active', type: 'boolean' },
	];

	test('supports reactive Mono/Flux, Window/ScrollPosition, and dynamic Class<T> projections', () => {
		const reactiveMono = validateDerivedMethodSignature({
			rawText: 'Mono<User> findByEmail(String email);',
			returnType: 'Mono<User>',
			methodName: 'findByEmail',
			entityName: 'User',
			knownEntityNames: ['User', 'Order'],
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 37,
		}, userProperties);
		assert.strictEqual(reactiveMono.length, 0);

		const reactiveExists = validateDerivedMethodSignature({
			rawText: 'Mono<Boolean> existsByEmail(String email);',
			returnType: 'Mono<Boolean>',
			methodName: 'existsByEmail',
			entityName: 'User',
			knownEntityNames: ['User'],
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 42,
		}, userProperties);
		assert.strictEqual(reactiveExists.length, 0);

		const wrongReactiveEntity = validateDerivedMethodSignature({
			rawText: 'Flux<Order> findByEmail(String email);',
			returnType: 'Flux<Order>',
			methodName: 'findByEmail',
			entityName: 'User',
			knownEntityNames: ['User', 'Order'],
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 38,
		}, userProperties);
		assert.strictEqual(wrongReactiveEntity.some((d) => d.code === 'INVALID_RETURN_TYPE'), true);

		const windowQuery = validateDerivedMethodSignature({
			rawText: 'Window<User> findByActive(boolean active, ScrollPosition position);',
			returnType: 'Window<User>',
			methodName: 'findByActive',
			entityName: 'User',
			knownEntityNames: ['User'],
			parameters: [{ name: 'active', type: 'boolean' }, { name: 'position', type: 'ScrollPosition' }],
			startOffset: 0,
			endOffset: 67,
		}, userProperties);
		assert.strictEqual(windowQuery.length, 0);

		const dynamicProj = validateDerivedMethodSignature({
			rawText: '<T> List<T> findByEmail(String email, Class<T> type);',
			returnType: 'List<T>',
			methodName: 'findByEmail',
			entityName: 'User',
			knownEntityNames: ['User'],
			parameters: [{ name: 'email', type: 'String' }, { name: 'type', type: 'Class<T>' }],
			startOffset: 0,
			endOffset: 53,
		}, userProperties);
		assert.strictEqual(dynamicProj.length, 0);
	});

	test('flags IgnoreCase, StartingWith, and IsTrue on incompatible property types', () => {
		const ignoreCaseOnInt = validateDerivedMethodSignature({
			rawText: 'List<User> findByAgeIgnoreCase(Integer age);',
			returnType: 'List<User>',
			methodName: 'findByAgeIgnoreCase',
			entityName: 'User',
			knownEntityNames: ['User'],
			parameters: [{ name: 'age', type: 'Integer' }],
			startOffset: 0,
			endOffset: 44,
		}, userProperties);
		assert.strictEqual(ignoreCaseOnInt.some((d) => d.code === 'INVALID_OPERATOR_FOR_TYPE' && d.severity === 'warning'), true);

		const startingWithOnInt = validateDerivedMethodSignature({
			rawText: 'List<User> findByAgeStartingWith(Integer age);',
			returnType: 'List<User>',
			methodName: 'findByAgeStartingWith',
			entityName: 'User',
			knownEntityNames: ['User'],
			parameters: [{ name: 'age', type: 'Integer' }],
			startOffset: 0,
			endOffset: 46,
		}, userProperties);
		assert.strictEqual(startingWithOnInt.some((d) => d.code === 'INVALID_OPERATOR_FOR_TYPE' && d.severity === 'error'), true);

		const isTrueOnString = validateDerivedMethodSignature({
			rawText: 'List<User> findByEmailIsTrue();',
			returnType: 'List<User>',
			methodName: 'findByEmailIsTrue',
			entityName: 'User',
			knownEntityNames: ['User'],
			parameters: [],
			startOffset: 0,
			endOffset: 31,
		}, userProperties);
		assert.strictEqual(isTrueOnString.some((d) => d.code === 'INVALID_OPERATOR_FOR_TYPE' && d.severity === 'error'), true);

		const validStringAndBool = validateDerivedMethodSignature({
			rawText: 'List<User> findByEmailIgnoreCaseAndActiveIsTrue(String email);',
			returnType: 'List<User>',
			methodName: 'findByEmailIgnoreCaseAndActiveIsTrue',
			entityName: 'User',
			knownEntityNames: ['User'],
			parameters: [{ name: 'email', type: 'String' }],
			startOffset: 0,
			endOffset: 62,
		}, userProperties);
		assert.strictEqual(validStringAndBool.length, 0);
	});

	test('validates Native SQL columns against @Table/@Column metadata', () => {
		const userUri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/User.java');
		const userEntity = parseEntity(
			'package com.example; @Entity @Table(name = "app_users") public class User { @Id private Long id; @Column(name = "user_email") private String email; private String firstName; }',
			userUri,
		)!;

		const validNativeSource = [
			'public interface UserRepository extends JpaRepository<User, Long> {',
			'  @Query(value = "SELECT u.user_email, u.first_name FROM app_users u WHERE u.user_email = :email", nativeQuery = true)',
			'  List<User> findNative(@Param("email") String email);',
			'}',
		].join('\n');
		const validQueries = extractAllJpqlQueries(validNativeSource, [userEntity]);
		assert.strictEqual(validateJpql(validQueries[0], [userEntity]).length, 0);

		const invalidNativeSource = [
			'public interface UserRepository extends JpaRepository<User, Long> {',
			'  @NativeQuery("SELECT u.user_emial FROM app_users u WHERE u.id = :id")',
			'  List<User> findBroken(@Param("id") Long id);',
			'}',
		].join('\n');
		const invalidQueries = extractAllJpqlQueries(invalidNativeSource, [userEntity]);
		const diags = validateJpql(invalidQueries[0], [userEntity]);
		const colDiag = diags.find((d) => d.code === 'UNKNOWN_SQL_COLUMN');
		assert.ok(colDiag, 'Expected UNKNOWN_SQL_COLUMN diagnostic for u.user_emial');
		assert.strictEqual(colDiag.suggestedProperty, 'user_email');
	});

	test('flags Lombok @Data on relational @Entity and missing no-arg constructor', () => {
		const uri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/Order.java');
		const badSource = [
			'package com.example;',
			'@Entity',
			'@Data',
			'public class Order {',
			'  @Id private Long id;',
			'  @ManyToOne private Customer customer;',
			'  public Order(Long id) { this.id = id; }',
			'}',
		].join('\n');
		const badEntity = parseEntity(badSource, uri)!;
		const badDiags = validateJpaEntities([badEntity], [badEntity], badSource);
		assert.strictEqual(badDiags.some((d) => d.code === 'LOMBOK_DATA_ON_ENTITY'), true);
		assert.strictEqual(badDiags.some((d) => d.code === 'MISSING_NO_ARG_CONSTRUCTOR'), true);

		const goodSource = [
			'package com.example;',
			'@Entity',
			'@Getter',
			'@Setter',
			'@NoArgsConstructor',
			'public class Order {',
			'  @Id private Long id;',
			'  @ManyToOne private Customer customer;',
			'  public Order(Long id) { this.id = id; }',
			'}',
		].join('\n');
		const goodEntity = parseEntity(goodSource, uri)!;
		const goodDiags = validateJpaEntities([goodEntity], [goodEntity], goodSource);
		assert.strictEqual(goodDiags.some((d) => d.code === 'LOMBOK_DATA_ON_ENTITY'), false);
		assert.strictEqual(goodDiags.some((d) => d.code === 'MISSING_NO_ARG_CONSTRUCTOR'), false);
	});

	test('SpringJpaHoverProvider previews equivalent JPQL and MongoDB @Query on derived query methods', async () => {
		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);
		const userUri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/User.java');
		index.updateDocument({
			uri: userUri,
			languageId: 'java',
			getText: () => 'package com.example; @Entity public class User { @Id private Long id; private String email; private boolean active; }',
		} as any);

		const repoUri = vscode.Uri.parse('file:///workspace/src/main/java/com/example/UserRepository.java');
		const repoText = [
			'package com.example;',
			'public interface UserRepository extends JpaRepository<User, Long> {',
			'  List<User> findByEmailIgnoreCaseAndActiveIsTrue(String email);',
			'}',
		].join('\n');
		const methodOffset = repoText.indexOf('findByEmailIgnoreCaseAndActiveIsTrue');
		const repoDoc = {
			uri: repoUri,
			languageId: 'java',
			getText: (range?: vscode.Range) => range ? repoText.slice(range.start.character, range.end.character) : repoText,
			offsetAt: (pos: vscode.Position) => pos.character,
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, methodOffset), new vscode.Position(0, methodOffset + 'findByEmailIgnoreCaseAndActiveIsTrue'.length)),
		} as any;

		const hoverProvider = new SpringJpaHoverProvider();
		const hover = await hoverProvider.provideHover(repoDoc, new vscode.Position(0, methodOffset + 4), {} as any);
		assert.ok(hover, 'Hover should be returned for derived query method');
		const markdown = (hover.contents[0] as vscode.MarkdownString).value;
		assert.ok(markdown.includes('SELECT u FROM User u WHERE LOWER(u.email) = LOWER(:email) AND u.active = TRUE'), `Unexpected hover: ${markdown}`);

		index.clear(false);
	});

	test('parses Flyway SQL and Liquibase XML migrations and validates Native SQL columns against schema', () => {
		const schema = parseMigrationSchemas([
			{
				path: 'db/migration/V1__init.sql',
				text: [
					'-- initial users table',
					'CREATE TABLE IF NOT EXISTS app_users (',
					'  id BIGINT NOT NULL,',
					'  email VARCHAR(255) NOT NULL,',
					'  PRIMARY KEY (id)',
					');',
					'ALTER TABLE app_users ADD COLUMN tenant_id VARCHAR(64);',
				].join('\n'),
			},
			{
				path: 'db/changelog/002-audit.xml',
				text: '<databaseChangeLog><changeSet id="2"><createTable tableName="audit_logs"><column name="id" type="BIGINT"/><column name="event_type" type="VARCHAR(50)"/></createTable></changeSet></databaseChangeLog>',
			},
		]);

		assert.ok(schema.get('app_users')?.has('email'));
		assert.ok(schema.get('app_users')?.has('tenant_id'));
		assert.ok(schema.get('audit_logs')?.has('event_type'));

		const validSql = 'SELECT u.tenant_id, a.event_type FROM app_users u JOIN audit_logs a ON a.id = u.id';
		const validOffsets = Array.from({ length: validSql.length }, (_, i) => i);
		assert.strictEqual(validateNativeSqlColumns(validSql, validOffsets, [], undefined, [], undefined, schema).length, 0);

		const invalidSql = 'SELECT u.tennat_id FROM app_users u';
		const invalidOffsets = Array.from({ length: invalidSql.length }, (_, i) => i);
		const diags = validateNativeSqlColumns(invalidSql, invalidOffsets, [], undefined, [], undefined, schema);
		assert.strictEqual(diags.length, 1);
		assert.strictEqual(diags[0].code, 'UNKNOWN_SQL_COLUMN');
		assert.strictEqual(diags[0].suggestedProperty, 'tenant_id');
	});

	test('parses Kotlin @Entity data classes and Kotlin Spring Data repositories', () => {
		const ktEntityUri = vscode.Uri.parse('file:///workspace/src/main/kotlin/com/example/User.kt');
		const ktEntitySource = [
			'package com.example',
			'@Entity',
			'@Table(name = "users")',
			'data class User(',
			'  @Id val id: UUID,',
			'  @Column(name = "user_email") var email: String,',
			'  @ManyToOne val org: Organization? = null',
			')',
		].join('\n');

		const ktEntity = parseEntity(ktEntitySource, ktEntityUri);
		assert.ok(ktEntity, 'Kotlin @Entity should be parsed');
		assert.strictEqual(ktEntity.name, 'User');
		assert.strictEqual(ktEntity.tableName, 'users');
		assert.strictEqual(ktEntity.packageName, 'com.example');
		assert.strictEqual(ktEntity.properties.length, 3);
		assert.strictEqual(ktEntity.properties.find((p) => p.name === 'email')?.columnName, 'user_email');
		assert.strictEqual(ktEntity.properties.find((p) => p.name === 'org')?.relation, 'ManyToOne');

		const ktRepoUri = vscode.Uri.parse('file:///workspace/src/main/kotlin/com/example/UserRepository.kt');
		const ktRepoSource = [
			'package com.example',
			'interface UserRepository : JpaRepository<User, UUID> {',
			'  fun findByEmail(email: String): User?',
			'}',
		].join('\n');
		const repos = extractRepositoryInfos(ktRepoSource, ktRepoUri);
		assert.strictEqual(repos.length, 1);
		assert.strictEqual(repos[0].name, 'UserRepository');
		assert.deepStrictEqual(repos[0].managedEntityNames, ['User']);

		const props = findEntityProperties(ktRepoSource, [ktEntity], 'User', ktRepoUri);
		assert.ok(props.some((p) => p.name === 'email'));
	});

	test('Kotlin parity: CoroutineCrudRepository context, @Query validation, Hover preview, generator, and Quick-Fix', async () => {
		const ktPrefix = 'interface UserStore : CoroutineCrudRepository<User, UUID> {\n  suspend fun findBy';
		assert.strictEqual(isRepositoryMethodContext(ktPrefix), true, 'Kotlin repository with : should enable derived completion');

		const ktEntityUri = vscode.Uri.parse('file:///workspace/src/main/kotlin/com/example/User.kt');
		const ktEntity = parseEntity('package com.example\n@Entity data class User(@Id val id: Long, val email: String)', ktEntityUri)!;

		const ktRepoSource = [
			'package com.example',
			'interface UserStore : CoroutineCrudRepository<User, Long> {',
			'  @Query("SELECT u FROM User u WHERE u.email = :email")',
			'  suspend fun findActive(@Param("email") email: String?): Flow<User>',
			'}',
		].join('\n');
		const queries = extractAllJpqlQueries(ktRepoSource, [ktEntity]);
		assert.strictEqual(queries.length, 1);
		assert.strictEqual(queries[0].methodSignature?.methodName, 'findActive');
		assert.strictEqual(queries[0].methodSignature?.parameters[0]?.type, 'String?');
		assert.strictEqual(validateJpql(queries[0], [ktEntity]).length, 0, 'Flow<User> with String? @Param should validate cleanly');

		const index = WorkspaceEntityIndex.getInstance();
		index.clear(false);
		index.updateDocument({
			uri: ktEntityUri,
			languageId: 'kotlin',
			getText: () => 'package com.example\n@Entity data class User(@Id val id: Long, val email: String)',
		} as any);

		const ktDerivedRepo = [
			'package com.example',
			'interface UserRepository : JpaRepository<User, Long> {',
			'  suspend fun findByEmailIgnoreCase(email: String): User?',
			'}',
		].join('\n');
		const methodOffset = ktDerivedRepo.indexOf('findByEmailIgnoreCase');
		const ktRepoDoc = {
			uri: vscode.Uri.parse('file:///workspace/src/main/kotlin/com/example/UserRepository.kt'),
			languageId: 'kotlin',
			getText: (range?: vscode.Range) => range ? ktDerivedRepo.slice(range.start.character, range.end.character) : ktDerivedRepo,
			offsetAt: (pos: vscode.Position) => pos.character,
			getWordRangeAtPosition: () => new vscode.Range(new vscode.Position(0, methodOffset), new vscode.Position(0, methodOffset + 'findByEmailIgnoreCase'.length)),
		} as any;
		const hover = await new SpringJpaHoverProvider().provideHover(ktRepoDoc, new vscode.Position(0, methodOffset + 4), {} as any);
		assert.ok(hover, 'Hover preview should work for Kotlin fun derived queries');
		assert.ok((hover.contents[0] as vscode.MarkdownString).value.includes('LOWER(u.email) = LOWER(:email)'));

		assert.strictEqual(
			generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'find', language: 'kotlin' }),
			'fun findByEmail(email: String): Optional<User>',
		);
		assert.strictEqual(
			generateRepositoryMethod({ entityName: 'User', propertyName: 'email', propertyType: 'String', kind: 'exists', language: 'kotlin' }),
			'fun existsByEmail(email: String): Boolean',
		);

		const codeActionProvider = new SpringJpaCodeActionProvider();
		const ktLine = '  fun findByEmail(): User?';
		const diag = new vscode.Diagnostic(new vscode.Range(new vscode.Position(0, 6), new vscode.Position(0, 17)), 'Missing param', vscode.DiagnosticSeverity.Error) as any;
		diag.source = 'spring-jpa';
		diag.code = 'MISSING_PARAMETER';
		diag.missingParams = [{ name: 'email', type: 'String' }];
		const actions = codeActionProvider.provideCodeActions(
			{
				uri: vscode.Uri.parse('file:///workspace/UserRepository.kt'),
				languageId: 'kotlin',
				lineAt: () => ({ text: ktLine }),
			} as any,
			diag.range,
			{ diagnostics: [diag] } as any,
			{} as any,
		);
		assert.strictEqual(actions.length, 1);
		assert.ok(actions[0].title.includes('email: String'), `Expected Kotlin parameter syntax, got: ${actions[0].title}`);

		index.clear(false);
	});

	test('Kotlin @field:Id, @field:Column, trailing comma, and data class produce zero false entity diagnostics', () => {
		const uri = vscode.Uri.parse('file:///workspace/src/main/kotlin/com/example/User.kt');
		const sourceWithFieldId = [
			'package com.example',
			'@Entity',
			'data class User(',
			'    @field:Id val id: UUID,',
			'    @field:Column(unique = true) val username: String,',
			'    @field:Column(unique = true) val email: String,',
			'    val password: String,',
			')',
		].join('\n');

		const entity = parseEntity(sourceWithFieldId, uri);
		assert.ok(entity, 'Kotlin data class with @field:Id should be parsed');
		assert.strictEqual(entity.properties.length, 4);
		assert.strictEqual(entity.properties.find((p) => p.name === 'id')?.isId, true);
		assert.strictEqual(entity.isFinal, false);

		const diags = validateJpaEntities([entity], [entity], sourceWithFieldId);
		assert.strictEqual(diags.length, 0, `Expected 0 diagnostics, got: ${JSON.stringify(diags)}`);

		const sourceWithPlainId = sourceWithFieldId.replace('@field:Id', '@Id');
		const entityPlain = parseEntity(sourceWithPlainId, uri)!;
		assert.strictEqual(validateJpaEntities([entityPlain], [entityPlain], sourceWithPlainId).length, 0);
	});
});
