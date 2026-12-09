
/*
 * main.ts
 *
 * Initialises the plugin, adds command palette options, adds the settings UI
 * Markdown processing is done in renderer.ts and Pandoc invocation in pandoc.ts
 *
 */

import * as fs from 'fs';
import * as path from 'path';

import { Menu, Notice, Plugin, FileSystemAdapter, MarkdownView, TAbstractFile, TFile, TFolder } from 'obsidian';
import { lookpath } from 'lookpath';
import { pandoc, inputExtensions, outputFormats, OutputFormat, needsLaTeX, needsPandoc } from './pandoc';
import * as YAML from 'yaml';
import * as temp from 'temp';

import render from './renderer';
import PandocPluginSettingTab from './settings';
import { PandocPluginSettings, DEFAULT_SETTINGS, replaceFileExtension, PublicationProfile } from './global';
import { publishNote, publishBatch, copyNoteToClipboard, BatchResult } from './publisher';
import {
    NoteFilter, GroupKey, selectNotes, tally, gitModifiedNotes, pendingInFolder, isPublishable,
    GroupSuggestModal, ConfirmBatchModal,
} from './selection';
export default class PandocPlugin extends Plugin {
    settings: PandocPluginSettings;
    features: { [key: string]: string | undefined } = {};

    async onload() {
        console.log('Loading Pandoc plugin');
        await this.loadSettings();

        // Check if Pandoc, LaTeX, etc. are installed and in the PATH
        this.createBinaryMap();

        // Register all of the command palette entries
        this.registerCommands();
        this.registerPublicationCommands();
        this.registerBatchCommands();
        this.registerFileMenus();
        this.registerProtocolHandler();

        this.addSettingTab(new PandocPluginSettingTab(this.app, this));
    }

    registerCommands() {
        for (let [prettyName, pandocFormat, extension, shortName] of outputFormats) {

            const name = 'Export as ' + prettyName;
            this.addCommand({
                id: 'pandoc-export-' + pandocFormat, name,
                checkCallback: (checking: boolean) => {
                    if (!this.app.workspace.activeLeaf) return false;
                    if (!this.currentFileCanBeExported(pandocFormat as OutputFormat)) return false;
                    if (!checking) {
                        this.startPandocExport(this.getCurrentFile(), pandocFormat as OutputFormat, extension, shortName);
                    }
                    return true;
                }
            });
        }
    }

    registerPublicationCommands() {
        for (const profile of this.settings.publication.profiles) {
            const capturedProfile = profile; // capture for closure

            this.addCommand({
                id: 'pandoc-publish-' + capturedProfile.id,
                name: 'Publish to ' + capturedProfile.name,
                checkCallback: (checking: boolean) => {
                    if (!this.app.workspace.activeLeaf) return false;
                    const file = this.app.workspace.getActiveFile();
                    if (!file) return false;
                    if (!checking) {
                        this.startPublish(file, capturedProfile);
                    }
                    return true;
                }
            });

            this.addCommand({
                id: 'pandoc-stage-' + capturedProfile.id,
                name: 'Stage for ' + capturedProfile.name + ' (no commit)',
                checkCallback: (checking: boolean) => {
                    if (!this.app.workspace.activeLeaf) return false;
                    const file = this.app.workspace.getActiveFile();
                    if (!file) return false;
                    if (!checking) {
                        this.startPublish(file, capturedProfile, true);
                    }
                    return true;
                }
            });

            this.addCommand({
                id: 'pandoc-copy-' + capturedProfile.id,
                name: 'Copy to clipboard for ' + capturedProfile.name,
                checkCallback: (checking: boolean) => {
                    if (!this.app.workspace.activeLeaf) return false;
                    const file = this.getCurrentFile();
                    if (!file) return false;
                    if (!checking) {
                        this.startCopyToClipboard(file, capturedProfile);
                    }
                    return true;
                }
            });
        }
    }

    async startPublish(file: TFile, profile: PublicationProfile, stageOnly = false) {
        new Notice(`${stageOnly ? 'Staging' : 'Publishing'} ${file.basename} for ${profile.name}...`);
        try {
            await publishNote(this, file, profile, { stageOnly });
            new Notice(stageOnly
                ? `Staged in ${profile.name} repo (not committed)`
                : `Successfully published to ${profile.name}`);
        } catch (e) {
            new Notice('Publish failed: ' + e.toString(), 15000);
            console.error(e);
        }
    }

