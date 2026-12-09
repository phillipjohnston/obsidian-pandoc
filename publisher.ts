
/*
 * publisher.ts
 *
 * Orchestrates the publication pipeline:
 *   render → DOM transforms → string transforms → custom JS → write → git → update front matter
 *
 * Reads target repo and file path from the note's YAML front matter:
 *   repo: my-blog                 (relative to profile.gitReposBasePath)
 *   file: content/posts/x.md     (relative to repo root)
 *   needs-published-update: true  (cleared to false after publish)
 *   last-published-date: 20240101 (updated to today after publish)
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import * as YAML from 'yaml';
import { FileSystemAdapter, MarkdownView, Notice, TFile } from 'obsidian';

import PandocPlugin from './main';
import render from './renderer';
import { PublicationProfile } from './global';
import { TRANSFORM_REGISTRY, validateWordPressHTML } from './publication-transforms';

// ── Git helpers ───────────────────────────────────────────────────────────────

export function spawnGit(args: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const env = Object.assign({}, process.env, extraEnv);
        const proc = spawn('git', args, { cwd, env });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d: Buffer) => stdout += d.toString());
        proc.stderr.on('data', (d: Buffer) => stderr += d.toString());
        proc.on('close', code => {
            if (code === 0) {
                resolve({ stdout, stderr });
            } else {
                reject(new Error(`git ${args[0]} failed (exit ${code}): ${stderr}`));
            }
        });
        proc.on('error', reject);
    });
}

const SUBLIME_PATH = '/usr/local/bin/subl';

async function sublimeIsAvailable(): Promise<boolean> {
    try {
        await fs.promises.access(SUBLIME_PATH, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

// ── Front matter helpers ──────────────────────────────────────────────────────

function extractFrontMatterBlock(markdown: string): string {
    const trimmed = markdown.trimStart();
    if (!trimmed.startsWith('---')) return '';
    const rest = trimmed.slice(3);
    const end = rest.indexOf('\n---');
    if (end === -1) return '';
    return '---' + rest.slice(0, end + 4); // includes closing ---
}

function parseFrontMatter(markdown: string): Record<string, any> {
    const block = extractFrontMatterBlock(markdown);
    if (!block) return {};
    const inner = block.slice(3, block.lastIndexOf('---')).trim();
    try {
        return YAML.parse(inner) || {};
    } catch {
        return {};
    }
}

function updateFrontMatterFields(markdown: string, updates: Record<string, any>): string {
    let result = markdown;
    for (const [key, value] of Object.entries(updates)) {
        // Replace existing key: value or key: "value"
        const keyEscaped = key.replace(/[-]/g, '\\$&');
        const re = new RegExp(`(^|\\n)(${keyEscaped}):[ \\t]*[^\\n]*`, '');
        if (re.test(result)) {
            result = result.replace(re, `$1${key}: ${value}`);
        }
        // If key not found, don't add it — only update existing fields
    }
    return result;
}

// ── Custom transforms ─────────────────────────────────────────────────────────

async function loadCustomTransforms(vaultBasePath: string): Promise<Array<(html: string) => string>> {
    const customPath = path.join(vaultBasePath, '.obsidian', 'plugins', 'obsidian-pandoc', 'custom-transforms.js');
    try {
        await fs.promises.access(customPath, fs.constants.F_OK);
    } catch {
        return []; // file doesn't exist, silently skip
    }
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(customPath);
        return Object.values(mod).filter((v): v is (html: string) => string => typeof v === 'function');
    } catch (e) {
        console.warn('Pandoc plugin: failed to load custom-transforms.js:', e);
        return [];
    }
}

// ── Shared render + transform pipeline ───────────────────────────────────────

export type Warn = (message: string) => void;

const noticeWarn: Warn = msg => { new Notice(msg, 30000); };

async function renderAndTransform(
    plugin: PandocPlugin,
    inputFile: string,
    markdown: string,
    profile: PublicationProfile,
    warn: Warn = noticeWarn
): Promise<string> {
    // 1. Render to standalone HTML using the existing render pipeline
    const { html: standaloneHTML } = await render(plugin, markdown, inputFile, 'html');

    // 2. Extract body content from the standalone document
    const doc = new DOMParser().parseFromString(standaloneHTML, 'text/html');
    const bodyHTML = doc.body.innerHTML;

    // 3. Re-parse as a fragment for DOM transforms
    const container = document.createElement('div');
    container.innerHTML = bodyHTML;

    // Callout metadata (`> [!note|keep]`, `|sidenote`) only steers vault
    // tooling (`inv callouts.to-footnotes`); it has no meaning on the site.
    // Obsidian emits the attribute on every callout, empty or not.
    container.querySelectorAll('[data-callout-metadata]')
        .forEach(el => el.removeAttribute('data-callout-metadata'));

    // 4. Run enabled DOM transforms in registry order
    const enabledIds = new Set(profile.enabledTransforms);
    for (const transform of TRANSFORM_REGISTRY) {
        if (transform.phase !== 'dom') continue;
        if (!enabledIds.has(transform.id)) continue;
        try {
            transform.domFn!(container);
        } catch (e) {
            console.warn(`Pandoc plugin: DOM transform "${transform.id}" threw:`, e);
        }
    }

    // 5. Serialize back to string
    let html = container.innerHTML;

    // 6. Run enabled string transforms in registry order
    for (const transform of TRANSFORM_REGISTRY) {
        if (transform.phase !== 'string') continue;
        if (!enabledIds.has(transform.id)) continue;
        try {
            html = transform.stringFn!(html);
        } catch (e) {
            console.warn(`Pandoc plugin: string transform "${transform.id}" threw:`, e);
        }
    }

    // 7. Run custom JS transforms from vault plugin directory
    const customFns = await loadCustomTransforms(plugin.vaultBasePath());
    for (const fn of customFns) {
        try {
            html = fn(html);
        } catch (e) {
            console.warn('Pandoc plugin: custom transform threw:', e);
        }
    }

    // 8. Sanity-check WordPress output so problems surface before commit review
    if (enabledIds.has('convertWordPressBlocks')) {
        const warnings = validateWordPressHTML(html);
        if (warnings.length) {
            console.warn('Pandoc plugin: publication HTML warnings:\n' + warnings.join('\n'));
            warn(
                `Publish check found ${warnings.length} issue(s):\n• ` +
                warnings.slice(0, 5).join('\n• ') +
                (warnings.length > 5 ? `\n…and ${warnings.length - 5} more (see console)` : '')
            );
        }
    }

    // 9. `[^]` is the anchor placeholder for `inv callouts.to-footnotes`; if it
    // survives to publish, the callout wasn't converted and the page shows a
    // literal "[^]".
    const placeholderLines = findFootnotePlaceholders(markdown);
    if (placeholderLines.length) {
        const where = placeholderLines.slice(0, 5).join(', ') +
            (placeholderLines.length > 5 ? ', …' : '');
        console.warn(`Pandoc plugin: unconverted [^] placeholder(s) at line(s) ${placeholderLines.join(', ')}`);
        warn(
            `Note contains ${placeholderLines.length} unconverted [^] placeholder(s) (line ${where}).\n` +
            `Run \`inv callouts.to-footnotes\` before publishing.`
        );
    }

    // Leading/trailing whitespace is a rendering artifact, never content
    return html.trim();
}

/** 1-based line numbers of `[^]` outside fenced code and inline code spans. */
function findFootnotePlaceholders(markdown: string): number[] {
    const hits: number[] = [];
    let fence: string | null = null;
    markdown.split('\n').forEach((line, i) => {
        const m = line.match(/^\s*(`{3,}|~{3,})/);
        if (m) {
            if (fence === null) fence = m[1];
            else if (m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
            return;
        }
        if (fence !== null) return;
        if (line.replace(/(`+)[\s\S]*?\1/g, '').includes('[^]')) hits.push(i + 1);
    });
    return hits;
}

