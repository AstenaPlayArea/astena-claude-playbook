// old-copies.mjs - removes the agents, commands and skills an older Playbook copied into the
// user's Claude folder, now that the `ifacto` plugin brings them.
//
// Why: the Playbook extension and Amelia's gateway used to copy claudefiles/ into ~/.claude. Next to
// the plugin every iFacto agent, command and skill then shows twice, and the copy goes stale. This
// ships with the plugin, so it also reaches a developer who no longer opens VS Code.
//
// Usage:
//   node old-copies.mjs hook             SessionStart hook (hooks/hooks.json): clean, report once
//   node old-copies.mjs clean            the same cleanup, prints the result as JSON (the extension)
//   node old-copies.mjs provided <dir>   prints which items of a claudefiles/ tree the plugin already
//                                        brings unchanged, as JSON (the extension)
//
// What goes, and only that:
//   - the plugin is installed for the whole user (scope managed or user) in the Claude folder of this
//     session: $CLAUDE_CONFIG_DIR, or ~/.claude. No other folder is touched: a Claude folder without
//     the plugin would lose its only copy;
//   - the plugin brings a replacement with the same name;
//   - the content of every file is a version this repository once shipped (hooks/old-copies.json,
//     SHA-256 per path, made from the git history by scripts/publish-claude-marketplace.mjs). CRLF and
//     a BOM do not count. A file somebody changed, and an override from another company's Playbook
//     repo, has another hash and stays;
//   - nothing that stays refers to it by path (a changed command that starts a copied script).
// Symlinks are never followed and never removed: Dozer shares ~/.claude/{agents,commands,skills} that
// way. No manifest (a checkout instead of the published copy): nothing is removed.
//
// It runs on every start, because an older extension can put the copies back, and prints nothing when
// there is nothing to say. It must never block a session or show an error: every failure is swallowed
// and what could not be removed is tried again the next time. hooks.json starts it in the shell form
// that always-on.mjs explains. Without Node.js it does not run; the extension covers that group.
//
// Plain Node, no dependencies.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'ifacto@ifacto-playbook';
export const KINDS = ['agents', 'commands', 'skills'];
/** Written into a skill folder by the extension and the gateway, or by the operating system. */
const NOT_CONTENT = new Set(['.ifacto-managed', '.ds_store', 'thumbs.db', 'desktop.ini']);

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = join(HERE, '..');

/** SHA-256 of a text file without what git, an editor or a copy step may change: line ends and BOM. */
export function contentHash(bytes) {
    const text = Buffer.from(bytes).toString('latin1').replace(/^\u00ef\u00bb\u00bf/, '').replace(/\r\n/g, '\n');
    return createHash('sha256').update(text, 'latin1').digest('hex');
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const isPlain = (path, kind) => { const s = lstatSync(path); return kind === 'dir' ? s.isDirectory() : s.isFile(); };

/** Manifest key: "agents/ifacto.alcoder.md". Lower case: the file systems of Windows and macOS are. */
const keyOf = (...parts) => parts.join('/').toLowerCase();

/** Path -> set of known hashes, or null without a manifest. */
export function loadManifest(pluginRoot = PLUGIN_ROOT) {
    const file = join(pluginRoot, 'hooks', 'old-copies.json');
    if (!existsSync(file)) { return null; }
    return new Map(Object.entries(readJson(file).files).map(([path, hashes]) => [path, new Set(hashes)]));
}

/** The items ("agents/x.md", "skills/y") a claudefiles/ tree or a Claude folder holds. No symlinks. */
export function listItems(root) {
    const items = [];
    const realRoot = realpathSync(root);
    for (const kind of KINDS) {
        const dir = join(root, kind);
        // A symlinked agents/, commands/ or skills/ belongs to another folder.
        if (!existsSync(dir) || realpathSync(dir) !== join(realRoot, kind)) { continue; }
        for (const name of readdirSync(dir)) {
            if (NOT_CONTENT.has(name.toLowerCase())) { continue; }
            if (isPlain(join(dir, name), kind === 'skills' ? 'dir' : 'file')) { items.push({ kind, name, key: keyOf(kind, name), path: join(dir, name) }); }
        }
    }
    return items;
}

/** Every entry below a folder, relative with "/": files, and links as { link: true }. */
function walk(dir, prefix = '') {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const rel = prefix + e.name;
        if (e.isDirectory()) { return walk(join(dir, e.name), `${rel}/`); }
        return [{ rel, link: !e.isFile() }];
    });
}

/** The files of one item, relative to the item ("" for an agent or a command). */
const filesOf = (item) => (item.kind === 'skills' ? walk(item.path) : [{ rel: '', link: false }]);
const isContent = ({ rel }) => !NOT_CONTENT.has(rel.split('/').pop().toLowerCase());

