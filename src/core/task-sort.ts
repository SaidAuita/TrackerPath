import type { RemoteTask, RemoteTaskStatus } from './types';

function statusGroupRank(status: RemoteTaskStatus): number {
  switch (status) {
    case 'downloading':
    case 'moving':
    case 'queued':
      return 0;
    case 'error':
      return 1;
    case 'paused':
    case 'completed':
    case 'seeding':
      return 2;
  }
}

function extractNumericTaskId(id: string): number {
  const match = /(\d+)$/.exec(id.trim());
  return match ? Number(match[1]) : 0;
}

/**
 * Sorts remote tasks so active downloads appear at the top, followed by
 * the most recently added/completed tasks first (newest on top).
 */
export function sortRemoteTasks(tasks: RemoteTask[]): RemoteTask[] {
  return [...tasks].sort((a, b) => {
    const rankDiff = statusGroupRank(a.status) - statusGroupRank(b.status);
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
