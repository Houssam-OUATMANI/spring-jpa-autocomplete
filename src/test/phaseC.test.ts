import * as assert from 'assert';
import * as vscode from 'vscode';
import { parseEntity } from '../entityDiscovery';
import { validateDerivedMethodSignature } from '../derivedQuery/queryValidator';
import { extractAllJpqlQueries } from '../jpql/jpqlParser';
import { validateJpql } from '../jpql/jpqlValidator';
import { validateJpaEntities } from '../entityValidator';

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
});
