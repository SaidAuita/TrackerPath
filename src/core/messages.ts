import { bi } from './i18n';
import type {
  BatchActionResult,
  BatchTaskDescriptor,
  ClientDiagnostics,
  DispatchRequest,
  DispatchResponse,
  PendingTorrentPayload,
  RemoteTask,
  ServerProfile,
  TrackerPathSettings,
  VolumeSpaceInfo,
} from './types';

export type BackgroundMessage =
  | { type: 'TP_GET_INTERCEPTION_SETTINGS' }
  | {
      type: 'TP_CAPTURED_MAGNET';
      magnetUrl: string;
      pageUrl?: string;
      pageTitle?: string;
    }
  | {
      type: 'TP_CAPTURED_TORRENT_BYTES';
      torrentBase64: string;
      torrentFileName: string;
      sourceUrl: string;
      pageUrl?: string;
      pageTitle?: string;
    }
  | { type: 'TP_GET_PENDING'; token: string }
  | { type: 'TP_DISMISS_PENDING'; token: string }
  | { type: 'TP_DISPATCH_TORRENT'; request: DispatchRequest }
  | { type: 'TP_TEST_SERVER'; server: ServerProfile }
  | { type: 'TP_LIST_TASKS'; serverId: string; includeDetails?: boolean }
  | { type: 'TP_PAUSE_TASK'; serverId: string; taskId: string }
  | { type: 'TP_RESUME_TASK'; serverId: string; taskId: string }
  | {
      type: 'TP_MOVE_TASKS';
      serverId: string;
      tasks: BatchTaskDescriptor[];
      targetPath: string;
      category?: string;
    }
  | {
      type: 'TP_DELETE_TASKS';
      serverId: string;
      tasks: BatchTaskDescriptor[];
      deleteFiles: boolean;
    }
  | { type: 'TP_ALLOW_BYPASS_URL'; url: string }
  | { type: 'TP_OPEN_OPTIONS' }
  | { type: 'TP_OPEN_MANAGER' };

export type ContentMessage = {
  type: 'TP_SHOW_OVERLAY';
  pending: PendingTorrentPayload;
  settings: TrackerPathSettings;
  suggestedPresetId?: string;
};

export interface TaskListResponse {
  ok: boolean;
  tasks: RemoteTask[];
  volumes?: VolumeSpaceInfo[];
  error?: string;
}

export interface TestServerResponse {
  ok: boolean;
  diagnostics?: ClientDiagnostics;
  error?: string;
}

export interface PendingFetchResponse {
  pending: PendingTorrentPayload | null;
  settings: TrackerPathSettings;
  suggestedPresetId?: string;
}

export type { BatchActionResult };

export async function sendBgMessage<T = DispatchResponse>(
  msg: BackgroundMessage,
  timeoutMs = 180000,
): Promise<T> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.id) {
    throw new Error(
      bi(
        'Extension was updated. Reload the page (F5).',
        'Расширение было обновлено. Обновите страницу (F5).',
      ),
    );
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            bi(
              'Background worker request timed out. Try refreshing the list.',
              'Таймаут ожидания ответа от фонового процесса. Попробуйте обновить список.',
            ),
          ),
        );
      }, timeoutMs);
    });
    return (await Promise.race([chrome.runtime.sendMessage(msg) as Promise<T>, timeoutPromise])) as T;
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    if (m.includes('Extension context invalidated')) {
      throw new Error(
        bi(
          'Extension was updated. Reload the page (F5).',
          'Расширение было обновлено. Обновите страницу (F5).',
        ),
      );
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