    // ── Batch stage/publish ──────────────────────────────────────────────────

    registerBatchCommands() {
        const groupLabels: Record<GroupKey, string> = { repo: 'repo', project: 'project', folder: 'folder' };

        for (const profile of this.settings.publication.profiles) {
            this.addCommand({
                id: 'pandoc-stage-pending-all-' + profile.id,
                name: `Stage all pending notes for ${profile.name}`,
                callback: () => this.confirmAndRunBatch(
                    selectNotes(this.app, { pendingOnly: true }), profile, true, 'Stage all pending notes'),
            });

            for (const key of ['repo', 'project', 'folder'] as GroupKey[]) {
                this.addCommand({
                    id: `pandoc-stage-pending-by-${key}-${profile.id}`,
                    name: `Stage pending notes for ${profile.name} by ${groupLabels[key]}…`,
                    callback: () => this.chooseGroupAndStage(key, profile),
                });
            }

            this.addCommand({
                id: 'pandoc-stage-git-modified-' + profile.id,
                name: `Stage git-modified notes for ${profile.name}`,
                callback: async () => {
                    try {
                        const files = await gitModifiedNotes(this.app);
                        this.confirmAndRunBatch(files, profile, true, 'Stage notes modified in the vault git tree');
                    } catch (e) {
                        new Notice('Could not read vault git status: ' + e.toString(), 15000);
                        console.error(e);
                    }
                },
            });
        }
    }

    chooseGroupAndStage(key: GroupKey, profile: PublicationProfile) {
        const pending = selectNotes(this.app, { pendingOnly: true });
        if (!pending.length) {
            new Notice('No notes are pending a published update.');
            return;
        }
        new GroupSuggestModal(this.app, tally(this.app, pending, key), `Stage pending notes by ${key}…`, label => {
            const filter: NoteFilter = { pendingOnly: true, [key]: label };
            this.confirmAndRunBatch(selectNotes(this.app, filter), profile, true,
                `Stage pending notes (${key}: ${label})`);
        }).open();
    }

    registerFileMenus() {
        this.registerEvent(this.app.workspace.on('file-menu', (menu: Menu, file: TAbstractFile) => {
            for (const profile of this.settings.publication.profiles) {
                if (file instanceof TFile && file.extension === 'md' && isPublishable(this.app, file)) {
                    menu.addItem(item => item.setTitle(`Stage for ${profile.name}`).setIcon('upload')
                        .onClick(() => this.startPublish(file, profile, true)));
                    menu.addItem(item => item.setTitle(`Publish to ${profile.name}`).setIcon('upload-cloud')
                        .onClick(() => this.startPublish(file, profile)));
                } else if (file instanceof TFolder) {
                    const pending = pendingInFolder(this.app, file);
                    if (!pending.length) continue;
                    menu.addItem(item => item
                        .setTitle(`Stage ${pending.length} pending note(s) for ${profile.name}`)
                        .setIcon('upload')
                        .onClick(() => this.confirmAndRunBatch(pending, profile, true,
                            `Stage pending notes in ${file.path || 'vault'}`)));
                }
            }
        }));

        // Multi-selection in the file explorer. Not in this version of the API
        // typings, so register it untyped. Selected notes are staged regardless
        // of the pending flag; selected folders contribute their pending notes.
        this.registerEvent((this.app.workspace as any).on('files-menu', (menu: Menu, files: TAbstractFile[]) => {
            const selected = new Set<TFile>();
            for (const f of files) {
                if (f instanceof TFile && f.extension === 'md' && isPublishable(this.app, f)) selected.add(f);
                else if (f instanceof TFolder) pendingInFolder(this.app, f).forEach(p => selected.add(p));
            }
            if (!selected.size) return;
            const list = [...selected].sort((a, b) => a.path.localeCompare(b.path));
            for (const profile of this.settings.publication.profiles) {
                menu.addItem(item => item
                    .setTitle(`Stage ${list.length} note(s) for ${profile.name}`)
                    .setIcon('upload')
                    .onClick(() => this.confirmAndRunBatch(list, profile, true, 'Stage selected notes')));
                menu.addItem(item => item
                    .setTitle(`Publish ${list.length} note(s) to ${profile.name}`)
                    .setIcon('upload-cloud')
                    .onClick(() => this.confirmAndRunBatch(list, profile, false, 'Publish selected notes')));
            }
        }));
    }

