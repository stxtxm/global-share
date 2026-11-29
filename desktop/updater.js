'use strict';

const { app, ipcMain, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const webUpdates = require('./web-updates');

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 8_000;

const STATUSES = new Set([
  'idle',
  'checking',
  'available',
  'downloading',
  'downloaded',
  'installing',
  'up-to-date',
  'unsupported',
  'error',
]);

let getWindow = () => null;
let checking = false;
let downloading = false;
let installing = false;
let manualCheck = false;
let dismissedVersion = null;
let installerPath = null;
// Mise à jour « bundle web » : manifeste vérifié, en attente de téléchargement.
let pendingWeb = null;
// Callback fourni par main.js : bascule le serveur statique sur le nouveau
// bundle et recharge la fenêtre.
let applyWebRoot = null;

function initialState() {
  return {
    status: 'idle',
    currentVersion: app.getVersion(),
    version: null,
    percent: 0,
    transferred: 0,
    total: 0,
    bytesPerSecond: 0,
    requiresAdmin: linuxPackageType() !== null,
    message: '',
    releaseNotes: '',
  };
}

let state = initialState();

// ---------------------------------------------------------------------------
// Normalisation : electron-updater peut fournir des champs absents ou non
// numériques. On garantit à l'interface des nombres finis, jamais `null`.
// ---------------------------------------------------------------------------
function finite(value, fallback = 0) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function bytes(value) {
  return Math.max(0, Math.round(finite(value)));
}

function percent(value) {
  return Math.min(100, Math.max(0, Math.round(finite(value))));
}

function versionOf(info) {
  const value = info && (info.version || (info.updateInfo && info.updateInfo.version));
  return typeof value === 'string' && value ? value : app.getVersion();
}

// electron-updater relaie les notes du flux GitHub, en HTML, sous forme de
// chaîne ou de tableau { version, note }. On garde les notes de la version
// proposée, en texte brut : le rendu côté interface reste du React.
function releaseNotesText(info) {
  const notes = info && info.releaseNotes;
  let value = '';
  if (Array.isArray(notes)) {
    const target = versionOf(info);
    const entry =
      notes.find((item) => item && String(item.version) === target) || notes.find(Boolean);
    value = typeof entry === 'string' ? entry : entry && typeof entry.note === 'string' ? entry.note : '';
  } else if (typeof notes === 'string') {
    value = notes;
  }
  return value.replace(/\r\n?/g, '\n').slice(0, 8000);
}

function errorText(error, fallback) {
  if (typeof error === 'string') return error || fallback;
  const value = error instanceof Error ? error.message : error && error.message;
  return typeof value === 'string' && value ? value : fallback;
}

function publish(patch = {}) {
  const next = {
    ...state,
    ...patch,
    // Un bundle web appliqué compte comme la version courante : après une
    // mise à jour « rapide », l'interface affiche la version du bundle, pas
    // celle de la coquille installée.
    currentVersion: webUpdates.effectiveVersion() || app.getVersion(),
    status: STATUSES.has(patch.status) ? patch.status : state.status,
    version: patch.version === undefined ? state.version : patch.version || app.getVersion(),
    percent: percent(patch.percent === undefined ? state.percent : patch.percent),
    transferred: bytes(patch.transferred === undefined ? state.transferred : patch.transferred),
    total: bytes(patch.total === undefined ? state.total : patch.total),
    bytesPerSecond: bytes(
      patch.bytesPerSecond === undefined ? state.bytesPerSecond : patch.bytesPerSecond,
    ),
    requiresAdmin:
      patch.requiresAdmin === undefined
        ? linuxPackageType() !== null
        : Boolean(patch.requiresAdmin),
    installerPath: patch.installerPath === undefined ? state.installerPath : patch.installerPath,
    releaseNotes:
      patch.releaseNotes === undefined
        ? state.releaseNotes
        : typeof patch.releaseNotes === 'string'
          ? patch.releaseNotes.slice(0, 8000)
          : '',
    message:
      patch.message === undefined
        ? state.message
        : typeof patch.message === 'string'
          ? patch.message
          : '',
  };
  state = next;
  const window = getWindow();
  if (window && !window.isDestroyed()) {
    window.webContents.send('globalshare:update-state', state);
  }
  return state;
}

// 2 = barre indéterminée sous Windows/Linux ; -1 = aucune barre.
function setProgress(value) {
  const window = getWindow();
  if (!window || window.isDestroyed()) return;
  const number = Number(value);
  // -1 conserve sa signification : retirer la barre. Toute autre valeur
  // invalide devient indéterminée (2) plutôt que d'être passée à Electron.
  const progress = !Number.isFinite(number)
    ? 2
    : number < 0
      ? -1
      : number > 1
        ? 2
        : Math.min(1, number);
  window.setProgressBar(progress);
}

function sendUpdateState() {
  const window = getWindow();
  if (window && !window.isDestroyed()) window.webContents.send('globalshare:update-state', state);
}

// ---------------------------------------------------------------------------
// Installation des paquets Linux (rpm/deb). Un AppImage et Windows s'installent
// seuls via electron-updater, sans élévation.
// ---------------------------------------------------------------------------
function linuxPackageType() {
  if (process.platform !== 'linux' || process.env.APPIMAGE) return null;
  try {
    const type = fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim();
    return type === 'rpm' || type === 'deb' ? type : null;
  } catch {
    return null;
  }
}

function hasCommand(command) {
  return (process.env.PATH || '').split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const _dnfNoGpgFlagCache = new Map();
function dnfNoGpgFlag(command) {
  if (_dnfNoGpgFlagCache.has(command)) return _dnfNoGpgFlagCache.get(command);
  let flag = '--nogpgcheck';
  try {
    const r = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 3000 });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    flag = /\bdnf5\b/i.test(out) ? '--no-gpgchecks' : '--nogpgcheck';
  } catch {
    flag = hasCommand('dnf5') ? '--no-gpgchecks' : '--nogpgcheck';
  }
  _dnfNoGpgFlagCache.set(command, flag);
  return flag;
}