/** True when every file of the item is a version this repository once shipped at that path. */
export function isShipped(item, manifest) {
    const files = filesOf(item);
    if (files.some((f) => f.link)) { return false; }
    const content = files.filter(isContent);
    return content.length > 0 && content.every(({ rel }) => {
        const known = manifest.get(rel ? keyOf(item.kind, item.name, rel) : item.key);
        return Boolean(known) && known.has(contentHash(readFileSync(join(item.path, rel))));
    });
}

/** The names the plugin brings; skills were renamed from "<name>" to "iFacto.<name>" in 2026-07. */
function replacements(pluginRoot) {
    const names = new Set(listItems(pluginRoot)
        .filter((i) => i.kind !== 'skills' || existsSync(join(i.path, 'SKILL.md')))
        .map((i) => i.key));
    return (item) => names.has(item.key) || (item.kind === 'skills' && names.has(keyOf('skills', `ifacto.${item.name}`)));
}

/** True when the plugin is installed for the whole user in this Claude folder, not for one project. */
export function installedForUser(configDir, env = process.env) {
    const root = env.CLAUDE_CODE_PLUGIN_CACHE_DIR || join(configDir, 'plugins');
    const installs = readJson(join(root, 'installed_plugins.json')).plugins?.[PLUGIN_ID] ?? [];
    if (!installs.some((i) => i.scope === 'managed' || i.scope === 'user')) { return false; }
    const settings = join(configDir, 'settings.json');
    return !existsSync(settings) || readJson(settings).enabledPlugins?.[PLUGIN_ID] !== false;
}

const TEXT = /\.(md|mjs|cjs|js|ts|json|jsonc|sh|ps1|psm1|cmd|bat|py|txt|ya?ml)$/i;
const MAX_TEXT = 1_000_000;

/** Every text file below a path, through a symlink at the top (a linked personal skill) but no deeper. */
function textFiles(path) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile()) { return TEXT.test(path) && stat.size <= MAX_TEXT ? [path] : []; }
    if (!stat?.isDirectory()) { return []; }
    return readdirSync(path, { withFileTypes: true })
        .filter((e) => !e.isSymbolicLink() && e.name !== 'node_modules' && e.name !== '.git')
        .flatMap((e) => textFiles(join(path, e.name)));
}

/** The text of everything in the Claude folder that stays, to see what it uses by path. */
function stayingText(configDir, remove) {
    const gone = new Set(remove.map((item) => item.path));
    const files = KINDS.map((kind) => join(configDir, kind)).filter((dir) => existsSync(dir))
        .flatMap((dir) => readdirSync(dir).map((name) => join(dir, name)))
        .filter((path) => !gone.has(path)).flatMap(textFiles);
    const texts = [...files, ...textFiles(join(configDir, 'CLAUDE.md'))].map((f) => readFileSync(f, 'latin1'));
    const settings = join(configDir, 'settings.json');
    // A hook or a status line can start a copied script; an old allow rule for one uses nothing.
    if (existsSync(settings)) { texts.push(JSON.stringify({ ...readJson(settings), permissions: undefined })); }
    return texts.join('\n').replace(/\\+/g, '/').toLowerCase();
}

/** What a Claude folder holds: copies that can go, and same-named items that stay. */
export function plan(configDir, { pluginRoot = PLUGIN_ROOT, manifest = loadManifest(pluginRoot) } = {}) {
    if (!manifest) { return { remove: [], changed: [], inUse: [] }; }
    const replaced = replacements(pluginRoot);
    const items = listItems(configDir);
    const same = items.filter(replaced);
    let remove = same.filter((item) => isShipped(item, manifest));
    const changed = same.filter((item) => !remove.includes(item));
    // A copy that something else starts by path stays; that copy can in turn use another one.
    for (let before = -1; remove.length && before !== remove.length;) {
        before = remove.length;
        const text = stayingText(configDir, remove);
        remove = remove.filter((item) => !text.includes(`/${item.key}${item.kind === 'skills' ? '/' : ''}`));
    }
    return { remove, changed, inUse: same.filter((item) => !remove.includes(item) && !changed.includes(item)) };
}

/**
 * Removes one item file by file, never recursively: a file that appears meanwhile survives. SKILL.md
 * goes first, so a half-removed skill no longer shows; the rest still matches and goes next time.
 */