// ── Clipboard copy function ───────────────────────────────────────────────────

export async function copyNoteToClipboard(
    plugin: PandocPlugin,
    inputFile: string,
    markdown: string,
    profile: PublicationProfile
): Promise<void> {
    const html = await renderAndTransform(plugin, inputFile, markdown, profile);
    await navigator.clipboard.writeText(html);
}

// ── Source note access ────────────────────────────────────────────────────────

/**
 * Read a note's markdown without requiring it to be the active note. If the
 * note is open in an editor, save it first so unsaved edits are included and
 * the later front matter update works against what's on disk.
 */
export async function readNoteMarkdown(plugin: PandocPlugin, file: TFile): Promise<string> {
    for (const leaf of plugin.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        if (view instanceof MarkdownView && view.file === file) {
            await view.save();
        }
    }
    return plugin.app.vault.read(file);
}

function fullPath(plugin: PandocPlugin, file: TFile): string {
    return (plugin.app.vault.adapter as FileSystemAdapter).getFullPath(file.path);
}

// ── Target resolution and repo freshness ─────────────────────────────────────

interface PublishTarget {
    repoDir: string;
    filepath: string;   // relative to repoDir
}

async function resolveTarget(markdown: string, profile: PublicationProfile): Promise<PublishTarget> {
    const frontMatter = parseFrontMatter(markdown);
    const repository: string | undefined = frontMatter['repo'];
    const filepath: string | undefined = frontMatter['file'];

    if (!repository) throw new Error('Note front matter is missing "repo" field.');
    if (!filepath) throw new Error('Note front matter is missing "file" field.');

    const reposBase = profile.gitReposBasePath.replace(/^~/, os.homedir());
    const repoDir = path.join(reposBase, repository);
    try {
        await fs.promises.access(repoDir, fs.constants.F_OK);
    } catch {
        throw new Error(`Git repository directory not found: ${repoDir}`);
    }
    return { repoDir, filepath };
}