function installCommand(type, installer) {
  if (type === 'deb') return ['dpkg', ['-i', installer]];
  if (hasCommand('dnf')) return ['dnf', ['install', '-y', '--setopt=localpkg_gpgcheck=0', dnfNoGpgFlag('dnf'), installer]];
  if (hasCommand('yum')) return ['yum', ['install', '-y', '--setopt=localpkg_gpgcheck=0', dnfNoGpgFlag('yum'), installer]];
  return ['rpm', ['-Uvh', '--replacepkgs', '--replacefiles', '--nodeps', installer]];
}

/**
 * Repli PackageKit. `--allow-untrusted` est nécessaire pour un paquet local :
 * PackageKit peut le classer « need-untrusted » même signé avec la clé
 * importée. Ce chemin ne sert que si pkexec est inutilisable ; sinon
 * pkexec + dnf --no-gpgchecks est plus direct et ne dépend pas de cette politique.
 */
function pkconCommand(installer) {
  if (!hasCommand('pkcon')) return null;
  return ['pkcon', ['--allow-untrusted', 'install-local', '-y', installer]];
}

function elevatedCommand([command, args]) {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return [command, args];
  if (!hasCommand('pkexec')) return null;
  // pkexec réinitialise l'environnement : la session graphique (DISPLAY,
  // XAUTHORITY, DBUS, XDG_RUNTIME_DIR) doit être retransmise explicitement,
  // sinon aucun agent polkit ne peut afficher la boîte de mot de passe sur
  // Fedora/GNOME Wayland et la commande échoue avec « requires root ».
  const passthrough = [
    'DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY', 'XDG_CURRENT_DESKTOP',
  ]
    .filter((key) => Boolean(process.env[key]))
    .map((key) => `${key}=${process.env[key]}`);
  // `env` est résolu par pkexec dans un environnement sain ; les arguments du
  // gestionnaire de paquets restent dépliés (dnf refuse un tableau imbriqué).
  return ['pkexec', ['env', ...passthrough, command, ...args]];
}

