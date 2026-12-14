/**
 * Character Card Studio — core/choices.js
 *
 * Clickable answer options ("choices") attached to an assistant message.
 *
 * Primary path: the model calls the ccs_offer_choices tool
 *   <tool_call>{"name":"ccs_offer_choices","parameters":{"question":"...",
 *     "options":[{"label":"...","reply":"..."}], "allow_multiple":false}}</tool_call>
 * The agent loop intercepts it (it is never sent to executeToolCall), ends the
 * turn, and stores the normalized result in message.meta.choices.
 *
 * Fallback: if a reply ends with a short numbered/lettered list after a
 * question, extractListChoices() turns that list into options at render time.
 *
 * Pure functions only (no DOM), so agent.js and ui/choices.js can share them.
 */

export const CHOICES_TOOL = 'ccs_offer_choices';

const MAX_OPTIONS = 8;
const MAX_LABEL = 120;
const MAX_REPLY = 600;

function _clean(str, max) {
    return String(str ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Strip light markdown (bold/italic/code) from a list item. */
function _stripMd(str) {
    return String(str ?? '').slice(0, 1000) // bounded: the regexes below are not linear
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/(^|\s)[*_](\S.*?\S|\S)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
        .replace(/`([^`]+)`/g, '$1');
}

/**
 * Normalize ccs_offer_choices parameters (models are sloppy: options may be
 * strings, a comma string, or objects with text/value/description keys).
 * @param {object} params
 * @returns {{question: string, options: Array<{label: string, reply: string}>, allowMultiple: boolean, source: 'tool'}|null}
 */
export function normalizeChoices(params) {
    if (!params || typeof params !== 'object') return null;
    let raw = params.options ?? params.choices ?? [];
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch (_) { raw = raw.split(/\n|;|\|/); }
    }
    if (!Array.isArray(raw)) return null;

    const seen = new Set();
    const options = [];
    for (const item of raw) {
        let label = '';
        let reply = '';
        const isText = v => typeof v === 'string' || typeof v === 'number';
        if (isText(item)) {
            label = String(item);
        } else if (item && typeof item === 'object') {
            label = [item.label, item.text, item.title, item.name, item.value].find(isText) ?? '';
            reply = [item.reply, item.value, item.message, item.description].find(isText) ?? '';
        }
        label = _clean(_stripMd(label).replace(/^\s*(\d+[.)]|[A-Ha-h][.)]|[-*•])\s+/, ''), MAX_LABEL);
        reply = _clean(reply, MAX_REPLY) || label;
        if (!label) continue;
        const key = label.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        options.push({ label, reply });
        if (options.length >= MAX_OPTIONS) break;
    }
    if (options.length < 2) return null;

    const am = params.allow_multiple ?? params.allowMultiple ?? params.multiple;
    return {
        question: _clean(params.question ?? params.prompt ?? '', 300),
        options,
        allowMultiple: am === true || am === 'true',
        source: 'tool',
    };
}

// A list item: "1." "1)" "A)" "a." "(B)" "- " "* " "• " "– ", optionally with
// the marker in bold ("**A)** text", "**2.** text") or the bold opening right
// before it ("**A) The Arena** — text"). Lines are length-checked before use.
const LIST_ITEM = /^ {0,3}(?:\*\*)?(?:(\(?\d{1,2}[.)])|(\(?[A-Ha-h][.)])|([-*•–]))(?:\*\*)? +(\S.*)$/;
const MAX_ITEM_CHARS = 300;
const HAS_WORD = /[\p{L}\p{N}]/u;

// The user is asked to pick (EN + FR). Used for a question AFTER the list,
// which is only accepted with one of these.
const PICK_SIGNAL = /\b(which|pick|choose|prefer|what kind|what sort|or something else|lequel|laquelle|lesquel(?:le)?s|quel(?:le)?s?|choisis|choisissez|choix|préfères|préférez)\b/i;
// A question BEFORE the list must be an open question (what/where/who/how…)
// or a pick question; yes/no questions ("Should I…?", "Je continue ?") and
// "why" questions are not.
const OPEN_QUESTION = /\b(what|where|who|how|when)\b|\b(où|qui|comment|quand)\b|\bque\b/i;
// …and not a request for feedback on the list.
const FEEDBACK = /\b(think|look|looks|sound|sounds|feel|agree|okay|ok|happy|match|penses|pensez|semble|convient)\b/i;

// An intro ending with ":" only counts if it announces options (not a plan,
// results, steps or a draft): "Here are some directions:".
const OPTIONS_INTRO = /\b(options?|directions?|paths?|choices?|ideas?|possibilities|routes?|approaches|angles?|concepts?|pistes?|possibilités|idées|voies)\b/i;

function _itemKind(m) {
    if (m[1]) return 'num';
    if (m[2]) return 'letter';
    return 'bullet';
}

function _matchItem(line) {
    if (line.length > MAX_ITEM_CHARS + 12) return null;
    const m = line.match(LIST_ITEM);
    return m && HAS_WORD.test(m[4]) ? m : null;
}

/**
 * Fallback: find a trailing list of 2-8 options (numbered, lettered or
 * bulleted, markers may be bold) in a reply that asks the user to PICK one,
 * and turn it into options. Deliberately strict (the ccs_offer_choices tool
 * is the main path; a missed list stays readable text, a wrong one would
 * become buttons that are stored and replayed):
 *  - the list is the last block of the message; blank lines and indented
 *    continuation lines between items are fine; all items use the same kind
 *    of marker, and a different kind above the list (sub-bullets) aborts;
 *  - either the line right before the list is an open/pick question
 *    ("Where did she grow up?", "Which should I start with?") and nothing
 *    but an optional pick line follows the list, or
 *  - the list follows no intro (or one that announces options, e.g. "Here
 *    are some directions:", not a plan/results/steps intro) and is followed
 *    by ONE question line with a pick signal ("Which path calls to you?").
 * @param {string} text
 * @returns {{question: string, options: Array<{label: string, reply: string}>, allowMultiple: false, source: 'list', span: [number, number]}|null}
 */
export function extractListChoices(text) {
    if (typeof text !== 'string' || !text.includes('?')) return null;
    if (text.length > 20000 || text.includes('```')) return null; // long or code output: never
    const lines = text.replace(/\r\n/g, '\n').split('\n');

    // Closing lines after the list (at most one, short)
    let end = lines.length - 1;
    while (end >= 0 && !lines[end].trim()) end--;
    let tail = '';
    if (end >= 0 && !_matchItem(lines[end]) && !/^\s{2,}\S/.test(lines[end])) {
        if (lines[end].length > 200) return null;
        tail = lines[end].trim();
        end--;
    }

    // The list itself, walking back
    const items = [];
    let kind = null;
    let continuation = [];
    let i = end;
    let first = end;
    for (; i >= 0; i--) {
        const line = lines[i];
        if (!line.trim()) continue;
        const m = _matchItem(line);
        if (m) {
            const k = _itemKind(m);
            if (kind && k !== kind) return null; // nested / mixed lists: not options
            kind = k;
            items.unshift({ head: m[4].trim(), more: continuation.join(' ') });
            continuation = [];
            first = i;
            if (items.length > MAX_OPTIONS) return null;
            continue;
        }
        if (/^\s{2,}\S/.test(line) && line.length <= MAX_ITEM_CHARS) { continuation.unshift(line.trim()); continue; }
        break;
    }
    if (items.length < 2) return null;

    const intro = i >= 0 ? lines[i].trim().replace(/[*_]+$/, '').trim() : '';
    let question = '';
    if (intro.endsWith('?') && (PICK_SIGNAL.test(intro) || OPEN_QUESTION.test(intro)) && !FEEDBACK.test(intro)) {
        // Question before the list; a closing line may only be another pick line
        if (tail && !(PICK_SIGNAL.test(tail) || /\b(your own|something else|autre chose)\b/i.test(tail))) return null;
        question = intro;
    } else if (tail && tail.includes('?') && PICK_SIGNAL.test(tail) && !FEEDBACK.test(tail) && !intro.endsWith('?')
        && (!intro.endsWith(':') || OPTIONS_INTRO.test(intro))) {
        question = tail;
    }
    if (!question) return null;

    const options = items.map(({ head, more }) => {
        const headText = _clean(_stripMd(head).replace(/\*\*/g, ''), MAX_REPLY);
        const full = _clean(`${headText} ${_stripMd(more).replace(/\*\*/g, '')}`, MAX_REPLY);
        // "Arena fighter — sold to the pits" → label "Arena fighter"
        const split = headText.split(/\s+[—–-]\s+|:\s+/);
        let label = split[0].length >= 3 ? split[0] : headText;
        if (label.length > 70) label = label.slice(0, 67).replace(/\s+\S*$/, '') + '…';
        return { label: _clean(label, MAX_LABEL), reply: full };
    }).filter(o => o.label && HAS_WORD.test(o.label));
    if (options.length < 2) return null;

    return { question: _clean(_stripMd(question), 300), options, allowMultiple: false, source: 'list', span: [first, end] };
}

/**
 * Remove the list lines a list-sourced choices object was detected from
 * (span = [firstLine, lastLine] of the text it was detected in).
 */
export function removeListLines(text, choices) {
    const span = choices?.span;
    if (typeof text !== 'string' || !Array.isArray(span) || span.length !== 2) return text;
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const [a, b] = span;
    if (!(a >= 0 && b >= a && b < lines.length)) return text;
    lines.splice(a, b - a + 1);
    return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Choices for a stored message: explicit (meta.choices) or, only when
 * allowFallback is set (the caller passes it for the last message), the
 * numbered-list fallback.
 * @param {object} message
 * @param {{allowFallback?: boolean}} [opts]
 */
export function getMessageChoices(message, { allowFallback = false } = {}) {
    if (!message || message.role === 'user' || message.role === 'system') return null;
    const explicit = message.meta?.choices;
    if (explicit?.options?.length >= 2) return explicit;
    return allowFallback ? extractListChoices(message.content) : null;
}

const MARKER = '[Options shown to the user as buttons';
const MARKER_BLOCK_RE = /^\[Options shown to the user as buttons[^\]\n]*\][ \t]*(?:\n[ \t]*\d{1,2}\.[ \t][^\n]*)*\s*$/;

/**
 * Remove a trailing "[Options shown to the user as buttons…]" block that a
 * model copied from the history into its own reply (from older versions).
 * Linear: only the last occurrence is tested.
 */
export function stripChoicesMarker(text) {
    if (typeof text !== 'string') return text;
    const at = text.lastIndexOf(MARKER);
    if (at < 0 || (at > 0 && text[at - 1] !== '\n')) return text;
    if (!MARKER_BLOCK_RE.test(text.slice(at))) return text;
    return text.slice(0, at).replace(/\s+$/, '');
}

const STUDIO_NOTE = '[Studio note:';

/** Remove a "[Studio note: …]" line the model echoed from its latest user turn. */
export function stripStudioNote(text) {
    if (typeof text !== 'string' || !text.includes(STUDIO_NOTE)) return text;
    return text.split('\n').filter(l => !l.trim().startsWith(STUDIO_NOTE)).join('\n');
}

/**
 * The offered choices as the model emitted them: a ccs_offer_choices
 * <tool_call> block in the exact format core/tools-fallback.js parses.
 * Appended to the assistant turn in the history sent to the model, so the
 * model's own past turns show it calling the tool (models copy the patterns
 * they see in their history; a prose-only history teaches them to stop).
 */
export function choicesToToolCall(choices) {
    if (!choices?.options?.length) return '';
    const parameters = {
        question: choices.question || '',
        options: choices.options.map(o => ({ label: o.label, reply: o.reply })),
    };
    if (choices.allowMultiple) parameters.allow_multiple = true;
    // Escape < and > so option text can never close or open a tool_call block
    const json = JSON.stringify({ name: CHOICES_TOOL, parameters }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    return `<tool_call>\n${json}\n</tool_call>`;
}