/**
 * A single-note publish skips the pull if this repo was pulled recently.
 * Skipping is safe: if upstream moved, the push is rejected or the next pull
 * refuses to merge over the staged change. Nothing is silently lost.
 */
const PULL_MAX_AGE_MS = 10 * 60 * 1000;
const lastPull = new Map<string, number>();

async function pullRepo(repoDir: string, maxAgeMs = 0): Promise<void> {
    const last = lastPull.get(repoDir);
    if (maxAgeMs > 0 && last !== undefined && Date.now() - last < maxAgeMs) return;
    await spawnGit(['pull'], repoDir);
    lastPull.set(repoDir, Date.now());
}

/** Render, write the output file (keeping the repo file's front matter), and `git add` it. */
async function writeAndStage(
    plugin: PandocPlugin,
    file: TFile,
    markdown: string,
    profile: PublicationProfile,
    target: PublishTarget,
    warn: Warn
): Promise<void> {
    const html = await renderAndTransform(plugin, fullPath(plugin, file), markdown, profile, warn);
    const outputFile = path.join(target.repoDir, target.filepath);

    // The repo file has its own metadata (ID, post_title, layout, etc.) that
    // must not be overwritten. Keep its front matter; replace only the body.
    let existingFrontMatterBlock = '';
    try {
        const existing = await fs.promises.readFile(outputFile, 'utf8');
        existingFrontMatterBlock = extractFrontMatterBlock(existing);
    } catch {
        // File doesn't exist yet — no existing front matter to preserve
    }

    const outputContent = existingFrontMatterBlock
        ? existingFrontMatterBlock + '\n' + html + '\n'
        : html + '\n';

    await fs.promises.mkdir(path.dirname(outputFile), { recursive: true });
    await fs.promises.writeFile(outputFile, outputContent, 'utf8');
    await spawnGit(['add', target.filepath], target.repoDir);
}

/** Commit (opens Sublime Text for review) and push. Returns false if Sublime is unavailable. */
async function commitAndPush(repoDir: string): Promise<boolean> {
    if (!await sublimeIsAvailable()) {
        new Notice(
            `Publish: changes staged in ${repoDir}, but Sublime Text was not found at ${SUBLIME_PATH}. ` +
            `Please commit manually.`,
            20000
        );
        return false;
    }
    await spawnGit(['commit', '-v'], repoDir, { GIT_EDITOR: `${SUBLIME_PATH} -w` });
    await spawnGit(['push'], repoDir);
    return true;
}

// ── Core publication function ─────────────────────────────────────────────────

export async function publishNote(
    plugin: PandocPlugin,
    file: TFile,
    profile: PublicationProfile,
    options: { stageOnly?: boolean } = {}
): Promise<void> {
    const markdown = await readNoteMarkdown(plugin, file);
    const target = await resolveTarget(markdown, profile);

    await pullRepo(target.repoDir, PULL_MAX_AGE_MS);
    await writeAndStage(plugin, file, markdown, profile, target, noticeWarn);

    // In stage-only mode, stop here: the commit (and push) is made by hand
    // later, usually batching several staged notes into one commit.
    if (!options.stageOnly && !await commitAndPush(target.repoDir)) return;

    await markSourcePublished(plugin, file);
}