function isElevationUnavailable(output) {
  const lower = String(output || '').toLowerCase();
  return lower.includes('must be setuid root') || lower.includes('requires root')
    || lower.includes('polkit 127') || lower.includes('no authentication agent')
    || lower.includes('no session for cookie');
}

/** Traduit les erreurs pkexec/pkcon/polkit en message actionnable. */
function friendlyInstallError(output, type) {
  const text = String(output || '');
  const lower = text.toLowerCase();
  // PackageKit reclasse un RPM local en « need-untrusted » même quand il est
  // signé et que la clé est importée. Ce n'est pas un mot de passe invalide.
  if (lower.includes('need-untrusted') || lower.includes('package-install-untrusted')) {
    return 'PackageKit considère ce paquet local comme non fiable malgré sa signature. '
      + 'Utilisez « Ouvrir le paquet », « Copier dans Fichiers », ou installez-le avec '
      + '« sudo dnf install --no-gpgchecks <fichier.rpm> ».';
  }
  if (lower.includes('no authentication agent') || lower.includes('authentication agent')) {
    return 'Aucun agent polkit graphique actif dans cette session (Fedora/Nobara/terminal). '
      + 'Activez ou redémarrez l’agent (gnome-shell, polkit-kde-agent-1), ou utilisez « Ouvrir le paquet ».';
  }
  if (lower.includes('no session for cookie') || lower.includes('reactivation')) {
    return 'Session polkit introuvable (polkit ≥ 127). Redémarrez l’agent polkit ou votre session.';
  }
  if (lower.includes('must be setuid root') || lower.includes('requires root')
      || lower.includes('polkit 127') || lower.includes('pkexec')) {
    return 'pkexec ne peut pas élever les privilèges sur ce système (polkit ≥ 127 ou durcissement). '
      + 'Utilisez « Ouvrir le paquet » ou « sudo dnf install --no-gpgchecks <fichier.rpm> ».';
  }
  if (lower.includes('not authorized') || lower.includes('not authorised')
      || lower.includes('authentication') || lower.includes('dismissed')
      || lower.includes('cancelled') || lower.includes('annul')) {
    return 'Authentification administrateur refusée ou annulée. '
      + 'Réessayez, ou utilisez « Ouvrir le paquet » / « Copier dans Fichiers » / '
      + '« sudo dnf install --no-gpgchecks <fichier.rpm> ».';
  }
  if (lower.includes('gpg') || lower.includes('signature') || lower.includes('key')) {
    return 'Le paquet n’a pas pu être vérifié (clé GPG). Utilisez « Ouvrir le paquet » '
      + 'pour l’installer depuis le gestionnaire de fichiers.';
  }
  if (lower.includes('locked') || lower.includes('en cours')) {
    return 'Le gestionnaire de paquets est occupé (dnf/apt verrouillé). '
      + 'Réessayez dans quelques instants ou ouvrez le paquet manuellement.';
  }
  return (text || `Le gestionnaire ${type === 'deb' ? 'dpkg' : 'rpm/dnf'} a refusé l’installation.`).slice(-1500);
}

/** Ouvre le paquet téléchargé dans le gestionnaire de fichiers du système.
 *  C'est la voie de secours quand pkexec/polkit ne peut pas demander le mot de
 *  passe : GNOME Software / Discover gèrent eux-mêmes l'élévation. */
async function openInstaller() {
  if (!installerPath || !fs.existsSync(installerPath)) {
    return 'Le paquet téléchargé est introuvable. Relancez le téléchargement.';
  }
  const error = await shell.openPath(installerPath);
  if (!error) return '';
  const dirError = await shell.openPath(path.dirname(installerPath));
  if (dirError) return `Impossible d'ouvrir le paquet : ${error}`;
  return "Dossier des téléchargements ouvert : lancez l'installation depuis le gestionnaire de fichiers.";
}

