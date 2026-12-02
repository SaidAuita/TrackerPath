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

export async function sendBgMessage<T = DispatchResponse>(msg: BackgroundMessage): Promise<T> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.id) {
    throw new Error(
      bi(
        'Extension was updated. Reload the page (F5).',
        'Расширение было обновлено. Обновите страницу (F5).',
      ),
    );
  }
  try {
    return (await chrome.runtime.sendMessage(msg)) as T;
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
  }
}
