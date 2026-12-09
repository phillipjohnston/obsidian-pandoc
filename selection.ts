/*
 * selection.ts
 *
 * Chooses which notes a batch stage/publish applies to, and the small modals
 * used to pick a repo, project, or folder and to confirm a batch.
 *
 * A note is publishable if its front matter has `repo` and `file`.
 * A note is pending if it is publishable and `needs-published-update: true`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { App, FileSystemAdapter, FuzzySuggestModal, Modal, Setting, TFile, TFolder } from 'obsidian';

import { spawnGit } from './publisher';

export interface NoteFilter {
    pendingOnly?: boolean;
    repo?: string;
    project?: string;
    folder?: string;    // vault-relative; '' or '/' means the whole vault
}

function frontmatterOf(app: App, file: TFile): Record<string, any> | undefined {
    return app.metadataCache.getFileCache(file)?.frontmatter;
}

export function isPublishable(app: App, file: TFile): boolean {
    const fm = frontmatterOf(app, file);
    return !!fm && !!fm['repo'] && !!fm['file'];
}

function isPending(fm: Record<string, any> | undefined): boolean {
    const v = fm?.['needs-published-update'];
    return v === true || v === 'true';
}

/** `project` may be a scalar or list, and may hold wikilinks. */
function projectsOf(fm: Record<string, any> | undefined): string[] {
    const raw = fm?.['project'];
    const values = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
    return values
        .map(v => String(v ?? '').trim().replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0].trim())
        .filter(v => v.length > 0);
}

function inFolder(file: TFile, folder: string): boolean {
    const f = folder.replace(/^\/+|\/+$/g, '');
    return f === '' || file.path.startsWith(f + '/');
}

export function selectNotes(app: App, filter: NoteFilter): TFile[] {
    return app.vault.getMarkdownFiles()
        .filter(file => {
            const fm = frontmatterOf(app, file);
            if (!fm || !fm['repo'] || !fm['file']) return false;
            if (filter.pendingOnly && !isPending(fm)) return false;
            if (filter.repo !== undefined && fm['repo'] !== filter.repo) return false;
            if (filter.project !== undefined && !projectsOf(fm).includes(filter.project)) return false;
            if (filter.folder !== undefined && !inFolder(file, filter.folder)) return false;
            return true;
        })
        .sort((a, b) => a.path.localeCompare(b.path));
}

export type GroupKey = 'repo' | 'project' | 'folder';

/** Count notes per repo, project, or folder (each ancestor folder counts). */
export function tally(app: App, files: TFile[], key: GroupKey): Array<{ label: string; count: number }> {
    const counts = new Map<string, number>();
    const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
    for (const file of files) {
        const fm = frontmatterOf(app, file);
        if (key === 'repo') bump(String(fm?.['repo']));
        else if (key === 'project') projectsOf(fm).forEach(bump);
        else {
            const parts = file.path.split('/').slice(0, -1);
            for (let i = 1; i <= parts.length; i++) bump(parts.slice(0, i).join('/'));
        }
    }
    return [...counts.entries()]
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => a.label.localeCompare(b.label));
}

/** Publishable notes changed in the vault's git working tree (staged, unstaged, or untracked). */
export async function gitModifiedNotes(app: App): Promise<TFile[]> {
    const vaultBase = fs.realpathSync((app.vault.adapter as FileSystemAdapter).getBasePath());
    const { stdout: top } = await spawnGit(['rev-parse', '--show-toplevel'], vaultBase);
    const repoRoot = fs.realpathSync(top.trim());
    const { stdout } = await spawnGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], vaultBase);

    const tokens = stdout.split('\0');
    const files: TFile[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        if (entry.length < 4) continue;
        const x = entry[0], y = entry[1];
        // Renames/copies are followed by the origin path; skip it
        if (x === 'R' || x === 'C') i++;
        if (x === 'D' || y === 'D') continue;
        const repoRelative = entry.slice(3);
        if (!repoRelative.endsWith('.md')) continue;
        const vaultRelative = path.relative(vaultBase, path.join(repoRoot, repoRelative)).split(path.sep).join('/');
        const file = app.vault.getAbstractFileByPath(vaultRelative);
        if (file instanceof TFile && isPublishable(app, file)) files.push(file);
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** Pending notes inside a folder, for the folder context menu. */
export function pendingInFolder(app: App, folder: TFolder): TFile[] {
    return selectNotes(app, { pendingOnly: true, folder: folder.isRoot() ? '' : folder.path });
}

// ── Modals ────────────────────────────────────────────────────────────────────

export interface BatchScope {
    label: string;
    files: () => TFile[];
}

export class BatchScopeModal extends FuzzySuggestModal<BatchScope> {
    constructor(
        app: App,
        private scopes: BatchScope[],
        placeholder: string,
        private onChoose: (scope: BatchScope) => void
    ) {
        super(app);
        this.setPlaceholder(placeholder);
    }
    getItems() { return this.scopes; }
    getItemText(scope: BatchScope) { return scope.label; }
    onChooseItem(scope: BatchScope) { this.onChoose(scope); }
}

export class ConfirmBatchModal extends Modal {
    constructor(
        app: App,
        private heading: string,
        private files: TFile[],
        private onRun: (stageOnly: boolean) => void
    ) {
        super(app);
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: this.heading });

        const repos = tally(this.app, this.files, 'repo');
        contentEl.createEl('p', {
            text: `${this.files.length} note(s) in ${repos.length} repo(s): ` +
                repos.map(r => `${r.label} (${r.count})`).join(', ')
        });

        const MAX = 20;
        const list = contentEl.createEl('ul');
        this.files.slice(0, MAX).forEach(f => list.createEl('li', { text: f.path }));
        if (this.files.length > MAX) list.createEl('li', { text: `…and ${this.files.length - MAX} more` });

        new Setting(contentEl)
            .addButton(b => b.setButtonText('Cancel').onClick(() => this.close()))
            .addButton(b => b.setButtonText('Publish (commit + push)').onClick(() => {
                this.close();
                this.onRun(false);
            }))
            .addButton(b => b.setButtonText('Stage').setCta().onClick(() => {
                this.close();
                this.onRun(true);
            }));
    }

    onClose() { this.contentEl.empty(); }
}