/** Copie le paquet téléchargé vers Téléchargements/GlobalShare et ouvre le
 *  dossier : alternative à « Ouvrir le paquet » quand le système refuse
 *  l'ouverture dans le gestionnaire de fichiers. */
function safeFileName(name) {
  if (typeof name !== 'string' || name.trim() === '') return 'update.pkg';
  return name.replace(/[\/\\:*?"<>|\r\n]+/g, '_').slice(0, 200) || 'update.pkg';
}

function freeFileName(dir, base) {
  const seen = new Set(
    (() => {
      try { return fs.readdirSync(dir); } catch { return []; }
    })()
  );
  if (!seen.has(base)) return base;
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : '';
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 1; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!seen.has(candidate)) return candidate;
  }
}

async function revealInstaller() {
  const dir = path.join(app.getPath('downloads'), 'GlobalShare');
  if (!installerPath || !fs.existsSync(installerPath)) {
    return 'Le paquet téléchargé est introuvable. Relancez le téléchargement.';
  }
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const target = path.join(dir, freeFileName(dir, safeFileName(path.basename(installerPath))));
    await fs.promises.copyFile(installerPath, target);
    shell.showItemInFolder(target);
    return '';
  } catch (error) {
    return `Impossible de copier le paquet vers les Téléchargements : ${error.message}`;
  }
}

function runCommand([command, args]) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // 5 minutes : sur un réseau souvent lent, dnf télécharge dans le cache
    // avant d'installer ; si polkit ne répond pas, on ne doit pas rester
    // bloqué « installation en cours » pour l'utilisateur.
    const timer = setTimeout(() => {
      finish({
        ok: false,
        output: output + '\n[TIMEOUT] Le gestionnaire de paquets n’a pas répondu en 5 minutes '
          + '(mot de passe bloquant ? utilisez « Ouvrir le paquet »).',
      });
      child.kill('SIGKILL');
    }, 5 * 60_000);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const collect = (chunk) => {
      output = (output + String(chunk)).slice(-4000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => finish({ ok: false, output: error.message }));
    child.on('close', (code) => {
      const text = output.trim();
      if (code !== 0) {
        console.warn(`[GlobalShare] ${command} a échoué (code ${code}) : ${text.slice(-1500)}`);
      }
      finish({ ok: code === 0, output: text });
    });
  });
}

// ---------------------------------------------------------------------------
// Actions exposées à l'interface
// ---------------------------------------------------------------------------
function checkForUpdates(options = {}) {
  const manual = Boolean(options.manual);

  if (manual) {
    dismissedVersion = null;
    // La vérification depuis le menu doit rendre l'encart visible dans l'app,
    // y compris en développement où l'on affiche pourquoi elle est désactivée.
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('globalshare:update-open');
  }
  if (!app.isPackaged) {
    publish({
      status: 'unsupported',
      message: 'Les mises à jour ne sont vérifiées que dans la version installée.',
    });
    return Promise.resolve(state);
  }
  if (checking) return Promise.resolve(state);

  checking = true;
  manualCheck = manual;
  publish({
    status: 'checking',
    message: '',
    percent: 0,
    transferred: 0,
    total: 0,
    bytesPerSecond: 0,
    // Notes de la version précédemment proposée : elles ne valent plus rien
    // pour la nouvelle vérification.
    releaseNotes: '',
  });

  // 1) Mise à jour rapide : manifeste du bundle web (~1 Ko). S'il annonce une
  // version compatible avec la coquille installée (nativeVersion identique),
  // inutile de consulter electron-updater : on proposera le zip web, pas le
  // paquet complet.
  return webUpdates
    .check()
    .catch(() => null)
    .then((info) => {
      if (info && info.available) {
        if (info.version === dismissedVersion) return state;
        pendingWeb = info;
        manualCheck = false;
        publish({
          status: 'available',
          version: info.version,
          mode: 'web',
          total: info.size || 0,
          message: `Version ${info.version} disponible — mise à jour rapide (${app.getVersion()} installée).`,
          releaseNotes: typeof info.notes === 'string' ? info.notes : '',
          percent: 0,
          transferred: 0,
          bytesPerSecond: 0,
        });
        return state;
      }
      pendingWeb = null;
      // 2) Paquet complet : electron-updater (deltas blockmap natifs pour
      // NSIS/AppImage). Un échec réseau silencieux garde le comportement
      // historique ci-dessous.
      return autoUpdater
        .checkForUpdates()
        .catch((error) => {
          // En arrière-plan, un réseau indisponible ne doit pas afficher d'erreur.
          publish({
            status: manual ? 'error' : state.status === 'checking' ? 'idle' : state.status,
            message: manual ? errorText(error, 'La vérification a échoué.') : '',
            percent: 0,
          });
        });
    })
    .finally(() => {
      checking = false;
    });
}

