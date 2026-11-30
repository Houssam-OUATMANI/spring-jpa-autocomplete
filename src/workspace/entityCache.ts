import * as vscode from 'vscode';
import { EntityInfo, ProjectionTypeInfo } from '../entityModel';
import { RepositoryInfo } from '../repositoryIndex';

export interface StorageMemento {
	get<T>(key: string): T | undefined;
	update(key: string, value: any): Thenable<void>;
}

export const CACHE_STORAGE_KEY = 'springJpa.workspaceEntityCache';
export const CACHE_VERSION = 4;

export interface SerializedEntityInfo extends Omit<EntityInfo, 'uri'> {
	uri: string;
}

export interface SerializedRepositoryInfo extends Omit<RepositoryInfo, 'uri'> {
	uri: string;
}

export interface SerializedProjectionTypeInfo extends Omit<ProjectionTypeInfo, 'uri'> {
	uri: string;
}

export interface CachedFileEntry {
	fingerprint: string;
	mtime?: number;
	size?: number;
	entities: readonly SerializedEntityInfo[];
	projectionTypes: readonly SerializedProjectionTypeInfo[];
	repositories: readonly SerializedRepositoryInfo[];
}

export interface WorkspaceCacheData {
	version: number;
	files: Record<string, CachedFileEntry>;
}

export function serializeEntity(entity: EntityInfo): SerializedEntityInfo {
	return {
		...entity,
		uri: entity.uri.toString(),
	};
}

export function serializeRepository(repo: RepositoryInfo): SerializedRepositoryInfo {
	return {
		...repo,
		uri: repo.uri.toString(),
	};
}

export function serializeProjection(proj: ProjectionTypeInfo): SerializedProjectionTypeInfo {
	return {
		name: proj.name,
		packageName: proj.packageName,
		kind: proj.kind,
		uri: proj.uri.toString(),
		properties: proj.properties ? [...proj.properties] : undefined,
	};
}

export function rehydrateEntity(item: SerializedEntityInfo): EntityInfo {
	return {
		...item,
		uri: typeof item.uri === 'string' ? vscode.Uri.parse(item.uri) : item.uri,
	};
}

export function rehydrateRepository(item: SerializedRepositoryInfo): RepositoryInfo {
	return {
		...item,
		uri: typeof item.uri === 'string' ? vscode.Uri.parse(item.uri) : item.uri,
	};
}

export function rehydrateProjection(item: SerializedProjectionTypeInfo): ProjectionTypeInfo {
	const uri = typeof item.uri === 'string' ? vscode.Uri.parse(item.uri) : item.uri;
	return {
		name: item.name,
		packageName: item.packageName,
		kind: item.kind,
		uri,
		properties: item.properties ? [...item.properties] : [],
	};
}

export async function readWorkspaceCache(
	storageFileUri: vscode.Uri | undefined,
	storage: StorageMemento | undefined,
): Promise<WorkspaceCacheData | undefined> {
	if (storageFileUri && typeof vscode.workspace?.fs?.readFile === 'function') {
		try {
			const bytes = await vscode.workspace.fs.readFile(storageFileUri);
			const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as WorkspaceCacheData;
			if (parsed && parsed.version === CACHE_VERSION && parsed.files) {
				return parsed;
			}
		} catch {
			// Fall back to legacy Memento storage if file cache does not exist yet
		}
	}
	try {
		const cachedData = storage?.get<WorkspaceCacheData>(CACHE_STORAGE_KEY);
		if (cachedData && cachedData.version === CACHE_VERSION && cachedData.files) {
			return cachedData;
		}
	} catch {
		// ignore storage errors
	}
	return undefined;
}

export async function writeWorkspaceCache(
	cache: WorkspaceCacheData,
	storageDirUri: vscode.Uri | undefined,
	storageFileUri: vscode.Uri | undefined,
	storage: StorageMemento | undefined,
): Promise<void> {
	if (storageFileUri && typeof vscode.workspace?.fs?.writeFile === 'function') {
		try {
			if (storageDirUri && typeof vscode.workspace?.fs?.createDirectory === 'function') {
				await vscode.workspace.fs.createDirectory(storageDirUri);
			}
			await vscode.workspace.fs.writeFile(storageFileUri, Buffer.from(JSON.stringify(cache), 'utf8'));
			if (storage?.get(CACHE_STORAGE_KEY) !== undefined) {
				await storage.update(CACHE_STORAGE_KEY, undefined);
			}
			return;
		} catch {
			// Fall back to Memento storage if file write fails
		}
	}
	if (storage) {
		try {
			await storage.update(CACHE_STORAGE_KEY, cache);
		} catch {
			// ignore storage errors
		}
	}
}

export function deleteWorkspaceCache(
	storageFileUri: vscode.Uri | undefined,
	storage: StorageMemento | undefined,
): void {
	if (storage) {
		void storage.update(CACHE_STORAGE_KEY, undefined);
	}
	if (storageFileUri && typeof vscode.workspace?.fs?.delete === 'function') {
		void Promise.resolve(vscode.workspace.fs.delete(storageFileUri)).catch(() => {
			// ignore if file does not exist
		});
	}
}
