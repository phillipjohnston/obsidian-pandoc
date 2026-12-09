/*
 * report.ts
 *
 * Records staged/published notes in today's daily note under
 * `### Updated Files`, as a nested list grouped by repo, then category:
 *
 *   ### Updated Files
 *   - ea/website-content
 *   	- post
 *   		- [Title](url)%%[[Note Name]]%%
 *
 * The section is merged, not appended: existing entries are re-read
 * (including any trailing annotation such as " - added new links"), the new
 * notes are added, and the whole section is regenerated in sorted order.
 */

import { App, TFile, moment, normalizePath } from 'obsidian';

const HEADING = '### Updated Files';
const ENTRY_RE = /%%\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]%%(.*)$/;

interface DailyNoteConfig { folder: string; format: string; template: string }

async function dailyNoteConfig(app: App): Promise<DailyNoteConfig> {
    const cfg: DailyNoteConfig = { folder: '', format: 'YYYY-MM-DD', template: '' };
    try {
        const raw = JSON.parse(await app.vault.adapter.read(`${app.vault.configDir}/daily-notes.json`));
        return { ...cfg, ...Object.fromEntries(Object.entries(raw).filter(([, v]) => v)) } as DailyNoteConfig;
    } catch {
        return cfg;
    }
}

/** Today's daily note, created from the configured template if it doesn't exist yet. */
async function todaysDailyNote(app: App): Promise<TFile> {
    const cfg = await dailyNoteConfig(app);
    const notePath = normalizePath(`${cfg.folder}/${moment().format(cfg.format)}.md`);
    const existing = app.vault.getAbstractFileByPath(notePath);
    if (existing instanceof TFile) return existing;

    let content = '';
    if (cfg.template) {
        const templatePath = normalizePath(cfg.template.endsWith('.md') ? cfg.template : cfg.template + '.md');
        const template = app.vault.getAbstractFileByPath(templatePath);
        if (template instanceof TFile) content = await app.vault.read(template);
    }
    return app.vault.create(notePath, content);
}

function firstString(v: unknown): string {
    const first = Array.isArray(v) ? v[0] : v;
    return first == null ? '' : String(first).trim();
}

function escapeLinkText(text: string): string {
    return text.replace(/([\[\]])/g, '\\$1');
}

function sectionRange(lines: string[]): [number, number] | null {
    const start = lines.findIndex(l => l.trim() === HEADING);
    if (start === -1) return null;
    let end = start + 1;
    while (end < lines.length && !/^#{1,3}\s/.test(lines[end])) end++;
    return [start, end];
}

function buildSection(app: App, daily: TFile, files: Map<TFile, string>, unresolved: string[]): string[] {
    // repo → category → entries
    const tree = new Map<string, Map<string, Array<{ sortKey: string; line: string }>>>();
    for (const [file, suffix] of files) {
        const fm = app.metadataCache.getFileCache(file)?.frontmatter ?? {};
        const repo = firstString(fm['repo']) || '(no repo)';
        const category = firstString(fm['category']) || '(no category)';
        const title = firstString(fm['title']) || file.basename;
        const url = firstString(fm['url']);
        const link = app.metadataCache.fileToLinktext(file, daily.path, true);
        const text = url ? `[${escapeLinkText(title)}](${url})` : `${title} (no URL)`;

        if (!tree.has(repo)) tree.set(repo, new Map());
        const byCategory = tree.get(repo)!;
        if (!byCategory.has(category)) byCategory.set(category, []);
        byCategory.get(category)!.push({ sortKey: title.toLowerCase(), line: `${text}%%[[${link}]]%%${suffix}` });
    }

    const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
    const out = [HEADING];
    for (const repo of [...tree.keys()].sort(cmp)) {
        out.push(`- ${repo}`);
        const byCategory = tree.get(repo)!;
        for (const category of [...byCategory.keys()].sort(cmp)) {
            out.push(`\t- ${category}`);
            byCategory.get(category)!
                .sort((a, b) => cmp(a.sortKey, b.sortKey))
                .forEach(e => out.push(`\t\t- ${e.line}`));
        }
    }
    // Entries whose note can no longer be found are kept as written
    unresolved.forEach(l => out.push(l));
    return out;
}

/** Merge `files` into the `### Updated Files` section of today's daily note. */
export async function recordUpdatedFiles(app: App, files: TFile[]): Promise<void> {
    if (!files.length) return;
    const daily = await todaysDailyNote(app);

    await app.vault.process(daily, markdown => {
        const lines = markdown.split('\n');
        const range = sectionRange(lines);

        // Existing entries: note → trailing annotation
        const entries = new Map<TFile, string>();
        const unresolved: string[] = [];
        if (range) {
            for (const line of lines.slice(range[0] + 1, range[1])) {
                const m = line.match(ENTRY_RE);
                if (!m) continue;   // repo/category grouping lines are regenerated
                const file = app.metadataCache.getFirstLinkpathDest(m[1].trim(), daily.path);
                if (file) entries.set(file, m[2]);
                else unresolved.push(line);
            }
        }
        for (const file of files) if (!entries.has(file)) entries.set(file, '');

        const section = buildSection(app, daily, entries, unresolved);
        if (range) {
            // Keep one blank line before whatever follows the section
            const after = lines.slice(range[1]);
            const tail = after.length ? ['', ...after] : [''];
            return [...lines.slice(0, range[0]), ...section, ...tail].join('\n');
        }
        const body = markdown.replace(/\s*$/, '');
        return `${body}\n\n${section.join('\n')}\n`;
    });
}