async function downloadUpdate() {
  if (downloading || installing || !app.isPackaged) return state;
  if (pendingWeb) return downloadWebUpdate(pendingWeb);

  downloading = true;
  dismissedVersion = null;
  publish({
    status: 'downloading',
    message: 'Téléchargement de la mise à jour…',
    percent: 0,
    transferred: 0,
    total: 0,
    bytesPerSecond: 0,
  });
  setProgress(0);

  try {
    const files = await autoUpdater.downloadUpdate();
    installerPath = Array.isArray(files) && files.length ? files[0] : typeof files === 'string' ? files : null;
    // L'événement update-downloaded publie normalement cet état ; ce garde-fou
    // couvre les versions d'electron-updater qui ne l'émettent pas.
    if (state.status === 'downloading') {
      setProgress(-1);
      publish({ status: 'downloaded', percent: 100, message: 'Mise à jour téléchargée.' });
    }
  } catch (error) {
    setProgress(-1);
    publish({
      status: 'error',
      message: errorText(error, 'Le téléchargement de la mise à jour a échoué.'),
      percent: 0,
    });
  } finally {
    downloading = false;
  }
  return state;
}

// Téléchargement du bundle web : quelques mégaoctets, vérification SHA-256 du
// manifeste, extraction locale. Aucun paquet système impliqué : l'application
// s'appuiera sur les fichiers extraits au prochain démarrage.
function downloadWebUpdate(info) {
  downloading = true;
  dismissedVersion = null;
  publish({
    status: 'downloading',
    version: info.version,
    mode: 'web',
    message: 'Téléchargement de la mise à jour…',
    percent: 0,
    transferred: 0,
    total: info.size || 0,
    bytesPerSecond: 0,
  });
  setProgress(0);

  let lastTime = Date.now();
  let lastBytes = 0;
  return webUpdates
    .download(info, (percent, transferred, total) => {
      const now = Date.now();
      const speed = now - lastTime >= 200 ? Math.round(((transferred - lastBytes) * 1000) / Math.max(1, now - lastTime)) : state.bytesPerSecond;
      if (now - lastTime >= 200) {
        lastTime = now;
        lastBytes = transferred;
      }
      publish({
        status: 'downloading',
        version: info.version,
        mode: 'web',
        percent,
        transferred,
        total,
        bytesPerSecond: speed,
        message: 'Téléchargement de la mise à jour…',
      });
      setProgress(Math.min(1, percent / 100));
    })
    .then(() => {
      downloading = false;
      setProgress(-1);
      publish({
        status: 'downloaded',
        version: info.version,
        mode: 'web',
        percent: 100,
        message: `${info.version} est prête à installer (sans redémarrage complet).`,
      });
    })
    .catch((error) => {
      downloading = false;
      pendingWeb = null;
      setProgress(-1);
      publish({
        status: 'error',
        mode: 'web',
        message: errorText(error, 'Le téléchargement de la mise à jour a échoué.'),
        percent: 0,
      });
    })
    .then(() => state);
}

