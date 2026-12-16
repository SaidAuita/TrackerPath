import type { RemoteTask } from './types';

function statusGroupRank(task: RemoteTask): number {
  switch (task.status) {
    case 'downloading':
      return task.progress > 0 || task.downloadSpeedBps > 0 ? 0 : 1;
    case 'moving':
      return 0;
    case 'queued':
      return task.progress < 1 ? 1 : 2;
    case 'error':
      return 3;
    case 'paused':
    case 'completed':
    case 'seeding':
      return 4;
  }
}

function extractNumericTaskId(id: string): number {
  const match = /(\d+)$/.exec(id.trim());
  return match ? Number(match[1]) : 0;
}

/**
 * Sorts remote tasks so active downloads appear at the top, followed by
 * queued downloads, then completed/seeding tasks newest-first.
 */
export function sortRemoteTasks(tasks: RemoteTask[]): RemoteTask[] {
  return [...tasks].sort((a, b) => {
    const rankDiff = statusGroupRank(a) - statusGroupRank(b);
    if (rankDiff !== 0) return rankDiff;

    const aTime = Math.max(a.addedAtMs ?? 0, a.completedAtMs ?? 0);
    const bTime = Math.max(b.addedAtMs ?? 0, b.completedAtMs ?? 0);
    if (bTime !== aTime) return bTime - aTime;

    const aNum = extractNumericTaskId(a.id);
    const bNum = extractNumericTaskId(b.id);
    if (bNum !== aNum) return bNum - aNum;

    return 0;
  });
}
