import type { RemoteTask, VolumeSpaceInfo } from './types';

export type TaskVisualState =
  | 'downloading'
  | 'not-started'
  | 'paused'
  | 'error'
  | 'seeding'
  | 'completed'
  | 'moving';

/**
 * Maps a remote torrent task to a semantic visual state for progress bars and status badges.
 * Tasks in `downloading` with 0% progress and 0 B/s speed are treated as not yet started.
 */
export function getTaskVisualState(
  task: Pick<RemoteTask, 'status' | 'progress' | 'downloadSpeedBps'>,
): TaskVisualState {
  switch (task.status) {
    case 'error':
      return 'error';
    case 'paused':
      return 'paused';
    case 'moving':
      return 'moving';
    case 'seeding':
      return 'seeding';
    case 'completed':
      return 'completed';
    case 'queued':
      return 'not-started';
    case 'downloading':
      return task.progress > 0 || task.downloadSpeedBps > 0 ? 'downloading' : 'not-started';
  }
}

export function getVolumeSpaceSeverity(volume: Pick<VolumeSpaceInfo, 'freeBytes' | 'totalBytes'>): 'ok' | 'low' | 'crit' {
  const gib = 1024 ** 3;
  const hasTotal = typeof volume.totalBytes === 'number' && volume.totalBytes > 0;
  const ratioFree = hasTotal ? volume.freeBytes / volume.totalBytes! : 1;

  if (volume.freeBytes < 20 * gib || (hasTotal && ratioFree < 0.05 && volume.freeBytes < 150 * gib)) {
    return 'crit';
  }
  if (volume.freeBytes < 100 * gib || (hasTotal && ratioFree < 0.1 && volume.freeBytes < 500 * gib)) {
    return 'low';
  }
  return 'ok';
}
