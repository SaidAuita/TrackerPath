import type {
  AddTorrentParams,
  AddTorrentResult,
  BatchActionResult,
  BatchTaskDescriptor,
  ClientDiagnostics,
  ClientType,
  RemoteTask,
  ServerProfile,
  ServiceControlAction,
  ServiceControlResult,
  ServiceControlStatus,
  VolumeSpaceInfo,
} from '../core/types';
import { qbittorrentClient } from './qbittorrent';
import { synologyClient } from './synology';

export interface TorrentClientAdapter {
  testConnection(server: ServerProfile): Promise<ClientDiagnostics>;
  addTorrent(params: AddTorrentParams): Promise<AddTorrentResult>;
  listTasks(server: ServerProfile, includeDetails?: boolean): Promise<RemoteTask[]>;
  pauseTask(server: ServerProfile, taskId: string): Promise<void>;
  resumeTask(server: ServerProfile, taskId: string): Promise<void>;
  moveTasks(
    server: ServerProfile,
    tasks: BatchTaskDescriptor[],
    targetPath: string,
    category?: string,
  ): Promise<BatchActionResult>;
  deleteTasks(
    server: ServerProfile,
    tasks: BatchTaskDescriptor[],
    deleteFiles: boolean,
  ): Promise<BatchActionResult>;
  getVolumeSpace?(server: ServerProfile): Promise<VolumeSpaceInfo[]>;
  getServiceStatus?(server: ServerProfile): Promise<ServiceControlStatus | null>;
  controlService?(server: ServerProfile, action: ServiceControlAction): Promise<ServiceControlResult>;
  findMissingFiles?(server: ServerProfile, tasks: BatchTaskDescriptor[]): Promise<string[]>;
}

const ADAPTERS: Record<ClientType, TorrentClientAdapter> = {
  synology: synologyClient,
  qbittorrent: qbittorrentClient,
};

export function getClientAdapter(type: ClientType): TorrentClientAdapter {
  return ADAPTERS[type];
}
