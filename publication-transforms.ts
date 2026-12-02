
/*
 * publication-transforms.ts
 *
 * Registry of named HTML post-processing transforms for the publication pipeline.
 * DOM transforms operate on a live HTMLElement before serialization.
 * String transforms operate on the serialized HTML string afterward.
 *
 * These transforms replace the Ogen/Opub Alfred scripts.
 */

import { TransformId } from './global';

export type DOMTransform = (body: HTMLElement) => void;
export type StringTransform = (html: string) => string;

export interface TransformDefinition {
    id: TransformId;
    label: string;
    description: string;
    phase: 'dom' | 'string';
    domFn?: DOMTransform;
    stringFn?: StringTransform;
}

// ── DOM transforms ────────────────────────────────────────────────────────────

function removeDirAuto(body: HTMLElement): void {
    body.querySelectorAll('[dir="auto"]').forEach(el => el.removeAttribute('dir'));
}

function stripExternalLinkAttributes(body: HTMLElement): void {
    body.querySelectorAll('a').forEach(a => {
        // Strip rel="noopener nofollow" class="...-link" target="_blank" pattern
        // and the second variant: target="_blank" rel="noopener-nofollow"
        a.removeAttribute('rel');
        a.removeAttribute('target');
        // Remove classes ending in -link that Obsidian adds to external links
        if (a.className) {
            const classes = a.className.split(' ').filter(c => !c.endsWith('-link'));
            if (classes.length === 0) {
                a.removeAttribute('class');
            } else {
                a.className = classes.join(' ');
            }
        }
    });
}

function stripAdmonitionSVGIcons(body: HTMLElement): void {
    // Remove style attribute and SVG from admonition divs
    body.querySelectorAll('div[class*="admonition"]').forEach(div => {
        div.removeAttribute('style');
        div.querySelectorAll('svg').forEach(svg => svg.remove());
    });
}

function normalizeCodeBlockClasses(body: HTMLElement): void {
    body.querySelectorAll('pre').forEach(pre => {
        // Strip leading space from class: " language-X" → "language-X"
        if (pre.className) {
            pre.className = pre.className.trim();
        }
        pre.removeAttribute('tabindex');
        // Fix the inner code element: remove "is-loaded" suffix
        const code = pre.querySelector('code');
        if (code && code.className) {
            code.className = code.className.replace(/\s+is-loaded$/, '').trim();
        }
        // Obsidian only puts the language class on <pre> when it highlights
        // the language; unknown ones (wordpress, shortcode, ...) render as
        // <pre><code class="language-X">.  The string transforms match on
        // <pre class="language-X">, so copy the class up when it's missing.
        const lang = code?.className.match(/(?:^|\s)(language-[\w-]+)/)?.[1];
        if (lang && !pre.classList.contains(lang)) {
            pre.className = pre.className ? `${lang} ${pre.className}` : lang;
        }
    });
}

function stripSyntaxHighlightSpans(body: HTMLElement): void {
    // Replace all token spans inside pre>code with their text content
    body.querySelectorAll('pre code').forEach(codeEl => {
        // Repeatedly unwrap token spans until none remain (handles nesting)
        let found = true;
        while (found) {
            found = false;
            codeEl.querySelectorAll('span[class*="token"]').forEach(span => {
                const text = document.createTextNode(span.textContent || '');
                span.parentNode?.replaceChild(text, span);
                found = true;
            });
        }
        // Also remove any remaining bare <span> tags left over (orphaned closing tags
        // don't appear in DOM, but handle any non-token spans that crept in)
        codeEl.querySelectorAll('span').forEach(span => {
            const text = document.createTextNode(span.textContent || '');
            span.parentNode?.replaceChild(text, span);
        });
    });
}

function removeCopyCodeButtons(body: HTMLElement): void {
    body.querySelectorAll('button.copy-code-button').forEach(btn => btn.remove());
}

