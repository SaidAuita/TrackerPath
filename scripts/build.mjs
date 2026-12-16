import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';
import { ensureIcons } from './generate-icons.mjs';

const rootDir = path.resolve('.');
const args = process.argv.slice(2);
const targetArg = args.find((a) => a.startsWith('--target='))?.split('=')[1] ?? 'all';
const isWatch = args.includes('--watch');
const isRelease = args.includes('--release');

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

function createManifest(browser) {
  const base = {
    manifest_version: 3,
    name: 'TrackerPath — Torrent Preset Router',
    version: pkg.version,
    default_locale: 'en',
    description: '__MSG_extDescription__',
    icons: {
      '16': 'icons/icon-16.png',
      '32': 'icons/icon-32.png',
      '48': 'icons/icon-48.png',
      '128': 'icons/icon-128.png',
    },
    permissions: [
      'storage',
      'downloads',
      'contextMenus',
      'notifications',
      'tabs',
      'declarativeNetRequestWithHostAccess',
      'nativeMessaging',
    ],
    host_permissions: ['http://*/*', 'https://*/*'],
    action: {
      default_popup: 'popup.html',
      default_title: 'TrackerPath',
      default_icon: {
        '16': 'icons/icon-16.png',
        '32': 'icons/icon-32.png',
        '48': 'icons/icon-48.png',
      },
    },
    options_ui: {
      page: 'options.html',
      open_in_tab: true,
    },
    content_scripts: [
      {
        matches: ['http://*/*', 'https://*/*'],
        js: ['content.js'],
        run_at: 'document_start',
      },
    ],
  };

  if (browser === 'firefox') {
    return {
      ...base,
      background: {
        scripts: ['background.js'],
        type: 'module',
      },
      browser_specific_settings: {
        gecko: {
          id: 'trackerpath@saidauita.dev',
          strict_min_version: '121.0',
        },
      },
    };
  }

  return {
    ...base,
    background: {
      service_worker: 'background.js',
      type: 'module',
    },
  };
}

function copyStaticAssets(outDir, browser) {
  fs.mkdirSync(outDir, { recursive: true });
  ensureIcons(path.join(outDir, 'icons'));

  const htmlDir = path.join(rootDir, 'src', 'pages');
  for (const file of fs.readdirSync(htmlDir)) {
    if (file.endsWith('.html') || file.endsWith('.css')) {
      fs.copyFileSync(path.join(htmlDir, file), path.join(outDir, file));
    }
  }

  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(createManifest(browser), null, 2),
    'utf8',
  );

  const localeMessages = {
    en: {
      extDescription: {
        message:
          'Send .torrent files and magnet links directly into configured Synology Download Station or qBittorrent preset folders.',
      },
    },
    ru: {
      extDescription: {
        message:
          'Быстрая отправка .torrent и magnet прямо в нужную папку Synology Download Station или qBittorrent по пресетам сценариев.',
      },
    },
  };
  for (const [lang, messages] of Object.entries(localeMessages)) {
    const locDir = path.join(outDir, '_locales', lang);
    fs.mkdirSync(locDir, { recursive: true });
    fs.writeFileSync(path.join(locDir, 'messages.json'), JSON.stringify(messages, null, 2), 'utf8');
  }
}

async function buildTarget(browser) {
  const outDir = path.join(rootDir, 'dist', browser);
  if (isRelease && fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  copyStaticAssets(outDir, browser);

  const common = {
    bundle: true,
    sourcemap: !isRelease,
    target: browser === 'firefox' ? ['firefox121'] : ['chrome120'],
    logLevel: 'info',
    define: {
      __BROWSER__: JSON.stringify(browser),
      __VERSION__: JSON.stringify(pkg.version),
    },
  };

  // content.js MUST be IIFE so it works cleanly in MV3 content scripts without ESM limitations
  const contentCtx = await esbuild.context({
    ...common,
    entryPoints: [path.join(rootDir, 'src/content/index.ts')],
    outfile: path.join(outDir, 'content.js'),
    format: 'iife',
  });

  // background.js & UI pages as ESM
  const appCtx = await esbuild.context({
    ...common,
    entryPoints: {
      background: path.join(rootDir, 'src/background/index.ts'),
      popup: path.join(rootDir, 'src/pages/popup.ts'),
      options: path.join(rootDir, 'src/pages/options.ts'),
      prompt: path.join(rootDir, 'src/pages/prompt.ts'),
      manager: path.join(rootDir, 'src/pages/manager.ts'),
    },
    outdir: outDir,
    format: 'esm',
  });

  if (isWatch) {
    await contentCtx.watch();
    await appCtx.watch();
    console.log(`[TrackerPath] Watching ${browser} -> ${outDir}`);
  } else {
    await contentCtx.rebuild();
    await appCtx.rebuild();
    await contentCtx.dispose();
    await appCtx.dispose();
  }
}

const targets = targetArg === 'all' ? ['chrome'] : [targetArg];
for (const target of targets) {
  await buildTarget(target);
}
