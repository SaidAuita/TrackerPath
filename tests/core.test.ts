import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeCrossVolumeMove,
  formatMoveTargetPath,
  getPathVolumeRoot,
  joinClientPaths,
  normalizeQbitPath,
  normalizeSynologyDestination,
  resolveExplorerPath,
  resolveTargetPath,
  sanitizeFolderSegment,
} from '../src/core/path-engine.ts';
import {
  base32ToHex,
  extractMagnetInfo,
  formatBytes,
  parseTorrentBytes,
} from '../src/core/torrent-parser.ts';
import { setCurrentLanguage, t } from '../src/core/i18n.ts';
import { sortRemoteTasks } from '../src/core/task-sort.ts';
import { getTaskVisualState, getVolumeSpaceSeverity } from '../src/core/task-visual.ts';
import type { PresetRule, RemoteTask, ServerProfile } from '../src/core/types.ts';

function encodeBencodeString(str: string): Uint8Array {
  const utf8 = new TextEncoder().encode(str);
  const prefix = new TextEncoder().encode(`${utf8.length}:`);
  const out = new Uint8Array(prefix.length + utf8.length);
  out.set(prefix, 0);
  out.set(utf8, prefix.length);
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

test('extractMagnetInfo parses hex and base32 hashes and title', () => {
  const hexHash = '0123456789abcdef0123456789abcdef01234567';
  const res = extractMagnetInfo(
    `magnet:?xt=urn:btih:${hexHash}&dn=Dune%202021%20(2160p)&xl=1073741824`,
  );
  assert.equal(res.infoHash, hexHash);
  assert.equal(res.title, 'Dune 2021 (2160p)');
  assert.equal(res.totalBytes, 1073741824);
  assert.equal(res.sourceKind, 'magnet');

  // Base32 32-char hash -> 40-char hex
  const b32 = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  assert.equal(base32ToHex(b32), '0'.repeat(40));
  const resB32 = extractMagnetInfo(`magnet:?xt=urn:btih:${b32}&dn=Book+Test`);
  assert.equal(resB32.infoHash, '0'.repeat(40));
  assert.equal(resB32.title, 'Book Test');
});

test('parseTorrentBytes decodes single-file and multi-file bencode and computes infoHash', async () => {
  const enc = new TextEncoder();
  const singleInfo = concatBytes(
    enc.encode('d'),
    encodeBencodeString('length'),
    enc.encode('i2048e'),
    encodeBencodeString('name'),
    encodeBencodeString('Война и мир.fb2'),
    enc.encode('e'),
  );
  const torrent = concatBytes(
    enc.encode('d'),
    encodeBencodeString('announce'),
    encodeBencodeString('http://tracker.local/announce'),
    encodeBencodeString('info'),
    singleInfo,
    enc.encode('e'),
  );

  const parsed = await parseTorrentBytes(torrent);
  assert.equal(parsed.title, 'Война и мир.fb2');
  assert.equal(parsed.totalBytes, 2048);
  assert.equal(parsed.fileCount, 1);
  assert.equal(parsed.infoHash.length, 40);
  assert.equal(parsed.sourceKind, 'torrent');

  const multiInfo = concatBytes(
    enc.encode('d'),
    encodeBencodeString('files'),
    enc.encode('ld'),
    encodeBencodeString('length'),
    enc.encode('i1000e'),
    encodeBencodeString('path'),
    enc.encode('l'),
    encodeBencodeString('01.mp3'),
    enc.encode('ee'),
    enc.encode('d'),
    encodeBencodeString('length'),
    enc.encode('i2500e'),
    encodeBencodeString('path'),
    enc.encode('l'),
    encodeBencodeString('02.mp3'),
    enc.encode('ee'),
    enc.encode('e'),
    encodeBencodeString('name'),
    encodeBencodeString('Аудиокнига'),
    enc.encode('e'),
  );
  const multiTorrent = concatBytes(
    enc.encode('d'),
    encodeBencodeString('info'),
    multiInfo,
    enc.encode('e'),
  );
  const parsedMulti = await parseTorrentBytes(multiTorrent);
  assert.equal(parsedMulti.title, 'Аудиокнига');
  assert.equal(parsedMulti.totalBytes, 3500);
  assert.equal(parsedMulti.fileCount, 2);
});

test('normalizeSynologyDestination strips volume prefix, UNC host, outer quotes and slashes', () => {
  assert.equal(normalizeSynologyDestination('/volume1/video/Movies/'), 'video/Movies');
  assert.equal(normalizeSynologyDestination('volume2\\books\\SciFi'), 'books/SciFi');
  assert.equal(normalizeSynologyDestination('\\\\192.168.1.30\\TORRENT_2\\_Soft'), 'TORRENT_2/_Soft');
  assert.equal(
    normalizeSynologyDestination('"\\\\192.168.1.30\\cinema\\Фэнтези\\Властелин колец. Трилогия. The Lord of the Rings. Trilogy"'),
    'cinema/Фэнтези/Властелин колец. Трилогия. The Lord of the Rings. Trilogy',
  );
  assert.equal(
    formatMoveTargetPath('synology', '"\\\\192.168.1.30\\cinema\\Фэнтези\\Властелин колец"'),
    'cinema/Фэнтези/Властелин колец',
  );
  assert.equal(
    formatMoveTargetPath('qbittorrent', '"D:\\Downloads\\Movies\\"'),
    'D:\\Downloads\\Movies',
  );
  assert.equal(normalizeSynologyDestination('downloads'), 'downloads');
});

test('normalizeQbitPath preserves Windows, UNC, and POSIX roots', () => {
  assert.equal(normalizeQbitPath('D:/Downloads/Movies/'), 'D:\\Downloads\\Movies');
  assert.equal(normalizeQbitPath('\\\\NAS\\Media\\Books\\'), '\\\\NAS\\Media\\Books');
  assert.equal(normalizeQbitPath('/downloads/movies/'), '/downloads/movies');
});

test('resolveTargetPath builds paths for Synology and qBittorrent with templates and subfolders', () => {
  const synoServer: ServerProfile = {
    id: 's1',
    name: 'NAS',
    type: 'synology',
    baseUrl: 'http://192.168.1.50:5000',
    username: 'u',
    password: 'p',
    defaultRootPath: '/volume1/media',
  };

  const preset: PresetRule = {
    id: 'p1',
    name: 'Фильмы',
    emoji: '🎬',
    color: '#3b82f6',
    serverId: 's1',
    targetPath: 'Movies/{year}',
    autoCreateFolder: true,
    paused: false,
    subfolderMode: 'torrent_name',
  };

  const resolvedSyno = resolveTargetPath({
    server: synoServer,
    preset,
    torrentTitle: 'Interstellar (2014) 4K: HDR?',
  });
  assert.equal(resolvedSyno, 'media/Movies/2014/Interstellar (2014) 4K HDR');

  const qbitServer: ServerProfile = {
    id: 's2',
    name: 'PC',
    type: 'qbittorrent',
    baseUrl: 'http://127.0.0.1:8080',
    username: 'admin',
    password: '',
    defaultRootPath: 'D:\\Downloads',
  };

  assert.equal(joinClientPaths('qbittorrent', qbitServer.defaultRootPath, 'Books/Fantasy'), 'D:\\Downloads\\Books\\Fantasy');
  assert.equal(joinClientPaths('qbittorrent', qbitServer.defaultRootPath, 'E:\\Games'), 'E:\\Games');
  assert.equal(sanitizeFolderSegment('  foo:bar*baz?  '), 'foo bar baz');
  setCurrentLanguage('en');
  assert.equal(formatBytes(1536), '1.50 KB');
  setCurrentLanguage('ru');
  assert.equal(formatBytes(1536), '1.50 КБ');
  setCurrentLanguage('auto');
});

test('i18n switches languages and formats placeholders', () => {
  setCurrentLanguage('en');
  assert.equal(t('overlay.sending', { name: 'Movies' }), 'Sending to "Movies"...');
  setCurrentLanguage('ru');
  assert.equal(t('overlay.sending', { name: 'Фильмы' }), 'Отправка в «Фильмы»...');
  setCurrentLanguage('ja');
  assert.equal(t('common.settings'), '設定');
  setCurrentLanguage('auto');
});

test('sortRemoteTasks places active downloads first and newest completed tasks on top', () => {
  const baseTask = (over: Partial<RemoteTask>): RemoteTask => ({
    id: 'dbid_1',
    infoHash: 'a',
    title: 'Task',
    savePath: 'books',
    status: 'seeding',
    progress: 1,
    totalBytes: 100,
    downloadedBytes: 100,
    downloadSpeedBps: 0,
    uploadSpeedBps: 0,
    ...over,
  });

  const tasks: RemoteTask[] = [
    baseTask({ id: 'dbid_10', title: 'Old seeding', status: 'seeding', addedAtMs: 1000 }),
    baseTask({ id: 'dbid_50', title: 'Just finished', status: 'completed', addedAtMs: 5000 }),
    baseTask({ id: 'dbid_45', title: 'Queued seeding', status: 'queued', progress: 1, addedAtMs: 7000 }),
    baseTask({ id: 'dbid_55', title: 'Queued download', status: 'queued', progress: 0.2, addedAtMs: 3000 }),
    baseTask({ id: 'dbid_40', title: 'New seeding', status: 'seeding', addedAtMs: 4000 }),
    baseTask({ id: 'dbid_60', title: 'Downloading now', status: 'downloading', progress: 0.5, addedAtMs: 6000 }),
  ];

  const sorted = sortRemoteTasks(tasks);
  assert.deepEqual(
    sorted.map((t) => t.title),
    ['Downloading now', 'Queued download', 'Queued seeding', 'Just finished', 'New seeding', 'Old seeding'],
  );
});

test('analyzeCrossVolumeMove detects UNC vs drive-letter mismatch and suggests local subfolder', () => {
  assert.equal(getPathVolumeRoot('qbittorrent', 'T:\\toorent_ready'), 't:');
  assert.equal(getPathVolumeRoot('qbittorrent', '\\\\server\\toorent_ready\\_soft'), '\\\\server\\toorent_ready');

  const analysis = analyzeCrossVolumeMove({
    clientType: 'qbittorrent',
    sourcePaths: ['T:\\toorent_ready'],
    targetPath: '\\\\server\\toorent_ready\\_soft',
    defaultRootPath: '\\\\server\\toorent_ready',
    presetTargetPath: '_soft',
  });
  assert.equal(analysis.isCrossVolume, true);
  assert.equal(analysis.suggestedSameVolumePath, 'T:\\toorent_ready\\_soft');

  const sameVol = analyzeCrossVolumeMove({
    clientType: 'qbittorrent',
    sourcePaths: ['T:\\toorent_ready'],
    targetPath: 'T:\\toorent_ready\\_soft',
    defaultRootPath: 'T:\\toorent_ready',
    presetTargetPath: '_soft',
  });
  assert.equal(sameVol.isCrossVolume, false);

  const synoShares = analyzeCrossVolumeMove({
    clientType: 'synology',
    sourcePaths: ['video/_0_Сериалы/2026'],
    targetPath: '\\\\192.168.1.30\\TORRENT_2\\_Soft',
  });
  assert.equal(synoShares.isCrossVolume, false);
});

test('getTaskVisualState maps statuses and 0% stalled downloads to distinct visual states', () => {
  assert.equal(
    getTaskVisualState({ status: 'downloading', progress: 0.2, downloadSpeedBps: 431000 }),
    'downloading',
  );
  assert.equal(
    getTaskVisualState({ status: 'downloading', progress: 0, downloadSpeedBps: 1024 }),
    'downloading',
  );
  assert.equal(
    getTaskVisualState({ status: 'downloading', progress: 0, downloadSpeedBps: 0 }),
    'not-started',
  );
  assert.equal(
    getTaskVisualState({ status: 'queued', progress: 0, downloadSpeedBps: 0 }),
    'not-started',
  );
  assert.equal(
    getTaskVisualState({ status: 'error', progress: 0, downloadSpeedBps: 0 }),
    'error',
  );
  assert.equal(
    getTaskVisualState({ status: 'paused', progress: 0.5, downloadSpeedBps: 0 }),
    'paused',
  );
  assert.equal(
    getTaskVisualState({ status: 'seeding', progress: 1, downloadSpeedBps: 0 }),
    'seeding',
  );
  assert.equal(
    getTaskVisualState({ status: 'completed', progress: 1, downloadSpeedBps: 0 }),
    'completed',
  );
  assert.equal(
    getTaskVisualState({ status: 'moving', progress: 1, downloadSpeedBps: 0 }),
    'moving',
  );
});

test('getVolumeSpaceSeverity avoids false red alerts on large NAS volumes with hundreds of GB free', () => {
  const gib = 1024 ** 3;
  assert.equal(getVolumeSpaceSeverity({ freeBytes: 622 * gib, totalBytes: 16.2 * 1024 * gib }), 'ok');
  assert.equal(getVolumeSpaceSeverity({ freeBytes: 80 * gib, totalBytes: 1024 * gib }), 'low');
  assert.equal(getVolumeSpaceSeverity({ freeBytes: 15 * gib, totalBytes: 1024 * gib }), 'crit');
});

test('resolveExplorerPath converts Synology and qBittorrent paths to Windows Explorer paths', () => {
  assert.equal(
    resolveExplorerPath(
      { type: 'synology', baseUrl: 'http://192.168.1.30:5000' },
      'video/_0_Сериалы/Ферма Кларксона',
    ),
    '\\\\192.168.1.30\\video\\_0_Сериалы\\Ферма Кларксона',
  );
  assert.equal(
    resolveExplorerPath(
      { type: 'synology', baseUrl: 'http://192.168.1.30:5000', windowsNetworkRoot: 'Z:' },
      '/volume1/video/_0_Сериалы/2026',
    ),
    'Z:\\video\\_0_Сериалы\\2026',
  );
  assert.equal(
    resolveExplorerPath(
      { type: 'qbittorrent', baseUrl: 'http://127.0.0.1:8080' },
      'T:/toorent_ready/_soft/',
    ),
    'T:\\toorent_ready\\_soft',
  );
  assert.equal(
    resolveExplorerPath(
      { type: 'qbittorrent', baseUrl: 'http://192.168.1.30:8080', windowsNetworkRoot: '\\\\192.168.1.30' },
      '/downloads/movies',
    ),
    '\\\\192.168.1.30\\downloads\\movies',
  );
});