// ── Batch publication ─────────────────────────────────────────────────────────

export interface BatchResult {
    staged: TFile[];
    published: TFile[];
    failures: Array<{ file: TFile; error: string }>;
    warnings: Array<{ file: TFile; message: string }>;
    repos: string[];
}

/**
 * Stage (or publish) many notes. Each target repo is pulled once up front,
 * then every note is rendered, written, and staged. In publish mode, each
 * repo gets a single commit (reviewed in Sublime) and push at the end.
 * A failing note is recorded and skipped; it doesn't stop the batch.
 */
export async function publishBatch(
    plugin: PandocPlugin,
    files: TFile[],
    profile: PublicationProfile,
    options: { stageOnly?: boolean; onProgress?: (msg: string) => void } = {}
): Promise<BatchResult> {
    const progress = options.onProgress ?? (() => {});
    const result: BatchResult = { staged: [], published: [], failures: [], warnings: [], repos: [] };
    const fail = (file: TFile, e: unknown) => {
        const error = e instanceof Error ? e.message : String(e);
        result.failures.push({ file, error });
        console.error(`Pandoc plugin: ${file.path}: ${error}`);
    };

    // Resolve targets and group by repo
    const groups = new Map<string, Array<{ file: TFile; markdown: string; target: PublishTarget }>>();
    for (const file of files) {
        try {
            const markdown = await readNoteMarkdown(plugin, file);
            const target = await resolveTarget(markdown, profile);
            if (!groups.has(target.repoDir)) groups.set(target.repoDir, []);
            groups.get(target.repoDir)!.push({ file, markdown, target });
        } catch (e) {
            fail(file, e);
        }
    }
    result.repos = [...groups.keys()];

    let done = 0;
    for (const [repoDir, items] of groups) {
        progress(`Pulling ${path.basename(repoDir)}…`);
        try {
            await pullRepo(repoDir);
        } catch (e) {
            items.forEach(item => fail(item.file, e));
            done += items.length;
            continue;
        }

        const stagedHere: TFile[] = [];
        for (const { file, markdown, target } of items) {
            progress(`${options.stageOnly ? 'Staging' : 'Preparing'} ${++done}/${files.length}: ${file.basename}`);
            try {
                await writeAndStage(plugin, file, markdown, profile, target,
                    message => {
                        result.warnings.push({ file, message });
                        console.warn(`Pandoc plugin: ${file.path}: ${message}`);
                    });
                stagedHere.push(file);
                result.staged.push(file);
            } catch (e) {
                fail(file, e);
            }
        }
        if (!stagedHere.length) continue;

        if (options.stageOnly) {
            for (const file of stagedHere) await markSourcePublished(plugin, file);
            continue;
        }

        progress(`Committing ${stagedHere.length} note(s) in ${path.basename(repoDir)}…`);
        try {
            if (await commitAndPush(repoDir)) {
                for (const file of stagedHere) await markSourcePublished(plugin, file);
                result.published.push(...stagedHere);
            }
        } catch (e) {
            // Notes stay staged; report the commit/push failure once per repo
            const error = e instanceof Error ? e.message : String(e);
            console.error(`Pandoc plugin: commit/push failed in ${repoDir}: ${error}`);
            new Notice(`Commit/push failed in ${path.basename(repoDir)}: ${error}`, 20000);
        }
    }
    return result;
}

async function markSourcePublished(plugin: PandocPlugin, file: TFile): Promise<void> {
    const today = new Date();
    const dateStr = today.getFullYear().toString()
        + String(today.getMonth() + 1).padStart(2, '0')
        + String(today.getDate()).padStart(2, '0');

    const update = (markdown: string) => updateFrontMatterFields(markdown, {
        'needs-published-update': false,
        'last-published-date': dateStr,
    });

    // Re-read at write time (vault.process is atomic) so a batch never writes
    // back a stale copy of a note that changed while it was running.
    const vault = plugin.app.vault as any;
    if (typeof vault.process === 'function') {
        await vault.process(file, update);
    } else {
        const markdown = await plugin.app.vault.read(file);
        const updated = update(markdown);
        if (updated !== markdown) await plugin.app.vault.modify(file, updated);
    }
}