function convertOrbitBlocks(body: HTMLElement): void {
    // Orbit flashcard blocks are rendered as:
    //   <pre class="language-orbit ..."><code class="language-orbit ...">
    //     &lt;script ...&gt;&lt;/script&gt;
    //     &lt;orbit-reviewarea color="..."&gt;
    //       &lt;orbit-prompt ...&gt;&lt;/orbit-prompt&gt;
    //     &lt;/orbit-reviewarea&gt;
    //   </code></pre>
    // We convert to proper HTML elements.
    body.querySelectorAll('pre').forEach(pre => {
        if (!pre.className.includes('language-orbit')) return;
        const code = pre.querySelector('code');
        if (!code) return;

        // textContent gives us the decoded text (entities already unescaped by DOM)
        const text = code.textContent || '';

        // Extract script src
        const scriptMatch = text.match(/<script\s+type="module"\s+src="([^"]+)"><\/script>/);
        // Extract orbit-reviewarea color and inner content
        const reviewareaMatch = text.match(/<orbit-reviewarea\s+color="([^"]+)">([\s\S]*?)<\/orbit-reviewarea>/);

        if (!reviewareaMatch) return;

        const fragment = document.createDocumentFragment();

        if (scriptMatch) {
            const script = document.createElement('script');
            script.type = 'module';
            script.src = scriptMatch[1];
            fragment.appendChild(script);
        }

        const reviewarea = document.createElement('orbit-reviewarea') as HTMLElement;
        reviewarea.setAttribute('color', reviewareaMatch[1]);
        // Inner content contains <orbit-prompt> tags — set as innerHTML
        reviewarea.innerHTML = reviewareaMatch[2];
        fragment.appendChild(reviewarea);

        pre.parentNode?.replaceChild(fragment, pre);
    });
}

function normalizeHeadingIds(body: HTMLElement): void {
    body.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(heading => {
        const dataHeading = heading.getAttribute('data-heading');
        if (dataHeading !== null) {
            heading.id = dataHeading.replace(/ /g, '-');
            heading.removeAttribute('data-heading');
        }
    });
}

function convertObsidianAnchorLinks(body: HTMLElement): void {
    body.querySelectorAll('a[data-href]').forEach(a => {
        const dataHref = a.getAttribute('data-href') || '';
        if (dataHref.startsWith('#')) {
            a.setAttribute('href', '#' + dataHref.slice(1).replace(/ /g, '-'));
        }
        a.removeAttribute('data-href');
        // Remove any remaining Obsidian-specific link attributes
        a.removeAttribute('aria-label');
        a.removeAttribute('data-tooltip-position');
    });
}

function removeDoubledParagraphs(body: HTMLElement): void {
    // Transcludes sometimes produce <p>\n<p>text</p></p> — unwrap the inner p
    body.querySelectorAll('p > p').forEach(innerP => {
        const outerP = innerP.parentElement;
        if (!outerP) return;
        outerP.parentNode?.replaceChild(innerP, outerP);
    });
}

function removeAdmonitionStyles(body: HTMLElement): void {
    // Admonition plugins inject <style> elements; remove them
    body.querySelectorAll('div[class*="admonition"] style').forEach(s => s.remove());
    // Also catch bare <style> elements added at body level by admonition plugins
    body.querySelectorAll('style').forEach(s => s.remove());
}

function removeTooltipAttributes(body: HTMLElement): void {
    body.querySelectorAll('[data-tooltip-position]').forEach(el => el.removeAttribute('data-tooltip-position'));
}

function removeAriaLabels(body: HTMLElement): void {
    body.querySelectorAll('[aria-label]').forEach(el => el.removeAttribute('aria-label'));
}