function removeItem(item) {
    if (item.kind !== 'skills') { unlinkSync(item.path); return; }
    const files = walk(item.path).map((f) => f.rel).sort((a, b) => (b === 'SKILL.md') - (a === 'SKILL.md'));
    for (const rel of files) { unlinkSync(join(item.path, rel)); }
    const removeEmpty = (dir) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory()) { removeEmpty(join(dir, e.name)); } }
        rmdirSync(dir);
    };
    removeEmpty(item.path);
}

export const claudeDir = (env = process.env) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');

/** The whole cleanup. Never throws for one item; a missing or broken registration removes nothing. */
export function clean({ configDir = claudeDir(), pluginRoot = PLUGIN_ROOT, env = process.env } = {}) {
    const result = { installed: false, removed: [], changed: [], inUse: [], failed: [] };
    try { result.installed = installedForUser(configDir, env); } catch { /* no registration: not installed */ }
    if (!result.installed) { return result; }
    const { remove, changed, inUse } = plan(configDir, { pluginRoot });
    const label = (item) => `${item.kind}/${item.name}`;
    result.changed = changed.map(label);
    result.inUse = inUse.map(label);
    for (const item of remove) {
        try { removeItem(item); result.removed.push(label(item)); } catch {
            // Gone already means another session that started at the same time removed it.
            if (existsSync(item.path)) { result.failed.push(label(item)); }
        }
    }
    return result;
}

/** The items of a claudefiles/ tree the plugin brings in a version it knows: no need to copy them. */
export function provided(tree, { pluginRoot = PLUGIN_ROOT } = {}) {
    const manifest = loadManifest(pluginRoot);
    if (!manifest) { return []; }
    const replaced = replacements(pluginRoot);
    return listItems(tree).filter((item) => replaced(item) && isShipped(item, manifest)).map((i) => `${i.kind}/${i.name}`);
}

/** One line for the developer, or null when there is nothing new to say since the last report. */
export function report(result, stateFile) {
    const kept = [...result.changed, ...result.inUse].sort();
    let last = null;
    try { last = readJson(stateFile); } catch { /* first run */ }
    const keptChanged = JSON.stringify(kept) !== JSON.stringify(last?.kept ?? []);
    if (!keptChanged && !result.removed.length) { return null; }
    try {
        mkdirSync(dirname(stateFile), { recursive: true });
        writeFileSync(stateFile, `${JSON.stringify({
            kept,
            removedAt: result.removed.length ? new Date().toISOString() : last?.removedAt,
            removed: result.removed.length ? result.removed : last?.removed,
        }, null, 2)}\n`);
    } catch { return null; } // Without a memory it would say the same thing on every start.
    const lines = [];
    // Once: when an older extension keeps putting the copies back, they go without a word.
    if (result.removed.length && !last?.removedAt) {
        lines.push(`iFacto Playbook: removed ${result.removed.length} old copies of agents, commands and skills from your Claude folder. The ifacto plugin brings them now: type /ifacto:iFacto.SDD instead of /iFacto.SDD.`);
    }
    if (keptChanged && kept.length) {
        lines.push(`iFacto Playbook: these stay in your Claude folder next to the plugin version, because they were changed or something you changed uses them: ${kept.join(', ')}. Delete them yourself if you do not need them.`);
    }
    return lines.length ? lines.join('\n') : null;
}

/** JSON with every non-ASCII character as a \uXXXX escape, like always-on.mjs. */
const asciiJson = (value) => JSON.stringify(value).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function main(argv, env = process.env) {
    const [mode, arg] = argv;
    if (mode === 'provided') { return arg ? { provided: provided(arg) } : null; }
    if (mode === 'clean') { return clean({ configDir: claudeDir(env), env }); }
    if (mode !== 'hook') { return null; }
    const configDir = claudeDir(env);
    const result = clean({ configDir, env });
    if (!result.installed) { return null; }
    const message = report(result, join(env.CLAUDE_PLUGIN_DATA || join(configDir, 'plugins', 'data', 'ifacto-ifacto-playbook'), 'old-copies.json'));
    if (!message && !result.removed.length) { return null; }
    return {
        ...(message ? { systemMessage: message } : {}),
        // The skills were listed before this hook ran: list them again, without the removed copies.
        ...(result.removed.length ? { hookSpecificOutput: { hookEventName: 'SessionStart', reloadSkills: true } } : {}),
    };
}

/** True when this file is the script node was started with (real paths, case-insensitive on Windows). */
function isMain() {
    try {
        const [a, b] = [process.argv[1], fileURLToPath(import.meta.url)].map((p) => realpathSync(p));
        return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    } catch {
        return false;
    }
}

if (isMain()) {
    try {
        const out = main(process.argv.slice(2));
        if (out) { process.stdout.write(asciiJson(out)); }
    } catch {
        // Never block or disturb a session over a cleanup.
    }
    process.exitCode = 0;
}