    /**
     * obsidian://pandoc-stage?profile=<id>&<selector>[&publish=1]
     *
     * Selectors (combinable; repo/project/folder only match pending notes):
     *   repo=<repo>, project=<name>, folder=<vault path>, pending=1 (all pending)
     *   git-modified=1             publishable notes changed in the vault git tree
     *   files=<a.md>\n<b.md>       explicit vault paths (newline- or comma-separated)
     *   list=<absolute path>       text file with one vault path per line
     *
     * Runs without a confirmation dialog so scripts can drive it. `publish=1`
     * commits and pushes, which still stops for commit review in Sublime.
     */
    registerProtocolHandler() {
        this.registerObsidianProtocolHandler('pandoc-stage', async params => {
            try {
                const profiles = this.settings.publication.profiles;
                const profile = params.profile ? profiles.find(p => p.id === params.profile) : profiles[0];
                if (!profile) throw new Error(`Unknown publication profile: ${params.profile}`);

                const files = await this.filesFromParams(params);
                if (!files.length) {
                    new Notice('pandoc-stage: no matching notes.');
                    return;
                }
                await this.runBatch(files, profile, params.publish !== '1');
            } catch (e) {
                new Notice('pandoc-stage failed: ' + e.toString(), 15000);
                console.error(e);
            }
        });
    }

    async filesFromParams(params: Record<string, string>): Promise<TFile[]> {
        const explicit: string[] = [];
        if (params.files) explicit.push(...params.files.split(/[\n,]/));
        if (params.list) explicit.push(...(await fs.promises.readFile(params.list, 'utf8')).split('\n'));

        if (explicit.length) {
            const files: TFile[] = [];
            for (const raw of explicit.map(p => p.trim()).filter(Boolean)) {
                const f = this.app.vault.getAbstractFileByPath(raw);
                if (f instanceof TFile && isPublishable(this.app, f)) files.push(f);
                else console.warn(`pandoc-stage: skipping ${raw} (not found or missing repo/file front matter)`);
            }
            return files;
        }

        if (params['git-modified'] === '1') return gitModifiedNotes(this.app);

        const filter: NoteFilter = { pendingOnly: true };
        if (params.repo) filter.repo = params.repo;
        if (params.project) filter.project = params.project;
        if (params.folder) filter.folder = params.folder;
        if (!params.repo && !params.project && !params.folder && params.pending !== '1') {
            throw new Error('no selector given (repo, project, folder, pending, git-modified, files, or list)');
        }
        return selectNotes(this.app, filter);
    }

    confirmAndRunBatch(files: TFile[], profile: PublicationProfile, stageOnly: boolean, heading: string) {
        if (!files.length) {
            new Notice('No matching notes.');
            return;
        }
        new ConfirmBatchModal(this.app, heading, files, stageOnly ? 'Stage' : 'Publish',
            () => this.runBatch(files, profile, stageOnly)).open();
    }

    async runBatch(files: TFile[], profile: PublicationProfile, stageOnly: boolean): Promise<BatchResult | undefined> {
        const progress = new Notice(`${stageOnly ? 'Staging' : 'Publishing'} ${files.length} note(s)…`, 0);
        try {
            const result = await publishBatch(this, files, profile, {
                stageOnly,
                onProgress: msg => progress.setMessage(msg),
            });
            progress.hide();

            const lines = [stageOnly
                ? `Staged ${result.staged.length}/${files.length} note(s) for ${profile.name} (not committed)`
                : `Published ${result.published.length}/${files.length} note(s) to ${profile.name}`];
            if (result.failures.length) {
                lines.push(`${result.failures.length} failed:`);
                result.failures.slice(0, 5).forEach(f => lines.push(`• ${f.file.basename}: ${f.error}`));
                if (result.failures.length > 5) lines.push(`…and ${result.failures.length - 5} more`);
            }
            if (result.warnings.length) {
                const noted = new Set(result.warnings.map(w => w.file.path));
                lines.push(`${result.warnings.length} warning(s) in ${noted.size} note(s)`);
            }
            if (result.failures.length || result.warnings.length) lines.push('(details in console)');
            new Notice(lines.join('\n'), result.failures.length || result.warnings.length ? 0 : 8000);
            return result;
        } catch (e) {
            progress.hide();
            new Notice('Batch failed: ' + e.toString(), 15000);
            console.error(e);
        }
    }