async function installUpdate() {
  if (installing || downloading || state.status !== 'downloaded') return state;

  if (pendingWeb) {
    installing = true;
    publish({ status: 'installing', mode: 'web', message: 'Application de la mise à jour…', percent: 0 });
    try {
      const dir = webUpdates.apply(pendingWeb.version, pendingWeb.nativeVersion || 0);
      const version = pendingWeb.version;
      pendingWeb = null;
      dismissedVersion = null;
      publish({
        status: 'up-to-date',
        version,
        mode: 'web',
        percent: 0,
        message: `GlobalShare ${version} est appliquée.`,
      });
      // Rechargement de l'interface sur le nouveau bundle ; la coquille
      // (electron, paquet système) reste celle installée.
      if (applyWebRoot) applyWebRoot(dir);
    } catch (error) {
      pendingWeb = null;
      publish({
        status: 'error',
        mode: 'web',
        message: errorText(error, "L'application de la mise à jour a échoué."),
        percent: 0,
      });
    } finally {
      installing = false;
    }
    return state;
  }

  const type = linuxPackageType();
  if (!type) {
    // AppImage / Windows : aucune élévation nécessaire.
    installing = true;
    publish({ status: 'installing', message: 'Redémarrage et installation…' });
    setImmediate(() => autoUpdater.quitAndInstall());
    return state;
  }

  if (!installerPath || !fs.existsSync(installerPath)) {
    publish({ status: 'error', installerPath: null, message: 'Le paquet téléchargé est introuvable. Relancez le téléchargement.' });
    return state;
  }
  // pkexec + dnf --no-gpgchecks d'abord : chemin éprouvé sur Fedora/GNOME, et
  // indépendant de la politique « only_trusted » de PackageKit qui reclasse
  // les RPM locaux en need-untrusted. pkcon reste un repli quand pkexec est
  // structurellement inutilisable (polkit ≥ 127 / non setuid / agent absent).
  const elevated = elevatedCommand(installCommand(type, installerPath));
  const fallback = pkconCommand(installerPath);
  const command = elevated || fallback;
  if (!command) {
    publish({
      status: 'error',
      installerPath,
      message: 'Aucun moyen d’installer le paquet depuis l’application : pkexec et pkcon sont '
        + 'introuvables. Ouvrez le paquet depuis le gestionnaire de fichiers (voir « Ouvrir le paquet »).',
    });
    return state;
  }

  installing = true;
  publish({
    status: 'installing',
    message: elevated ? 'Installation en cours…' : 'Installation via PackageKit…',
    percent: 0,
  });
  // Valeur > 1 : barre indéterminée (pkexec/pkcon nous ne disent rien).
  setProgress(2);
  let result = await runCommand(command);
  // Repli uniquement si pkexec est structurellement indisponible, pas après
  // une annulation/refus explicite de l'utilisateur.
  if (!result.ok && elevated && fallback && isElevationUnavailable(result.output)) {
    publish({
      status: 'installing',
      message: 'pkexec indisponible, tentative via PackageKit…',
      percent: 0,
    });
    result = await runCommand(fallback);
  }
  installing = false;
  setProgress(-1);

  if (!result.ok) {
    publish({
      status: 'error',
      installerPath,
      message: friendlyInstallError(result.output, type),
    });
    return state;
  }

  app.relaunch();
  app.exit(0);
  return state;
}

function dismissUpdate() {
  if (state.status === 'available' || state.status === 'downloaded') {
    dismissedVersion = state.version;
  }
  publish({ status: 'idle', message: '', percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 });
  return state;
}