function convertCollapsibleBlocks(body: HTMLElement): void {
    // Obsidian renders the collapsible syntax as separate sibling elements:
    //   <pre><code>collapsible "Title" hN extra-attrs</code></pre>
    //   ...arbitrary rendered HTML siblings...
    //   <pre><code>end-collapsible</code></pre>
    // Convert to: <details extra-attrs><summary><hN>Title</hN></summary>...content...</details>
    //
    // We scan all pre>code elements, identify opening markers, collect siblings
    // until the matching end-collapsible, then replace the whole range.
    const openingPattern = /^collapsible "(.*?)" h(\d+)(.*?)$/;

    // Collect openers first (querySelectorAll snapshot is safe to mutate against)
    const candidates = Array.from(body.querySelectorAll('pre > code'));
    for (const code of candidates) {
        const text = (code.textContent || '').trim();
        const match = text.match(openingPattern);
        if (!match) continue;

        const [, title, level, attrs] = match;
        const openPre = code.parentElement as HTMLPreElement;
        const parent = openPre.parentNode;
        if (!parent) continue;

        // Walk forward through siblings to find the end-collapsible marker
        const contentNodes: Node[] = [];
        let closePre: Element | null = null;
        let sibling: Node | null = openPre.nextSibling;
        while (sibling) {
            const next: Node | null = sibling.nextSibling;
            if (
                sibling.nodeType === Node.ELEMENT_NODE &&
                (sibling as Element).matches('pre') &&
                ((sibling as Element).querySelector('code')?.textContent || '').trim() === 'end-collapsible'
            ) {
                closePre = sibling as Element;
                break;
            }
            contentNodes.push(sibling);
            sibling = next;
        }

        if (!closePre) continue; // No matching end-collapsible found — skip

        const details = document.createElement('details');
        if (attrs.trim()) {
            // Parse simple key=value or bare attribute fragments from the extra-attrs string
            const attrStr = attrs.trim();
            // Use a temporary element to let the browser parse the attributes
            const tmp = document.createElement('div');
            try {
                tmp.innerHTML = `<span ${attrStr}></span>`;
                const parsed = tmp.firstElementChild;
                if (parsed) {
                    for (const attr of Array.from(parsed.attributes)) {
                        details.setAttribute(attr.name, attr.value);
                    }
                }
            } catch {
                // Fallback: set as a raw data attribute so nothing is lost
                details.setAttribute('data-collapsible-attrs', attrStr);
            }
        }

        const summary = document.createElement('summary');
        const heading = document.createElement(`h${level}`);
        heading.textContent = title;
        summary.appendChild(heading);
        details.appendChild(summary);

        for (const node of contentNodes) {
            details.appendChild(node);
        }

        // Replace the opening <pre> with the <details> element
        parent.replaceChild(details, openPre);
        // Remove the closing <pre>
        closePre.remove();
    }
}

// ── String transforms ─────────────────────────────────────────────────────────
// These handle WordPress block comment syntax (<!-- wp:... -->) which doesn't
// survive DOM serialization cleanly.

/**
 * Reverse the escaping that innerHTML serialization applies to the text of a
 * <code> element, so the fence's source text comes out exactly as authored.
 *
 * Serialization escapes &, <, > (and " in some engines). Decoding must happen in
 * a single pass: decoding &lt;/&gt; and then &amp; separately would turn an
 * authored "&amp;lt;" into "<". U+00A0 serializes as &nbsp;, which is left alone
 * because it is already the correct entity for WordPress output.
 *
 * Previously only &lt;/&gt; were decoded, so an authored "&amp;" was published
 * as "&amp;amp;" and "&nbsp;" as "&amp;nbsp;" (broken image URLs, visible
 * "&nbsp;" text, and failed oEmbeds).
 */
export function decodeCodeText(s: string): string {
    const map: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
    return s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => map[e]);
}

function convertWordPressShortcodes(html: string): string {
    // language-shortcode with {"kioblocks":[]} variant
    html = html.replace(
        /<pre class="language-shortcode"[^>]*><code[^>]*>&lt;!-- wp:shortcode \{"kioblocks":\[\]\} --&gt;([\s\S]*?)&lt;!-- \/wp:shortcode --&gt;\n<\/code>.*?<\/pre>/gms,
        (_m, content) => '<!-- wp:shortcode {"kioblocks":[]} -->' + decodeCodeText(content) + '<!-- /wp:shortcode -->'
    );
    // plain language-shortcode
    html = html.replace(
        /<pre class="language-shortcode"[^>]*><code[^>]*>&lt;!-- wp:shortcode --&gt;([\s\S]*?)&lt;!-- \/wp:shortcode --&gt;\n<\/code>.*?<\/pre>/gms,
        (_m, content) => '<!-- wp:shortcode -->' + decodeCodeText(content) + '<!-- /wp:shortcode -->'
    );
    return html;
}

function convertReusableBlocks(html: string): string {
    return html.replace(
        /<pre class="language-reusable-block"[^>]*><code[^>]*>&lt;!--([\s\S]*?)--&gt;\n<\/code><\/pre>/gms,
        (_m, content) => '<!--' + decodeCodeText(content) + '-->'
    );
}