    async startCopyToClipboard(inputFile: string, profile: PublicationProfile) {
        const markdown = (this.app.workspace.activeLeaf.view as any).data;
        new Notice(`Rendering for ${profile.name}...`);
        try {
            await copyNoteToClipboard(this, inputFile, markdown, profile);
            new Notice(`Copied to clipboard (${profile.name} transforms applied)`);
        } catch (e) {
            new Notice('Copy to clipboard failed: ' + e.toString(), 15000);
            console.error(e);
        }
    }

    vaultBasePath(): string {
        return (this.app.vault.adapter as FileSystemAdapter).getBasePath();
    }

    getCurrentFile(): string | null {
        const fileData = this.app.workspace.getActiveFile();
        if (!fileData) return null;
        const adapter = this.app.vault.adapter;
        if (adapter instanceof FileSystemAdapter)
            return adapter.getFullPath(fileData.path);
        return null;
    }

    currentFileCanBeExported(format: OutputFormat): boolean {
        // Is it an available output type?
        if (needsPandoc(format) && !this.features['pandoc']) return false;
        if (needsLaTeX(format) && !this.features['pdflatex']) return false;
        // Is it a supported input type?
        const file = this.getCurrentFile();
        if (!file) return false;
        for (const ext of inputExtensions) {
            if (file.endsWith(ext)) return true;
        }
        return false;
    }

    async createBinaryMap() {
        this.features['pandoc'] = this.settings.pandoc || await lookpath('pandoc');
        this.features['pdflatex'] = this.settings.pdflatex || await lookpath('pdflatex');
    }

    async startPandocExport(inputFile: string, format: OutputFormat, extension: string, shortName: string) {
        new Notice(`Exporting ${inputFile} to ${shortName}`);

        // Instead of using Pandoc to process the raw Markdown, we use Obsidian's
        // internal markdown renderer, and process the HTML it generates instead.
        // This allows us to more easily deal with Obsidian specific Markdown syntax.
        // However, we provide an option to use MD instead to use citations

        let outputFile: string = replaceFileExtension(inputFile, extension);
        if (this.settings.outputFolder) {
            outputFile = path.join(this.settings.outputFolder, path.basename(outputFile));
        }
        const markdown = (this.app.workspace.activeLeaf.view as any).data;
        
        try {
            let error, command;

            switch (this.settings.exportFrom) {
                case 'html': {
                    const { html, metadata } = await render(this, markdown, inputFile, format);

                    if (format === 'html') {
                        // Write to HTML file
                        await fs.promises.writeFile(outputFile, html);
                        new Notice('Successfully exported via Pandoc to ' + outputFile);
                        return;
                    } else {
                        // Spawn Pandoc
                        const metadataFile = temp.path();
                        const metadataString = YAML.stringify(metadata);
                        await fs.promises.writeFile(metadataFile, metadataString);
                        const result = await pandoc(
                            {
                                file: 'STDIN', contents: html, format: 'html', metadataFile,
                                pandoc: this.settings.pandoc, pdflatex: this.settings.pdflatex
                            },
                            { file: outputFile, format },
                            this.settings.extraArguments.split('\n')
                        );
                        error = result.error;
                        command = result.command;
                    }
                    break;
                }
                case 'md': {
                    const result = await pandoc(
                        {
                            file: inputFile, format: 'markdown',
                            pandoc: this.settings.pandoc, pdflatex: this.settings.pdflatex
                        },
                        { file: outputFile, format },
                        this.settings.extraArguments.split('\n')
                    );
                    error = result.error;
                    command = result.command;
                    break;
                }
            }

            if (error.length) {
                new Notice('Exported via Pandoc to ' + outputFile + ' with warnings');
                new Notice('Pandoc warnings:' + error, 10000);
            } else {
                new Notice('Successfully exported via Pandoc to ' + outputFile);
            }
            if (this.settings.showCLICommands) {
                new Notice('Pandoc command: ' + command, 10000);
                console.log(command);
            }

        } catch (e) {
            new Notice('Pandoc export failed: ' + e.toString(), 15000);
            console.error(e);
        }
    }

    onunload() {
        console.log('Unloading Pandoc plugin');
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}