function registerIpc() {
  ipcMain.handle('globalshare:update-state', () => publish({}));
  ipcMain.handle('globalshare:update-check', () => checkForUpdates({ manual: true }));
  ipcMain.handle('globalshare:update-download', () => downloadUpdate());
  ipcMain.handle('globalshare:update-install', () => installUpdate());
  ipcMain.handle('globalshare:update-dismiss', () => dismissUpdate());
  ipcMain.handle('globalshare:update-open-installer', () => openInstaller());
  ipcMain.handle('globalshare:update-reveal-installer', () => revealInstaller());
}
registerIpc();

function initAutoUpdater(resolveWindow, options = {}) {
  getWindow = resolveWindow;
  applyWebRoot = typeof options.applyWebRoot === 'function' ? options.applyWebRoot : null;
  if (!app.isPackaged) return;

  // Le téléchargement et l'installation sont déclenchés depuis l'interface.
  autoUpdater.autoDownload = false;
  // Sur rpm/deb, l'installation à la fermeture gèlerait sur le mot de passe :
  // c'est installUpdate() qui s'en charge avec un processus non bloquant.
  autoUpdater.autoInstallOnAppQuit = linuxPackageType() === null;
  autoUpdater.allowPrerelease = false;

  autoUpdater.on('update-available', (info) => {
    const availableVersion = versionOf(info);
    manualCheck = false;
    // Un bundle web déjà appliqué fait foi : la coquille installée est plus
    // ancienne que la version qui tourne, electron-updater ne doit pas la
    // proposer de nouveau.
    const applied = webUpdates.appliedVersion();
    if (applied && webUpdates.compareVersions(availableVersion, applied) <= 0) {
      publish({
        status: 'up-to-date',
        version: applied,
        message: `GlobalShare est à jour (version ${webUpdates.effectiveVersion()}).`,
        percent: 0,
      });
      return;
    }
    if (availableVersion === dismissedVersion) return;
    publish({
      status: 'available',
      version: availableVersion,
      message: `Version ${availableVersion} disponible (${app.getVersion()} installée).`,
      releaseNotes: releaseNotesText(info),
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
    });
  });

  autoUpdater.on('update-not-available', () => {
    manualCheck = false;
    publish({
      status: 'up-to-date',
      message: `GlobalShare est à jour (version ${app.getVersion()}).`,
      percent: 0,
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    const info = progress && typeof progress === 'object' ? progress : {};
    publish({
      status: 'downloading',
      percent: info.percent,
      transferred: info.transferred,
      total: info.total,
      bytesPerSecond: info.bytesPerSecond,
      message: 'Téléchargement de la mise à jour…',
    });
    // Une progression absente/invalide affiche une barre indéterminée plutôt
    // qu'un 0 % trompeur : le téléchargement continue, on ne sait juste pas où.
    const rawPercent = Number(info.percent);
    setProgress(Number.isFinite(rawPercent) ? percent(rawPercent) / 100 : 2);
  });

  autoUpdater.on('update-downloaded', (info) => {
    downloading = false;
    setProgress(-1);
    publish({
      status: 'downloaded',
      version: versionOf(info),
      percent: 100,
      message: `${versionOf(info)} est prête à installer.`,
    });
  });

  autoUpdater.on('error', (error) => {
    // Une vérification périodique échoue en silence ; dès que l'utilisateur est
    // impliqué (vérification manuelle, téléchargement, installation), on affiche.
    const visible = manualCheck || downloading || installing;
    downloading = false;
    installing = false;
    manualCheck = false;
    setProgress(-1);
    publish({
      status: visible ? 'error' : state.status === 'checking' ? 'idle' : state.status,
      message: visible ? errorText(error, 'La mise à jour a échoué.') : '',
      percent: 0,
    });
  });

  // Vérification au démarrage, puis toutes les six heures.
  setTimeout(() => checkForUpdates(), FIRST_CHECK_DELAY_MS);
  setInterval(() => checkForUpdates(), CHECK_INTERVAL_MS).unref?.();
}

module.exports = { checkForUpdates, initAutoUpdater, sendUpdateState };