function convertWordPressBlocks(html: string): string {
    // Convert language-wordpress pre/code blocks to raw WordPress block HTML
    html = html.replace(
        /<pre class="language-wordpress"[^>]*><code[^>]*>([\s\S]*?)\n<\/code><\/pre>/gms,
        (_match, content) => decodeCodeText(content)
    );
    // Strip <p> wrapper before opening WP block comments
    html = html.replace(/<p>(<!-- wp:)/gms, '$1');
    // Strip </p> wrapper after closing WP block comments
    html = html.replace(/(<!-- \/wp:.*?-->)<\/p>/gms, '$1');
    // Remove empty <p></p> tags left adjacent to WP block comments
    html = html.replace(/<p><\/p>(<!-- wp:)/gms, '$1');
    html = html.replace(/(<!-- \/wp:.*?-->)<p><\/p>/gms, '$1');
    // Fix escaped < and > inside wp blocks (two passes for nested blocks)
    const fixWpEntities = (s: string) =>
        s.replace(/(<!-- wp:[\s\S]*?)(<!-- \/wp:)/gms, (_m, inner, closing) =>
            inner.replace(/&lt;/g, '<').replace(/&gt;/g, '>') + closing
        );
    html = fixWpEntities(fixWpEntities(html));
    return html;
}

// ── Validation ────────────────────────────────────────────────────────────────

/**
 * Check final publication HTML for WordPress problems that are otherwise only
 * discovered after the page renders badly on the site. Returns human-readable
 * warnings; an empty array means nothing suspicious was found.
 */
export function validateWordPressHTML(html: string): string[] {
    const warnings: string[] = [];

    const doubled = html.match(/&amp;(?:amp|nbsp|lt|gt|quot|#\d+|#x[0-9a-f]+);/gi);
    if (doubled) {
        const sample = Array.from(new Set(doubled)).slice(0, 3).join(', ');
        warnings.push(`${doubled.length} double-encoded entities (e.g. ${sample})`);
    }

    const unconverted = html.match(/<(?:pre|code) class="language-(?:wordpress|shortcode|reusable-block)\b/g);
    if (unconverted) {
        warnings.push(`${unconverted.length} WordPress code fence(s) were not converted and will render as code`);
    }

    // Block comment balance and attribute JSON validity
    const stack: string[] = [];
    const blockRe = /<!--\s+(\/)?wp:([a-z0-9\/-]+)(?:\s+(\{[\s\S]*?\}))?\s*(\/)?-->/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(html)) !== null) {
        const [, closing, name, attrs, selfClosing] = m;
        if (attrs) {
            try {
                const parsed = JSON.parse(attrs);
                if (name === 'embed' && typeof parsed.url === 'string' && parsed.url.includes('&amp;')) {
                    warnings.push(`wp:embed url contains "&amp;" and will likely fall back to a plain link: ${parsed.url}`);
                }
            } catch {
                warnings.push(`wp:${name} has invalid JSON attributes: ${attrs.slice(0, 80)}`);
            }
        }
        if (selfClosing) continue;
        if (!closing) {
            stack.push(name);
        } else if (stack.length && stack[stack.length - 1] === name) {
            stack.pop();
        } else {
            warnings.push(`Unexpected <!-- /wp:${name} -->` + (stack.length ? ` (expected /wp:${stack[stack.length - 1]})` : ''));
            const idx = stack.lastIndexOf(name);
            if (idx !== -1) stack.length = idx;
        }
    }
    if (stack.length) {
        warnings.push(`Unclosed WordPress block(s): ${stack.map(n => 'wp:' + n).join(', ')}`);
    }

    return warnings;
}

// ── Registry ──────────────────────────────────────────────────────────────────

export const TRANSFORM_REGISTRY: TransformDefinition[] = [
    {
        id: 'removeDirAuto',
        label: 'Remove dir="auto" attributes',
        description: 'Strips dir="auto" from all elements (added by Obsidian, not needed in published HTML).',
        phase: 'dom',
        domFn: removeDirAuto,
    },
    {
        id: 'stripExternalLinkAttributes',
        label: 'Strip external link attributes',
        description: 'Removes rel, target="_blank", and Obsidian-added link classes from anchor elements.',
        phase: 'dom',
        domFn: stripExternalLinkAttributes,
    },
    {
        id: 'stripAdmonitionSVGIcons',
        label: 'Strip admonition SVG icons and inline styles',
        description: 'Removes the SVG icon elements and inline style attributes from admonition blocks.',
        phase: 'dom',
        domFn: stripAdmonitionSVGIcons,
    },
    {
        id: 'normalizeCodeBlockClasses',
        label: 'Normalize code block classes',
        description: 'Fixes <pre class=" language-X" tabindex="0"><code class="language-X is-loaded"> to the expected <pre class="language-X"><code> format.',
        phase: 'dom',
        domFn: normalizeCodeBlockClasses,
    },
    {
        id: 'stripSyntaxHighlightSpans',
        label: 'Strip syntax highlighting spans',
        description: 'Removes <span class="token ..."> elements inside code blocks, leaving plain text.',
        phase: 'dom',
        domFn: stripSyntaxHighlightSpans,
    },
    {
        id: 'removeCopyCodeButtons',
        label: 'Remove copy-code buttons',
        description: 'Removes the "copy code" button elements added by Obsidian inside code blocks.',
        phase: 'dom',
        domFn: removeCopyCodeButtons,
    },
    {
        id: 'convertOrbitBlocks',
        label: 'Convert Orbit flashcard blocks',
        description: 'Converts language-orbit pre/code blocks to proper <orbit-reviewarea> and <orbit-prompt> HTML elements.',
        phase: 'dom',
        domFn: convertOrbitBlocks,
    },
    {
        id: 'normalizeHeadingIds',
        label: 'Normalize heading IDs',
        description: 'Converts data-heading="..." attributes to id="..." with spaces replaced by dashes, for anchor link support.',
        phase: 'dom',
        domFn: normalizeHeadingIds,
    },
    {
        id: 'convertObsidianAnchorLinks',
        label: 'Convert Obsidian anchor links',
        description: 'Converts data-href="#..." anchor links to standard href="#..." format with spaces replaced by dashes.',
        phase: 'dom',
        domFn: convertObsidianAnchorLinks,
    },
    {
        id: 'removeDoubledParagraphs',
        label: 'Remove doubled paragraphs from transcludes',
        description: 'Fixes <p><p>text</p></p> nesting produced by transcluded note embeds.',
        phase: 'dom',
        domFn: removeDoubledParagraphs,
    },
    {
        id: 'removeAdmonitionStyles',
        label: 'Remove admonition <style> elements',
        description: 'Removes <style> blocks injected by admonition plugins (the target site provides its own styles).',
        phase: 'dom',
        domFn: removeAdmonitionStyles,
    },
    {
        id: 'removeTooltipAttributes',
        label: 'Remove tooltip attributes',
        description: 'Strips data-tooltip-position attributes added by Obsidian.',
        phase: 'dom',
        domFn: removeTooltipAttributes,
    },
    {
        id: 'removeAriaLabels',
        label: 'Remove aria-label attributes',
        description: 'Strips aria-label attributes that Obsidian adds to links and other elements.',
        phase: 'dom',
        domFn: removeAriaLabels,
    },
    {
        id: 'convertCollapsibleBlocks',
        label: 'Convert collapsible blocks',
        description: 'Converts collapsible "Title" hN ... end-collapsible sibling pre/code marker blocks (with arbitrary HTML content between them) to <details><summary><hN> HTML.',
        phase: 'dom',
        domFn: convertCollapsibleBlocks,
    },
    {
        id: 'convertWordPressShortcodes',
        label: 'Convert WordPress shortcode blocks',
        description: 'Converts language-shortcode pre/code blocks to proper <!-- wp:shortcode --> HTML comment syntax.',
        phase: 'string',
        stringFn: convertWordPressShortcodes,
    },
    {
        id: 'convertReusableBlocks',
        label: 'Convert WordPress reusable blocks',
        description: 'Converts language-reusable-block pre/code blocks to proper <!-- --> HTML comment syntax.',
        phase: 'string',
        stringFn: convertReusableBlocks,
    },
    {
        id: 'convertWordPressBlocks',
        label: 'Convert WordPress blocks',
        description: 'Converts language-wordpress pre/code blocks to raw WordPress block HTML, unescaping entities and stripping <p> wrappers around block comments.',
        phase: 'string',
        stringFn: convertWordPressBlocks,
    },
];
